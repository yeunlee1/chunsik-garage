// aq practice: 2교시 실전 시험 명령(plan·policy·start·public·status·cancel·result)과 감독자 내부 모드(supervise). 동의는 확인창으로만 받고 결과는 JSON과 한·영 글로 낸다
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp } from "node:fs/promises";
import { dirname, join } from "node:path";
import { collectClaude } from "../collect/claude.ts";
import { collectCodex } from "../collect/codex.ts";
import { makeWindows } from "../adapters/common/dates.ts";
import { codexExclusion, readOrigins } from "../practice/origin.ts";
import { activeExamId, createGroup, groupDir, groupLost, groupReportPath, isGroupId, loadGroup, newGroupId, readGroups, updateGroupRows, type GroupRow, type PracticeGroup } from "../practice/group.ts";
import { studioHtml } from "../studio/html.ts";
import { assetsDirOf, loadArt } from "../report/assets.ts";
import { openInBrowser } from "./open.ts";
import { practiceReportHtml, reportCode, reportReason, UNSETTLED_REASONS, type PracticeReportRow } from "../report/practice.ts";
import { CLAUDE_PERMISSION_MODE, claudePolicyQuery, VERIFIED_CLAUDE_VERSIONS } from "../practice/claude.ts";
import { codexPolicyQuery, type Runner } from "../practice/codex.ts";
import { defaultDialog, dialogRequest, runPolicyStep, runStartStep, START_CONSENT, policyConsent, type Dialog, type PolicyQuery } from "../practice/consent.ts";
import { conditionsFrom, costCapEnforcement, LOCAL_REASONS, makeLocalPlan, parseCostCap, readLocalFacts, unsupportedReason, type LocalFacts, type LocalReason, type PlanEnvironment } from "../practice/plan.ts";
import { requestPublic } from "../practice/public.ts";
import { expiryOf, measuredOf, resultView, summaryFields, SUMMARY_KEEP_MS } from "../practice/result.ts";
import { loadSummary, prunePractice, retentionOf, scoresExpired, summaryOf, type PruneReport } from "../practice/retention.ts";
import { cancelPlanExamLocked, DAMAGED, examDir, examUnread, findReservation, idTime, isPracticeId, loadExam, loadPlan, lockHolder, planFingerprint, practiceDir, readExam, readItems, readPlan, readPracticeIndex, readRecord, RecordUnread, settled, takeFileLock, takePracticeLock, takeReportLock, updateExam, type PlanCancel, type PracticeIndex } from "../practice/state.ts";
import { readResult, requestCancel, superviseExam, SUPERVISOR_WAIT_MS, WRITER_STATES, writerMayRemain, writersState, type WritersState } from "../practice/supervisor.ts";
import { ACTIVE_EXAM_PHASES, EXAM_RULES_VERSION, LEGACY_EXAM_RULES_VERSION, SUITE_VERSION, isPracticeTool, practiceToolName, type ExamRecord, type ItemRecord, type PlanRecord, type PracticeLang, type PracticeTool } from "../practice/types.ts";
import { HELD_WAIT_MS, rm, waitingUpTo } from "../state/held.ts";
import { writeDurable } from "../tune/work.ts";

/** 시험이 바꿔 끼우는 것. 주지 않으면 실제 확인창·실제 Codex·분리한 감독자 프로세스다 */
export interface PracticeHooks {
  dialog?: Dialog;
  /** 응시 CLI 실행 경계(감독자의 Codex exec) */
  codexRun?: Runner;
  /** Claude Code 실행 경계(감독자의 claude -p와 정책 확인의 버전·로그인·레지스트리 조회) */
  claudeRun?: Runner;
  /** Claude Code 정책 확인(주지 않으면 실제 claude와 이 PC의 관리 정책 위치) */
  claudePolicyQuery?: PolicyQuery;
  openReport?: typeof openInBrowser;
  /** 정책 조회(주지 않으면 실제 Codex 앱 서버) */
  policyQuery?: PolicyQuery;
  /** 감독자를 띄운다(주지 않으면 분리한 Node 프로세스) */
  launchSupervisor?: (examId: string, token: string) => Promise<void>;
  publicTimeoutMs?: number;
  /** 성적표 파일을 쓰기 직전에 부른다(시험이 느린 디스크 쓰기를 흉내 낸다) */
  beforeReportPublish?: () => Promise<void>;
}

export interface PracticeContext {
  environment: PlanEnvironment;
  stateDir: string;
  tmpdir: string;
  nowMs: () => number;
  timeZone?: string;
  lang: PracticeLang;
  entryFile: string;
  cwd: string;
  hooks: PracticeHooks;
}

/** 성적 조회·성적표가 쓰는 것. 1교시 점검도 이것만으로 2교시 성적표를 그린다 */
export type ViewContext = Pick<PracticeContext, "stateDir" | "lang" | "nowMs" | "environment"> & Partial<Pick<PracticeContext, "hooks">>;

const iso = (ctx: { nowMs: () => number }): string => new Date(ctx.nowMs()).toISOString();

/** 계획을 만들 때 확인하지 못한 구성 요소의 안내 줄 */
export function notesFrom(facts: LocalFacts, lang: PracticeLang, tool: PracticeTool = "codex"): string[] {
  const out: string[] = [];
  const c = facts.config;
  if (c.hooks.sources > 0) out.push(lang === "ko" ? `훅 ${c.hooks.sources}곳${c.hooks.sessionStart ? "(시작 훅 있음)" : ""}: 동작은 확인하지 못함` : `Hooks in ${c.hooks.sources} place(s)${c.hooks.sessionStart ? " (session start hook)" : ""}: behavior not verified`);
  if (c.hooks.permissionRequest) out.push(lang === "ko" ? "권한 요청 훅 있음: 승인 창 없이 도구가 허용될 수 있음" : "Permission request hook present: tools may be allowed without a prompt");
  if (tool === "claude-code") {
    // Claude의 MCP 수는 사용자 범위 정의(.claude.json)에서 설정으로 끈 서버를 뺀 것이다. 프로젝트마다 끈 서버는 새 시험 폴더에 적용되지 않는다
    if (c.mcpServers > 0) out.push(lang === "ko" ? `사용자 MCP 서버 ${c.mcpServers}개(설정에서 끈 서버 제외): 시험 세션에서도 켜질 수 있으며 동작은 확인하지 못함` : `${c.mcpServers} user MCP server(s) (excluding servers turned off in settings): may also be on in the exam session, behavior not verified`);
    out.push(lang === "ko" ? "claude.ai 계정에 연결한 MCP는 확인하지 못함" : "MCP servers connected to your claude.ai account are not verified");
    // 시험이 더하는 허용과, 평소 설정이라 시험 세션에도 그대로 남는 허용을 나눠 적는다
    out.push(lang === "ko" ? "시험이 자동 허용하는 것은 문제 폴더 안의 파일 편집(만들기·옮기기·지우기 명령 포함)과 공식 시험 명령이고, 승인이 필요한 다른 도구는 거절함" : "The exam auto-approves only file edits in its task folder (including commands that create, move, or delete files there) and the official test command; other tools that need approval are denied");
    if (c.allowRules > 0) out.push(lang === "ko" ? `평소 허용 규칙 ${c.allowRules}개: 시험 세션에서도 승인 없이 허용됨` : `${c.allowRules} allow rule(s) of your own: also allowed without approval in the exam session`);
    if ((c.extraFolders ?? 0) > 0) out.push(lang === "ko" ? `평소 추가 폴더 ${c.extraFolders}개: 시험 세션이 그 안의 파일도 승인 없이 고칠 수 있음` : `${c.extraFolders} extra folder(s) of your own: the exam session can also edit files there without approval`);
  } else {
    if (c.mcpServers > 0) out.push(lang === "ko" ? `MCP 서버 ${c.mcpServers}개: 동작은 확인하지 못함` : `${c.mcpServers} MCP server(s): behavior not verified`);
    if (c.allowRules > 0) out.push(lang === "ko" ? `명령 허용 규칙 ${c.allowRules}개: 샌드박스 밖에서 실행될 수 있음` : `${c.allowRules} command allow rule(s): may run outside the sandbox`);
  }
  if (facts.shell.unverifiedArgs.length > 0) out.push(lang === "ko" ? `확인하지 않은 셸 인수 ${facts.shell.unverifiedArgs.join(" ")}: 넘기지 않음` : `Unverified shell arguments ${facts.shell.unverifiedArgs.join(" ")}: not passed`);
  out.push(lang === "ko" ? "플러그인이 싣는 훅·MCP는 확인하지 못함" : "Hooks and MCP servers from plugins are not verified");
  return out;
}

/** 지금 로컬 조건으로 이 계획의 지문을 다시 계산한다(정책을 확인한 계획은 확인한 버전·정책을 그대로 얹는다). 여러 계획을 볼 때는 도구마다 한 번 읽은 사실(read)을 준다 */
async function currentFor(ctx: Pick<PracticeContext, "environment" | "lang">, plan: PlanRecord, read?: Promise<LocalFacts>): Promise<{ fingerprint: string; blocked: LocalReason | null; notes: string[] }> {
  const { tool, groupId } = plan.conditions;
  const facts = await (read ?? readLocalFacts(ctx.environment, tool));
  const base = conditionsFrom(facts, { tool, groupId, lang: plan.conditions.lang, runs: plan.conditions.runs, costCap: plan.conditions.costCap, retestOf: plan.conditions.retestOf });
  // 기존 계획이 요구한 채점기만 그대로 선택한다. 나머지 조건은 현재 값으로 다시 확인한다.
  if (plan.conditions.examRulesVersion === LEGACY_EXAM_RULES_VERSION) base.examRulesVersion = LEGACY_EXAM_RULES_VERSION;
  const checked = plan.conditions.policy.status === "checked";
  const conditions = checked ? { ...base, executable: { ...base.executable, version: plan.conditions.executable.version }, policy: plan.conditions.policy } : base;
  const notes = notesFrom(facts, ctx.lang, tool);
  // Claude Code는 최소 버전만 넘으면 응시를 연다. 시험을 확인하지 않은 버전이면 버전을 아는 정책 확인 뒤의 시작 확인창에서 알린다
  const version = checked ? plan.conditions.executable.version : null;
  if (tool === "claude-code" && version !== null && !VERIFIED_CLAUDE_VERSIONS.includes(version)) notes.unshift(ctx.lang === "ko" ? `Claude Code ${version}: 이 버전으로는 시험을 확인하지 못함` : `Claude Code ${version}: the exam is not verified on this version`);
  return { fingerprint: planFingerprint(conditions), blocked: unsupportedReason(facts, ctx.environment.platform, tool), notes };
}

/** 이 PC의 지금 설정 때문에 이어 갈 수 없는 까닭. 설정을 되돌리면 풀린다 */
type SettingsProblem = { status: "unsupported"; reason: LocalReason } | { status: "stale"; reason: null };

/** 이 계획을 지금 설정으로 이어 갈 수 없는 까닭. 없으면 null이다. 실행 파일을 통째로 해시하므로 0.5초쯤 걸린다 */
async function settingsProblem(ctx: Pick<PracticeContext, "environment" | "lang">, plan: PlanRecord, read?: Promise<LocalFacts>): Promise<SettingsProblem | null> {
  const now = await currentFor(ctx, plan, read);
  if (now.blocked !== null) return { status: "unsupported", reason: now.blocked };
  return now.fingerprint === plan.fingerprint ? null : { status: "stale", reason: null };
}

/** 계획에 보이는 설정 값: 알려진 값이면 그대로, 아니면 other로 바꿔 원문(경로 같은 것)이 섞이지 않게 한다 */
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];
const APPROVALS = ["untrusted", "on-failure", "on-request", "never"];
/** Claude Code 계획의 승인 칸은 시험 세션이 쓰는 권한 모드다 */
const CLAUDE_APPROVALS = [CLAUDE_PERMISSION_MODE];
const SANDBOXES = ["read-only", "workspace-write", "danger-full-access"];
const REVIEWERS = ["user", "auto_review"];
const WINDOWS_SANDBOXES = ["elevated", "unelevated", "mxc"];
const MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const known = (value: string | null, list: readonly string[]): string | null => (value === null ? null : list.includes(value) ? value : "other");
const shown = (value: string | null, shape: RegExp): string | null => (value === null ? null : shape.test(value) ? value : "other");

type StoreContext = Pick<PracticeContext, "stateDir" | "nowMs">;

/** 번호로 찾은 회차. 상태·성적·성적표·재시험이 같은 뜻으로 쓴다. 기록이 있는데 지금 읽지 못한 것은 여기에 없고 RecordUnread로 알린다 */
type Seen =
  /** plan은 끝난 회차의 계획이 깨졌을 때만 null이다 */
  | { state: "ok"; exam: ExamRecord; plan: PlanRecord | null; tool: PracticeTool; runs: number }
  /** 끝나지 않았는데 계획이 없거나 깨졌거나 달라 이어 갈 수 없다. 취소만 할 수 있다 */
  | { state: "orphan"; exam: ExamRecord }
  /** 없는 번호, 내용이 깨진 회차, 보관 기한(90일)이 지난 회차, 정리가 계획까지 지우고 막혀 남은 회차 */
  | { state: "missing" };

