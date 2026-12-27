// aq tune plan. 점검과 같은 입력으로 평가해 정비 후보를 계획 항목으로 바꾸고, 바꿀 파일의 지문과 함께 계획을 상태 폴더에 저장한다. 설정과 상태는 읽기만 한다(설계 16.5의 1번, 「6단계 1부 계획 전 결정」 5·6번)
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { claudeJsonPath } from "../adapters/claude/locate.ts";
import type { ToolId } from "../adapters/types.ts";
import type { EvalClock } from "../collect/claude.ts";
import type { Lang } from "../core/copy/lang.ts";
import { evaluate, setupTools, type Evaluation, type EvaluationInput } from "../core/evaluate.ts";
import { highestMainVersion } from "../core/metrics/setup.ts";
import { unnamedSkills, unseenPlugins } from "../core/installs/candidates.ts";
import { scanClaudeSetup } from "../scan/claude.ts";
import { scanCodexSetup } from "../scan/codex.ts";
import { openReadable } from "../state/next-state.ts";
import { STATE_FILE } from "../state/state.ts";
import { knownFolders } from "../tune/folders.ts";
import { seeEverywhere, uncounted } from "../tune/impact.ts";
import { fingerprintOf, readTarget, targetPath, tuneItem, type TargetRead, type TuneItem } from "../tune/items.ts";
import { tuneItemText, tuneNoticeText, type TuneItemText } from "../tune/copy.ts";
import { planIdOf, versionVerified, writePlan, type TunePlan, type TuneRunNotice } from "../tune/plan.ts";
import type { Seen, ToolPath } from "../tune/still-on.ts";
import { claudeUnread, codexUnread } from "../tune/unread.ts";
import { listWorks, unfinished } from "../tune/work.ts";
import { PROGRAM_VERSION } from "../version.ts";
import { gatherCheckupInput, type CheckupInput } from "./checkup-input.ts";
import { selfIdentity } from "./self.ts";

export interface TunePlanOptions {
  env: Record<string, string | undefined>;
  homedir: string;
  tmpdir: string;
  platform: NodeJS.Platform;
  clock: EvalClock;
  lang: Lang;
  stateDir: string;
  /** 계획을 상태 폴더에 저장하고 캐시를 쓴다. 거짓이면 목록만 낸다 */
  save: boolean;
  rescan: boolean;
  entryFile: string;
  managedDir?: string;
  /** 걸린 시간을 재는 시계. 시험이 고정한다 */
  now?: () => number;
  /** 계획 ID의 무작위 여섯 글자. 시험이 고정한다 */
  random?: () => string;
}

