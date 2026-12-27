// 2교시 두 번의 동의: 원격 정책 조회 승인과 응시 승인. 승인은 Windows 기본 확인창에서 사람이 「예」를 눌렀을 때만이고 기본은 거절이다(인수·표준 입력·환경 변수로 받지 않는다)
import { createHash } from "node:crypto";
import { join } from "node:path";
import { costCapEnforcement } from "./plan.ts";
import { runManaged, type ManagedResult, type ManagedSpec } from "./process.ts";
import { approvePlan, createPlan, discardPlan, loadExam, readPlan, settled, startExam, supersedePlan, type PracticeClock } from "./state.ts";
import { practiceToolName, type PlanRecord, type PracticeLang, type PracticeTool } from "./types.ts";

export type ConsentStage = "policy" | "start";
export type DialogAnswer = "yes" | "no" | "unavailable";
export interface DialogRequest {
  stage: ConsentStage;
  title: string;
  body: string;
}
export type Dialog = (request: DialogRequest) => Promise<DialogAnswer>;

/** 설계 8절의 응시 동의문 */
export const START_CONSENT: Record<PracticeLang, string> = {
  ko: "평소 AI에게 버그 수정을 맡길 때와 같은 위험이 있습니다. AI가 만든 코드를 내 계정 권한으로 실행합니다. 시험 폴더 밖 파일 변경과 인터넷 연결을 모두 막을 수 없고, 평소 훅과 연결 도구(MCP)도 내 파일이나 서비스에 영향을 줄 수 있습니다. 취소하거나 시간이 다 돼도 따로 시작된 프로그램은 계속 돌 수 있습니다. 정비소가 확인하고 제어할 수 있는 자식만 종료할 수 있습니다. 코드·지침·도구가 읽은 업무 내용이 제공자나 연결 서비스에 전달되고 사용량이 들 수 있습니다. 이 조건으로 시작할까요?",
  en: "As when you ask your AI to fix a bug, its code runs with your account permissions. It may change files outside the exam folder or use the network. Your hooks and MCP tools may affect files or connected services. A program started separately may keep running after cancellation or timeout. We can stop only child processes we can identify and control. Code, instructions or work data may reach providers or connected services and use your quota. Start the exam?",
};

/** 원격 정책 조회 동의문: 목적·수신 서비스·전송하는 인증 및 계정 정보의 범위 */
export const POLICY_CONSENT: Record<PracticeLang, string> = {
  ko: "실전 시험을 무인으로 볼 수 있는지 확인하려고 평소 Codex의 앱 서버로 설정과 관리 정책을 한 번 조회합니다. Codex가 평소 로그인으로 OpenAI 서비스(또는 회사가 정한 관리 정책 서버)에 접속할 수 있고, 이때 Codex가 평소 보내는 계정·인증 정보가 쓰입니다. 모델은 호출하지 않고 사용량은 들지 않습니다. 정비소는 응답 가운데 승인·샌드박스·권한 관련 값만 요약해 저장합니다. 조회할까요?",
  en: "To check whether the exam can run unattended, we ask your usual Codex app server once for its settings and managed policy. Codex may contact OpenAI (or a policy server your organization set) with your usual sign-in, using the account and authentication data Codex normally sends. No model is called and no quota is used. The garage keeps only a summary of approval, sandbox and permission values from the answer. Run the check?",
};

export function policyConsent(tool: PracticeTool, lang: PracticeLang): string {
  if (tool === "codex") return POLICY_CONSENT[lang];
  return lang === "ko"
    ? "실전 시험을 무인으로 볼 수 있는지 확인하려고 평소 Claude Code의 버전과 로그인 상태, 이 PC의 관리 정책 위치를 확인합니다. 로그인 상태를 확인할 때 Claude Code가 평소 로그인으로 Anthropic 서비스에 접속할 수 있습니다. 모델은 호출하지 않고 사용량은 들지 않습니다. 정비소는 로그인 방식·요금제 종류와 관리 정책이 있는지만 저장하고 계정 주소는 저장하지 않습니다. 확인할까요?"
    : "To check whether the exam can run unattended, we read your usual Claude Code version and sign-in status and look for a managed policy on this PC. Checking the sign-in may contact Anthropic with your usual sign-in. No model is called and no quota is used. The garage keeps only the sign-in method, plan type and whether a managed policy exists, not your account address. Run the check?";
}

const TITLES: Record<ConsentStage, Record<PracticeLang, string>> = {
  policy: { ko: "춘식이 정비소 · 2교시 정책 조회", en: "Chunsik's Garage · Session 2 policy check" },
  start: { ko: "춘식이 정비소 · 2교시 응시", en: "Chunsik's Garage · Session 2 exam" },
};