async function seeExam(ctx: StoreContext, examId: string): Promise<Seen> {
  if (!isPracticeId(examId)) return { state: "missing" };
  // 번호를 붙인 직후 끊긴 예약은 회차 기록 없이 연결만 있다. 다른 시작을 막으므로 그 번호로 보고 취소할 수 있어야 한다
  const exam = settled(await readExam(ctx.stateDir, examId)) ?? (await findReservation(ctx.stateDir, examId));
  if (exam === null || retentionOf(exam, ctx.nowMs()) === "gone") return { state: "missing" };
  const active = ACTIVE_EXAM_PHASES.includes(exam.phase);
  const read = await readPlan(ctx.stateDir, exam.planId);
  const plan = settled(read);
  if (plan !== null && (!active || plan.fingerprint === exam.planFingerprint)) return { state: "ok", exam, plan, tool: plan.conditions.tool, runs: plan.conditions.runs };
  if (active) return { state: "orphan", exam };
  if (read.status === "missing") return { state: "missing" };
  // 계획이 깨졌으면 도구와 회차 수를 성적이나 요약에서 읽는다. 둘 다 없으면 다른 도구로 짐작하지 않는다
  const result = settled(await readResult(ctx.stateDir, examId));
  const tool = result === null ? (await loadSummary(ctx.stateDir, examId))?.tool : (result.examinee ?? "codex");
  if (tool === undefined) throw new RecordUnread(DAMAGED);
  return { state: "ok", exam, plan: null, tool, runs: result?.rounds.length ?? 1 };
}

/** 이어 갈 수 없는 회차의 응답 */
const orphaned = (examId: string) => ({ status: "broken", examId, next: { cancel: `practice cancel ${examId}` } });

/** 만든 지 90일이 지난 계획은 쓰는 회차가 없으면 없는 것이다. 지우지 못해 남아 있어도 받은 승인으로 시작하지 않는다 */
const planLive = (ctx: StoreContext, plan: PlanRecord): boolean => !(ctx.nowMs() >= Date.parse(plan.createdAt) + SUMMARY_KEEP_MS);

/** 정책 확인과 시작에 쓸 계획. 없거나 보관 기한이 지났으면 null이다 */
async function openPlan(ctx: StoreContext, planId: string): Promise<PlanRecord | null> {
  const plan = isPracticeId(planId) ? settled(await readPlan(ctx.stateDir, planId)) : null;
  if (plan === null) return null;
  const index = await readPracticeIndex(ctx.stateDir);
  const exam = index.exams.find((entry) => entry.planId === planId);
  const code = examUnread(index, planId);
  if (exam === undefined && code !== null) throw new RecordUnread(code);
  return (exam === undefined ? planLive(ctx, plan) : retentionOf(exam, ctx.nowMs()) !== "gone") ? plan : null;
}

/**
 * 이 원시험으로 재시험할 수 없는 까닭. 없으면 null이다. 재시험은 한 번뿐이라, 견줄 원시험 점수가 없는 채로 쓰게 하지 않는다.
 * 보관 기한이 지난 원시험은 지우지 못해 성적 파일이 남아 있어도 만료다
 */
async function sourceProblem(ctx: StoreContext, examId: string): Promise<"retest_source_not_done" | "retest_source_expired" | "retest_source_missing_result" | null> {
  const seen = await seeExam(ctx, examId);
  if (seen.state !== "ok" || seen.exam.phase !== "done") return "retest_source_not_done";
  if (retentionOf(seen.exam, ctx.nowMs()) === "summary") return "retest_source_expired";
  if (settled(await readResult(ctx.stateDir, examId)) !== null) return null;
  return (await loadSummary(ctx.stateDir, examId)) === null ? "retest_source_missing_result" : "retest_source_expired";
}

/**
 * 원시험마다 한 번뿐인 재시험을 다른 계획(except 밖)이 이미 썼는가. 회차가 있으면 쓴 것이다.
 * 계획을 읽지 못한 회차는 성적에 적힌 원시험으로 가른다. 그것도 없으면 원시험이 끝난 뒤에 만든 회차만 그 재시험일 수 있고, 그때는 쓰지 않았다고 하지 않고 RecordUnread를 낸다
 */
async function retestUsed(ctx: StoreContext, index: PracticeIndex, retestOf: string, except: string | null): Promise<boolean> {
  const plans = new Map(index.plans.map((plan) => [plan.planId, plan]));
  const planOf = new Map([...index.links].map(([planId, examId]) => [examId, planId]));
  const original = index.exams.find((exam) => exam.examId === retestOf);
  const others = [...index.exams.map((exam) => ({ examId: exam.examId, planId: exam.planId })), ...[...index.unread.exams.keys()].map((examId) => ({ examId, planId: planOf.get(examId) ?? "" }))];
  let unknown = index.listError;
  for (const { examId, planId } of others) {
    if (examId === retestOf || planId === except) continue;
    const plan = plans.get(planId);
    if (plan !== undefined) {
      if (plan.conditions.retestOf === retestOf) return true;
      continue;
    }
    // 계획이 없는 회차는 정리가 계획까지 지우고 막힌 것이라 세지 않는다
    const code = index.unread.plans.get(planId) ?? index.unread.exams.get(examId);
    if (code === undefined) continue;
    const result = await readResult(ctx.stateDir, examId);
    if (result.status === "ok") {
      if (result.value.retestOf === retestOf) return true;
    } else if (idTime(examId) >= Date.parse(original?.finishedAt ?? "")) unknown ??= code;
  }
  if (unknown !== null) throw new RecordUnread(unknown);
  return false;
}

/** 이 재시험 계획을 시작할 수 없는 까닭. 없으면 null이다. 같은 원시험의 다른 재시험이 이미 시작(예약)됐거나, 계획한 뒤에 원시험이 만료된 것이다. 이미 시작한 재시험은 원시험이 만료돼도 이어 간다 */
async function retestBlocked(ctx: StoreContext, plan: PlanRecord) {
  const { retestOf } = plan.conditions;
  if (retestOf === null) return null;
  const index = await readPracticeIndex(ctx.stateDir);
  if (await retestUsed(ctx, index, retestOf, plan.planId)) return "retest_already_used" as const;
  if (index.exams.some((exam) => exam.planId === plan.planId)) return null;
  const code = examUnread(index, plan.planId);
  if (code !== null) throw new RecordUnread(code);
  return sourceProblem(ctx, retestOf);
}

/** 이 계획으로 응시할 수 없는 까닭(집행할 수 없는 비용 상한, 막힌 재시험). 없으면 null이다. 동의를 받거나 이어 갈 명령을 보이기 전에 본다 */
async function startProblem(ctx: StoreContext, plan: PlanRecord) {
  const cap = costCapEnforcement(plan.conditions.tool, plan.conditions.costCap);
  if (cap === "unenforceable") return "cost_cap_unenforceable" as const;
  return cap === "unknown" ? ("cost_cap_unknown" as const) : retestBlocked(ctx, plan);
}

async function planOne(ctx: PracticeContext, options: { tool: PracticeTool; maxCost: string | null; retestOf: string | null; groupId?: string }) {
  const cap = parseCostCap(options.maxCost);
  if (cap === "invalid") return { status: "invalid_cost_cap" };
  let runs = 1;
  let legacyRetest = false;
  if (options.retestOf !== null) {
    // 재시험은 끝난 원시험에 한 번(2회)만 만든다
    const problem = await sourceProblem(ctx, options.retestOf);
    if (problem !== null) return { status: problem };
    const original = await seeExam(ctx, options.retestOf);
    const originalResult = settled(await readResult(ctx.stateDir, options.retestOf));
    if (original.state !== "ok" || originalResult === null) return { status: "retest_source_missing_result" };
    if ((originalResult.retestOf ?? null) !== null) return { status: "retest_source_is_retest" };
    if (original.tool !== options.tool) return { status: "retest_tool_mismatch" };
    if (await retestUsed(ctx, await readPracticeIndex(ctx.stateDir), options.retestOf, null)) return { status: "retest_already_used" };
    // 한 번뿐인 재시험은 원시험의 실제 채점 버전을 따라야 세 점수를 비교할 수 있다.
    legacyRetest = originalResult.examRulesVersion === LEGACY_EXAM_RULES_VERSION;
    // 이 버전이 채점하지 못하는 결과(더 새 버전이 남긴 것 따위)로는 견줄 수 없는 재시험이 된다. 한 번뿐인 기회를 쓰지 않게 계획부터 만들지 않는다
    if ((!legacyRetest && originalResult.examRulesVersion !== EXAM_RULES_VERSION) || originalResult.suiteVersion !== SUITE_VERSION) return { status: "retest_version_unsupported" };
    runs = 2;
  }
  const local = await makeLocalPlan(ctx.stateDir, ctx.environment, { lang: ctx.lang, runs, legacyRetest, costCap: cap, retestOf: options.retestOf, tool: options.tool, groupId: options.groupId }, { nowMs: ctx.nowMs() });
  const facts = local.facts;
  return {
    status: local.unsupported === null ? "planned" : "unsupported",
    unsupported: local.unsupported,
    planId: local.plan.planId,
    tool: options.tool,
    os: facts.os,
    executable: facts.executable.path === null ? null : facts.executable.path.replace(/^.*[\\/]/, ""),
    shell: { verifiedArgs: facts.shell.verifiedArgs, unverifiedArgs: facts.shell.unverifiedArgs },
    settings: { status: facts.config.status, model: shown(facts.config.model, MODEL_SHAPE), effort: known(facts.config.effort, EFFORTS), approval: known(facts.config.approval, options.tool === "claude-code" ? CLAUDE_APPROVALS : APPROVALS), sandbox: known(facts.config.sandbox, SANDBOXES), reviewer: known(facts.config.reviewer, REVIEWERS), windowsSandbox: known(facts.config.windowsSandbox, WINDOWS_SANDBOXES), mcpServers: facts.config.mcpServers, hooks: facts.config.hooks, allowRules: facts.config.allowRules, personalInstructions: facts.config.personalInstructions },
    policy: "pending",
    runs,
    load: { sessions: local.load.sessions, solveMinutes: local.load.solveMs / 60_000, totalMinutes: local.load.totalMs / 60_000, usage: local.load.usage },
    costCap: { requested: cap, enforcement: costCapEnforcement(options.tool, cap) },
    text: { consent: policyConsent(options.tool, ctx.lang), notes: notesFrom(facts, ctx.lang, options.tool) },
    next: local.unsupported === null ? `practice policy --plan ${local.plan.planId} --confirm` : null,
  };
}

export async function runPracticePolicy(ctx: PracticeContext, options: { planId: string; confirm: boolean; groupId?: string }) {
  if (!options.confirm) return { status: "confirm_required" };
  const plan = await openPlan(ctx, options.planId);
  if (plan === null) return { status: "missing" };
  if (plan.conditions.groupId !== options.groupId) return { status: "group_required" };
  if (options.groupId !== undefined && !(await loadGroup(ctx.stateDir, options.groupId))?.rows.some(row => row.initialPlanId === plan.planId && row.status !== "cancelled")) return { status: "group_cancelled" };
  const verify = async () => {
    if (options.groupId !== undefined && !(await loadGroup(ctx.stateDir, options.groupId))?.rows.some(row => row.initialPlanId === plan.planId && row.status !== "cancelled")) return "group-not-startable";
    return (await currentFor(ctx, plan)).fingerprint;
  };
  const refused = await retestBlocked(ctx, plan);
  if (refused !== null) return { status: refused };
  const current = await currentFor(ctx, plan);
  const facts = await readLocalFacts(ctx.environment, plan.conditions.tool);
  const policyCwd = await mkdtemp(join(ctx.tmpdir, "aq-practice-policy-"));
  try {
    const query = plan.conditions.tool === "claude-code"
      ? (ctx.hooks.claudePolicyQuery ?? claudePolicyQuery({ env: ctx.environment.env as NodeJS.ProcessEnv, run: ctx.hooks.claudeRun }))
      : ctx.hooks.policyQuery ?? codexPolicyQuery({ env: ctx.environment.env as NodeJS.ProcessEnv, cwd: policyCwd, allowRules: facts.config.allowRules, platform: ctx.environment.platform, run: ctx.hooks.codexRun });
    const outcome = await runPolicyStep({ stateDir: ctx.stateDir, planId: plan.planId, dialog: ctx.hooks.dialog ?? defaultDialog(ctx.environment.platform), query, clock: { nowMs: ctx.nowMs() }, lang: ctx.lang, currentFingerprint: verify, notes: current.notes, blocked: current.blocked });
    if (outcome.status !== "checked") return outcome;
    const next = await loadPlan(ctx.stateDir, outcome.planId);
    return { ...outcome, text: { consent: START_CONSENT[ctx.lang], notes: current.notes, dialog: next === null ? null : dialogRequest("start", next, ctx.lang, current.notes).body }, next: `practice start --plan ${outcome.planId} --confirm` };
  } finally {
    await rm(policyCwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 감독자 기동 표식(exams/<번호>/launch.json). 내부 모드는 이 표식이 맞을 때만 돈다 */
const launchPath = (stateDir: string, examId: string): string => join(examDir(stateDir, examId), "launch.json");

/** 기동 표식을 쓰지 않은 채 이만큼 지나면 그 기동은 실패한 것으로 보고 다시 띄울 수 있다 */
const LAUNCH_PENDING_MS = 60_000;
/** 기동 표식은 이만큼 안에서 한 번만 쓸 수 있다 */
const LAUNCH_TOKEN_MS = 5 * 60_000;

/** 분리 프로세스로 감독자를 띄운다. 기동이 확인돼야 끝나고, 기동 오류는 던진다 */
function defaultLauncher(ctx: PracticeContext): (examId: string, token: string) => Promise<void> {
  return (examId, token) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [ctx.entryFile, "practice", "supervise", examId, "--token", token], { detached: true, stdio: "ignore", windowsHide: true, env: process.env });
      child.once("error", reject);
      child.once("spawn", () => {
        child.removeListener("error", reject);
        child.on("error", () => undefined);
        child.unref();
        resolve();
      });
    });
}

