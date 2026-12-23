// aq tune plan. 점검과 같은 입력으로 평가해 정비 후보를 계획 항목으로 바꾸고, 바꿀 파일의 지문과 함께 계획을 상태 폴더에 저장한다. 설정과 상태는 읽기만 한다(설계 16.5의 1번, 「6단계 1부 계획 전 결정」 5·6번)
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { claudeJsonPath } from "../adapters/claude/locate.ts";
import type { ToolId } from "../adapters/types.ts";
import type { EvalClock } from "../collect/claude.ts";
import type { Lang } from "../core/copy/lang.ts";
import { evaluate, setupTools, type Evaluation, type EvaluationInput } from "../core/evaluate.ts";
import { highestMainVersion } from "../core/metrics/setup.ts";
import { openReadable } from "../state/next-state.ts";
import { fingerprintOf, readTarget, targetPath, tuneItem, type TargetRead, type TuneItem } from "../tune/items.ts";
import { tuneItemText, tuneNoticeText, type TuneItemText } from "../tune/copy.ts";
import { planIdOf, versionVerified, writePlan, type TunePlan, type TuneRunNotice } from "../tune/plan.ts";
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
  /** 기록에서 안 작업 폴더 모두. 적용이 작업 기록에 남긴다 */
  folders: string[];
}

/** 정비가 끄는 단위마다 안 쓰는지를 판정하는 규칙 */
export const RULE_OF: Record<TuneItem["unit"], "E5" | "E6"> = { A1: "E5", A2: "E5", A3: "E6", A4: "E6" };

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

/** 정비의 재료를 점검과 같게 모은다. knownFolders는 확인만 준다(CheckupInputOptions) */
export async function gatherTune(options: JudgeOptions, knownFolders?: readonly string[]): Promise<CheckupInput> {
  // 판정에 쓰는 지난 상태(무작위 값과 관측 기록)는 읽기만 한다. 계획은 상태와 관측 기록을 고치지 않는다(1부 결정 5번).
  // 지금 읽지 못한 것이면 후보에서 MCP 서버가 빠지므로 판정하지 않는다
  const opened = await openReadable(options.stateDir);
  return gatherCheckupInput({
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
    ...(knownFolders === undefined ? {} : { knownFolders }),
  });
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
    const context = { home, bundles: judged.skills, servers: judged.servers, versionOk: versionVerified(candidate.tool, highestMainVersion(input.summaries)) };
    items.push(tuneItem(candidate, context, reads.get(path)!));
  }
  return { items, reads, evaluation, input: gathered.input, facts: gathered.facts, attributionUnknown: gathered.practice.attribution === "unknown", folders: gathered.folders };
}

/** 안 쓰는 것을 판정하지 못하게 한, 지금 읽지 못한 셋팅 파일과 폴더 */
function unreadSetup({ claude, codex }: CheckupInput["facts"], tool: "claude-code" | "codex", { env, homedir }: Pick<TunePlanOptions, "env" | "homedir">): string[] {
  if (tool === "codex") return Object.values(codexUnread(codex, claude.projects)).flat();
  const claudeJson = claudeJsonPath(env, homedir);
  // 도구의 집계가 든 전역 파일은 없는 것도 스킬의 판정을 막는다(설계 11.3)
  return [...Object.values(claudeUnread(claude, claudeJson)).flat(), ...(claude.claudeJson === "missing" ? [claudeJson] : [])];
}

export async function runTunePlan(options: TunePlanOptions): Promise<TunePlanOutcome> {
  const now = options.now ?? Date.now;
  const started = now();
  const judged = await judgeTune({ ...options, cache: options.save });
  const { items, reads } = judged;
  const files = [...reads].map(([path, read]) => ({ path, status: read.status, fingerprint: read.status === "ok" ? fingerprintOf(read.bytes) : null, items: items.filter((item) => item.file === path).map((item) => item.id) }));
  const base = { createdAt: new Date(options.clock.nowMs).toISOString(), appVersion: PROGRAM_VERSION, items, files };

  const notices: TuneRunNotice[] = [];
  if (judged.attributionUnknown) notices.push({ kind: "practice_unknown" });
  else
    for (const [tool, rules] of [["claude-code", ["E5", "E6"]], ["codex", ["E6"]]] as const) {
      const why = rules.map((rule) => unjudged(judged, tool, rule));
      if (why.includes("setup")) notices.push({ kind: "setup_unread", tool, paths: unreadSetup(judged.facts, tool, options) });
      if (why.includes("records")) notices.push({ kind: "unjudged", tool });
    }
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