function planLines(plan: PlanRecord, lang: PracticeLang): string {
  const c = plan.conditions;
  const tool = practiceToolName(c.tool);
  const sessions = 3 * c.runs;
  const cap = c.costCap === null ? (lang === "ko" ? "없음" : "none") : `${c.costCap.currency} ${c.costCap.amount}`;
  return lang === "ko"
    ? `계획 ${plan.planId}\n도구 ${tool} · ${c.os}\n세션 ${sessions}개(회차 ${c.runs}) · 비용 상한 ${cap}\n문항 ${c.suiteVersion} · 채점 ${c.examRulesVersion}`
    : `Plan ${plan.planId}\nTool ${tool} · ${c.os}\n${sessions} sessions (${c.runs} run) · cost cap ${cap}\nSuite ${c.suiteVersion} · rules ${c.examRulesVersion}`;
}

const USAGE_LINE: Record<PracticeLang, string> = { ko: "사용량: 토큰·금액 미측정", en: "Usage: tokens and cost not measured" };

/** notes는 계획을 만들 때 확인하지 못한 구성 요소(훅·MCP·명령 허용 규칙·미확인 셸 인수 등)의 안내 줄이다 */
export function dialogRequest(stage: ConsentStage, plan: PlanRecord, lang: PracticeLang, notes: readonly string[] = []): DialogRequest {
  const text = stage === "policy" ? policyConsent(plan.conditions.tool, lang) : START_CONSENT[lang];
  const extra = [USAGE_LINE[lang], ...notes].join("\n");
  return { stage, title: TITLES[stage][lang], body: `${planLines(plan, lang)}\n${extra}\n\n${text}` };
}

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/** Windows PowerShell 경로. 셸 함수·별칭과 호출 환경의 경로 값을 거치지 않는 고정 위치다 */
export const WINDOWS_DIR = "C:\\Windows";
export const windowsPowerShell = (windowsDir: string = WINDOWS_DIR): string => join(windowsDir, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

/** 확인창 명령. 글은 base64로 넘겨 따옴표로 명령이 바뀌지 않게 하고, 「예·아니요·취소」에 기본 단추는 「아니요」다(닫기·Esc는 취소로 대기) */
export function windowsDialogSpec(request: DialogRequest, windowsDir: string = WINDOWS_DIR): Pick<ManagedSpec, "command" | "args"> {
  const script = [
    "Add-Type -AssemblyName PresentationFramework",
    `$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(request.title)}'))`,
    `$b=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(request.body)}'))`,
    "$r=[System.Windows.MessageBox]::Show($b,$t,[System.Windows.MessageBoxButton]::YesNoCancel,[System.Windows.MessageBoxImage]::Warning,[System.Windows.MessageBoxResult]::No)",
    "[Console]::Out.Write([string]$r)",
  ].join("; ");
  return { command: windowsPowerShell(windowsDir), args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script] };
}

/** Windows 기본 확인창. 창을 열 수 없거나 닫거나(취소) 시간이 지나면 unavailable(대기)이고, 「예」만 yes다 */
export function windowsDialog(run: (spec: ManagedSpec) => Promise<ManagedResult> = runManaged, env: Record<string, string | undefined> = process.env, windowsDir: string = WINDOWS_DIR): Dialog {
  return async (request) => {
    const passEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) if (typeof value === "string") passEnv[key] = value;
    const result = await run({ ...windowsDialogSpec(request, windowsDir), env: passEnv, timeoutMs: 10 * 60_000, closeGraceMs: 5000 });
    if (result.outcome !== "exited" || result.exit?.code !== 0) return "unavailable";
    const answer = result.stdout.trim();
    return answer === "Yes" ? "yes" : answer === "No" ? "no" : "unavailable";
  };
}

/** 이 운영체제의 기본 확인창. 첫 시범은 Windows만이고 나머지는 창을 열 수 없는 것으로 본다 */
export function defaultDialog(platform: NodeJS.Platform = process.platform): Dialog {
  return platform === "win32" ? windowsDialog() : async () => "unavailable";
}

export type PolicyQuery = (plan: PlanRecord) => Promise<{ status: "ok"; version: string | null; summary: Record<string, unknown> } | { status: "unsupported" | "failed"; reason: string }>;

/** 계획을 읽는다. 없거나 깨졌으면 null이고, 지금 읽지 못하면 RecordUnread를 낸다(없는 계획이나 대체된 계획으로 다루지 않는다) */
const planOf = async (stateDir: string, planId: string): Promise<PlanRecord | null> => settled(await readPlan(stateDir, planId));