/** 마지막 기동 표식. failed는 감독자를 띄우지 못한 것이다 */
interface Launch {
  token: string | null;
  at: string;
  used: boolean;
  failed?: boolean;
}

/** 마지막 기동 표식을 읽는다. 없거나 깨졌으면 null이다 */
const readLaunch = async (stateDir: string, examId: string): Promise<Launch | null> =>
  settled(await readRecord(launchPath(stateDir, examId), (value): value is Launch => Number.isFinite(Date.parse((value as Launch).at)) && typeof (value as Launch).used === "boolean"));

/** 지금 감독자를 띄워야 하는지: 살아 있는 감독자(감독자 잠금의 주인)가 있으면 running, 아직 쓰지 않은 최근 기동 표식이 있으면 pending이다. 잠금이 있는데 주인을 읽지 못하면 살아 있는 감독자로 본다 */
async function launchState(ctx: StoreContext, examId: string): Promise<"launched" | "running" | "pending"> {
  if ((await lockHolder(join(examDir(ctx.stateDir, examId), "supervisor.lock"))) !== "none") return "running";
  const launch = await readLaunch(ctx.stateDir, examId);
  return launch !== null && !launch.used && ctx.nowMs() - Date.parse(launch.at) < LAUNCH_PENDING_MS ? "pending" : "launched";
}

/**
 * 끝나지 않은 회차에 감독자가 없으면 그 까닭(띄우지 못함, 끊김)이고, 있으면 null이다. 없으면 다시 띄우기 전에는 아무것도 진행되지 않는다.
 * 방금 띄운 감독자는 표식을 쓰고 잠금을 잡기까지 잠깐 비어 보이므로, 띄우지 못했다고 적힌 것이 아니면 마지막 기동(없으면 예약)에서 1분이 지나야 없다고 본다
 */
async function supervisorStopped(ctx: StoreContext, exam: ExamRecord): Promise<"launch_failed" | "supervisor_stopped" | null> {
  if (!ACTIVE_EXAM_PHASES.includes(exam.phase) || (await launchState(ctx, exam.examId)) !== "launched") return null;
  const launch = await readLaunch(ctx.stateDir, exam.examId);
  if (launch?.failed === true) return "launch_failed";
  return ctx.nowMs() - Date.parse(launch?.at ?? exam.createdAt) >= LAUNCH_PENDING_MS ? "supervisor_stopped" : null;
}

/** 감독자가 끊긴 회차에서 할 수 있는 것 */
interface Recovery {
  stopped: "launch_failed" | "supervisor_stopped";
  /** 지금 설정이나 시작 조건 때문에 이어 갈 수 없는 까닭의 코드. 아니면 null이다 */
  held: string | null;
  /** 이어 가는 명령(resume)은 지금 부르면 이어질 때만 있다 */
  next: { resume?: string; cancel: string };
}

/**
 * 감독자가 끊긴 회차를 이어 가는 명령과 취소하는 명령. 끊기지 않았으면 null이다. 이미 받은 승인을 쓰므로 확인창이 다시 뜨지 않는다. 접수의 회차는 접수로만 이어 간다.
 * 취소를 이미 적었으면(접수의 행에만 적힌 것도) 취소를 끝내는 명령만, 접수 기록을 잃었으면 회차 번호로 취소하는 명령만 있다. 이때는 설정을 되돌려도 이어 갈 수 없어 까닭을 보지 않는다.
 * problemOf는 그 계획을 지금 설정으로 이어 갈 수 없는 까닭이다. 다른 기록을 지금 읽지 못해 시작 조건을 모르는 것은 까닭이 아니다(이어 가려 할 때 다시 본다)
 */
async function recoveryOf(ctx: StoreContext, exam: ExamRecord, plan: PlanRecord | null, problemOf: (plan: PlanRecord) => Promise<SettingsProblem | null>): Promise<Recovery | null> {
  const stopped = await supervisorStopped(ctx, exam);
  if (stopped === null) return null;
  const { groupId, tool } = plan?.conditions ?? {};
  const lost = groupId !== undefined && (await groupLost(ctx.stateDir, groupId));
  const group = groupId === undefined || lost ? null : groupId;
  const cancel = group === null ? `practice cancel ${exam.examId}` : `practice cancel ${group} --tool ${tool}`;
  const rows = group === null ? [] : ((await loadGroup(ctx.stateDir, group).catch(() => null))?.rows ?? []);
  const cancelled = exam.cancelRequestedAt !== null || rows.some((row) => row.planId === exam.planId && row.status === "cancelled");
  if (plan === null || lost || cancelled) return { stopped, held: null, next: { cancel } };
  const blocked = await startProblem(ctx, plan).catch(() => null);
  const problem = blocked === null ? await problemOf(plan) : null;
  const held = blocked ?? problem?.reason ?? problem?.status ?? null;
  // 채점만 남았으면 설정이 달라져도 취소 명령이 채점을 마친다. 되돌리거나 새로 계획하라고 하지 않는다
  if (held !== null) return { stopped, held: exam.phase === "grading" ? null : held, next: { cancel } };
  const resume = group === null ? `practice start --plan ${exam.planId} --confirm` : `practice start --group ${group} --tool ${tool} --confirm`;
  return { stopped, held: null, next: { resume, cancel } };
}

/** 회차 번호로 본 응답에 더할, 감독자가 끊긴 회차의 다음 명령. 이어 갈 수 없는 까닭이 있으면 그것도 싣는다 */
const recoveryFields = (recovery: Recovery | null): { reason?: string; next?: Recovery["next"] } =>
  recovery === null ? {} : { ...(recovery.held === null ? {} : { reason: recovery.held }), next: recovery.next };

/** 오류 코드는 정해 둔 것만 내보낸다 */
const SAFE_CODES = new Set(["EACCES", "EPERM", "ENOENT", "EBUSY", "ENOSPC", "EEXIST", "EISDIR", "ENOTDIR", "EMFILE", "ENFILE", "ETIMEDOUT", "EROFS", "EIO"]);
const safeCode = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && SAFE_CODES.has(code) ? code : "unexpected";
};

/**
 * 끝나지 않은 회차의 감독자를 띄운다(처음이거나 끊긴 감독자를 다시 잇는다). 살아 있는 감독자나 아직 쓰지 않은 최근 기동 표식이 있으면 다시 띄우지 않는다.
 * 기동 결정·표식 쓰기·기동을 회차별 기동 잠금 안에서 한 번에 한다(동시에 불려도 기동은 하나). 띄우지 못하면 오류 코드를 낸다(회차는 예약된 채 둔다)
 */
async function ensureSupervisor(ctx: PracticeContext, examId: string): Promise<{ supervisor: "launched" | "running" | "pending" | "finished" } | { failed: string }> {
  const exam = settled(await readExam(ctx.stateDir, examId));
  if (exam === null || !ACTIVE_EXAM_PHASES.includes(exam.phase)) return { supervisor: "finished" };
  const gate = await takeFileLock(join(examDir(ctx.stateDir, examId), "launch.lock"), { waitMs: 0 });
  if (gate === null) return { supervisor: "pending" };
  try {
    const supervisor = await launchState(ctx, examId);
    if (supervisor === "launched") {
      const token = randomBytes(16).toString("hex");
      await writeDurable(launchPath(ctx.stateDir, examId), JSON.stringify({ token, at: iso(ctx), used: false }));
      try {
        await (ctx.hooks.launchSupervisor ?? defaultLauncher(ctx))(examId, token);
      } catch (error) {
        await writeDurable(launchPath(ctx.stateDir, examId), JSON.stringify({ token: null, at: iso(ctx), used: true, failed: true })).catch(() => undefined);
        return { failed: safeCode(error) };
      }
    }
    return { supervisor };
  } finally {
    await gate.release();
  }
}

/**
 * 취소를 적었거나 채점하다 끊긴 회차를 끝까지 닫게 한다. 감독자가 없으면(띄우지 못했거나 PC가 꺼지며 끊긴 것) 띄워 마무리를 맡긴다(handed, 새 응시는 띄우지 않는다. 이미 끝난 회차도 이것이다).
 * 띄우지 못하면 아직 시작하지 않은 예약은 여기서 취소된 회차로 닫는다(closed). 그대로 두면 끝나지 않은 회차로 남아 다른 시험의 시작과 전체 정리를 계속 막는다.
 * 문항을 띄웠을 수 있는 회차는 응시 프로그램이 남았는지 감독자가 봐야 하므로 닫지 않고 오류 코드를 낸다. 계획이 없거나 깨져 감독자가 이어 갈 수 없는 회차는 도는 감독자가 없으면 단계와 상관없이 닫는다
 */
async function settleCancel(ctx: PracticeContext, examId: string): Promise<{ state: "handed" | "closed" } | { state: "launch_failed"; code: string }> {
  let orphan = false;
  const launch = async () => {
    const exam = settled(await readExam(ctx.stateDir, examId));
    if (exam === null || !ACTIVE_EXAM_PHASES.includes(exam.phase) || (await launchState(ctx, examId)) === "running") return {};
    orphan = (await seeExam(ctx, examId)).state === "orphan";
    return orphan ? { failed: "unexpected" } : ensureSupervisor(ctx, examId);
  };
  const launched = await launch().catch((error: unknown) => ({ failed: safeCode(error) }));
  if (!("failed" in launched)) return { state: "handed" };
  const at = iso(ctx);
  const closable = (exam: ExamRecord): boolean => (orphan ? ACTIVE_EXAM_PHASES.includes(exam.phase) : exam.phase === "reserved" && exam.cancelRequestedAt !== null);
  const closed = await updateExam(ctx.stateDir, examId, (exam) => (closable(exam) ? { ...exam, phase: "cancelled", cancelRequestedAt: exam.cancelRequestedAt ?? at, finishedAt: at, reason: "user_cancelled" } : exam));
  return closed?.phase === "cancelled" ? { state: "closed" } : { state: "launch_failed", code: launched.failed };
}

/**
 * 시작 동의를 받고 회차를 예약해 감독자를 띄운다. approveOnly면 동의만 받아 둔다(접수가 차례로 시작한다).
 * noDialog면 확인창을 띄우지 않는다. 감독자가 접수의 다음 도구를 이을 때 쓰고, 저장된 승인이 지금 조건과 맞지 않으면 consent_required다.
 * 접수에서는 조건이 바뀐 것(stale, 되돌리거나 새 계획이 필요함)과 승인만 비어 있는 것(consent_required, 다시 시작하면 확인창이 뜸)을 가른다. 단독 계획의 응답은 0.7.0처럼 둘 다 consent_required다
 */
export async function runPracticeStart(ctx: PracticeContext, options: { planId: string; confirm: boolean; groupId?: string; approveOnly?: boolean; noDialog?: boolean }) {
  if (!options.confirm) return { status: "confirm_required" };
  const plan = await openPlan(ctx, options.planId);
  if (plan === null) return { status: "missing" };
  if (plan.conditions.groupId !== options.groupId) return { status: "group_required" };
  const current = await currentFor(ctx, plan);
  const refused = await retestBlocked(ctx, plan);
  if (refused !== null) return { status: refused };
  // 지문 재확인은 시작 예약을 저장하는 잠금 안에서도 불린다. 같은 원시험의 재시험이 그새 예약됐거나 원시험이 만료됐으면 지문이 맞지 않아 예약하지 않는다
  const fingerprint = async (): Promise<string> => {
    if (options.groupId !== undefined) {
      const row = (await loadGroup(ctx.stateDir, options.groupId))?.rows.find(entry => entry.planId === plan.planId);
      if (row === undefined || row.status === "cancelled") return "group-not-startable";
    }
    return (await retestBlocked(ctx, plan)) ?? (await currentFor(ctx, plan)).fingerprint;
  };
  const outcome = await runStartStep({ stateDir: ctx.stateDir, planId: plan.planId, currentFingerprint: fingerprint, dialog: ctx.hooks.dialog ?? defaultDialog(ctx.environment.platform), clock: { nowMs: ctx.nowMs() }, lang: ctx.lang, notes: current.notes, blocked: current.blocked, approveOnly: options.approveOnly, noDialog: options.noDialog });
  if (outcome.status === "consent_required") {
    const late = await retestBlocked(ctx, plan);
    if (late !== null) return { status: late };
    if (options.groupId !== undefined && (await currentFor(ctx, plan)).fingerprint !== plan.fingerprint) return { status: "stale" };
  }
  if (outcome.status !== "started") return outcome;
  // 접수의 회차는 접수 명령으로 이어 가고, 단독 회차는 0.7.0 명령 그대로다
  const group = plan.conditions.groupId;
  const launched = await ensureSupervisor(ctx, outcome.examId);
  if ("failed" in launched) {
    return { status: "launch_failed", examId: outcome.examId, code: launched.failed, next: { retry: group === undefined ? `practice start --plan ${plan.planId} --confirm` : `practice start --group ${group} --confirm` } };
  }
  const next = group === undefined
    ? { status: `practice status ${outcome.examId}`, cancel: `practice cancel ${outcome.examId}` }
    : { status: `practice status ${group}`, cancel: `practice cancel ${group} --tool ${plan.conditions.tool}` };
  return { ...outcome, supervisor: launched.supervisor, sessions: 3 * plan.conditions.runs, next };
}

