// aq practice: 2교시 실전 시험 명령(plan·policy·start·public·status·cancel·result)과 감독자 내부 모드(supervise). 동의는 확인창으로만 받고 결과는 JSON과 한·영 글로 낸다
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { codexPolicyQuery, type Runner } from "../practice/codex.ts";
import { defaultDialog, dialogRequest, runPolicyStep, runStartStep, START_CONSENT, POLICY_CONSENT, type Dialog, type PolicyQuery } from "../practice/consent.ts";
import { conditionsFrom, costCapEnforcement, expectedLoad, makeLocalPlan, parseCostCap, readLocalFacts, unsupportedReason, type LocalFacts, type PlanEnvironment } from "../practice/plan.ts";
import { requestPublic } from "../practice/public.ts";
import { expiryOf, resultView } from "../practice/result.ts";
import { loadSummary, prunePractice } from "../practice/retention.ts";
import { examDir, isPracticeId, loadExam, loadItems, loadPlan, planFingerprint, readPracticeIndex, takeFileLock } from "../practice/state.ts";
import { loadResult, requestCancel, superviseExam } from "../practice/supervisor.ts";
import type { ExamRecord, PlanRecord, PracticeLang } from "../practice/types.ts";
import { isAlive, writeDurable } from "../tune/work.ts";

/** 시험이 바꿔 끼우는 것. 주지 않으면 실제 확인창·실제 Codex·분리한 감독자 프로세스다 */
export interface PracticeHooks {
  dialog?: Dialog;
  /** 응시 CLI 실행 경계(감독자의 Codex exec) */
  codexRun?: Runner;
  /** 정책 조회(주지 않으면 실제 Codex 앱 서버) */
  policyQuery?: PolicyQuery;
  /** 감독자를 띄운다(주지 않으면 분리한 Node 프로세스) */
  launchSupervisor?: (examId: string, token: string) => Promise<void>;
  publicTimeoutMs?: number;
}

export interface PracticeContext {
  environment: PlanEnvironment;
  stateDir: string;
  tmpdir: string;
  nowMs: () => number;
  lang: PracticeLang;
  entryFile: string;
  cwd: string;
  hooks: PracticeHooks;
}

const iso = (ctx: PracticeContext): string => new Date(ctx.nowMs()).toISOString();

/** 계획을 만들 때 확인하지 못한 구성 요소의 안내 줄 */
export function notesFrom(facts: LocalFacts, lang: PracticeLang): string[] {
  const out: string[] = [];
  const c = facts.config;
  if (c.hooks.sources > 0) out.push(lang === "ko" ? `훅 ${c.hooks.sources}곳${c.hooks.sessionStart ? "(시작 훅 있음)" : ""}: 동작은 확인하지 못함` : `Hooks in ${c.hooks.sources} place(s)${c.hooks.sessionStart ? " (session start hook)" : ""}: behavior not verified`);
  if (c.mcpServers > 0) out.push(lang === "ko" ? `MCP 서버 ${c.mcpServers}개: 동작은 확인하지 못함` : `${c.mcpServers} MCP server(s): behavior not verified`);
  if (c.allowRules > 0) out.push(lang === "ko" ? `명령 허용 규칙 ${c.allowRules}개: 샌드박스 밖에서 실행될 수 있음` : `${c.allowRules} command allow rule(s): may run outside the sandbox`);
  if (facts.shell.unverifiedArgs.length > 0) out.push(lang === "ko" ? `확인하지 않은 셸 인수 ${facts.shell.unverifiedArgs.join(" ")}: 넘기지 않음` : `Unverified shell arguments ${facts.shell.unverifiedArgs.join(" ")}: not passed`);
  out.push(lang === "ko" ? "플러그인이 싣는 훅·MCP는 확인하지 못함" : "Hooks and MCP servers from plugins are not verified");
  return out;
}

/** 지금 로컬 조건으로 이 계획의 지문을 다시 계산한다(정책을 확인한 계획은 확인한 버전·정책을 그대로 얹는다) */
async function currentFor(ctx: PracticeContext, plan: PlanRecord): Promise<{ fingerprint: string; blocked: string | null; notes: string[] }> {
  const facts = await readLocalFacts(ctx.environment);
  const base = conditionsFrom(facts, { lang: plan.conditions.lang, runs: plan.conditions.runs, costCap: plan.conditions.costCap, retestOf: plan.conditions.retestOf });
  const conditions = plan.conditions.policy.status === "checked" ? { ...base, executable: { ...base.executable, version: plan.conditions.executable.version }, policy: plan.conditions.policy } : base;
  return { fingerprint: planFingerprint(conditions), blocked: unsupportedReason(facts, ctx.environment.platform), notes: notesFrom(facts, ctx.lang) };
}