export interface TunePlanOutcome {
  plan: TunePlan;
  /** 실행 기록. 문장(text)은 요청한 언어이고 저장한 계획에는 들지 않는다 */
  run: { durationMs: number; saved: boolean; notices: TuneRunNotice[]; text: { items: Record<string, TuneItemText>; notices: string[] } };
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? "unknown";

/** 판정에 쓰는 것. cache면 상태 폴더의 캐시를 쓴다 */
export type JudgeOptions = Omit<TunePlanOptions, "lang" | "save" | "now" | "random"> & { cache: boolean };

/** 점검과 같은 입력으로 평가해 지은 계획 항목과 그 판정의 근거 */
export interface Judged {
  items: TuneItem[];
  reads: Map<string, TargetRead>;
  evaluation: Evaluation;
  input: EvaluationInput;
  facts: CheckupInput["facts"];
  /** 2교시 시험 기록의 귀속이 불명이면 후보를 적용하지 않는다 */
  attributionUnknown: boolean;
  /** 상태 파일이 깨져 설치를 지켜본 기록 없이 판정했다 */
  stateBroken: boolean;
  /** 기록에서 안 작업 폴더 모두 */
  folders: string[];
  /** 읽지 못해 어느 작업 폴더의 것인지 모르는 기록 */
  unplaced: ToolPath[];
}

type Unit = TuneItem["unit"];

/** 정비가 끄는 단위마다 안 쓰는지를 판정하는 규칙 */
const RULE_OF: Record<Unit, "E5" | "E6"> = { A1: "E5", A2: "E5", A3: "E6", A4: "E6" };

/**
 * 그 도구에서 안 쓰는 것을 판정하지 못한 까닭. 셋팅을 읽지 못했으면 setup, 기록을 다 읽지 못했으면 records다. 이때는 후보가 없어도 안 쓰는 것이 없는 것이 아니다.
 * 판정했거나, 도구가 없거나, 다 읽었는데 최근 기록이 없으면 null이다
 */
export function unjudged(judged: Pick<Judged, "evaluation" | "input">, tool: ToolId, rule: "E5" | "E6"): "setup" | "records" | null {
  const value = judged.evaluation.findings.find((finding) => finding.ruleId === rule)?.tools.find((item) => item.tool === tool);
  if (value !== undefined) return value.reason === "unreadable" ? "setup" : value.reason === "incomplete" ? "records" : null;
  // 읽은 기록이 하나도 없는 도구는 점수에 넣지 않아 규칙의 값이 없다
  const complete = judged.input.tools.find((item) => item.tool === tool)?.complete;
  return complete === undefined || complete[rule === "E5" ? "skills" : "mcp"] ? null : "records";
}

/** 정비의 재료를 점검과 같게 모은다. known은 확인만 준다(CheckupInputOptions의 knownFolders) */
export async function gatherTune(options: JudgeOptions, known?: readonly string[]): Promise<CheckupInput & Pick<Judged, "stateBroken">> {
  // 판정에 쓰는 지난 상태(무작위 값과 관측 기록)는 읽기만 한다. 계획은 상태와 관측 기록을 고치지 않는다(1부 결정 5번).
  // 지금 읽지 못한 것이면 후보에서 MCP 서버가 빠지므로 판정하지 않는다
  const opened = await openReadable(options.stateDir);
  const gathered = await gatherCheckupInput({
    env: options.env,
    homedir: options.homedir,
    tmpdir: options.tmpdir,
    platform: options.platform,
    clock: options.clock,
    cacheDir: options.cache ? join(options.stateDir, "cache") : null,
    rescan: options.rescan,
    state: opened.state,
    self: await selfIdentity(options.entryFile),
    ...(options.managedDir === undefined ? {} : { managedDir: options.managedDir }),
    stateDir: options.stateDir,
    ...(known === undefined ? {} : { knownFolders: known }),
  });
  return { ...gathered, stateBroken: opened.broken };
}

/** 정비 후보를 계획 항목으로 짓는다. 계획과, 적용이 다시 하는 판정이 같이 쓴다(「6단계 계획 전 결정」 6번) */
export async function judgeTune(options: JudgeOptions): Promise<Judged> {
  const gathered = await gatherTune(options);
  const evaluation = evaluate(gathered.input);

  // 파일마다 한 번만 읽는다. 같은 파일의 항목은 같은 바이트로 짓는다
  const reads = new Map<string, TargetRead>();
  const items: TuneItem[] = [];
  for (const candidate of gathered.practice.attribution === "clean" ? evaluation.candidates : []) {
    // 정비 후보는 셋팅 사실이 있는 도구에서만 나온다
    const input = setupTools(gathered.input.tools).find((tool) => tool.tool === candidate.tool)!;
    const judged = evaluation.tools.find((tool) => tool.tool === candidate.tool)!;
    const home = input.setup.home;
    const path = targetPath(candidate, home);
    if (!reads.has(path)) reads.set(path, await readTarget(path));
    const context = { home, bundles: judged.skills, servers: judged.servers, onElsewhere: gathered.facts.claude.onElsewhere, versionOk: versionVerified(candidate.tool, highestMainVersion(input.summaries)) };
    items.push(tuneItem(candidate, context, reads.get(path)!));
  }
  const { input, facts, folders, unplaced, stateBroken } = gathered;
  return { items, reads, evaluation, input, facts, attributionUnknown: gathered.practice.attribution === "unknown", stateBroken, folders, unplaced };
}

/** 안 쓰는 것이 후보에서 빠졌을 수 있는 까닭 */
export interface Gap {
  /** 그 까닭이 걸리는 단위와 그 단위 가운데 걸리는 대상 */
  units: Partial<Record<Unit, "all" | readonly string[]>>;
  notice: TuneRunNotice;
}

/** 이 항목이 후보에서 빠진 것이 그 까닭 때문일 수 있는가 */
export function hides({ units }: Gap, { unit, target }: Pick<TuneItem, "unit" | "target">): boolean {
  const targets = units[unit];
  return targets === "all" || (targets?.includes(target) ?? false);
}

/** 후보가 빠졌을 수 있는 까닭 모두. 계획은 그 알림을 내고, 적용은 그 까닭에 걸린 항목을 더는 후보가 아니라고 하지 않고 확인하지 못한 것으로 적는다(설계 16.5) */
export function gapsOf(judged: Judged, { env, homedir, stateDir }: Pick<JudgeOptions, "env" | "homedir" | "stateDir">): Gap[] {
  const { claude, codex } = judged.facts;
  const claudeJson = claudeJsonPath(env, homedir);
  const { global, settings, skillDirs, plugins, json, servers } = claudeUnread(claude, claudeJson);
  const setupPaths = {
    // 도구의 집계가 든 전역 파일은 없는 것도 스킬의 판정을 막는다(설계 11.3)
    "claude-code": [global, settings, skillDirs, plugins, json, servers, claude.claudeJson === "missing" ? [claudeJson] : []].flat(),
    codex: Object.values(codexUnread(codex, claude.projects)).flat(),
  };
  const gaps: Gap[] = [];
  const add = (units: readonly Unit[], notice: TuneRunNotice): void => void (units.length > 0 && gaps.push({ units: Object.fromEntries(units.map((unit) => [unit, "all"])), notice }));
  if (judged.stateBroken) add(["A1", "A2", "A3", "A4"], { kind: "state_broken", path: join(stateDir, STATE_FILE) });
  for (const [tool, units] of [["claude-code", ["A1", "A2", "A3"]], ["codex", ["A4"]]] as const) {
    const why = (reason: "setup" | "records"): Unit[] => units.filter((unit) => unjudged(judged, tool, RULE_OF[unit]) === reason);
    add(why("setup"), { kind: "setup_unread", tool, paths: setupPaths[tool] });
    // 쓰지 않아 점수에 넣지 않은 도구에서는 고를 것이 없다
    if (tool === "claude-code" && judged.evaluation.tools.some((item) => item.tool === tool && item.scored)) {
      const unnamed = unnamedSkills(claude);
      // 이름을 모르는 스킬은 썼는지도 모른다. 그 스킬이 든 플러그인도 고르지 않는다
      const holding = unnamed.flatMap(({ pluginId }) => (pluginId === null ? [] : [pluginId]));
      if (unnamed.length > 0) gaps.push({ units: { A1: "all", A2: holding }, notice: { kind: "skills_unnamed", tool, paths: unnamed.map(({ path }) => join(path, "SKILL.md")) } });
      const unseen = unseenPlugins(claude);
      // 스킬 폴더를 읽지 못한 플러그인은 그 스킬을 세지 못해 그 플러그인만 고르지 않는다
      const uncountable = claude.plugins.filter((plugin) => plugin.enabled && claude.unreadableSkillPlaces.plugins.includes(plugin.id)).map((plugin) => plugin.id);
      const notice = { kind: "plugins_unread", tool, plugins: [...new Set([...unseen, ...uncountable])].sort() } as const;
      if (unseen.length > 0) add(["A1", "A2"], notice);
      else if (uncountable.length > 0) gaps.push({ units: { A2: uncountable }, notice });
    }
    add(why("records"), { kind: "unjudged", tool });
  }
  return gaps;
}

/** 지금 알 수 있는 프로젝트 모두의 셋팅. 후보를 고른 셋팅은 최근에 쓴 프로젝트의 것이라, 함께 꺼지는 것은 여기에서 본다 */
export async function everywhere(options: Omit<JudgeOptions, "cache">, judged: Judged): Promise<Seen> {
  const known = await knownFolders(options);
  const { env, homedir, tmpdir, platform, managedDir } = options;
  // 수만 세므로 정의의 지문에 섞는 무작위 값은 쓰지 않는다
  const input = { env, homedir, tmpdir, platform, cwds: [...new Set([...judged.folders, ...known.folders])].sort(), salt: "" };
  // 기록에서만 이름을 안 claude.ai 연결은 넘기지 않는다. 같은 이름의 연결이 켜져 있으면 그 서버를 원래 고르지 않는다(candidatesOf의 A3).
  // 기록에 나온 서버의 이름(seenServers)도 넘기지 않는다. 여기에서 세는 것은 끄려는 서버와 이름이 같은 서버뿐인데, 그 이름의 기록은 끄려는 서버의 것일 수 있다(짝 18차)
  const claude = await scanClaudeSetup({ ...input, claudeAiNames: [], ...(managedDir === undefined ? {} : { managedDir }) });
  const codex = await scanCodexSetup({ ...input, everyProject: true });
  return { facts: { claude, codex }, claudeJson: claudeJsonPath(env, homedir), unplaced: [...known.unread, ...judged.unplaced] };
}

export async function runTunePlan(options: TunePlanOptions): Promise<TunePlanOutcome> {
  const now = options.now ?? Date.now;
  const started = now();
  const judged = await judgeTune({ ...options, cache: options.save });
  const notices: TuneRunNotice[] = judged.attributionUnknown ? [{ kind: "practice_unknown" }] : gapsOf(judged, options).map((gap) => gap.notice);
  let { items } = judged;
  if (items.length > 0) {
    const seen = await everywhere(options, judged);
    items = seeEverywhere(items, seen);
    const paths = uncounted(items, seen);
    if (paths.length > 0) notices.push({ kind: "impact_unread", paths });
  }
  const files = [...judged.reads].map(([path, read]) => ({ path, status: read.status, fingerprint: read.status === "ok" ? fingerprintOf(read.bytes) : null, items: items.filter((item) => item.file === path).map((item) => item.id) }));
  const base = { createdAt: new Date(options.clock.nowMs).toISOString(), appVersion: PROGRAM_VERSION, items, files };

  // 끝나지 않은 작업은 잠금을 잡는 적용이 먼저 맞춘다. 계획은 맞추지 않고 알리기만 한다(2부 결정 9번)
  const pending = (await listWorks(options.stateDir)).filter(unfinished).length;
  if (pending > 0) notices.push({ kind: "unfinished_work", count: pending });
  let plan: TunePlan = { planId: null, ...base };
  if (options.save) {
    const planId = planIdOf(options.clock.nowMs, options.random?.() ?? randomBytes(3).toString("hex"));
    try {
      await writePlan(options.stateDir, { planId, ...base });
      plan = { planId, ...base };
    } catch (error) {
      notices.push({ kind: "plan_unsaved", code: codeOf(error) });
    }
  } else {
    notices.push({ kind: "not_saved" });
  }
  const text = { items: Object.fromEntries(items.map((item) => [item.id, tuneItemText(item, options.lang)])), notices: notices.map((notice) => tuneNoticeText(notice, options.lang)) };
  return { plan, run: { durationMs: now() - started, saved: plan.planId !== null, notices, text } };
}