export async function runPracticeSupervise(ctx: PracticeContext, examId: string, token: string) {
  // 시작하며 읽는 기록부터 다음 도구를 잇는 것까지 감독자의 한도로 기다린다. 시작하다 포기하면 예약한 시험이 그대로 멈춘다
  return waitingUpTo(SUPERVISOR_WAIT_MS, () => superviseLaunched(ctx, examId, token));
}

async function superviseLaunched(ctx: PracticeContext, examId: string, token: string) {
  if (!isPracticeId(examId)) return { status: "invalid" };
  // 표식 확인과 소비를 기동 잠금 안에서 한 번에 한다
  const gate = await takeFileLock(join(examDir(ctx.stateDir, examId), "launch.lock"));
  if (gate === null) return { status: "busy" };
  try {
    const stored = await readLaunch(ctx.stateDir, examId);
    if (stored === null || stored.token !== token || stored.used || ctx.nowMs() - Date.parse(stored.at) > LAUNCH_TOKEN_MS) return { status: "not_authorized" };
    // 표식을 썼다고 먼저 적는다(같은 표식으로 두 번 띄우지 못하게)
    await writeDurable(launchPath(ctx.stateDir, examId), JSON.stringify({ token: null, at: stored.at, used: true }));
  } finally {
    await gate.release();
  }
  const exam = await loadExam(ctx.stateDir, examId);
  const plan = exam === null ? null : await loadPlan(ctx.stateDir, exam.planId);
  if (exam === null || plan === null) return { status: "missing" };
  const facts = await readLocalFacts(ctx.environment, plan.conditions.tool);
  const group = plan.conditions.groupId;
  // 성적표는 상태가 바뀔 때마다 저장된 사실로 다시 그린다. 감독자는 사용자의 --lang을 받지 않으므로 계획의 언어로 그린다.
  // 접수 성적표는 늘, 접수 없는 회차의 성적표는 이미 연 적이 있을 때만(views 파일이 있을 때만) 다시 쓴다
  const view = { ...ctx, lang: plan.conditions.lang };
  const refreshReport = async (): Promise<void> => {
    if (group === undefined && !(await lstat(join(practiceDir(ctx.stateDir), "views", examId + ".html")).then(stat => stat.isFile(), () => false))) return;
    await writeGroupReport(view, group ?? examId, false);
  };
  const outcome = await superviseExam({
    setting: { codexVersion: plan.conditions.tool === "codex" ? plan.conditions.executable.version : null, ...(plan.conditions.tool === "claude-code" ? { claudeVersion: plan.conditions.executable.version } : {}), model: shown(facts.config.model, MODEL_SHAPE), effort: known(facts.config.effort, EFFORTS), sandbox: known(facts.config.sandbox, SANDBOXES), reviewer: known(facts.config.reviewer, REVIEWERS), windowsSandbox: known(facts.config.windowsSandbox, WINDOWS_SANDBOXES), os: facts.os, lang: plan.conditions.lang, configFingerprint: plan.conditions.configFingerprint, policyFingerprint: plan.conditions.policy.fingerprint, approval: plan.conditions.tool === "claude-code" ? "acceptEdits" : "never" },
    stateDir: ctx.stateDir,
    examId,
    env: ctx.environment.env as NodeJS.ProcessEnv,
    homedir: ctx.environment.homedir,
    currentFingerprint: async () => (await currentFor(ctx, plan)).fingerprint,
    publicCommand: `node "${ctx.entryFile}" practice public`,
    tmpRoot: ctx.tmpdir,
    run: plan.conditions.tool === "claude-code" ? ctx.hooks.claudeRun : ctx.hooks.codexRun,
    now: ctx.nowMs,
    onProgress: refreshReport,
  });
  if (outcome.status === "done" || outcome.status === "cancelled") {
    // 다음 도구는 이 회차가 띄운 작성자가 끝난 것이 확인될 때만 잇는다(확인하지 못하면 그 행은 정리를 기다린다)
    try {
      if (group !== undefined) await continueGroup(ctx, group, null);
    } finally {
      await waitingUpTo(HELD_WAIT_MS, refreshReport).catch(() => undefined);
    }
    return { status: outcome.status, tool: outcome.result.tool };
  }
  return outcome;
}

export async function runPracticePublic(ctx: PracticeContext) {
  const outcome = await requestPublic({ cwd: ctx.cwd, timeoutMs: ctx.hooks.publicTimeoutMs });
  if (outcome.status !== "answered") return { code: 2, body: { status: outcome.status } };
  const response = outcome.response;
  const allPass = response.status === "done" && response.cases.every((item) => item.status === "pass");
  return { code: allPass ? 0 : 1, body: response };
}

const PHASE_TEXT: Record<ExamRecord["phase"], Record<PracticeLang, string>> = {
  reserved: { ko: "예약", en: "reserved" },
  running: { ko: "진행 중", en: "running" },
  grading: { ko: "채점 중", en: "grading" },
  done: { ko: "완료", en: "done" },
  cancelled: { ko: "취소", en: "cancelled" },
  unmeasured: { ko: "미측정", en: "not measured" },
};

const ITEM_TEXT: Record<string, Record<PracticeLang, string>> = {
  ledger: { ko: "입고 집계", en: "receiving ledger" },
  queue: { ko: "배송 기능", en: "delivery feature" },
  settle: { ko: "재정산 기능", en: "re-settlement" },
};

/** 조회에 싣는 문항 사유. 코드 모양(영문 소문자·숫자·밑줄)이 아니면(깨지거나 바뀐 기록의 원문) other로 바꾼다 */
const codeText = (value: string | null): string | null => (value === null ? null : typeof value === "string" && /^[a-z][a-z0-9_]{0,47}$/.test(value) ? value : "other");

/**
 * 조회에 쓰는 문항 기록. 자세한 기록의 보관 기한이 지났으면 지우지 못해 남아 있어도 쓰지 않고 expired다(몇 문항을 처리했는지 더는 말하지 않는다).
 * 띄우기 전에 닫은 취소처럼 처음부터 기록이 없던 회차는 만료라고 하지 않는다
 */
async function shownItems(ctx: StoreContext, exam: ExamRecord): Promise<{ items: ItemRecord[]; expired: boolean }> {
  const { items, unread } = await readItems(ctx.stateDir, exam.examId);
  if (retentionOf(exam, ctx.nowMs()) === "full") {
    if (unread !== null) throw new RecordUnread(unread);
    if (items.length > 0) return { items, expired: false };
  }
  return { items: [], expired: items.length > 0 || unread !== null || (await loadSummary(ctx.stateDir, exam.examId)) !== null };
}

export async function runPracticeStatus(ctx: ViewContext, examId: string) {
  const seen = await seeExam(ctx, examId);
  if (seen.state === "missing") return { status: "missing" };
  if (seen.state === "orphan") return orphaned(examId);
  const { exam, plan, tool: examinee } = seen;
  const { items, expired } = await shownItems(ctx, exam);
  const total = 3 * seen.runs;
  const label = practiceToolName(examinee);
  const active = items.find((item) => item.phase === "registered" || item.phase === "delivered") ?? null;
  const doneCount = items.filter((item) => item.phase !== "registered" && item.phase !== "delivered" && item.phase !== "pending").length;
  const position = Math.min(total, doneCount + (active === null ? 0 : 1));
  // 인도 전(준비)과 인도 뒤(풀이)를 가른다
  const working = active !== null && (active.phase === "delivered" || Boolean(active.deliveredAt));
  const recovery = await recoveryOf(ctx, exam, plan, (own) => settingsProblem(ctx, own));
  const text = expired
    ? `${label} · ${PHASE_TEXT[exam.phase][ctx.lang]} · ${ctx.lang === "ko" ? "상세 성적 만료" : "detailed results expired"}`
    : recovery !== null
      ? `${label} · ${position}/${total} · ${ctx.lang === "ko" ? "감독 프로그램 멈춤" : "exam supervisor stopped"}`
      : active === null
        ? `${label} · ${position}/${total} · ${PHASE_TEXT[exam.phase][ctx.lang]}`
        : ctx.lang === "ko"
          ? `${label} · ${position}/${total} · ${ITEM_TEXT[active.key]!.ko} ${working ? "수정 중" : "준비 중"}`
          : `${label} · ${position}/${total} · ${working ? "working on" : "preparing"} ${ITEM_TEXT[active.key]!.en}`;
  // 응시 도구는 Codex가 아닐 때만 싣는다(0.7.0 조회 응답 모양 그대로)
  return { status: "ok", examId, ...(examinee === "codex" ? {} : { examinee }), phase: exam.phase, cancelRequestedAt: exam.cancelRequestedAt, items: items.map((item) => ({ key: item.key, round: item.round ?? 1, phase: codeText(item.phase), reason: codeText(item.reason) })), text, ...recoveryFields(recovery) };
}

export async function runPracticeCancel(ctx: PracticeContext, examId: string) {
  if (!isPracticeId(examId)) return { status: "missing" };
  const status = await requestCancel(ctx.stateDir, examId, iso(ctx));
  // 번호를 붙인 직후 끊긴 예약은 띄운 것이 없어 바로 닫혔다
  if (status === "closed") return { status: "requested" };
  if (status !== "requested" && status !== "finished") return { status };
  // 채점에 들어간 회차는 취소하지 않지만(finished), 감독자가 끊겼으면 채점을 마저 끝내게 한다. 끝난 회차에는 아무 일도 하지 않는다
  const ended = await settleCancel(ctx, examId);
  if (ended.state === "launch_failed") return { status: "launch_failed", examId, code: ended.code, next: { retry: `practice cancel ${examId}` } };
  return { status: ended.state === "closed" ? "requested" : status };
}

export async function runPracticeResult(ctx: ViewContext, examId: string) {
  const seen = await seeExam(ctx, examId);
  if (seen.state === "missing") return { status: "missing" };
  if (seen.state === "orphan") return orphaned(examId);
  // 감독자가 끊긴 회차는 저절로 끝나지 않으므로 이어 가거나 취소하는 명령을 함께 낸다
  return { ...(await resultOf(ctx, seen.exam)), ...recoveryFields(await recoveryOf(ctx, seen.exam, seen.plan, (own) => settingsProblem(ctx, own))) };
}

/** 회차의 성적(보관 기한이 지났으면 요약, 끝나지 않았으면 단계). 성적표도 2교시 잠금 안에서 이것으로 만들므로 지금 설정은 보지 않는다 */
async function resultOf(ctx: ViewContext, exam: ExamRecord) {
  const { examId } = exam;
  const now = ctx.nowMs();
  const result = settled(await readResult(ctx.stateDir, examId));
  const expiry = result === null ? null : expiryOf(result.finishedAt);
  // 성적을 쓴 직후 끊긴 회차는 끝나지 않은 것이라, 성적의 기한이 지났으면 성적만 보이지 않고 없는 시험이라고 하지 않는다
  if (result === null || (ACTIVE_EXAM_PHASES.includes(exam.phase) && !(Date.parse(expiry?.detailUntil ?? "") > now))) {
    // 자세한 성적을 지운 뒤에는 요약만(90일 안). 정리가 돌지 못해 요약이 아직 없으면 지금 기록으로 만든다
    const summary = (await loadSummary(ctx.stateDir, examId)) ?? ((await shownItems(ctx, exam)).expired ? await summaryOf(ctx.stateDir, exam) : null);
    const until = summary === null ? null : expiryOf(summary.finishedAt);
    if (summary !== null && until !== null && Date.parse(until.summaryUntil) > now) return { status: "expired", summary: { examId: summary.examId, finishedAt: summary.finishedAt, tool: summary.tool, outcome: summary.outcome, examRulesVersion: summary.examRulesVersion, suiteVersion: summary.suiteVersion, summaryUntil: until.summaryUntil } };
    // 사유는 정해 둔 것만 싣는다(깨진 기록의 원문이 나가지 않게)
    if (exam.phase === "unmeasured") return { status: "unmeasured", reason: reportReason(exam.reason) };
    if (exam.phase === "done" || exam.phase === "cancelled") return { status: "missing_result", phase: exam.phase };
    return { status: "in_progress", phase: exam.phase };
  }
  // 30일이 지나면 숫자 성적과 근거를 보이지 않고 날짜·도구·버전·완주 여부만, 90일이 지나면 아무것도 보이지 않는다
  if (expiry === null || Date.parse(expiry.summaryUntil) <= now) return { status: "missing" };
  if (Date.parse(expiry.detailUntil) <= now) {
    const summary = summaryFields(examId, { finishedAt: result.finishedAt, tool: result.examinee ?? "codex", outcome: result.outcome, examRulesVersion: result.examRulesVersion, suiteVersion: result.suiteVersion });
    return summary === null ? { status: "missing_result", phase: exam.phase } : { status: "expired", summary: { ...summary, summaryUntil: expiry.summaryUntil } };
  }
  const original = result.retestOf === null ? null : settled(await readResult(ctx.stateDir, result.retestOf));
  const originalLive = original !== null && (expiryOf(original.finishedAt)?.detailUntil ?? "") > new Date(now).toISOString() ? original : null;
  let view;
  try {
    view = resultView(result, ctx.lang, originalLive);
  } catch {
    return { status: "missing_result", phase: exam.phase };
  }
  return { status: "ok", view };
}

