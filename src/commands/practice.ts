// aq practice: 2교시 실전 시험 명령(plan·policy·start·public·status·cancel·result)과 감독자 내부 모드(supervise). 동의는 확인창으로만 받고 결과는 JSON과 한·영 글로 낸다
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { collectClaude } from "../collect/claude.ts";
import { collectCodex } from "../collect/codex.ts";
import { makeWindows } from "../adapters/common/dates.ts";
import { codexExclusion, readOrigins } from "../practice/origin.ts";
import { activeExamId, createGroup, groupDir, groupReportPath, isGroupId, listGroups, loadGroup, newGroupId, updateGroupRows, type GroupRow, type PracticeGroup } from "../practice/group.ts";
import { studioHtml } from "../studio/html.ts";
import { assetsDirOf, loadArt } from "../report/assets.ts";
import { openInBrowser } from "./open.ts";
import { practiceReportHtml, reportCode, reportReason, type PracticeReportRow } from "../report/practice.ts";
import { CLAUDE_PERMISSION_MODE, claudePolicyQuery, VERIFIED_CLAUDE_VERSIONS } from "../practice/claude.ts";
import { codexPolicyQuery, type Runner } from "../practice/codex.ts";
import { defaultDialog, dialogRequest, runPolicyStep, runStartStep, START_CONSENT, policyConsent, type Dialog, type PolicyQuery } from "../practice/consent.ts";
import { conditionsFrom, costCapEnforcement, expectedLoad, makeLocalPlan, parseCostCap, readLocalFacts, unsupportedReason, type LocalFacts, type PlanEnvironment } from "../practice/plan.ts";
import { requestPublic } from "../practice/public.ts";
import { expiryOf, measuredOf, resultView, summaryFields, SUMMARY_KEEP_MS } from "../practice/result.ts";
import { loadSummary, prunePractice, retentionOf, summaryOf } from "../practice/retention.ts";
import { cancelPlanExamLocked, type PlanCancel, type PracticeIndex, examDir, isPracticeId, loadExam, loadItems, loadPlan, planFingerprint, readPracticeIndex, takeFileLock, takePracticeLock, takeReportLock, practiceDir, updateExam } from "../practice/state.ts";
import { loadResult, requestCancel, superviseExam, writerMayRemain, writersState } from "../practice/supervisor.ts";
import { ACTIVE_EXAM_PHASES, EXAM_RULES_VERSION, LEGACY_EXAM_RULES_VERSION, SUITE_VERSION, isPracticeTool, practiceToolName, type ExamRecord, type ItemRecord, type PlanRecord, type PracticeLang, type PracticeTool } from "../practice/types.ts";
import { isAlive, writeDurable } from "../tune/work.ts";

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
export type ViewContext = Pick<PracticeContext, "stateDir" | "lang" | "nowMs"> & Partial<Pick<PracticeContext, "hooks" | "environment">>;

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