/** 계획에 보이는 설정 값: 알려진 값이면 그대로, 아니면 other로 바꿔 원문(경로 같은 것)이 섞이지 않게 한다 */
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];
const APPROVALS = ["untrusted", "on-failure", "on-request", "never"];
const SANDBOXES = ["read-only", "workspace-write", "danger-full-access"];
const REVIEWERS = ["user", "auto_review"];
const WINDOWS_SANDBOXES = ["elevated", "unelevated", "mxc"];
const MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const known = (value: string | null, list: readonly string[]): string | null => (value === null ? null : list.includes(value) ? value : "other");
const shown = (value: string | null, shape: RegExp): string | null => (value === null ? null : shape.test(value) ? value : "other");

/** 같은 원시험의 재시험이 이미 시작(예약)됐는지. 이 계획 말고 같은 원시험을 가리키는 계획의 회차가 있으면 참이다 */
async function retestTaken(ctx: PracticeContext, plan: PlanRecord): Promise<boolean> {
  if (plan.conditions.retestOf === null) return false;
  const index = await readPracticeIndex(ctx.stateDir);
  const siblings = new Set(index.plans.filter((other) => other.planId !== plan.planId && other.conditions.retestOf === plan.conditions.retestOf).map((other) => other.planId));
  return index.exams.some((exam) => siblings.has(exam.planId));
}

export async function runPracticePlan(ctx: PracticeContext, options: { tools: string; maxCost: string | null; retestOf: string | null }) {
  if (options.tools !== "codex") return { status: "unsupported_tool" };
  const cap = parseCostCap(options.maxCost);
  if (cap === "invalid") return { status: "invalid_cost_cap" };
  let runs = 1;
  if (options.retestOf !== null) {
    // 재시험은 끝난 원시험에 한 번(2회)만 만든다
    const original = isPracticeId(options.retestOf) ? await loadExam(ctx.stateDir, options.retestOf) : null;
    if (original === null || original.phase !== "done") return { status: "retest_source_not_done" };
    if ((await loadResult(ctx.stateDir, original.examId)) === null) return { status: (await loadSummary(ctx.stateDir, original.examId)) === null ? "retest_source_missing_result" : "retest_source_expired" };
    const originalPlan = await loadPlan(ctx.stateDir, original.planId);
    if (originalPlan === null || originalPlan.conditions.retestOf !== null) return { status: "retest_source_is_retest" };
    const index = await readPracticeIndex(ctx.stateDir);
    if (index.plans.some((plan) => plan.conditions.retestOf === options.retestOf && plan.supersededBy === null && index.exams.some((exam) => exam.planId === plan.planId))) return { status: "retest_already_used" };
    runs = 2;
  }
  const local = await makeLocalPlan(ctx.stateDir, ctx.environment, { lang: ctx.lang, runs, costCap: cap, retestOf: options.retestOf }, { nowMs: ctx.nowMs() });
  const facts = local.facts;
  return {
    status: local.unsupported === null ? "planned" : "unsupported",
    unsupported: local.unsupported,
    planId: local.plan.planId,
    tool: "codex",
    os: facts.os,
    executable: facts.executable.path === null ? null : facts.executable.path.replace(/^.*[\\/]/, ""),
    shell: { verifiedArgs: facts.shell.verifiedArgs, unverifiedArgs: facts.shell.unverifiedArgs },
    settings: { status: facts.config.status, model: shown(facts.config.model, MODEL_SHAPE), effort: known(facts.config.effort, EFFORTS), approval: known(facts.config.approval, APPROVALS), sandbox: known(facts.config.sandbox, SANDBOXES), reviewer: known(facts.config.reviewer, REVIEWERS), windowsSandbox: known(facts.config.windowsSandbox, WINDOWS_SANDBOXES), mcpServers: facts.config.mcpServers, hooks: facts.config.hooks, allowRules: facts.config.allowRules, personalInstructions: facts.config.personalInstructions },
    policy: "pending",
    runs,
    load: { sessions: local.load.sessions, solveMinutes: local.load.solveMs / 60_000, totalMinutes: local.load.totalMs / 60_000, usage: local.load.usage },
    costCap: { requested: cap, enforcement: costCapEnforcement("codex", cap) },
    text: { consent: POLICY_CONSENT[ctx.lang], notes: notesFrom(facts, ctx.lang) },
    next: local.unsupported === null ? `practice policy --plan ${local.plan.planId} --confirm` : null,
  };
}