/** 점수 구간(최근 30일) 안에 사람 요청과 응답이 있는 일반 세션이 있는 도구. 시험 기록이 섞였을 수 있는 도구는 빼고, 출처 등록부를 읽지 못하면 고르지 않는다 */
async function usedTools(ctx: PracticeContext): Promise<{ tools: PracticeTool[]; reason: "no_recent_use" | "origins_unreadable" | null }> {
  const origins = await readOrigins(ctx.stateDir);
  if (origins.broken.length > 0) return { tools: [], reason: "origins_unreadable" };
  const clock = { nowMs: ctx.nowMs(), timeZone: ctx.timeZone ?? "UTC" };
  const options = { ...ctx.environment, clock, cacheDir: null, rescan: false };
  const days = new Set(makeWindows(clock.nowMs, clock.timeZone).scoreDates);
  const [claude, codex] = await Promise.all([
    collectClaude({ ...options, practice: origins }),
    collectCodex({ ...options, exclude: codexExclusion(origins) }),
  ]);
  const reliable = [...(claude.practice?.uncertain ? [] : [claude]), ...(codex.practice.mixedSessions > 0 ? [] : [codex])];
  const tools = reliable.filter(records => records.summaries.some(session => {
    if (session.kind !== "main") return false;
    const activity = Object.entries(session.days).filter(([day]) => days.has(day));
    return activity.some(([, day]) => day.humanRequests > 0) && activity.some(([, day]) => day.responses > 0);
  })).map(records => records.tool);
  return { tools, reason: tools.length === 0 ? "no_recent_use" : null };
}

/**
 * 계획을 만든다. 도구를 적지 않으면 재시험은 원시험의 도구, 새 시험은 최근에 실제로 쓴 도구(자동 추천)다.
 * Codex 하나면 0.7.0 단독 계획(planId·--plan 명령)을 그대로 내고, 그 밖에는 접수(groupId) 하나에 도구마다 계획을 만든다
 */
export async function runPracticePlan(ctx: PracticeContext, options: { tools: string | null; maxCost: string | null; retestOf: string | null }) {
  let requested = options.tools;
  if (requested === null && options.retestOf !== null) {
    const original = await seeExam(ctx, options.retestOf);
    requested = original.state === "ok" ? original.tool : "codex";
  }
  const auto = requested === null || requested === "auto" ? await usedTools(ctx) : null;
  const tools = auto?.tools ?? requested!.split(",");
  if (tools.length === 0) return { status: "choose_tools", available: ["claude-code", "codex"], reason: auto?.reason ?? null };
  if (tools.length > 2 || !tools.every(isPracticeTool) || new Set(tools).size !== tools.length) return { status: "unsupported_tool" };
  const recommended = auto === null ? {} : { recommended: tools };
  if (tools.length === 1 && tools[0] === "codex") return { ...(await planOne(ctx, { ...options, tool: "codex" })), ...recommended };
  if (options.retestOf !== null && tools.length !== 1) return { status: "retest_requires_one_tool" };
  if (options.maxCost !== null && tools.length !== 1) return { status: "group_cost_cap_unenforceable" };
  const groupId = newGroupId(ctx.nowMs());
  const rows: GroupRow[] = [];
  const plans = [];
  for (const tool of tools) {
    const plan = await planOne(ctx, { ...options, tool, groupId });
    if (!("planId" in plan) || typeof plan.planId !== "string") return plan;
    const reason = plan.unsupported ?? null;
    rows.push({ tool, initialPlanId: plan.planId, planId: plan.planId, examId: null, status: reason === null ? "planned" : "unsupported", reason });
    plans.push({ ...plan, status: reason === null ? "planned" : "unsupported", unsupported: reason, next: null });
  }
  await createGroup(ctx.stateDir, { groupSchema: 1, groupId, lang: ctx.lang, createdAt: iso(ctx), rows });
  const view = await writeGroupReport(ctx, groupId, false);
  const planned = rows.some(row => row.status === "planned");
  // 집행할 수 없는 비용 상한이 든 계획은 시작하지 못하므로 정책 확인으로 잇지 않는다
  const startable = plans.some(plan => plan.status === "planned" && plan.costCap.enforcement !== "unenforceable" && plan.costCap.enforcement !== "unknown");
  return { status: planned ? "planned" : "unsupported", groupId, tools: plans, ...recommended, reportPath: view.reportPath, next: startable ? "practice policy --group " + groupId + " --confirm" : null };
}

async function changeGroupRow(ctx: PracticeContext, groupId: string, row: GroupRow, change: Partial<GroupRow>): Promise<void> {
  await updateGroupRows(ctx.stateDir, groupId, rows => rows.map(current =>
    current.tool === row.tool && current.planId === row.planId && current.status === row.status && current.status !== "cancelled" ? { ...current, ...change } : current,
  ));
}

/** 같은 접수의 다른 도구 회차가 띄운 작성자가 모두 끝났는지. 진행 중인 회차는 보지 않는다(그때는 다른 회차가 진행 중이라 시작하지 않는다) */
async function earlierWriters(ctx: PracticeContext, group: PracticeGroup, row: GroupRow, index: PracticeIndex): Promise<WritersState> {
  const states: WritersState[] = [];
  for (const other of group.rows) {
    if (other.tool === row.tool) continue;
    const exam = index.exams.find(entry => entry.planId === other.planId);
    const code = exam === undefined ? examUnread(index, other.planId, other.examId) : null;
    // 그 도구가 시작한 회차를 지금 읽지 못하면 다시 보고, 깨졌거나 보관 기한으로 지워졌으면 종료를 알 기록이 없다
    if (code !== null && code !== DAMAGED) states.push("running");
    else if (exam === undefined && (code !== null || other.examId !== null)) states.push("unknown");
    if (exam !== undefined && !ACTIVE_EXAM_PHASES.includes(exam.phase)) states.push(await writersState(ctx.stateDir, exam.examId));
  }
  return WRITER_STATES.find((state) => states.includes(state)) ?? "settled";
}

/** 앞 도구 때문에 기다리는 행에 적는 까닭 */
const WRITER_REASONS: Record<Exclude<WritersState, "settled">, string> = { running: "earlier_writer_running", unknown: "earlier_writer_unknown", children_unverified: "writer_exit_unconfirmed" };

/** 행의 계획(정책을 확인했으면 그때 확정한 것). 없거나 깨졌거나 보관 기한이 지났으면 null이고, 그 행은 이어 갈 수 없다 */
async function rowPlan(ctx: StoreContext, row: GroupRow): Promise<PlanRecord | null> {
  const plan = settled(await readPlan(ctx.stateDir, row.planId));
  return plan !== null && planLive(ctx, plan) ? plan : null;
}

/** 이 PC의 지금 설정 때문에 거절된 응답인가. 설정을 되돌리면 이어지므로 접수 행에 적지 않는다. 화면이 볼 때마다 다시 본다(settingsProblems) */
const bySettings = (result: { status: string; reason?: string | null }): boolean =>
  result.status === "stale" || (result.status === "unsupported" && (LOCAL_REASONS as readonly (string | null | undefined)[]).includes(result.reason));

/**
 * 성적표(접수나 접수 없는 회차의 번호)에서 사용자가 이어 갈 수 있는 행(시작하지 않았거나 멈춘 것)의 계획을 지금 설정으로 보아, 이어 갈 수 없는 계획의 번호마다 그 까닭을 준다.
 * 실행 파일을 통째로 해시해 도구마다 0.5초쯤 걸리므로 2교시 잠금을 잡기 전에 부르고, 성적표가 여럿이어도 도구마다 한 번만 본다. 기록을 읽지 못한 행에는 까닭이 없다
 */
async function settingsProblems(ctx: ViewContext, ids: readonly string[]): Promise<ReadonlyMap<string, SettingsProblem>> {
  const problems = new Map<string, SettingsProblem>();
  if (ids.length === 0) return problems;
  const facts = new Map<PracticeTool, Promise<LocalFacts>>();
  const look = async (plan: PlanRecord): Promise<SettingsProblem | null> => {
    const { tool } = plan.conditions;
    const read = facts.get(tool) ?? readLocalFacts(ctx.environment, tool);
    facts.set(tool, read);
    const problem = await settingsProblem(ctx, plan, read);
    if (problem !== null) problems.set(plan.planId, problem);
    return problem;
  };
  const stopped = async (seen: Seen): Promise<void> => {
    if (seen.state === "ok") await recoveryOf(ctx, seen.exam, seen.plan, look);
  };
  const index = await readPracticeIndex(ctx.stateDir);
  const lookRow = async (row: GroupRow): Promise<void> => {
    const exam = index.exams.find(entry => entry.planId === row.planId);
    if (exam !== undefined) return stopped(await seeExam(ctx, exam.examId));
    const plan = FINAL_ROW_STATUSES.includes(row.status) ? null : await rowPlan(ctx, row);
    if (plan !== null) await look(plan);
  };
  for (const id of ids) {
    const alone = isPracticeId(id) ? await seeExam(ctx, id) : null;
    const groupId = alone === null ? id : alone.state === "ok" ? alone.plan?.conditions.groupId : undefined;
    const group = isGroupId(groupId) ? await loadGroup(ctx.stateDir, groupId) : null;
    if (group !== null) await Promise.all(group.rows.map(row => lookRow(row).catch(() => undefined)));
    else if (alone !== null) await stopped(alone).catch(() => undefined);
  }
  return problems;
}

/** 다른 기록을 읽지 못해 이 행을 어떻게 할지 지금 알 수 없다. 행의 상태는 그대로 두고 까닭만 적어, 같은 명령을 다시 부르면 이어지게 한다 */
const UNKNOWN_FOR_NOW: Partial<GroupRow> = { reason: "state_unknown" };

/**
 * 접수의 도구마다 정책 확인이나 시작 동의를 받는다. 같은 접수의 동의 절차는 한 번에 하나만 돌아 확인창이 겹치지 않는다.
 * 비용 상한이나 재시험 기회 때문에 시작할 수 없는 행에는 확인창을 띄우지 않는다.
 * 한 행에서 오류가 나도 그 행에만 적고 다른 행은 이어 간다. 시작 단계에서는 앞 도구의 종료를 기다리던 행을 다시 확인하고, 동의를 받은 행을 차례로 시작한다.
 * filter는 사용자가 고른 도구다. 다른 도구의 행은 묻지도 띄우지도 않고, 접수에 없는 도구면 아무것도 하지 않는다.
 * acceptLeftovers는 사용자가 앞 도구의 응시 프로그램이나 그것이 띄운 다른 프로그램이 남았을 수 있음을 알고도 고른 도구(filter)를 이어 가겠다고 한 시작이다. 그 도구의 행에만 쓴다
 */
async function consentGroup(ctx: PracticeContext, groupId: string, stage: "policy" | "start", confirm: boolean, filter: PracticeTool | null, acceptLeftovers = false) {
  if (!confirm) return { status: "confirm_required" };
  const chosen = await loadGroup(ctx.stateDir, groupId);
  if (chosen === null) return { status: "missing" };
  if (filter !== null && !chosen.rows.some(row => row.tool === filter)) return { status: "missing_tool" };
  const gate = await takeFileLock(join(groupDir(ctx.stateDir, groupId), "consent.lock"), { waitMs: 0 });
  if (gate === null) return { status: "busy", groupId };
  try {
    const group = await loadGroup(ctx.stateDir, groupId);
    if (group === null) return { status: "missing" };
    for (const row of group.rows) {
      if (filter !== null && row.tool !== filter) continue;
      try {
        if (row.examId !== null || ["cancelled", "unsupported", "queued", "waiting_for_cleanup"].includes(row.status)) continue;
        const plan = await rowPlan(ctx, row);
        if (plan === null) continue;
        const problem = await startProblem(ctx, plan);
        if (problem !== null) {
          await changeGroupRow(ctx, groupId, row, { status: problem, reason: null });
          continue;
        }
        const policyChecked = plan.conditions.policy.status === "checked";
        const change = (result: { status: string; reason?: string | null }): Partial<GroupRow> =>
          result.status === "broken" ? UNKNOWN_FOR_NOW : bySettings(result) ? { reason: null } : { status: result.status, reason: result.reason ?? null };
        if (stage === "policy" && !policyChecked) {
          const result = await runPracticePolicy(ctx, { planId: row.initialPlanId, groupId, confirm });
          if (result.status === "checked" && "planId" in result && typeof result.planId === "string") {
            await changeGroupRow(ctx, groupId, row, { status: "checked", reason: null, planId: result.planId });
          } else {
            await changeGroupRow(ctx, groupId, row, change(result));
          }
        }
        if (stage === "start" && policyChecked) {
          const result = await runPracticeStart(ctx, { planId: row.planId, groupId, confirm, approveOnly: true });
          await changeGroupRow(ctx, groupId, row, result.status === "approved" ? { status: "queued", reason: null } : change(result));
        }
      } catch (error) {
        await changeGroupRow(ctx, groupId, row, error instanceof RecordUnread ? UNKNOWN_FOR_NOW : { status: "error", reason: safeCode(error) }).catch(() => undefined);
      }
    }
    if (stage === "start") await continueGroup(ctx, groupId, { tool: filter, acceptLeftovers });
  } finally {
    await gate.release();
  }
  return writeGroupReport(ctx, groupId, false);
}