/** 지금 로컬 조건으로 이 계획의 지문을 다시 계산한다(정책을 확인한 계획은 확인한 버전·정책을 그대로 얹는다) */
async function currentFor(ctx: PracticeContext, plan: PlanRecord): Promise<{ fingerprint: string; blocked: string | null; notes: string[] }> {
  const { tool, groupId } = plan.conditions;
  const facts = await readLocalFacts(ctx.environment, tool);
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

/**
 * 이 원시험으로 재시험할 수 없는 까닭. 없으면 null이다. 재시험은 한 번뿐이라, 견줄 원시험 점수가 없는 채로 쓰게 하지 않는다.
 * 보관 기한이 지난 원시험은 지우지 못해 성적 파일이 남아 있어도 만료다
 */
async function sourceProblem(ctx: PracticeContext, examId: string): Promise<"retest_source_not_done" | "retest_source_expired" | "retest_source_missing_result" | null> {
  const original = isPracticeId(examId) ? await loadExam(ctx.stateDir, examId) : null;
  const kept = original === null ? "gone" : retentionOf(original, ctx.nowMs());
  if (original?.phase !== "done" || kept === "gone") return "retest_source_not_done";
  if (kept === "summary") return "retest_source_expired";
  if ((await loadResult(ctx.stateDir, examId)) !== null) return null;
  return (await loadSummary(ctx.stateDir, examId)) === null ? "retest_source_missing_result" : "retest_source_expired";
}

/** 이 재시험 계획을 시작할 수 없는 까닭. 없으면 null이다. 같은 원시험의 다른 재시험이 이미 시작(예약)됐거나, 계획한 뒤에 원시험이 만료된 것이다. 이미 시작한 재시험은 원시험이 만료돼도 이어 간다 */
async function retestBlocked(ctx: PracticeContext, plan: PlanRecord) {
  const { retestOf } = plan.conditions;
  if (retestOf === null) return null;
  const index = await readPracticeIndex(ctx.stateDir);
  const siblings = new Set(index.plans.filter((other) => other.planId !== plan.planId && other.conditions.retestOf === retestOf).map((other) => other.planId));
  if (index.exams.some((exam) => siblings.has(exam.planId))) return "retest_already_used" as const;
  return index.exams.some((exam) => exam.planId === plan.planId) ? null : sourceProblem(ctx, retestOf);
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
    const original = await loadExam(ctx.stateDir, options.retestOf);
    const originalResult = await loadResult(ctx.stateDir, options.retestOf);
    if (original === null || originalResult === null) return { status: "retest_source_missing_result" };
    const originalPlan = await loadPlan(ctx.stateDir, original.planId);
    if (originalPlan === null || originalPlan.conditions.retestOf !== null) return { status: "retest_source_is_retest" };
    if (originalPlan.conditions.tool !== options.tool) return { status: "retest_tool_mismatch" };
    const index = await readPracticeIndex(ctx.stateDir);
    if (index.plans.some((plan) => plan.conditions.retestOf === options.retestOf && plan.supersededBy === null && index.exams.some((exam) => exam.planId === plan.planId))) return { status: "retest_already_used" };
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
  const plan = isPracticeId(options.planId) ? await loadPlan(ctx.stateDir, options.planId) : null;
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

/** 마지막 기동 표식의 시각과 썼는지. 표식이 없거나 읽지 못하면 null이다 */
async function readLaunch(stateDir: string, examId: string): Promise<{ at: number; used: boolean } | null> {
  try {
    const launch = JSON.parse(await readFile(launchPath(stateDir, examId), "utf8")) as { at?: unknown; used?: unknown };
    const at = typeof launch.at === "string" ? Date.parse(launch.at) : Number.NaN;
    return Number.isFinite(at) ? { at, used: launch.used !== false } : null;
  } catch {
    return null;
  }
}

/** 지금 감독자를 띄워야 하는지: 살아 있는 감독자(감독자 잠금의 주인)가 있으면 running, 아직 쓰지 않은 최근 기동 표식이 있으면 pending이다 */
async function launchState(ctx: ViewContext, examId: string): Promise<"launched" | "running" | "pending"> {
  try {
    const lock = JSON.parse(await readFile(join(examDir(ctx.stateDir, examId), "supervisor.lock"), "utf8")) as { pid?: unknown };
    if (typeof lock.pid === "number" && isAlive(lock.pid)) return "running";
  } catch {
    // 잠금이 없거나 읽지 못했다
  }
  const launch = await readLaunch(ctx.stateDir, examId);
  return launch !== null && !launch.used && ctx.nowMs() - launch.at < LAUNCH_PENDING_MS ? "pending" : "launched";
}

/**
 * 끝나지 않은 회차에 감독자가 없는가. 감독자를 띄우지 못했거나 PC가 꺼지며 끊긴 것이라, 다시 띄우기 전에는 아무것도 진행되지 않는다.
 * 방금 띄운 감독자는 표식을 쓰고 잠금을 잡기까지 잠깐 비어 보이므로, 마지막 기동(없으면 예약)에서 1분이 지나야 없다고 본다
 */
async function supervisorStopped(ctx: ViewContext, exam: ExamRecord): Promise<boolean> {
  if (!ACTIVE_EXAM_PHASES.includes(exam.phase) || (await launchState(ctx, exam.examId)) !== "launched") return false;
  const since = (await readLaunch(ctx.stateDir, exam.examId))?.at ?? Date.parse(exam.createdAt);
  return ctx.nowMs() - since >= LAUNCH_PENDING_MS;
}

/** 감독자가 끊긴 회차를 이어 가는 명령과 취소하는 명령. 이미 받은 승인을 쓰므로 확인창이 다시 뜨지 않는다. 취소를 이미 적은 회차에는 취소를 끝내는 명령만 있다 */
function recoveryOf(exam: ExamRecord, plan: PlanRecord | null): { resume?: string; cancel: string } {
  const group = plan?.conditions.groupId;
  const tool = plan?.conditions.tool ?? "codex";
  const [resume, cancel] = group === undefined
    ? [`practice start --plan ${exam.planId} --confirm`, `practice cancel ${exam.examId}`]
    : [`practice start --group ${group} --tool ${tool} --confirm`, `practice cancel ${group} --tool ${tool}`];
  return exam.cancelRequestedAt === null ? { resume, cancel } : { cancel };
}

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
  const exam = await loadExam(ctx.stateDir, examId);
  if (exam === null || !(exam.phase === "reserved" || exam.phase === "running" || exam.phase === "grading")) return { supervisor: "finished" };
  const gate = await takeFileLock(join(examDir(ctx.stateDir, examId), "launch.lock"), { waitMs: 0 });
  const supervisor = gate === null ? "pending" : await launchState(ctx, examId);
  try {
    if (supervisor === "launched") {
      const token = randomBytes(16).toString("hex");
      await writeDurable(launchPath(ctx.stateDir, examId), JSON.stringify({ token, at: iso(ctx), used: false }));
      try {
        await (ctx.hooks.launchSupervisor ?? defaultLauncher(ctx))(examId, token);
      } catch (error) {
        await writeDurable(launchPath(ctx.stateDir, examId), JSON.stringify({ token: null, at: iso(ctx), used: true })).catch(() => undefined);
        return { failed: safeCode(error) };
      }
    }
  } finally {
    await gate?.release();
  }
  return { supervisor };
}

/**
 * 취소를 적은 회차를 끝까지 닫게 한다. 감독자가 없으면(띄우지 못했거나 PC가 꺼지며 끊긴 것) 띄워 남은 문항을 취소로 마무리하게 한다(새 응시는 띄우지 않는다).
 * 띄우지 못하면 아직 시작하지 않은 예약은 여기서 취소된 회차로 닫는다(closed). 그대로 두면 끝나지 않은 회차로 남아 다른 시험의 시작과 전체 정리를 계속 막는다.
 * 문항을 띄웠을 수 있는 회차는 응시 프로그램이 남았는지 감독자가 봐야 하므로 닫지 않고 오류 코드를 낸다
 */
async function settleCancel(ctx: PracticeContext, examId: string): Promise<{ state: "requested" | "closed" } | { state: "launch_failed"; code: string }> {
  const launched = await ensureSupervisor(ctx, examId).catch((error: unknown) => ({ failed: safeCode(error) }));
  if (!("failed" in launched)) return { state: "requested" };
  const closed = await updateExam(ctx.stateDir, examId, (exam) => (exam.phase === "reserved" && exam.cancelRequestedAt !== null ? { ...exam, phase: "cancelled", finishedAt: iso(ctx), reason: "user_cancelled" } : exam));
  return closed?.phase === "cancelled" ? { state: "closed" } : { state: "launch_failed", code: launched.failed };
}

/**
 * 시작 동의를 받고 회차를 예약해 감독자를 띄운다. approveOnly면 동의만 받아 둔다(접수가 차례로 시작한다).
 * noDialog면 확인창을 띄우지 않는다. 감독자가 접수의 다음 도구를 이을 때 쓰고, 저장된 승인이 지금 조건과 맞지 않으면 consent_required다.
 * 접수에서는 조건이 바뀐 것(stale, 새 계획이 필요함)과 승인만 비어 있는 것(consent_required, 다시 시작하면 확인창이 뜸)을 가른다. 단독 계획의 응답은 0.7.0처럼 둘 다 consent_required다
 */
export async function runPracticeStart(ctx: PracticeContext, options: { planId: string; confirm: boolean; groupId?: string; approveOnly?: boolean; noDialog?: boolean }) {
  if (!options.confirm) return { status: "confirm_required" };
  const plan = isPracticeId(options.planId) ? await loadPlan(ctx.stateDir, options.planId) : null;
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
  if (!isPracticeId(examId)) return { status: "invalid" };
  let stored: { token?: unknown; at?: unknown; used?: unknown } | null = null;
  try {
    stored = JSON.parse(await readFile(launchPath(ctx.stateDir, examId), "utf8")) as { token?: unknown; at?: unknown; used?: unknown };
  } catch {
    stored = null;
  }
  // 표식 확인과 소비를 기동 잠금 안에서 한 번에 한다
  const gate = await takeFileLock(join(examDir(ctx.stateDir, examId), "launch.lock"), { waitMs: 3000 });
  if (gate === null) return { status: "busy" };
  try {
    stored = JSON.parse(await readFile(launchPath(ctx.stateDir, examId), "utf8")) as { token?: unknown; at?: unknown; used?: unknown };
  } catch {
    stored = null;
  }
  try {
    const issued = typeof stored?.at === "string" ? Date.parse(stored.at) : Number.NaN;
    if (stored === null || typeof stored.token !== "string" || stored.token !== token || stored.used !== false || !Number.isFinite(issued) || ctx.nowMs() - issued > LAUNCH_TOKEN_MS) return { status: "not_authorized" };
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
    if (group !== undefined) await continueGroup(ctx, group, false);
    await refreshReport().catch(() => undefined);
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
async function shownItems(ctx: ViewContext, exam: ExamRecord): Promise<{ items: ItemRecord[]; expired: boolean }> {
  const items = await loadItems(ctx.stateDir, exam.examId);
  if (items.length > 0 && retentionOf(exam, ctx.nowMs()) === "full") return { items, expired: false };
  return { items: [], expired: items.length > 0 || (await loadSummary(ctx.stateDir, exam.examId)) !== null };
}

export async function runPracticeStatus(ctx: ViewContext, examId: string) {
  const exam = isPracticeId(examId) ? await loadExam(ctx.stateDir, examId) : null;
  if (exam === null || retentionOf(exam, ctx.nowMs()) === "gone") return { status: "missing" };
  const { items, expired } = await shownItems(ctx, exam);
  const plan = await loadPlan(ctx.stateDir, exam.planId);
  const total = 3 * (plan?.conditions.runs ?? 1);
  const examinee = plan?.conditions.tool ?? "codex";
  const label = practiceToolName(examinee);
  const active = items.find((item) => item.phase === "registered" || item.phase === "delivered") ?? null;
  const doneCount = items.filter((item) => item.phase !== "registered" && item.phase !== "delivered" && item.phase !== "pending").length;
  const position = Math.min(total, doneCount + (active === null ? 0 : 1));
  // 인도 전(준비)과 인도 뒤(풀이)를 가른다
  const working = active !== null && (active.phase === "delivered" || Boolean(active.deliveredAt));
  const stopped = await supervisorStopped(ctx, exam);
  const text = expired
    ? `${label} · ${PHASE_TEXT[exam.phase][ctx.lang]} · ${ctx.lang === "ko" ? "상세 성적 만료" : "detailed results expired"}`
    : stopped
      ? `${label} · ${position}/${total} · ${ctx.lang === "ko" ? "감독 프로그램 멈춤" : "exam supervisor stopped"}`
      : active === null
        ? `${label} · ${position}/${total} · ${PHASE_TEXT[exam.phase][ctx.lang]}`
        : ctx.lang === "ko"
          ? `${label} · ${position}/${total} · ${ITEM_TEXT[active.key]!.ko} ${working ? "수정 중" : "준비 중"}`
          : `${label} · ${position}/${total} · ${working ? "working on" : "preparing"} ${ITEM_TEXT[active.key]!.en}`;
  // 응시 도구는 Codex가 아닐 때만 싣는다(0.7.0 조회 응답 모양 그대로)
  return { status: "ok", examId, ...(examinee === "codex" ? {} : { examinee }), phase: exam.phase, cancelRequestedAt: exam.cancelRequestedAt, items: items.map((item) => ({ key: item.key, round: item.round ?? 1, phase: codeText(item.phase), reason: codeText(item.reason) })), text, ...(stopped ? { next: recoveryOf(exam, plan) } : {}) };
}

export async function runPracticeCancel(ctx: PracticeContext, examId: string) {
  if (!isPracticeId(examId)) return { status: "missing" };
  const status = await requestCancel(ctx.stateDir, examId, iso(ctx));
  if (status !== "requested" && status !== "finished") return { status };
  // 채점에 들어간 회차는 취소하지 않지만(finished), 감독자가 끊겼으면 채점을 마저 끝내게 한다. 끝난 회차에는 아무 일도 하지 않는다
  const settled = await settleCancel(ctx, examId);
  return settled.state === "launch_failed" ? { status: "launch_failed", examId, code: settled.code, next: { retry: `practice cancel ${examId}` } } : { status };
}

export async function runPracticeResult(ctx: ViewContext, examId: string) {
  const exam = isPracticeId(examId) ? await loadExam(ctx.stateDir, examId) : null;
  const now = ctx.nowMs();
  if (exam === null || retentionOf(exam, now) === "gone") return { status: "missing" };
  const result = await loadResult(ctx.stateDir, examId);
  if (result === null) {
    // 자세한 성적을 지운 뒤에는 요약만(90일 안). 정리가 돌지 못해 요약이 아직 없으면 지금 기록으로 만든다
    const summary = (await loadSummary(ctx.stateDir, examId)) ?? ((await shownItems(ctx, exam)).expired ? await summaryOf(ctx.stateDir, exam) : null);
    const until = summary === null ? null : expiryOf(summary.finishedAt);
    if (summary !== null && until !== null && Date.parse(until.summaryUntil) > now) return { status: "expired", summary: { examId: summary.examId, finishedAt: summary.finishedAt, tool: summary.tool, outcome: summary.outcome, examRulesVersion: summary.examRulesVersion, suiteVersion: summary.suiteVersion, summaryUntil: until.summaryUntil } };
    // 사유는 정해 둔 것만 싣는다(깨진 기록의 원문이 나가지 않게)
    if (exam.phase === "unmeasured") return { status: "unmeasured", reason: reportReason(exam.reason) };
    if (exam.phase === "done" || exam.phase === "cancelled") return { status: "missing_result", phase: exam.phase };
    return { status: "in_progress", phase: exam.phase, ...((await supervisorStopped(ctx, exam)) ? { next: recoveryOf(exam, await loadPlan(ctx.stateDir, exam.planId)) } : {}) };
  }
  const expiry = expiryOf(result.finishedAt);
  // 30일이 지나면 숫자 성적과 근거를 보이지 않고 날짜·도구·버전·완주 여부만, 90일이 지나면 아무것도 보이지 않는다
  if (expiry === null || Date.parse(expiry.summaryUntil) <= now) return { status: "missing" };
  if (Date.parse(expiry.detailUntil) <= now) {
    const summary = summaryFields(examId, { finishedAt: result.finishedAt, tool: result.examinee ?? "codex", outcome: result.outcome, examRulesVersion: result.examRulesVersion, suiteVersion: result.suiteVersion });
    return summary === null ? { status: "missing_result", phase: exam.phase } : { status: "expired", summary: { ...summary, summaryUntil: expiry.summaryUntil } };
  }
  const original = result.retestOf === null ? null : await loadResult(ctx.stateDir, result.retestOf);
  const originalLive = original !== null && (expiryOf(original.finishedAt)?.detailUntil ?? "") > new Date(now).toISOString() ? original : null;
  try {
    return { status: "ok", view: resultView(result, ctx.lang, originalLive) };
  } catch {
    return { status: "missing_result", phase: exam.phase };
  }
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
    const original = isPracticeId(options.retestOf) ? await loadExam(ctx.stateDir, options.retestOf) : null;
    requested = (original === null ? null : await loadPlan(ctx.stateDir, original.planId))?.conditions.tool ?? "codex";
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
  const startable = rows.some(row => row.status === "planned");
  return { status: startable ? "planned" : "unsupported", groupId, tools: plans, ...recommended, reportPath: view.reportPath, next: startable ? "practice policy --group " + groupId + " --confirm" : null };
}

async function changeGroupRow(ctx: PracticeContext, groupId: string, row: GroupRow, change: Partial<GroupRow>): Promise<void> {
  await updateGroupRows(ctx.stateDir, groupId, rows => rows.map(current =>
    current.tool === row.tool && current.planId === row.planId && current.status === row.status && current.status !== "cancelled" ? { ...current, ...change } : current,
  ));
}

/** 같은 접수의 다른 도구 회차가 띄운 작성자가 모두 끝났는지. 진행 중인 회차는 보지 않는다(그때는 다른 회차가 진행 중이라 시작하지 않는다) */
async function earlierWriters(ctx: PracticeContext, group: PracticeGroup, row: GroupRow, index: PracticeIndex): Promise<"settled" | "children_unverified" | "running"> {
  let children = false;
  for (const other of group.rows) {
    if (other.tool === row.tool) continue;
    const exam = index.exams.find(entry => entry.planId === other.planId);
    // 그 도구가 시작한 회차가 보관 기한으로 지워졌으면 종료 증거가 없다
    if (exam === undefined && other.examId !== null) return "running";
    if (exam === undefined || ACTIVE_EXAM_PHASES.includes(exam.phase)) continue;
    const state = await writersState(ctx.stateDir, exam.examId);
    if (state === "running") return "running";
    if (state === "children_unverified") children = true;
  }
  return children ? "children_unverified" : "settled";
}

/**
 * 접수의 도구마다 정책 확인이나 시작 동의를 받는다. 같은 접수의 동의 절차는 한 번에 하나만 돌아 확인창이 겹치지 않는다.
 * 한 행에서 오류가 나도 그 행에만 적고 다른 행은 이어 간다. 시작 단계에서는 앞 도구의 종료를 기다리던 행을 다시 확인하고, 동의를 받은 행을 차례로 시작한다.
 * acceptLeftovers는 사용자가 앞 도구가 띄운 다른 프로그램이 남았을 수 있음을 알고도 고른 도구(filter)를 이어 가겠다고 한 시작이다. 그 도구의 행에만 쓴다
 */
async function consentGroup(ctx: PracticeContext, groupId: string, stage: "policy" | "start", confirm: boolean, filter: PracticeTool | null, acceptLeftovers = false) {
  if (!confirm) return { status: "confirm_required" };
  if ((await loadGroup(ctx.stateDir, groupId)) === null) return { status: "missing" };
  const gate = await takeFileLock(join(groupDir(ctx.stateDir, groupId), "consent.lock"), { waitMs: 0 });
  if (gate === null) return { status: "busy", groupId };
  try {
    const group = await loadGroup(ctx.stateDir, groupId);
    if (group === null) return { status: "missing" };
    for (const row of group.rows) {
      if (filter !== null && row.tool !== filter) continue;
      try {
        if (row.examId !== null || ["cancelled", "unsupported", "queued", "waiting_for_cleanup"].includes(row.status)) continue;
        const policyChecked = (await loadPlan(ctx.stateDir, row.planId))?.conditions.policy.status === "checked";
        if (stage === "policy" && !policyChecked) {
          const result = await runPracticePolicy(ctx, { planId: row.initialPlanId, groupId, confirm });
          if (result.status === "checked" && "planId" in result && typeof result.planId === "string") {
            await changeGroupRow(ctx, groupId, row, { status: "checked", reason: null, planId: result.planId });
          } else {
            await changeGroupRow(ctx, groupId, row, { status: result.status, reason: "reason" in result ? result.reason ?? null : null });
          }
        }
        if (stage === "start" && policyChecked) {
          const result = await runPracticeStart(ctx, { planId: row.planId, groupId, confirm, approveOnly: true });
          await changeGroupRow(ctx, groupId, row, { status: result.status === "approved" ? "queued" : result.status, reason: "reason" in result ? result.reason ?? null : null });
        }
      } catch (error) {
        await changeGroupRow(ctx, groupId, row, { status: "error", reason: safeCode(error) }).catch(() => undefined);
      }
    }
    if (stage === "start") await continueGroup(ctx, groupId, true, acceptLeftovers ? filter : null);
  } finally {
    await gate.release();
  }
  return writeGroupReport(ctx, groupId, false);
}

/**
 * 동의를 받아 둔 행을 차례로 시작한다. 감독자도 부르므로 확인창을 띄우지 않는다(저장된 승인이 지금 조건과 맞지 않으면 그 행은 동의를 다시 받는다).
 * 새 예약 직전에 같은 접수의 앞 회차가 띄운 작성자가 끝났는지 다시 본다. 직접 띄운 프로그램이 끝난 증거가 없으면 기다리고, 그 프로그램이 띄운 바깥 자식만 확인하지 못했으면
 * 그 사유를 적고 기다린다. 바깥 자식의 불확실성은 사용자가 받아들인다고 밝힌 사람의 시작만, 그때 고른 도구(acceptFor)의 행에서만 넘는다(저장해 둔 표시로 넘지 않아, 앞 응답을 받지 못한 재시도가 넘지 않는다).
 * 다른 회차가 진행 중이거나 상태를 알 수 없으면 사유만 적고 멈춘다(다른 회차의 번호를 이 행에 넣지 않는다). 그 회차가 끝난 뒤 start --group을 다시 부르면 잇는다.
 * 예약을 만들기 전에 난 오류는 그 행에만 적고 다음 행을 잇는다
 */
async function continueGroup(ctx: PracticeContext, groupId: string, manual: boolean, acceptFor: PracticeTool | null = null): Promise<void> {
  const current = await loadGroup(ctx.stateDir, groupId);
  if (current === null) return;
  const index = await readPracticeIndex(ctx.stateDir);
  for (const row of current.rows) {
    const exam = index.exams.find(entry => entry.planId === row.planId);
    // 이미 시작한 회차는 앞선 시도가 조건이 바뀌어 멈췄어도 사람이 다시 부르면 다시 본다(설정을 되돌렸으면 이어진다)
    const resumable = row.status === "waiting_for_cleanup" || (row.status === "stale" && exam !== undefined);
    if (row.status !== "queued" && row.status !== "started" && row.status !== "launch_failed" && !(manual && resumable)) continue;
    if (exam && !ACTIVE_EXAM_PHASES.includes(exam.phase)) {
      await changeGroupRow(ctx, groupId, row, { status: exam.phase, examId: exam.examId });
      continue;
    }
    if (exam === undefined) {
      const writers = await earlierWriters(ctx, current, row, index);
      const accepted = writers === "settled" || (manual && acceptFor === row.tool && writers === "children_unverified");
      if (!accepted) {
        await changeGroupRow(ctx, groupId, row, { status: "waiting_for_cleanup", reason: writers === "running" ? "earlier_writer_running" : "writer_exit_unconfirmed" });
        return;
      }
    }
    let result;
    try {
      result = await runPracticeStart(ctx, { planId: row.planId, groupId, confirm: true, noDialog: true });
    } catch (error) {
      await changeGroupRow(ctx, groupId, row, { status: "error", reason: safeCode(error) });
      // 예약이 생기기 전에 난 오류면 다른 도구는 이어 간다
      if ((await readPracticeIndex(ctx.stateDir)).exams.some(entry => entry.planId === row.planId)) return;
      continue;
    }
    if (result.status === "busy" || result.status === "locked" || result.status === "broken") {
      await changeGroupRow(ctx, groupId, row, { reason: result.status === "busy" ? "other_exam_running" : result.status === "locked" ? "storage_busy" : "state_unknown" });
      return;
    }
    if (result.status === "started" || result.status === "launch_failed") {
      const examId = "examId" in result && typeof result.examId === "string" ? result.examId : null;
      await changeGroupRow(ctx, groupId, row, { status: result.status, examId, reason: result.status === "launch_failed" ? "launch_failed" : null });
      return;
    }
    await changeGroupRow(ctx, groupId, row, { status: result.status, reason: "reason" in result ? result.reason ?? null : null });
  }
}

/**
 * 접수의 도구(하나 또는 모두)를 취소한다. 2교시 잠금 안에서 행을 먼저 취소하고 그 회차에 취소를 적는다(감독자는 기동 직전에 같은 잠금 안에서 둘 다 보므로,
 * 그 사이에 끊겨도 더 띄우지 않는다). 연결만 남은 예약은 취소된 회차로 닫는다. 감독자가 없는 회차의 마무리는 settleCancel이 한다.
 * 다시 불러도 같은 결과다(이미 취소한 행도 회차 쪽을 다시 확인한다)
 */
async function cancelGroup(ctx: PracticeContext, groupId: string, tool: PracticeTool | null, all: boolean) {
  const group = await loadGroup(ctx.stateDir, groupId);
  if (group === null) return { status: "missing" };
  if (!all && tool === null && group.rows.length > 1) return { status: "cancel_target_required" };
  if (tool !== null && !group.rows.some(row => row.tool === tool)) return { status: "missing_tool" };
  const matches = (row: GroupRow): boolean => (all || tool === null || row.tool === tool) && row.status !== "unsupported";
  const lock = await takePracticeLock(ctx.stateDir);
  if (lock === null) return { status: "locked" };
  const at = iso(ctx);
  const cancellations: { tool: PracticeTool; examId: string | null; status: PlanCancel["state"] | "launch_failed" }[] = [];
  let grading: string[] = [];
  try {
    const index = await readPracticeIndex(ctx.stateDir);
    grading = index.exams.filter(exam => exam.phase === "grading" && group.rows.some(row => matches(row) && row.planId === exam.planId)).map(exam => exam.examId);
    // 이미 끝났거나 채점에 들어간 회차(완료·미측정·채점 중)의 행은 그대로 둔다(직접 취소와 같은 경계). 취소로 끝난 회차의 행은 취소로 맞춘다
    const finished = (row: GroupRow): boolean => index.exams.some(exam => exam.planId === row.planId && (exam.phase === "grading" || (!ACTIVE_EXAM_PHASES.includes(exam.phase) && exam.phase !== "cancelled")));
    if (!(await lock.held())) return { status: "locked" };
    const updated = await updateGroupRows(ctx.stateDir, groupId, rows => rows.map(row => (matches(row) && !finished(row) ? { ...row, status: "cancelled", reason: "user_cancelled" } : row)));
    if (updated === null) return { status: "locked" };
    for (const row of updated.rows.filter(entry => matches(entry) && entry.status === "cancelled")) {
      const outcome = await cancelPlanExamLocked(ctx.stateDir, row.planId, at, lock.held);
      cancellations.push({ tool: row.tool, examId: outcome.examId, status: outcome.state });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOCKLOST") return { status: "locked" };
    throw error;
  } finally {
    await lock.release();
  }
  for (const entry of cancellations) if (entry.status === "requested" && entry.examId !== null) entry.status = (await settleCancel(ctx, entry.examId)).state;
  // 채점에 들어간 회차는 취소하지 않지만, 감독자가 끊겼으면 채점을 마저 끝내게 한다
  for (const examId of grading) await ensureSupervisor(ctx, examId).catch(() => undefined);
  return { ...(await writeGroupReport(ctx, groupId, false)), cancellations };
}

/**
 * 성적표 JSON·HTML을 다시 쓰고(open이면 연다) 행마다 다음 명령을 낸다.
 * 게시 차례를 먼저 잡고, 2교시 잠금은 원장을 읽어 화면을 만드는 동안만 쥔다(느린 디스크 쓰기가 취소·기동을 막지 않게). 차례대로 쓰므로 먼저 그린 화면이 나중 화면을 덮지 않는다.
 * 다른 쪽이 오래 쓰고 있어 차례를 받지 못하면 화면은 만들되 쓰지 않는다(조회·취소 응답은 원장에서 바로 나오고, 쓰던 쪽이 끝나면 다음 갱신이 다시 그린다)
 */
export async function writeGroupReport(ctx: ViewContext, groupId: string, open: boolean) {
  const order = await takeReportLock(ctx.stateDir);
  let result;
  try {
    const lock = await takePracticeLock(ctx.stateDir);
    if (lock === null) return { status: "locked", reportPath: null };
    let built;
    try {
      built = await buildPracticeReport(ctx, groupId);
    } finally {
      await lock.release();
    }
    result = await publishPracticeReport(ctx, built, order !== null && (await order.held()));
  } finally {
    await order?.release();
  }
  if (result.reportPath === null) return result;
  const opened = open ? await (ctx.hooks?.openReport ?? openInBrowser)(result.reportPath, ctx.environment?.platform ?? process.platform) : false;
  return { ...result, opened, ...(open && !opened ? { notice: "report_unopened" } : {}) };
}

/** 같은 계획으로는 다시 불러도 이어 갈 수 없는 상태. 비용 상한은 계획에 들어 있고, 재시험 기회는 원시험마다 한 번이며, 만료된 원시험은 되살아나지 않는다 */
const FINAL_ROW_STATUSES = ["cancelled", "unsupported", "stale", "superseded", "cost_cap_unenforceable", "cost_cap_unknown", "retest_already_used", "retest_source_not_done", "retest_source_expired", "retest_source_missing_result"];

/**
 * 접수 행을 이어 갈 명령. 취소·미지원이거나 새 계획이 필요한 행은 없다.
 * 앞 도구가 띄운 다른 프로그램만 확인하지 못해 기다리는 행은 다시 확인해도 풀리지 않으므로, 사용자가 그래도 이어 가겠다고 할 때 쓰는 명령을 보인다
 */
function nextFor(groupId: string, row: GroupRow, policyChecked: boolean): string | null {
  if (FINAL_ROW_STATUSES.includes(row.status)) return null;
  const command = `practice ${policyChecked ? "start" : "policy"} --group ${groupId} --tool ${row.tool} --confirm`;
  return policyChecked && row.status === "waiting_for_cleanup" && row.reason === "writer_exit_unconfirmed" ? `${command} --accept-leftovers` : command;
}

/** 성적표의 행과 화면을 만든다(쓰지는 않는다). 회차는 그 행의 계획에서 나온 것만 잇는다. 보일 것이 없으면 null이다 */
async function buildPracticeReport(ctx: ViewContext, id: string) {
  const legacy = isPracticeId(id) ? await loadExam(ctx.stateDir, id) : null;
  const legacyPlan = legacy === null ? null : await loadPlan(ctx.stateDir, legacy.planId);
  const candidate = legacyPlan?.conditions.groupId ?? id;
  const group = isGroupId(candidate) ? await loadGroup(ctx.stateDir, candidate) : null;
  if (group === null && legacy === null) return null;
  const groupId = group?.groupId ?? id;
  const index = await readPracticeIndex(ctx.stateDir);
  const rows: GroupRow[] = group?.rows ?? [{ tool: legacyPlan?.conditions.tool ?? "codex", initialPlanId: legacy!.planId, planId: legacy!.planId, examId: legacy!.examId, status: legacy!.phase, reason: legacy!.reason }];
  const summaries = await Promise.all(rows.map(async (row): Promise<PracticeReportRow> => {
    const blank: PracticeReportRow = { tool: row.tool, examId: null, phase: "unmeasured", reason: "record_unreadable", items: [], total: null, measured: null, of: null, expiry: null, usage: null, usageItems: null, progress: null, exitUnconfirmed: 0, next: null };
    try {
      // 행에 적힌 회차는 그 행의 계획에서 나온 것일 때만 쓴다. 아니면 계획으로 찾는다
      const exam = index.exams.find(entry => entry.examId === row.examId && entry.planId === row.planId) ?? index.exams.find(entry => entry.planId === row.planId);
      const plan = await loadPlan(ctx.stateDir, row.planId);
      // 시작하지 않은 계획은 만든 지 90일이 지나면 지워진다. 정책 확인을 다시 시작할 처음 계획까지 없으면 어떤 명령으로도 이을 수 없다
      const planless = plan === null && (await loadPlan(ctx.stateDir, row.initialPlanId)) === null;
      const next = group === null ? null : nextFor(group.groupId, row, plan?.conditions.policy.status === "checked");
      // 회차가 있었는데(행에 번호가 있거나 끝난 상태) 보관 기한이 지나 지워졌거나 계획이 지워졌으면 기록 없음이다. 옛 행 상태나 다시 시작 명령으로 되살리지 않는다. 기한이 지났는데 지우지 못한 회차도 지워진 것과 같다
      const gone = exam === undefined
        ? row.examId !== null || ["done", "unmeasured"].includes(row.status) || (planless && !FINAL_ROW_STATUSES.includes(row.status))
        : retentionOf(exam, ctx.nowMs()) === "gone";
      if (gone) return { ...blank, phase: "missing", reason: null };
      if (exam === undefined) {
        // 기다리는 회차가 멈춰 있으면 사용자가 그 번호로 상태를 보고 잇거나 취소해야 이 행도 풀린다
        const waitingFor = row.reason === "other_exam_running" ? activeExamId(index, groupId) : null;
        return { ...blank, phase: reportCode(row.status), reason: reportReason(row.reason), next, ...(waitingFor === null ? {} : { waitingFor }) };
      }
      const examId = exam.examId;
      const status = await runPracticeStatus(ctx, examId);
      const result = await runPracticeResult(ctx, examId);
      const { items, expired } = await shownItems(ctx, exam);
      const detail = result.status === "ok" && "view" in result ? result.view : null;
      const active = ACTIVE_EXAM_PHASES.includes(exam.phase);
      const cancelling = active && "cancelRequestedAt" in status && status.cancelRequestedAt !== null;
      const phase = result.status === "expired" ? "expired" : result.status === "missing" ? "missing" : cancelling ? "cancelling" : exam.phase;
      // 띄우기 전에 닫은 예약처럼 문항도 성적도 없는 취소는 성적이 사라진 것이 아니다
      const cancelledEmpty = result.status === "missing_result" && exam.phase === "cancelled" && items.length === 0;
      // 감독자가 끊긴 회차는 진행 중으로만 보이지 않게 멈췄다고 하고 이어 가는 명령을 보인다. 취소를 적었거나 조건이 바뀌어 이을 수 없으면 취소 명령이다
      const stopped = await supervisorStopped(ctx, exam);
      const recovery = recoveryOf(exam, plan);
      const reason = stopped && row.status !== "launch_failed" ? (row.status === "stale" ? "stale" : "supervisor_stopped")
        : cancelledEmpty ? "user_cancelled" : result.status === "missing_result" || result.status === "missing" ? "missing_result" : result.status === "unmeasured" && "reason" in result ? result.reason ?? null : row.reason;
      const summaryExpiry = result.status === "expired" && "summary" in result && result.summary !== undefined ? expiryOf(result.summary.finishedAt) : null;
      const runs = Math.max(1, Math.min(plan?.conditions.runs ?? 1, 2));
      const done = items.filter(item => !["registered", "delivered", "pending"].includes(item.phase)).length;
      const stored = detail === null ? null : await loadResult(ctx.stateDir, examId);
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
        progress: expired ? null : { done: Math.min(done, 3 * runs), total: 3 * runs },
        // 진행 중인 문항의 응시 프로그램은 아직 도는 것이 정상이라 끝난 회차만 센다
        exitUnconfirmed: active ? 0 : items.filter(writerMayRemain).length,
        // 진행 중인 회차는 감독자가 잇는다. 감독자를 띄우지 못했거나 끊긴 행만 명령을 보인다
        next: stopped ? ((row.status === "stale" ? undefined : recovery.resume) ?? recovery.cancel) : active && row.status === "launch_failed" ? next : null,
      };
    } catch {
      return blank;
    }
  }));
  if (summaries.every(row => row.phase === "missing")) return null;
  const reportPath = group === null ? join(practiceDir(ctx.stateDir), "views", groupId + ".html") : groupReportPath(ctx.stateDir, groupId);
  return { groupId, group: group !== null, rows: summaries, reportPath, html: practiceReportHtml({ id: groupId, lang: ctx.lang, asOf: iso(ctx), rows: summaries }) };
}

/** 정리(clean)가 만료된 성적을 뺀 성적표를 만든다(접수 번호나 접수 없는 회차 번호). 정리 명령에는 언어가 없어 접수나 그 계획의 언어로 그린다. 쓰는 때는 prepareReport와 같다 */
export async function prepareStoredReport(stateDir: string, nowMs: number, id: string): Promise<(() => Promise<boolean>) | null> {
  // 접수의 언어는 접수에 있다. 행의 계획은 회차와 함께 먼저 지워질 수 있어 거기서 읽지 않는다
  const group = isGroupId(id) ? await loadGroup(stateDir, id) : null;
  const exam = isPracticeId(id) ? await loadExam(stateDir, id) : null;
  const plan = exam === null ? null : await loadPlan(stateDir, exam.planId);
  return prepareReport({ stateDir, lang: group?.lang ?? plan?.conditions.lang ?? "en", nowMs: () => nowMs }, id);
}

/**
 * 정리가 쓸 성적표를 만든다(보일 것이 없으면 null). 2교시 잠금을 쥔 쪽에서 부르고, 돌려준 함수는 잠금을 놓은 뒤 게시 차례 안에서 불러 쓴다(쓰면 true).
 * 정리는 이것으로 만료된 성적을 뺀 화면을 다시 쓴다
 */
export async function prepareReport(ctx: ViewContext, id: string): Promise<(() => Promise<boolean>) | null> {
  const built = await buildPracticeReport(ctx, id);
  if (built === null) return null;
  return async () => (await publishPracticeReport(ctx, built, true)).reportPath !== null;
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

/**
 * 1교시 결과 화면에 붙일 2교시 성적표. 보관 기한(90일) 안의 가장 최근 접수나 단독 회차(만든 시각, 같으면 번호 차례)를 저장된 사실로 다시 그린다.
 * save면 상태 폴더의 성적표를 다시 쓰고 결과 폴더에서 가는 상대 경로를 준다. 아니면 쓰지 않고 HTML만 준다(저장 없는 점검이 임시 출력 옆에 둔다). 없으면 null이다
 */
export async function practiceLink(ctx: ViewContext, save: boolean): Promise<{ href: string | null; html: string } | null> {
  const index = await readPracticeIndex(ctx.stateDir);
  const now = ctx.nowMs();
  const fresh = (createdAt: string): boolean => now < Date.parse(createdAt) + SUMMARY_KEEP_MS;
  const groupOf = (planId: string): string | undefined => index.plans.find(plan => plan.planId === planId)?.conditions.groupId;
  // 회차의 요약은 끝난 뒤(끝나지 않았으면 만든 뒤) 90일까지 있다
  const live = (exam: ExamRecord): boolean => fresh(exam.finishedAt ?? exam.createdAt);
  const candidates = [
    // 접수는 만든 지 90일 안이거나, 그 회차 가운데 요약 보관 기한(끝난 뒤 90일) 안의 것이 남았으면 후보다
    ...(await listGroups(ctx.stateDir)).filter(group => fresh(group.createdAt) || index.exams.some(exam => groupOf(exam.planId) === group.groupId && live(exam))).map(group => ({ id: group.groupId, at: group.createdAt })),
    ...index.exams.filter(exam => groupOf(exam.planId) === undefined && live(exam)).map(exam => ({ id: exam.examId, at: exam.createdAt })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (a.id < b.id ? 1 : -1));
  if (candidates.length === 0) return null;
  const first = async () => {
    for (const candidate of candidates) {
      const built = await buildPracticeReport(ctx, candidate.id);
      if (built !== null) return built;
    }
    return null;
  };
  if (!save) {
    const built = await first();
    return built === null ? null : { href: null, html: built.html };
  }
  // 성적표 쓰기와 같은 차례: 게시 차례를 먼저 잡고, 2교시 잠금은 화면을 만드는 동안만 쥔다.
  // 차례를 받지 못했거나 쓰지 못했으면 새로 쓰지 않는다. 그래도 앞서 쓴 그 성적표가 있으면 링크는 둔다(차례를 쥔 쪽이 곧 다시 쓰고, 화면에 갱신 시각이 있다)
  const order = await takeReportLock(ctx.stateDir);
  try {
    const lock = await takePracticeLock(ctx.stateDir);
    if (lock === null) return null;
    let built;
    try {
      built = await first();
    } finally {
      await lock.release();
    }
    if (built === null) return null;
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

/** 명령 하나를 돌려 표준 출력에 낼 것과 종료 코드를 돌려준다. 오류는 코드만 낸다(메시지에 경로·비밀이 섞이지 않게) */
export async function runPractice(args: PracticeArgs, ctx: PracticeContext): Promise<{ code: number; body: unknown }> {
  try {
    // 시작·조회 때 보관 기한이 지난 자료를 지운다(못 지워도 조회는 만료분을 보이지 않는다)
    if (args.sub === "plan" || args.sub === "start" || args.sub === "status" || args.sub === "result") await prunePractice(ctx.stateDir, ctx.nowMs(), { tmpRoot: ctx.tmpdir, prepareReport: (id) => prepareReport(ctx, id) }).catch(() => null);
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
        const view: { reportPath: string | null; opened?: boolean; notice?: string } = await writeGroupReport(ctx, args.examId, true);
        return { code: 0, body: { ...body, reportPath: view.reportPath, opened: view.opened ?? false, ...(view.notice === undefined ? {} : { notice: view.notice }) } };
      }
      case "supervise":
        return { code: 0, body: await runPracticeSupervise(ctx, args.examId, args.token) };
    }
  } catch (error) {
    return { code: 1, body: { error: { code: safeCode(error) } } };
  }
}

/** 보관 기한(30일) 안의 가장 최근 성적의 번호·날짜. 읽기만 하고 아무것도 만들지 않는다 */
export async function latestPracticeResult(stateDir: string, nowMs: number): Promise<{ examId: string; finishedAt: string } | null> {
  const index = await readPracticeIndex(stateDir);
  const done = index.exams.filter((exam) => (exam.phase === "done" || exam.phase === "cancelled") && exam.finishedAt !== null).sort((a, b) => Date.parse(b.finishedAt!) - Date.parse(a.finishedAt!) || (a.examId < b.examId ? 1 : -1));
  for (const exam of done) {
    const result = await loadResult(stateDir, exam.examId);
    if (result === null) continue;
    try {
      resultView(result, "en");
    } catch {
      continue;
    }
    const expiry = expiryOf(result.finishedAt);
    if (expiry === null || Date.parse(expiry.detailUntil) <= nowMs) continue;
    return { examId: exam.examId, finishedAt: result.finishedAt };
  }
  return null;
}