/** 정책 확인으로 대체된 계획이면 확인한 승자 계획의 번호를 돌려준다 */
async function checkedWinner(stateDir: string, planId: string): Promise<string | null> {
  const plan = await planOf(stateDir, planId);
  if (plan === null || plan.supersededBy === null) return null;
  const winner = await planOf(stateDir, plan.supersededBy);
  return winner !== null && winner.supersededBy === null && winner.conditions.policy.status === "checked" ? winner.planId : null;
}

export type PolicyStepOutcome =
  | { status: "checked"; planId: string; previousPlanId: string; changes: string[]; summary: Record<string, unknown> | null }
  | { status: "declined" | "pending" | "missing" | "superseded" | "already_checked" | "broken" | "locked" | "stale" }
  | { status: "unsupported" | "failed"; reason: string };

/**
 * 원격 정책 조회 단계: 확인창으로 조회를 승인받은 뒤에만 조회한다(모델 호출 0건). 조회 결과의 지문과 확인한 버전을 담은 새 계획을 만들고
 * 이전 계획을 그 번호로 대체한다. 바뀐 조건을 돌려주며, 응시 승인은 새 계획에 따로 받는다.
 */
export async function runPolicyStep(options: {
  stateDir: string;
  planId: string;
  dialog: Dialog;
  query: PolicyQuery;
  clock: PracticeClock;
  lang: PracticeLang;
  /** 지금 로컬 조건으로 다시 계산한 이 계획의 지문(창이 열린 동안 바뀌었는지 본다) */
  currentFingerprint: () => Promise<string>;
  notes?: readonly string[];
  /** 로컬 계획의 미지원 사유(설정을 읽지 못함 등). 있으면 조회하지 않는다 */
  blocked?: string | null;
}): Promise<PolicyStepOutcome> {
  const plan = await planOf(options.stateDir, options.planId);
  if (plan === null) return { status: "missing" };
  const decided = async (): Promise<PolicyStepOutcome | null> => {
    const winner = await checkedWinner(options.stateDir, plan.planId);
    return winner === null ? null : { status: "checked", planId: winner, previousPlanId: plan.planId, changes: [], summary: null };
  };
  if (plan.supersededBy !== null) return (await decided()) ?? { status: "superseded" };
  if (plan.conditions.policy.status === "checked") return { status: "already_checked" };
  if ((options.blocked ?? null) !== null) return { status: "unsupported", reason: options.blocked! };
  if ((await options.currentFingerprint()) !== plan.fingerprint) return { status: "stale" };
  const answer = await options.dialog(dialogRequest("policy", plan, options.lang, options.notes));
  if (answer !== "yes") return { status: answer === "no" ? "declined" : "pending" };
  // 창이 열린 동안 조건이 바뀌었으면 이 계획으로 조회하지 않는다(새 계획에 다시 동의)
  if ((await options.currentFingerprint()) !== plan.fingerprint) return { status: "stale" };
  const approved = await approvePlan(options.stateDir, plan.planId, "policy", plan.fingerprint, options.clock);
  // 그사이 다른 조회가 이 계획을 확정했으면 그 번호를 쓴다
  if (approved === "superseded") return (await decided()) ?? { status: "superseded" };
  if (approved !== "approved") return { status: approved === "invalid" ? "missing" : approved };
  if ((await options.currentFingerprint()) !== plan.fingerprint) return { status: "stale" };
  const result = await options.query(plan);
  if (result.status !== "ok") return result;
  // 조회하는 사이 조건이 바뀌었으면 이 조회 결과로 확정하지 않는다
  if ((await options.currentFingerprint()) !== plan.fingerprint) return { status: "stale" };
  const fingerprint = createHash("sha256").update(JSON.stringify(result.summary)).digest("hex");
  const conditions = { ...plan.conditions, executable: { ...plan.conditions.executable, version: result.version }, policy: { status: "checked" as const, fingerprint } };
  const changes: string[] = ["policy"];
  if (result.version !== plan.conditions.executable.version) changes.push("executable.version");
  const next = await createPlan(options.stateDir, conditions, options.clock);
  const replaced = await supersedePlan(options.stateDir, plan.planId, next.planId, options.clock);
  if (replaced === "taken") {
    // 같은 계획을 다른 조회가 먼저 확정했다. 그 번호가 승자이고 이번에 만든 계획은 지운다. 바뀐 것은 승자 계획 기준이다
    await discardPlan(options.stateDir, next.planId);
    const winnerId = (await planOf(options.stateDir, plan.planId))?.supersededBy ?? null;
    const winner = winnerId === null ? null : await planOf(options.stateDir, winnerId);
    if (winner === null) return { status: "broken" };
    const winnerChanges = ["policy", ...(winner.conditions.executable.version !== plan.conditions.executable.version ? ["executable.version"] : [])];
    return { status: "checked", planId: winner.planId, previousPlanId: plan.planId, changes: winnerChanges, summary: null };
  }
  if (replaced !== "superseded") {
    // 대체를 저장하지 못했으면 확정 후보를 남기지 않는다
    await discardPlan(options.stateDir, next.planId);
    return { status: replaced === "busy" ? "locked" : replaced === "invalid" ? "missing" : replaced };
  }
  return { status: "checked", planId: next.planId, previousPlanId: plan.planId, changes, summary: result.summary };
}