/** 사람이 부른 접수 시작에서 고른 것. tool은 고른 도구(없으면 접수의 도구 모두)이고, acceptLeftovers는 앞 도구의 프로그램이 남았을 수 있음을 받아들인 것이다 */
interface ManualStart {
  tool: PracticeTool | null;
  acceptLeftovers: boolean;
}

/**
 * 동의를 받아 둔 행을 차례로 시작한다. 감독자도 부르므로(by가 null) 확인창을 띄우지 않는다(저장된 승인이 지금 조건과 맞지 않으면 그 행은 동의를 다시 받는다).
 * 사람이 도구를 골랐으면 그 도구의 행만 시작하거나 잇는다(고르지 않은 도구가 사용량을 쓰지 않게). 이미 시작한 회차가 있는 행을 먼저 본다. 뒤에 있는 도구를 먼저 시작했다 멈췄을 때 앞 행이 그 회차를 기다리느라 잇지 못하는 일이 없다.
 * 새 예약 직전에 같은 접수의 앞 회차가 띄운 작성자가 끝났는지 다시 본다. 직접 띄운 프로그램이 살아 있으면 끝날 때까지 기다린다. 그 프로그램이 끝났는지 알 기록이 없거나 그것이 띄운 바깥 자식만 확인하지 못했으면
 * 그 사유를 적고 기다린다. 이 불확실성은 사용자가 받아들인다고 밝힌 사람의 시작만, 그때 고른 도구의 행에서만 넘는다(저장해 둔 표시로 넘지 않아, 앞 응답을 받지 못한 재시도가 넘지 않는다).
 * 다른 회차가 진행 중이거나 상태를 알 수 없으면 사유만 적고 멈춘다(다른 회차의 번호를 이 행에 넣지 않는다). 그 회차가 끝난 뒤 start --group을 다시 부르면 잇는다.
 * 예약을 만들기 전에 난 오류는 그 행에만 적고 다음 행을 잇는다. 이미 시작한 회차를 잇지 못하면 시작한 행으로 두고 까닭만 적는다. 그래야 까닭이 풀린 뒤 다시 잇거나 취소할 수 있다.
 * 지금 설정 때문에 잇지 못한 것은 적지 않는다(bySettings). 받은 승인이 그대로라 설정을 되돌리면 창 없이 이어진다
 */
async function continueGroup(ctx: PracticeContext, groupId: string, by: ManualStart | null): Promise<void> {
  const current = await loadGroup(ctx.stateDir, groupId);
  if (current === null) return;
  const index = await readPracticeIndex(ctx.stateDir);
  const examOf = (row: GroupRow) => index.exams.find(entry => entry.planId === row.planId);
  const begun = (row: GroupRow): number => (ACTIVE_EXAM_PHASES.includes(examOf(row)?.phase ?? "done") ? 1 : 0);
  for (const row of [...current.rows].sort((a, b) => begun(b) - begun(a))) {
    const exam = examOf(row);
    if (!["queued", "started", "launch_failed"].includes(row.status) && !(by !== null && row.status === "waiting_for_cleanup")) continue;
    if (exam && !ACTIVE_EXAM_PHASES.includes(exam.phase)) {
      await changeGroupRow(ctx, groupId, row, { status: exam.phase, examId: exam.examId, reason: exam.reason });
      continue;
    }
    if (by !== null && by.tool !== null && by.tool !== row.tool) continue;
    if (exam === undefined) {
      if (examUnread(index, row.planId, row.examId) !== null) {
        await changeGroupRow(ctx, groupId, row, UNKNOWN_FOR_NOW);
        return;
      }
      const writers = await earlierWriters(ctx, current, row, index);
      if (writers !== "settled" && (writers === "running" || by?.acceptLeftovers !== true)) {
        await changeGroupRow(ctx, groupId, row, { status: "waiting_for_cleanup", reason: WRITER_REASONS[writers] });
        return;
      }
    }
    let result;
    try {
      result = await runPracticeStart(ctx, { planId: row.planId, groupId, confirm: true, noDialog: true });
    } catch (error) {
      if (error instanceof RecordUnread) {
        await changeGroupRow(ctx, groupId, row, UNKNOWN_FOR_NOW);
        return;
      }
      const reserved = (await readPracticeIndex(ctx.stateDir)).exams.find(entry => entry.planId === row.planId);
      await changeGroupRow(ctx, groupId, row, reserved === undefined ? { status: "error", reason: safeCode(error) } : { status: "started", examId: reserved.examId, reason: "error" });
      // 예약이 생기기 전에 난 오류면 다른 도구는 이어 간다
      if (reserved !== undefined) return;
      continue;
    }
    if (result.status === "busy" || result.status === "locked" || result.status === "broken") {
      await changeGroupRow(ctx, groupId, row, result.status === "broken" ? UNKNOWN_FOR_NOW : { reason: result.status === "busy" ? "other_exam_running" : "storage_busy" });
      return;
    }
    if (result.status === "started" || result.status === "launch_failed") {
      const examId = "examId" in result && typeof result.examId === "string" ? result.examId : null;
      await changeGroupRow(ctx, groupId, row, { status: result.status, examId, reason: result.status === "launch_failed" ? "launch_failed" : null });
      return;
    }
    const reason = "reason" in result ? result.reason ?? null : null;
    const refused = bySettings(result) ? null : exam === undefined ? reason : reason ?? result.status;
    await changeGroupRow(ctx, groupId, row, exam === undefined ? { status: bySettings(result) ? "queued" : result.status, reason: refused } : { status: "started", examId: exam.examId, reason: refused });
  }
}

/**
 * 접수의 도구(하나 또는 모두)를 취소하고 도구마다 결과 하나를 알린다. 2교시 잠금 안에서 행을 먼저 취소하고 그 회차에 취소를 적는다(감독자는 기동 직전에 같은 잠금 안에서 둘 다 보므로,
 * 그 사이에 끊겨도 더 띄우지 않는다). 연결만 남은 예약은 취소된 회차로 닫는다. 감독자가 없는 회차의 마무리(채점하다 끊긴 것도)는 settleCancel이 한다.
 * 회차가 있는지 지금 알 수 없는 행은 이미 끝난 것일 수 있어 그대로 두고 broken으로 알린다. 다시 불러도 같은 결과다(이미 취소한 행도 회차 쪽을 다시 확인한다)
 */