export async function runPracticePolicy(ctx: PracticeContext, options: { planId: string; confirm: boolean }) {
  if (!options.confirm) return { status: "confirm_required" };
  const plan = isPracticeId(options.planId) ? await loadPlan(ctx.stateDir, options.planId) : null;
  if (plan === null) return { status: "missing" };
  const current = await currentFor(ctx, plan);
  const facts = await readLocalFacts(ctx.environment);
  const policyCwd = await mkdtemp(join(ctx.tmpdir, "aq-practice-policy-"));
  try {
    const query = ctx.hooks.policyQuery ?? codexPolicyQuery({ env: ctx.environment.env as NodeJS.ProcessEnv, cwd: policyCwd, allowRules: facts.config.allowRules, platform: ctx.environment.platform, run: ctx.hooks.codexRun });
    const outcome = await runPolicyStep({ stateDir: ctx.stateDir, planId: plan.planId, dialog: ctx.hooks.dialog ?? defaultDialog(ctx.environment.platform), query, clock: { nowMs: ctx.nowMs() }, lang: ctx.lang, currentFingerprint: async () => (await currentFor(ctx, plan)).fingerprint, notes: current.notes, blocked: current.blocked });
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

/** 지금 감독자를 띄워야 하는지: 살아 있는 감독자(감독자 잠금의 주인)가 있으면 running, 아직 쓰지 않은 최근 기동 표식이 있으면 pending이다 */
async function launchState(ctx: PracticeContext, examId: string): Promise<"launched" | "running" | "pending"> {
  try {
    const lock = JSON.parse(await readFile(join(examDir(ctx.stateDir, examId), "supervisor.lock"), "utf8")) as { pid?: unknown };
    if (typeof lock.pid === "number" && isAlive(lock.pid)) return "running";
  } catch {
    // 잠금이 없거나 읽지 못했다
  }
  try {
    const launch = JSON.parse(await readFile(launchPath(ctx.stateDir, examId), "utf8")) as { at?: unknown; used?: unknown };
    const at = typeof launch.at === "string" ? Date.parse(launch.at) : Number.NaN;
    if (launch.used === false && Number.isFinite(at) && ctx.nowMs() - at < LAUNCH_PENDING_MS) return "pending";
  } catch {
    // 표식이 없다
  }
  return "launched";
}

/** 오류 코드는 정해 둔 것만 내보낸다 */
const SAFE_CODES = new Set(["EACCES", "EPERM", "ENOENT", "EBUSY", "ENOSPC", "EEXIST", "EISDIR", "ENOTDIR", "EMFILE", "ENFILE", "ETIMEDOUT", "EROFS", "EIO"]);
const safeCode = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && SAFE_CODES.has(code) ? code : "unexpected";
};

export async function runPracticeStart(ctx: PracticeContext, options: { planId: string; confirm: boolean }) {
  if (!options.confirm) return { status: "confirm_required" };
  const plan = isPracticeId(options.planId) ? await loadPlan(ctx.stateDir, options.planId) : null;
  if (plan === null) return { status: "missing" };
  const current = await currentFor(ctx, plan);
  if (await retestTaken(ctx, plan)) return { status: "retest_already_used" };
  // 지문 재확인은 시작 예약을 저장하는 잠금 안에서도 불린다. 같은 원시험의 재시험이 그새 예약됐으면 지문이 맞지 않아 예약하지 않는다
  const fingerprint = async (): Promise<string> => ((await retestTaken(ctx, plan)) ? "retest-already-used" : (await currentFor(ctx, plan)).fingerprint);
  const outcome = await runStartStep({ stateDir: ctx.stateDir, planId: plan.planId, currentFingerprint: fingerprint, dialog: ctx.hooks.dialog ?? defaultDialog(ctx.environment.platform), clock: { nowMs: ctx.nowMs() }, lang: ctx.lang, notes: current.notes, blocked: current.blocked });
  if (outcome.status === "consent_required" && (await retestTaken(ctx, plan))) return { status: "retest_already_used" };
  if (outcome.status !== "started") return outcome;
  const exam = await loadExam(ctx.stateDir, outcome.examId);
  // 끝나지 않은 회차면 감독자를 띄운다(처음이거나 끊긴 감독자를 다시 잇는다). 살아 있는 감독자나 아직 쓰지 않은 최근 기동 표식이 있으면 다시 띄우지 않는다
  let supervisor: "launched" | "running" | "pending" | "finished" = "finished";
  if (exam !== null && (exam.phase === "reserved" || exam.phase === "running" || exam.phase === "grading")) {
    // 기동 결정·표식 쓰기·기동을 회차별 기동 잠금 안에서 한 번에 한다(동시에 불려도 기동은 하나)
    const gate = await takeFileLock(join(examDir(ctx.stateDir, outcome.examId), "launch.lock"), { waitMs: 0 });
    supervisor = gate === null ? "pending" : await launchState(ctx, outcome.examId);
    try {
    if (supervisor === "launched") {
      const token = randomBytes(16).toString("hex");
      await writeDurable(launchPath(ctx.stateDir, outcome.examId), JSON.stringify({ token, at: iso(ctx), used: false }));
      try {
        await (ctx.hooks.launchSupervisor ?? defaultLauncher(ctx))(outcome.examId, token);
      } catch (error) {
        // 회차는 예약된 채 둔다. 같은 명령을 다시 부르면 다시 띄운다
        await writeDurable(launchPath(ctx.stateDir, outcome.examId), JSON.stringify({ token: null, at: iso(ctx), used: true })).catch(() => undefined);
        return { status: "launch_failed", examId: outcome.examId, code: safeCode(error), next: { retry: `practice start --plan ${plan.planId} --confirm` } };
      }
    }
    } finally {
      await gate?.release();
    }
  }
  return { ...outcome, supervisor, sessions: 3 * plan.conditions.runs, next: { status: `practice status ${outcome.examId}`, cancel: `practice cancel ${outcome.examId}` } };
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
  const facts = await readLocalFacts(ctx.environment);
  const outcome = await superviseExam({
    setting: { codexVersion: plan.conditions.executable.version, model: shown(facts.config.model, MODEL_SHAPE), effort: known(facts.config.effort, EFFORTS), sandbox: known(facts.config.sandbox, SANDBOXES), reviewer: known(facts.config.reviewer, REVIEWERS), windowsSandbox: known(facts.config.windowsSandbox, WINDOWS_SANDBOXES), os: facts.os, lang: plan.conditions.lang, configFingerprint: plan.conditions.configFingerprint, policyFingerprint: plan.conditions.policy.fingerprint, approval: "never" },
    stateDir: ctx.stateDir,
    examId,
    env: ctx.environment.env as NodeJS.ProcessEnv,
    homedir: ctx.environment.homedir,
    currentFingerprint: async () => (await currentFor(ctx, plan)).fingerprint,
    publicCommand: `node "${ctx.entryFile}" practice public`,
    tmpRoot: ctx.tmpdir,
    run: ctx.hooks.codexRun,
    now: ctx.nowMs,
  });
  return outcome.status === "done" || outcome.status === "cancelled" ? { status: outcome.status, tool: outcome.result.tool } : outcome;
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

export async function runPracticeStatus(ctx: PracticeContext, examId: string) {
  const exam = isPracticeId(examId) ? await loadExam(ctx.stateDir, examId) : null;
  if (exam === null) return { status: "missing" };
  const items = await loadItems(ctx.stateDir, examId);
  const plan = await loadPlan(ctx.stateDir, exam.planId);
  const total = 3 * (plan?.conditions.runs ?? 1);
  const active = items.find((item) => item.phase === "registered" || item.phase === "delivered") ?? null;
  const doneCount = items.filter((item) => item.phase !== "registered" && item.phase !== "delivered" && item.phase !== "pending").length;
  const position = Math.min(total, doneCount + (active === null ? 0 : 1));
  // 인도 전(준비)과 인도 뒤(풀이)를 가른다
  const working = active !== null && (active.phase === "delivered" || Boolean(active.deliveredAt));
  const text =
    active === null
      ? `Codex · ${position}/${total} · ${PHASE_TEXT[exam.phase][ctx.lang]}`
      : ctx.lang === "ko"
        ? `Codex · ${position}/${total} · ${ITEM_TEXT[active.key]!.ko} ${working ? "수정 중" : "준비 중"}`
        : `Codex · ${position}/${total} · ${working ? "working on" : "preparing"} ${ITEM_TEXT[active.key]!.en}`;
  return { status: "ok", examId, phase: exam.phase, cancelRequestedAt: exam.cancelRequestedAt, items: items.map((item) => ({ key: item.key, round: item.round ?? 1, phase: item.phase, reason: item.reason })), text };
}

export async function runPracticeCancel(ctx: PracticeContext, examId: string) {
  if (!isPracticeId(examId)) return { status: "missing" };
  return { status: await requestCancel(ctx.stateDir, examId, iso(ctx)) };
}

export async function runPracticeResult(ctx: PracticeContext, examId: string) {
  const exam = isPracticeId(examId) ? await loadExam(ctx.stateDir, examId) : null;
  if (exam === null) return { status: "missing" };
  const result = await loadResult(ctx.stateDir, examId);
  const now = ctx.nowMs();
  if (result === null) {
    // 자세한 성적을 지운 뒤에는 요약만(90일 안)
    const summary = await loadSummary(ctx.stateDir, examId);
    const until = summary === null ? null : expiryOf(summary.finishedAt);
    if (summary !== null && until !== null && Date.parse(until.summaryUntil) > now) return { status: "expired", summary: { ...summary, summaryUntil: until.summaryUntil } };
    if (exam.phase === "unmeasured") return { status: "unmeasured", reason: exam.reason };
    return { status: exam.phase === "done" || exam.phase === "cancelled" ? "missing_result" : "in_progress", phase: exam.phase };
  }
  const expiry = expiryOf(result.finishedAt);
  // 30일이 지나면 숫자 성적과 근거를 보이지 않고 날짜·도구·버전·완주 여부만, 90일이 지나면 아무것도 보이지 않는다
  if (expiry === null || Date.parse(expiry.summaryUntil) <= now) return { status: "missing" };
  if (Date.parse(expiry.detailUntil) <= now) {
    return { status: "expired", summary: { examId, finishedAt: result.finishedAt, tool: "codex", outcome: result.outcome, examRulesVersion: result.examRulesVersion, suiteVersion: result.suiteVersion, summaryUntil: expiry.summaryUntil } };
  }
  const original = result.retestOf === null ? null : await loadResult(ctx.stateDir, result.retestOf);
  const originalLive = original !== null && (expiryOf(original.finishedAt)?.detailUntil ?? "") > new Date(now).toISOString() ? original : null;
  try {
    return { status: "ok", view: resultView(result, ctx.lang, originalLive) };
  } catch {
    return { status: "missing_result", phase: exam.phase };
  }
}

/** aq practice의 인자 */
export type PracticeArgs =
  | { sub: "plan"; lang: string | null; tools: string; maxCost: string | null; retestOf: string | null }
  | { sub: "policy" | "start"; lang: string | null; planId: string; confirm: boolean }
  | { sub: "public" }
  | { sub: "status" | "cancel" | "result"; lang: string | null; examId: string }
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
  if (sub === "plan") {
    const flags = readFlags(tail, ["--lang", "--tools", "--max-cost", "--retest-of"], [], 0);
    if (flags === null) return null;
    return { sub, lang: flags.values.get("--lang") ?? null, tools: flags.values.get("--tools") ?? "codex", maxCost: flags.values.get("--max-cost") ?? null, retestOf: flags.values.get("--retest-of") ?? null };
  }
  if (sub === "policy" || sub === "start") {
    const flags = readFlags(tail, ["--lang", "--plan"], ["--confirm"], 0);
    const planId = flags?.values.get("--plan");
    if (flags === null || planId === undefined) return null;
    return { sub, lang: flags.values.get("--lang") ?? null, planId, confirm: flags.switches.has("--confirm") };
  }
  if (sub === "public") return tail.length === 0 ? { sub } : null;
  if (sub === "status" || sub === "cancel" || sub === "result") {
    const flags = readFlags(tail, ["--lang"], [], 1);
    if (flags === null) return null;
    return { sub, lang: flags.values.get("--lang") ?? null, examId: flags.positional[0]! };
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
    if (args.sub === "plan" || args.sub === "start" || args.sub === "status" || args.sub === "result") await prunePractice(ctx.stateDir, ctx.nowMs(), { tmpRoot: ctx.tmpdir }).catch(() => null);
    switch (args.sub) {
      case "plan":
        return { code: 0, body: await runPracticePlan(ctx, { tools: args.tools, maxCost: args.maxCost, retestOf: args.retestOf }) };
      case "policy":
        return { code: 0, body: await runPracticePolicy(ctx, { planId: args.planId, confirm: args.confirm }) };
      case "start":
        return { code: 0, body: await runPracticeStart(ctx, { planId: args.planId, confirm: args.confirm }) };
      case "public":
        return await runPracticePublic(ctx);
      case "status":
        return { code: 0, body: await runPracticeStatus(ctx, args.examId) };
      case "cancel":
        return { code: 0, body: await runPracticeCancel(ctx, args.examId) };
      case "result":
        return { code: 0, body: await runPracticeResult(ctx, args.examId) };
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