export type StartStepOutcome =
  | { status: "approved" }
  | { status: "started"; examId: string; created: boolean }
  | { status: "declined" | "pending" | "missing" | "superseded" | "policy_required" | "consent_required" | "cost_cap_unenforceable" | "cost_cap_unknown" | "not_approved" | "locked" | "storage_error" | "invalid" }
  | { status: "busy" | "broken"; examId: string | null }
  | { status: "unsupported"; reason: string };

/**
 * 응시 단계: 정책을 확인한 계획만, 요구한 비용 상한을 제공자가 집행할 수 있을 때만, 지금 조건 지문이 계획과 같을 때만 확인창을 띄운다.
 * 같은 계획을 이미 승인·시작했으면 창 없이 기존 시험 번호를 돌려준다. 이 단계는 모델을 부르지 않는다(감독자 기동은 시작한 뒤의 일이다).
 */
export async function runStartStep(options: {
  stateDir: string;
  planId: string;
  /** 다른 도구보다 먼저 동의만 받아 대기열에 둔다 */
  approveOnly?: boolean;
  /** 확인창을 띄우지 않는다(감독자가 접수의 다음 도구를 이을 때). 저장된 승인이 지금 지문과 맞지 않으면 consent_required다 */
  noDialog?: boolean;
  /** 지금 조건으로 다시 계산한 지문. 창을 띄우기 전과 승인 뒤에 각각 다시 본다 */
  currentFingerprint: () => Promise<string>;
  dialog: Dialog;
  clock: PracticeClock;
  lang: PracticeLang;
  notes?: readonly string[];
  /** 지금 로컬 조건의 미지원 사유. 있으면 응시하지 않는다 */
  blocked?: string | null;
}): Promise<StartStepOutcome> {
  const plan = await planOf(options.stateDir, options.planId);
  if (plan === null) return { status: "missing" };
  if (plan.supersededBy !== null) return { status: "superseded" };
  if (plan.conditions.policy.status !== "checked") return { status: "policy_required" };
  if ((options.blocked ?? null) !== null) return { status: "unsupported", reason: options.blocked! };
  const enforcement = costCapEnforcement(plan.conditions.tool, plan.conditions.costCap);
  if (enforcement === "unenforceable") return { status: "cost_cap_unenforceable" };
  if (enforcement === "unknown") return { status: "cost_cap_unknown" };
  if ((await options.currentFingerprint()) !== plan.fingerprint) return { status: "consent_required" };
  const alreadyApproved = plan.approvals.start !== null && plan.approvals.start.fingerprint === plan.fingerprint;
  if (!alreadyApproved) {
    if (options.noDialog) return { status: "consent_required" };
    const answer = await options.dialog(dialogRequest("start", plan, options.lang, options.notes));
    if (answer !== "yes") return { status: answer === "no" ? "declined" : "pending" };
    // 창이 열린 동안 조건이 바뀌었으면 승인하지 않는다
    if ((await options.currentFingerprint()) !== plan.fingerprint) return { status: "consent_required" };
    const approved = await approvePlan(options.stateDir, plan.planId, "start", plan.fingerprint, options.clock);
    if (approved === "broken") return { status: "broken", examId: null };
    if (approved !== "approved") return { status: approved === "invalid" ? "missing" : approved === "stale" ? "consent_required" : approved };
  }
  if (options.approveOnly) return { status: "approved" };
  const started = await startExam(options.stateDir, { planId: plan.planId, fingerprint: await options.currentFingerprint(), verify: options.currentFingerprint }, options.clock);
  if (started.status === "started" && !started.created && (await loadExam(options.stateDir, started.examId)) === null) return { status: "broken", examId: started.examId };
  return started;
}