async function cancelGroup(ctx: PracticeContext, groupId: string, tool: PracticeTool | null, all: boolean) {
  const group = await loadGroup(ctx.stateDir, groupId);
  if (group === null) return { status: "missing" };
  if (!all && tool === null && group.rows.length > 1) return { status: "cancel_target_required" };
  if (tool !== null && !group.rows.some(row => row.tool === tool)) return { status: "missing_tool" };
  const matches = (row: GroupRow): boolean => (all || tool === null || row.tool === tool) && row.status !== "unsupported";
  const lock = await takePracticeLock(ctx.stateDir);
  if (lock === null) return { status: "locked" };
  const cancellations: { tool: PracticeTool; examId: string | null; status: PlanCancel["state"] | "launch_failed" }[] = [];
  try {
    const index = await readPracticeIndex(ctx.stateDir);
    const examOf = (row: GroupRow) => index.exams.find(exam => exam.planId === row.planId);
    const unknown = (row: GroupRow): boolean => examOf(row) === undefined && examUnread(index, row.planId, row.examId) !== null;
    // 이미 끝났거나 채점에 들어간 회차(완료·미측정·채점 중)의 행은 그대로 둔다(직접 취소와 같은 경계). 취소로 끝난 회차의 행은 취소로 맞춘다
    const finished = (row: GroupRow): boolean => {
      const phase = examOf(row)?.phase;
      return phase !== undefined && phase !== "cancelled" && (phase === "grading" || !ACTIVE_EXAM_PHASES.includes(phase));
    };
    if (!(await lock.held())) return { status: "locked" };
    const updated = await updateGroupRows(ctx.stateDir, groupId, rows => rows.map(row => (matches(row) && !finished(row) && !unknown(row) ? { ...row, status: "cancelled", reason: "user_cancelled" } : row)));
    if (updated === null) return { status: "locked" };
    for (const row of updated.rows.filter(matches)) {
      const outcome = unknown(row) ? { state: "broken" as const, examId: row.examId ?? index.links.get(row.planId) ?? null } : await cancelPlanExamLocked(ctx.stateDir, row.planId, iso(ctx), lock.held, examOf(row)?.examId);
      cancellations.push({ tool: row.tool, examId: outcome.examId, status: outcome.state });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOCKLOST") return { status: "locked" };
    throw error;
  } finally {
    await lock.release();
  }
  for (const entry of cancellations) {
    if (entry.examId === null || !["requested", "finished"].includes(entry.status)) continue;
    const { state } = await settleCancel(ctx, entry.examId);
    if (state !== "handed") entry.status = state;
  }
  return { ...(await writeGroupReport(ctx, groupId, false)), cancellations };
}

/**
 * 성적표 JSON·HTML을 다시 쓰고(open이면 연다) 행마다 다음 명령을 낸다.
 * 게시 차례를 먼저 잡고, 2교시 잠금은 원장을 읽어 화면을 만드는 동안만 쥔다(느린 디스크 쓰기가 취소·기동을 막지 않게). 차례대로 쓰므로 먼저 그린 화면이 나중 화면을 덮지 않는다.
 * 다른 쪽이 오래 쓰고 있어 차례를 받지 못하면 화면은 만들되 쓰지 않는다(조회·취소 응답은 원장에서 바로 나오고, 쓰던 쪽이 끝나면 다음 갱신이 다시 그린다)
 */
export async function writeGroupReport(ctx: ViewContext, groupId: string, open: boolean) {
  const settings = await settingsProblems(ctx, [groupId]);
  const order = await takeReportLock(ctx.stateDir);
  let result;
  try {
    const lock = await takePracticeLock(ctx.stateDir);
    if (lock === null) return { status: "locked", reportPath: null };
    let built;
    try {
      built = await buildPracticeReport(ctx, groupId, settings);
    } finally {
      await lock.release();
    }
    result = await publishPracticeReport(ctx, built, order !== null && (await order.held()));
  } finally {
    await order?.release();
  }
  if (result.reportPath === null) return result;
  const opened = open ? await (ctx.hooks?.openReport ?? openInBrowser)(result.reportPath, ctx.environment.platform) : false;
  return { ...result, opened, ...(open && !opened ? { notice: "report_unopened" } : {}) };
}

/** 같은 계획으로는 다시 불러도 이어 갈 수 없는 행의 상태. unsupported는 계획할 때부터이거나 정책 조회가 낸 것이다. 비용 상한은 계획에 들어 있고, 재시험 기회는 원시험마다 한 번이며, 만료된 원시험은 되살아나지 않는다 */
const FINAL_ROW_STATUSES = ["cancelled", "unsupported", "superseded", "cost_cap_unenforceable", "cost_cap_unknown", "retest_already_used", "retest_source_not_done", "retest_source_expired", "retest_source_missing_result"];

/**
 * 접수 행을 이어 갈 명령. 취소·미지원이거나 새 계획이 필요한 행은 없다.
 * 앞 도구가 끝났는지 알 기록이 없거나 그것이 띄운 다른 프로그램만 확인하지 못해 기다리는 행은 다시 확인해도 풀리지 않으므로, 사용자가 그래도 이어 가겠다고 할 때 쓰는 명령을 보인다
 */
function nextFor(groupId: string, row: GroupRow, policyChecked: boolean): string | null {
  if (FINAL_ROW_STATUSES.includes(row.status)) return null;
  const command = `practice ${policyChecked ? "start" : "policy"} --group ${groupId} --tool ${row.tool} --confirm`;
  return policyChecked && row.status === "waiting_for_cleanup" && UNSETTLED_REASONS.includes(row.reason ?? "") ? `${command} --accept-leftovers` : command;
}

/** 다른 회차나 잠금 때문에 잠깐 있었던 까닭. 멈춘 회차를 이어 가지 못하는 까닭으로는 보이지 않는다 */
const PASSING_REASONS = ["other_exam_running", "state_unknown", "storage_busy"];

/**
 * 성적표의 행과 화면을 만든다(쓰지는 않는다). 회차는 그 행의 계획에서 나온 것만 잇는다. 보일 것이 없으면 null이다.
 * 기록을 지금 읽지 못한 행은 점수나 진행을 짐작하지 않고 읽지 못했다고만 한다. 명령은 부르면 되는 것만 보인다. settings는 지금 설정 때문에 이어 갈 수 없는 계획이다
 */
async function buildPracticeReport(ctx: ViewContext, id: string, settings: ReadonlyMap<string, SettingsProblem>) {
  const alone = isPracticeId(id) ? await seeExam(ctx, id) : null;
  // 계획이 없는 단독 회차는 어느 도구의 것인지 몰라 화면을 만들지 않는다
  if (alone !== null && alone.state !== "ok") return null;
  const candidate = alone?.plan?.conditions.groupId ?? id;
  const group = isGroupId(candidate) ? await loadGroup(ctx.stateDir, candidate) : null;
  if (group === null && alone === null) return null;
  const groupId = group?.groupId ?? id;
  const index = await readPracticeIndex(ctx.stateDir);
  const rows: GroupRow[] = group?.rows ?? [{ tool: alone!.tool, initialPlanId: alone!.exam.planId, planId: alone!.exam.planId, examId: alone!.exam.examId, status: alone!.exam.phase, reason: alone!.exam.reason }];
  const summaries = await Promise.all(rows.map(async (row): Promise<PracticeReportRow> => {
    const held = settings.get(row.planId);
    const blank: PracticeReportRow = { tool: row.tool, examId: null, phase: "missing", reason: null, items: [], total: null, measured: null, of: null, expiry: null, usage: null, usageItems: null, progress: null, exitUnconfirmed: 0, next: null };
    try {
      // 행에 적힌 회차는 그 행의 계획에서 나온 것일 때만 쓴다. 아니면 계획으로 찾는다
      const own = index.exams.find(entry => entry.examId === row.examId && entry.planId === row.planId) ?? index.exams.find(entry => entry.planId === row.planId);
      const unread = own === undefined && group !== null ? examUnread(index, row.planId, row.examId) : null;
      if (unread !== null) throw new RecordUnread(unread);
      const seen = group === null ? alone : own === undefined ? null : await seeExam(ctx, own.examId);
      if (seen === null) {
        const ended = FINAL_ROW_STATUSES.includes(row.status);
        const plan = ended ? null : await rowPlan(ctx, row);
        // 회차가 있었는데(행에 번호가 있거나 끝난 상태) 보관 기한이 지나 지워졌거나, 시작하지 않은 계획이 없거나 만든 지 90일이 지났으면 기록 없음이다. 옛 행 상태나 다시 시작 명령으로 되살리지 않는다
        if (row.examId !== null || ["done", "unmeasured"].includes(row.status) || (!ended && plan === null)) return blank;
        const close = `practice cancel ${groupId} --tool ${row.tool}`;
        // 번호를 붙인 직후 끊기고 그 연결의 내용까지 깨진 계획으로는 다시 불러도 시작되지 않는다. 띄운 것이 없으므로 취소로 닫을 수 있다
        if (!ended && index.unread.links.has(row.planId)) return { ...blank, phase: "broken", next: close };
        // 번호만 붙은 예약은 띄운 것이 없어도 다른 시작을 막는다. 이 행으로 이어 갈 수 없는 동안에는 취소로 닫게 한다
        const closing = index.reserved.some(entry => entry.planId === row.planId) ? close : null;
        const problem = plan === null ? null : await startProblem(ctx, plan).catch((error: unknown) => {
          if (error instanceof RecordUnread) return "state_unknown" as const;
          throw error;
        });
        // 다시 불러도 시작할 수 없는 행은 명령 대신 그 까닭을 보인다
        if (problem !== null && problem !== "state_unknown") return { ...blank, phase: problem, next: closing };
        if (held !== undefined) return { ...blank, phase: held.status, reason: held.reason, next: closing };
        // 기다리는 회차가 멈춰 있으면 사용자가 그 번호로 상태를 보고 잇거나 취소해야 이 행도 풀린다. 같은 접수의 앞 도구를 기다리면 번호가 없고, 그 회차가 끝났으면 기다린다고 하지 않는다
        const waits = row.reason === "other_exam_running";
        const waitingFor = waits ? await activeExamId(ctx.stateDir, index, groupId) : null;
        const free = waits && ![...index.exams, ...index.reserved].some(entry => ACTIVE_EXAM_PHASES.includes(entry.phase));
        const reason = problem ?? (free ? null : reportReason(row.reason));
        return { ...blank, phase: reportCode(row.status), reason, next: nextFor(groupId, row, plan?.conditions.policy.status === "checked") ?? closing, ...(waitingFor === null ? {} : { waitingFor }) };
      }
      if (seen.state === "missing") return blank;
      const { exam } = seen;
      const { examId } = exam;
      if (seen.state === "orphan") return { ...blank, examId, phase: "broken", next: `practice cancel ${groupId} --tool ${row.tool}` };
      const result = await resultOf(ctx, exam);
      const { items, expired } = await shownItems(ctx, exam);
      const detail = result.status === "ok" && "view" in result ? result.view : null;
      const active = ACTIVE_EXAM_PHASES.includes(exam.phase);
      // 감독자가 끊긴 회차는 진행 중으로만 보이지 않게 멈췄다고 하고 이어 가는 명령을 보인다. 이어 갈 수 없으면 취소 명령이다
      const recovery = await recoveryOf(ctx, exam, seen.plan, async () => held ?? null);
      // 멈춘 회차는 취소를 접수의 행에만 적었어도 취소하는 중이다
      const cancelling = active && (exam.cancelRequestedAt !== null || (recovery !== null && row.status === "cancelled"));
      const phase = result.status === "expired" ? "expired" : result.status === "missing" ? "missing" : cancelling ? "cancelling" : exam.phase;
      // 띄우기 전에 닫은 예약처럼 문항도 성적도 없는 취소는 성적이 사라진 것이 아니다
      const cancelledEmpty = result.status === "missing_result" && exam.phase === "cancelled" && items.length === 0;
      // 시작한 행에 적힌 까닭은 앞서 이으려다 막힌 까닭이다. 채점만 남은 회차는 그 까닭과 상관없이 마칠 수 있다
      const refused = exam.phase === "grading" ? null : recovery?.held ?? (row.status === "started" && row.reason !== null && !PASSING_REASONS.includes(row.reason) ? row.reason : null);
      const reason = active ? (recovery === null ? null : refused ?? recovery.stopped)
        : cancelledEmpty ? "user_cancelled" : result.status === "missing_result" || result.status === "missing" ? "missing_result" : result.status === "unmeasured" && "reason" in result ? result.reason ?? null : exam.reason;
      const summaryExpiry = result.status === "expired" && "summary" in result && result.summary !== undefined ? expiryOf(result.summary.finishedAt) : null;
      const done = items.filter(item => !["registered", "delivered", "pending"].includes(item.phase)).length;
      const stored = detail === null ? null : settled(await readResult(ctx.stateDir, examId));
      // 사용량을 잰 문항과 띄운 문항. 띄운 수는 문항 기록의 기동 흔적으로 센다(끊겨 성적에 실행 요약이 없는 문항도 띄운 것이다)
      const observed = stored?.items.filter(item => item.run?.usage).length ?? 0;
      const launched = items.filter(item => (Boolean(item.launchedAt || item.deliveredAt || item.threadId) || typeof item.writerPid === "number") && item.run?.outcome !== "spawn_failed").length;
      // 재시험은 회차가 둘이다. 성적의 tool 칸(1회차)을 이 행의 점수로 내지 않고, 측정 문항을 더하고 회차마다의 점수를 싣는다
      const comparison = detail?.comparison ?? null;
      const scored = !detail ? null : comparison === null ? detail.tool : { total: null, ...measuredOf(detail.rounds) };
      return {
        tool: row.tool,
        examId,
        phase: reportCode(phase),
        reason: reportReason(reason),
        items: detail?.items ?? [],
        total: scored?.total ?? null,
        measured: scored?.measured ?? null,
        of: scored?.of ?? null,
        ...(comparison === null ? {} : { comparison }),
        expiry: detail?.expiry ?? summaryExpiry,
        usage: detail?.usage ?? null,
        usageItems: stored === null ? null : { observed, launched: Math.max(launched, observed) },
        progress: expired ? null : { done: Math.min(done, 3 * seen.runs), total: 3 * seen.runs },
        // 진행 중인 문항의 응시 프로그램은 아직 도는 것이 정상이라 끝난 회차만 센다
        exitUnconfirmed: active ? 0 : items.filter(writerMayRemain).length,
        // 진행 중인 회차는 감독자가 잇는다. 감독자를 띄우지 못했거나 끊긴 행만 명령을 보인다
        next: recovery === null ? null : recovery.next.resume ?? recovery.next.cancel,
      };
    } catch {
      return { ...blank, phase: "record_unreadable" };
    }
  }));
  if (summaries.every(row => row.phase === "missing")) return null;
  const reportPath = group === null ? join(practiceDir(ctx.stateDir), "views", groupId + ".html") : groupReportPath(ctx.stateDir, groupId);
  return { groupId, group: group !== null, rows: summaries, reportPath, html: practiceReportHtml({ id: groupId, lang: ctx.lang, asOf: iso(ctx), rows: summaries }) };
}

/** 접수나 접수 없는 회차를 계획할 때의 언어. 접수의 언어는 접수에 있다(행의 계획은 회차와 함께 먼저 지워질 수 있다) */
async function storedLang(stateDir: string, id: string): Promise<PracticeLang> {
  if (isGroupId(id)) return (await loadGroup(stateDir, id))?.lang ?? "en";
  const exam = await loadExam(stateDir, id);
  return (exam === null ? null : await loadPlan(stateDir, exam.planId))?.conditions.lang ?? "en";
}

/** 만료된 성적이 있을 수 있어 정리가 다시 쓸 성적표(접수나 접수 없는 회차의 번호) */
async function expiredReports(stateDir: string, nowMs: number): Promise<string[]> {
  const index = await readPracticeIndex(stateDir);
  const expired = index.exams.filter(scoresExpired(index, nowMs));
  if (expired.length === 0) return [];
  const { groups } = await readGroups(stateDir);
  return [...new Set(expired.map((exam) => groups.find((group) => group.rows.some((row) => row.planId === exam.planId))?.groupId ?? exam.examId))];
}

/**
 * 보관 기한이 지난 자료를 지우고, 만료된 성적이 있던 성적표를 지금 사실로 다시 쓴다. 정리 명령(clean)처럼 언어를 주지 않으면 계획할 때의 언어로 그린다.
 * 화면은 정리가 2교시 잠금 안에서 만들므로 지금 설정은 그 전에 본다
 */
export async function prunePracticeData(ctx: Omit<ViewContext, "lang"> & { lang?: PracticeLang }): Promise<PruneReport> {
  const nowMs = ctx.nowMs();
  const settings = await expiredReports(ctx.stateDir, nowMs).then((ids) => settingsProblems({ ...ctx, lang: ctx.lang ?? "en" }, ids)).catch(() => new Map<string, SettingsProblem>());
  const prepareReport = async (id: string): Promise<(() => Promise<boolean>) | null> => {
    const view = { ...ctx, lang: ctx.lang ?? (await storedLang(ctx.stateDir, id)) };
    const built = await buildPracticeReport(view, id, settings);
    return built === null ? null : async () => (await publishPracticeReport(view, built, true)).reportPath !== null;
  };
  return prunePractice(ctx.stateDir, nowMs, { tmpRoot: ctx.environment.tmpRoot, prepareReport });
}

/** 만든 성적표를 쓴다(write가 거짓이면 쓰지 않는다). 쓰지 못해도 행과 다음 명령은 준다 */
async function publishPracticeReport(ctx: ViewContext, built: Awaited<ReturnType<typeof buildPracticeReport>>, write: boolean) {
  if (built === null) return { status: "missing", reportPath: null };
  const { groupId, rows } = built;
  const commands = [...new Set(rows.map(row => row.next).filter((value): value is string => value !== null))];
  const next = built.group && commands.length > 0 ? { next: commands } : {};
  try {
    if (!write) throw new Error("report_unwritten");
    await mkdir(dirname(built.reportPath), { recursive: true });
    await ctx.hooks?.beforeReportPublish?.();
    await writeDurable(built.reportPath, built.html);
  } catch {
    return { status: "ok", groupId, rows, reportPath: null, notice: "report_unwritten", ...next };
  }
  return { status: "ok", groupId, rows, reportPath: built.reportPath, ...next };
}

/** at 뒤에 번호를 붙인 회차 가운데 지금 읽지 못한 것이 있는가. 있으면 at의 것을 가장 최근이라고 하지 않는다 */
const laterUnread = (index: PracticeIndex, at: string): boolean => [...index.unread.exams].some(([examId, code]) => code !== DAMAGED && idTime(examId) > Date.parse(at));

/**
 * 1교시 결과 화면에 붙일 2교시 성적표. 보관 기한(90일) 안의 가장 최근 접수나 단독 회차(만든 시각, 같으면 번호 차례)를 저장된 사실로 다시 그린다.
 * save면 상태 폴더의 성적표를 다시 쓰고 결과 폴더에서 가는 상대 경로를 준다. 아니면 쓰지 않고 HTML만 준다(저장 없는 점검이 임시 출력 옆에 둔다). 없으면 null이다.
 * 어느 것이 가장 최근인지 지금 알 수 없으면(목록·접수·더 나중 회차를 읽지 못함) 옛 성적표를 잇지 않는다(null이나 RecordUnread)
 */
export async function practiceLink(ctx: ViewContext, save: boolean): Promise<{ href: string | null; html: string } | null> {
  const index = await readPracticeIndex(ctx.stateDir);
  const { groups, unread } = await readGroups(ctx.stateDir);
  if (index.listError !== null || unread.size > 0) return null;
  const now = ctx.nowMs();
  const fresh = (createdAt: string): boolean => now < Date.parse(createdAt) + SUMMARY_KEEP_MS;
  // 접수 기록을 잃은 회차는 회차 번호로만 볼 수 있어 단독 회차처럼 다룬다
  const groupOf = (planId: string): string | undefined => groups.find(group => group.groupId === index.plans.find(plan => plan.planId === planId)?.conditions.groupId)?.groupId;
  // 회차의 요약은 끝난 뒤(끝나지 않았으면 만든 뒤) 90일까지 있다
  const live = (exam: ExamRecord): boolean => fresh(exam.finishedAt ?? exam.createdAt);
  const candidates = [
    // 접수는 만든 지 90일 안이거나, 그 회차 가운데 요약 보관 기한(끝난 뒤 90일) 안의 것이 남았으면 후보다
    ...groups.filter(group => fresh(group.createdAt) || index.exams.some(exam => groupOf(exam.planId) === group.groupId && live(exam))).map(group => ({ id: group.groupId, at: group.createdAt })),
    ...index.exams.filter(exam => groupOf(exam.planId) === undefined && live(exam)).map(exam => ({ id: exam.examId, at: exam.createdAt })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (a.id < b.id ? 1 : -1));
  // 화면을 만들 수 없는 후보(계획을 잃은 회차 같은 것)는 건너뛰고 그다음 것을 본다
  for (const candidate of candidates) {
    const settings = await settingsProblems(ctx, [candidate.id]);
    // 성적표 쓰기와 같은 차례: 게시 차례를 먼저 잡고, 2교시 잠금은 화면을 만드는 동안만 쥔다.
    // 차례를 받지 못했거나 쓰지 못했으면 새로 쓰지 않는다. 그래도 앞서 쓴 그 성적표가 있으면 링크는 둔다(차례를 쥔 쪽이 곧 다시 쓰고, 화면에 갱신 시각이 있다)
    const order = save ? await takeReportLock(ctx.stateDir) : null;
    try {
      const lock = save ? await takePracticeLock(ctx.stateDir) : null;
      if (save && lock === null) return null;
      let built;
      try {
        built = await buildPracticeReport(ctx, candidate.id, settings);
      } finally {
        await lock?.release();
      }
      if (built === null) continue;
      if (laterUnread(index, candidate.at)) return null;
      if (!save) return { href: null, html: built.html };
      const href = built.group ? `../practice/groups/${encodeURIComponent(built.groupId)}/report.html` : `../practice/views/${encodeURIComponent(built.groupId)}.html`;
      try {
        if (order === null || !(await order.held())) throw new Error("report_unwritten");
        await mkdir(dirname(built.reportPath), { recursive: true });
        await ctx.hooks?.beforeReportPublish?.();
        await writeDurable(built.reportPath, built.html);
      } catch {
        const kept = await lstat(built.reportPath).then((info) => info.isFile(), () => false);
        return kept ? { href, html: built.html } : null;
      }
      return { href, html: built.html };
    } finally {
      await order?.release();
    }
  }
  return null;
}

/** aq practice의 인자 */
export type PracticeArgs =
  | { sub: "studio"; lang: string | null; open: boolean }
  | { sub: "plan"; lang: string | null; tools: string | null; maxCost: string | null; retestOf: string | null }
  | { sub: "policy" | "start"; lang: string | null; planId: string; confirm: boolean; group?: boolean; tool?: PracticeTool | null; acceptLeftovers?: boolean }
  | { sub: "public" }
  | { sub: "status" | "cancel" | "result"; lang: string | null; examId: string; open?: boolean; all?: boolean; tool?: PracticeTool | null }
  | { sub: "supervise"; examId: string; token: string };

/** 값을 받는 옵션과 켜기만 하는 옵션을 읽는다. 모르는 옵션·값 없는 옵션·남는 위치 인자가 있으면 null이다 */
function readFlags(rest: readonly string[], valued: readonly string[], switches: readonly string[], positional: number): { values: Map<string, string>; switches: Set<string>; positional: string[] } | null {
  const values = new Map<string, string>();
  const on = new Set<string>();
  const positions: string[] = [];
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (valued.includes(arg)) {
      const value = rest[index + 1];
      // --lang은 기존 명령처럼 마지막 것을 쓰고, 그 밖의 값(계획 번호·상한·표식)은 한 번만 받는다
      if (value === undefined || value === "" || value.startsWith("-") || (arg !== "--lang" && values.has(arg))) return null;
      values.set(arg, value);
      index++;
    } else if (switches.includes(arg)) {
      if (on.has(arg)) return null;
      on.add(arg);
    }
    else if (arg.startsWith("-") || positions.length >= positional) return null;
    else positions.push(arg);
  }
  return positions.length === positional ? { values, switches: on, positional: positions } : null;
}

export function practiceArgs(rest: readonly string[]): PracticeArgs | null {
  const [sub, ...tail] = rest;
  if (sub === "studio") {
    const flags = readFlags(tail, ["--lang"], ["--no-open"], 0);
    if (!flags) return null;
    return { sub, lang: flags.values.get("--lang") ?? null, open: !flags.switches.has("--no-open") };
  }
  if (sub === "plan") {
    const flags = readFlags(tail, ["--lang", "--tools", "--max-cost", "--retest-of"], [], 0);
    if (flags === null) return null;
    return { sub, lang: flags.values.get("--lang") ?? null, tools: flags.values.get("--tools") ?? null, maxCost: flags.values.get("--max-cost") ?? null, retestOf: flags.values.get("--retest-of") ?? null };
  }
  if (sub === "policy" || sub === "start") {
    const flags = readFlags(tail, ["--lang", "--plan", "--group", "--tool"], ["--confirm", "--accept-leftovers"], 0);
    if (flags === null) return null;
    const plan = flags.values.get("--plan");
    const group = flags.values.get("--group");
    const tool = flags.values.get("--tool") ?? null;
    // 앞 도구가 띄운 다른 프로그램이 남았을 수 있음을 받아들이는 표시는 접수 시작에만 쓴다
    const acceptLeftovers = flags.switches.has("--accept-leftovers");
    if ((plan === undefined) === (group === undefined) || (tool !== null && (!isPracticeTool(tool) || group === undefined)) || (acceptLeftovers && (sub !== "start" || group === undefined || tool === null))) return null;
    return { sub, lang: flags.values.get("--lang") ?? null, planId: plan ?? group!, confirm: flags.switches.has("--confirm"), group: group !== undefined, tool, ...(acceptLeftovers ? { acceptLeftovers } : {}) };
  }
  if (sub === "public") return tail.length === 0 ? { sub } : null;
  if (sub === "status" || sub === "cancel" || sub === "result") {
    const flags = readFlags(tail, sub === "cancel" ? ["--lang", "--tool"] : ["--lang"], sub === "result" ? ["--open"] : sub === "cancel" ? ["--all"] : [], 1);
    if (flags === null) return null;
    const examId = flags.positional[0]!;
    const tool = flags.values.get("--tool") ?? null;
    const all = flags.switches.has("--all");
    if ((tool !== null && !isPracticeTool(tool)) || (all && tool !== null) || ((all || tool !== null) && !isGroupId(examId))) return null;
    return { sub, lang: flags.values.get("--lang") ?? null, examId, open: flags.switches.has("--open"), all, tool };
  }
  if (sub === "supervise") {
    const flags = readFlags(tail, ["--token"], [], 1);
    const token = flags?.values.get("--token");
    if (flags === null || token === undefined) return null;
    return { sub, examId: flags.positional[0]!, token };
  }
  return null;
}

/** 명령 하나를 돌려 표준 출력에 낼 것과 종료 코드를 돌려준다. 오류는 코드만 낸다(메시지에 경로·비밀이 섞이지 않게). 기록이 있는데 지금 읽지 못했으면 없다고 하지 않고 broken이다 */
export async function runPractice(args: PracticeArgs, ctx: PracticeContext): Promise<{ code: number; body: unknown }> {
  try {
    // 시작·조회 때 보관 기한이 지난 자료를 지운다(못 지워도 조회는 만료분을 보이지 않는다)
    if (args.sub === "plan" || args.sub === "start" || args.sub === "status" || args.sub === "result") await prunePracticeData(ctx).catch(() => null);
    switch (args.sub) {
      case "studio": {
        const directory = join(practiceDir(ctx.stateDir), "studio");
        const reportPath = join(directory, "index.html");
        const art = await loadArt(assetsDirOf(ctx.entryFile), { tier: 4, unreadable: false, repairs: 0 });
        await mkdir(directory, { recursive: true });
        await writeDurable(reportPath, studioHtml(ctx.lang, art));
        const opened = args.open && await (ctx.hooks.openReport ?? openInBrowser)(reportPath, ctx.environment.platform);
        return { code: 0, body: { status: "ready", reportPath, opened } };
      }
      case "plan":
        return { code: 0, body: await runPracticePlan(ctx, { tools: args.tools, maxCost: args.maxCost, retestOf: args.retestOf }) };
      case "policy":
        return { code: 0, body: args.group ? await consentGroup(ctx, args.planId, "policy", args.confirm, args.tool ?? null) : await runPracticePolicy(ctx, { planId: args.planId, confirm: args.confirm }) };
      case "start":
        return { code: 0, body: args.group ? await consentGroup(ctx, args.planId, "start", args.confirm, args.tool ?? null, args.acceptLeftovers === true) : await runPracticeStart(ctx, { planId: args.planId, confirm: args.confirm }) };
      case "public":
        return await runPracticePublic(ctx);
      case "status":
        return { code: 0, body: isGroupId(args.examId) ? await writeGroupReport(ctx, args.examId, false) : await runPracticeStatus(ctx, args.examId) };
      case "cancel":
        return { code: 0, body: isGroupId(args.examId) ? await cancelGroup(ctx, args.examId, args.tool ?? null, args.all ?? false) : await runPracticeCancel(ctx, args.examId) };
      case "result": {
        if (isGroupId(args.examId)) return { code: 0, body: await writeGroupReport(ctx, args.examId, args.open ?? false) };
        const body = await runPracticeResult(ctx, args.examId);
        if (!args.open) return { code: 0, body };
        // 옛 회차 조회는 본문 모양을 그대로 두고, 소속 접수(없으면 그 회차 하나)의 성적표를 열어 그 경로만 더한다
        const view: { reportPath: string | null; opened?: boolean; notice?: string } = await writeGroupReport(ctx, args.examId, true).catch((error: unknown) => {
          if (error instanceof RecordUnread) return { reportPath: null, notice: "report_unwritten" };
          throw error;
        });
        return { code: 0, body: { ...body, reportPath: view.reportPath, opened: view.opened ?? false, ...(view.notice === undefined ? {} : { notice: view.notice }) } };
      }
      case "supervise":
        return { code: 0, body: await runPracticeSupervise(ctx, args.examId, args.token) };
    }
  } catch (error) {
    if (error instanceof RecordUnread) {
      const id = "examId" in args ? args.examId : "planId" in args && args.group ? args.planId : null;
      return { code: 0, body: { status: "broken", ...(id === null ? {} : isGroupId(id) ? { groupId: id } : { examId: id }), reason: "record_unreadable" } };
    }
    return { code: 1, body: { error: { code: safeCode(error) } } };
  }
}

/** 보관 기한(30일) 안의 가장 최근 성적의 번호·날짜. 읽기만 하고 아무것도 만들지 않는다. 어느 것이 가장 최근인지 지금 알 수 없으면 null이거나 RecordUnread를 낸다 */
export async function latestPracticeResult(stateDir: string, nowMs: number): Promise<{ examId: string; finishedAt: string } | null> {
  const index = await readPracticeIndex(stateDir);
  if (index.listError !== null) return null;
  const done = index.exams.filter((exam) => (exam.phase === "done" || exam.phase === "cancelled") && exam.finishedAt !== null).sort((a, b) => Date.parse(b.finishedAt!) - Date.parse(a.finishedAt!) || (a.examId < b.examId ? 1 : -1));
  for (const exam of done) {
    if ((await seeExam({ stateDir, nowMs: () => nowMs }, exam.examId)).state !== "ok") continue;
    const result = settled(await readResult(stateDir, exam.examId));
    if (result === null) continue;
    try {
      resultView(result, "en");
    } catch {
      continue;
    }
    const expiry = expiryOf(result.finishedAt);
    if (expiry === null || Date.parse(expiry.detailUntil) <= nowMs) continue;
    return laterUnread(index, exam.createdAt) ? null : { examId: exam.examId, finishedAt: result.finishedAt };
  }
  return null;
}
