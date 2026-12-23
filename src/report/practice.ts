// 2교시 도구별 점수와 상태를 한 로컬 화면에 표시한다
import { createHash } from "node:crypto";
import { esc } from "./html.ts";
import { practiceToolName, type PracticeLang, type PracticeTool } from "../practice/types.ts";
import { expiryOf, type CompareReason, type Comparison, type ItemView } from "../practice/result.ts";

export interface PracticeReportRow {
  tool: PracticeTool;
  examId: string | null;
  /** 상태 코드(정해 둔 것만, 모르면 other) */
  phase: string;
  /** 사유 코드(정해 둔 것만, 모르면 other) */
  reason: string | null;
  /** 총점. 재시험은 회차가 둘이라 하나로 싣지 않고 비운다(comparison의 회차마다 있다) */
  total: number | null;
  /** 측정 문항과 전체 문항. 재시험은 두 회차를 더한 것이다 */
  measured: number | null;
  of: number | null;
  /** 원시험과 재시험의 회차마다의 총점과 중앙값. 재시험의 성적에만 있다 */
  comparison?: Comparison;
  expiry: { detailUntil: string; summaryUntil: string } | null;
  usage: { inputTokens: number; outputTokens: number } | null;
  /** 사용량을 잰 문항 수와 띄운 문항 수. 띄운 문항보다 적으면 사용량 합계는 일부다 */
  usageItems: { observed: number; launched: number } | null;
  items: ItemView[];
  /** 처리한 문항과 예정 문항(회차 수 × 3). 회차가 없거나 문항 기록을 지운 뒤면 null */
  progress: { done: number; total: number } | null;
  /** 응시 프로그램의 종료를 확인하지 못한 문항 수 */
  exitUnconfirmed: number;
  /** 이 행을 이어 가는 다음 명령(사람이 부른다). 없으면 null */
  next: string | null;
  /** 이 행이 끝나기를 기다리는 다른 회차(접수에 속하면 접수)의 번호. 기다릴 때만 있다 */
  waitingFor?: string;
}

const states: Record<string, [string, string]> = {
  planned: ["정책 확인 대기", "Waiting for policy check"],
  checked: ["응시 동의 대기", "Waiting for exam approval"],
  pending: ["동의 대기", "Waiting for approval"],
  declined: ["동의 거절", "Approval declined"],
  queued: ["실행 순서 대기", "Queued"],
  reserved: ["응시 준비 중", "Preparing"],
  started: ["응시 준비 중", "Preparing"],
  running: ["풀이 중", "In progress"],
  grading: ["채점 중", "Grading"],
  cancelling: ["취소 처리 중", "Cancelling"],
  cancelled: ["취소", "Cancelled"],
  user_cancelled: ["사용자가 취소했습니다.", "Cancelled by the user."],
  missing_result: ["저장된 성적을 찾을 수 없습니다.", "The saved results are unavailable."],
  record_unreadable: ["성적 기록을 읽을 수 없습니다.", "Could not read the exam record."],
  done: ["응시 완료 · 성적 미측정", "Exam complete · no score"],
  expired: ["상세 성적 만료", "Detailed results expired"],
  missing: ["성적 없음", "Result unavailable"],
  unsupported: ["응시 미지원", "Exam unsupported"],
  unmeasured: ["미측정", "Not measured"],
  policy_unverified: ["Claude Code의 실행 조건 확인이 필요합니다.", "Claude Code exam conditions must be verified."],
  claude_not_found: ["Claude Code 실행 파일을 찾을 수 없습니다.", "Claude Code could not be found."],
  claude_version_too_old: ["Claude Code를 최신 버전으로 업데이트해야 합니다.", "Update Claude Code to the latest version."],
  version_unreadable: ["Claude Code 버전을 확인하지 못했습니다.", "Could not read the Claude Code version."],
  auth_unreadable: ["Claude Code 로그인 상태를 확인하지 못했습니다.", "Could not read the Claude Code sign-in status."],
  not_logged_in: ["Claude Code에 로그인하지 않았습니다.", "Claude Code is not signed in."],
  sign_in_unverified: ["claude.ai 계정으로 로그인한 Claude Code만 지원합니다.", "Only Claude Code signed in with a claude.ai account is supported."],
  custom_endpoint: ["Anthropic에 직접 연결하는 Claude Code만 지원합니다. 접속 주소나 제공자를 바꾸는 설정이 있습니다.", "Only Claude Code that connects directly to Anthropic is supported. A setting changes its address or provider."],
  plan_unverified: ["개인 요금제(Pro·Max)만 지원합니다.", "Only personal plans (Pro, Max) are supported."],
  managed_settings_present: ["관리 정책이 있는 PC는 아직 지원하지 않습니다.", "PCs with a managed policy are not supported yet."],
  managed_settings_unreadable: ["관리 정책 위치를 확인하지 못했습니다.", "Could not check the managed policy locations."],
  permission_mode_mismatch: ["시험 세션의 권한 모드가 달라 멈췄습니다.", "Stopped because the exam session ran in a different permission mode."],
  session_mismatch: ["시험 세션의 출력인지 확인하지 못해 멈췄습니다.", "Stopped because the output could not be confirmed as the exam session's."],
  codex_not_found: ["Codex 실행 파일을 찾을 수 없습니다.", "Codex could not be found."],
  codex_version_unverified: ["이 Codex 버전은 아직 확인하지 않았습니다.", "This Codex version has not been verified yet."],
  managed_disallows_never: ["관리 정책이 무인 승인(never)을 허용하지 않습니다.", "A managed policy does not allow unattended approval (never)."],
  managed_disallows_sandbox: ["관리 정책이 지금 샌드박스 설정을 허용하지 않습니다.", "A managed policy does not allow the current sandbox setting."],
  sandbox_unconfirmed: ["Codex 샌드박스 설정을 확인하지 못했습니다.", "Could not confirm the Codex sandbox setting."],
  sandbox_read_only: ["Codex 샌드박스가 읽기 전용이라 문제 폴더에 쓸 수 없습니다.", "The Codex sandbox is read-only, so it cannot write to the task folder."],
  sandbox_unknown: ["알 수 없는 Codex 샌드박스 설정입니다.", "Unrecognized Codex sandbox setting."],
  auto_review_recomputes: ["자동 검토(auto_review)를 쓰면 무인 응시 설정을 확정할 수 없습니다.", "With auto review on, the unattended exam settings cannot be confirmed."],
  reviewer_unconfirmed: ["승인 검토자 설정을 확인하지 못했습니다.", "Could not confirm the approval reviewer setting."],
  reviewer_unknown: ["알 수 없는 승인 검토자 설정입니다.", "Unrecognized approval reviewer setting."],
  windows_sandbox_unconfirmed: ["Windows 샌드박스 설정을 확인하지 못했습니다.", "Could not confirm the Windows sandbox setting."],
  windows_sandbox_unknown: ["알 수 없는 Windows 샌드박스 설정입니다.", "Unrecognized Windows sandbox setting."],
  os_not_supported_yet: ["이 운영체제는 아직 지원하지 않습니다.", "This operating system is not supported yet."],
  windows_version_not_supported: ["이 Windows 버전은 지원하지 않습니다.", "This Windows version is not supported."],
  config_unreadable: ["설정 파일을 읽을 수 없습니다.", "Could not read the settings file."],
  config_unparsable: ["설정 파일을 해석할 수 없습니다.", "Could not parse the settings file."],
  waiting_for_cleanup: ["앞 응시 종료 확인 대기", "Waiting for the earlier exam to stop"],
  writer_exit_unconfirmed: ["앞 도구의 응시 프로그램은 끝났습니다. 이 프로그램이 띄운 다른 프로그램은 아직 돌고 있을 수 있습니다.", "The earlier tool's exam program stopped. Programs it started may still be running."],
  earlier_writer_running: ["앞 도구의 응시 프로그램이 끝났는지 확인하지 못했습니다. 끝난 것이 확인되면 이어 갈 수 있습니다.", "Could not confirm that the earlier tool's exam program stopped. You can continue once it is confirmed."],
  earlier_writer_unknown: ["앞 도구의 응시 프로그램이 끝났는지 알 수 있는 기록이 없습니다. 아직 돌고 있을 수 있습니다.", "No record shows whether the earlier tool's exam program stopped. It may still be running."],
  other_exam_running: ["다른 회차가 끝나기를 기다립니다.", "Waiting for another exam to finish."],
  storage_busy: ["상태 저장소가 잠겨 있습니다.", "The state store is busy."],
  locked: ["상태 저장소가 잠겨 있습니다.", "The state store is busy."],
  state_unknown: ["다른 회차의 상태를 알 수 없어 기다립니다.", "Waiting because another exam's state is unknown."],
  launch_failed: ["감독 프로그램을 띄우지 못했습니다.", "Could not start the exam supervisor."],
  supervisor_stopped: ["감독 프로그램이 멈췄습니다.", "The exam supervisor stopped."],
  error: ["처리 중 오류가 났습니다.", "An error occurred."],
  stale: ["조건이 바뀌었습니다. 되돌리면 이어 갈 수 있고, 아니면 새 계획이 필요합니다.", "Conditions changed. Change them back to continue, or create a new plan."],
  superseded: ["새 계획으로 바뀌었습니다.", "Replaced by a newer plan."],
  policy_required: ["정책 확인이 먼저 필요합니다.", "The policy check is required first."],
  not_approved: ["응시 동의가 필요합니다.", "Exam approval is required."],
  consent_required: ["응시 조건을 다시 승인해야 합니다.", "Exam conditions need approval again."],
  retest_already_used: ["원시험의 재시험 기회를 이미 썼습니다.", "The original exam's one retest has already been used."],
  retest_source_expired: ["원시험의 자세한 성적이 만료돼 재시험할 수 없습니다.", "Cannot retest, because the original exam's detailed results have expired."],
  retest_source_not_done: ["재시험할 원시험이 없습니다.", "There is no finished original exam to retest."],
  retest_source_missing_result: ["원시험의 성적을 읽을 수 없어 재시험할 수 없습니다.", "Cannot retest, because the original exam's results are missing or damaged."],
  cost_cap_unenforceable: ["지정한 비용 상한을 집행할 수 없습니다.", "The cost limit cannot be enforced."],
  cost_cap_unknown: ["비용 상한을 집행할 수 있는지 알 수 없습니다.", "Whether the cost limit can be enforced is unknown."],
  conditions_changed: ["조건이 바뀌어 멈췄습니다.", "Stopped because conditions changed."],
  broken: ["기록이 깨져 이어 갈 수 없습니다.", "A record is damaged."],
  interrupted: ["중간에 끊겼습니다.", "Interrupted."],
  record_missing: ["기록을 찾을 수 없습니다.", "A record is missing."],
  superseded_before_start: ["시작 전에 새 계획으로 바뀌었습니다.", "Replaced by a newer plan before starting."],
  writer_running: ["응시 프로그램이 끝났는지 확인하지 못했습니다.", "Could not confirm that the exam program stopped."],
  writer_remains: ["응시 프로그램이 끝났는지 확인하지 못했습니다.", "Could not confirm that the exam program stopped."],
  storage_error: ["상태를 저장하지 못했습니다.", "Could not save the state."],
  failed: ["확인하지 못했습니다.", "The check failed."],
  app_server_exit: ["정책을 확인하지 못했습니다.", "Could not check the policy."],
  spawn_failed: ["프로그램을 띄우지 못했습니다.", "Could not start the program."],
  initialize_rejected: ["정책을 확인하지 못했습니다.", "Could not check the policy."],
  app_server_exited: ["정책을 확인하지 못했습니다.", "Could not check the policy."],
  app_server_timeout: ["정책을 확인하지 못했습니다.", "Could not check the policy."],
  app_server_cancelled: ["정책을 확인하지 못했습니다.", "Could not check the policy."],
  app_server_output_limit: ["정책을 확인하지 못했습니다.", "Could not check the policy."],
  app_server_callback_error: ["정책을 확인하지 못했습니다.", "Could not check the policy."],
  request_rejected: ["정책을 확인하지 못했습니다.", "Could not check the policy."],
  config_shape: ["정책을 확인하지 못했습니다.", "Could not check the policy."],
  requirements_shape: ["정책을 확인하지 못했습니다.", "Could not check the policy."],
  other: ["확인할 수 없는 상태입니다.", "Unrecognized state."],
};

/** 재시험의 중앙값을 내지 않는 까닭. no_total은 총점이 없는 회차가 있는 것이다 */
const noMedian: Record<CompareReason | "no_total", [string, string]> = {
  original_unavailable: ["원시험의 자세한 성적이 없어 중앙값을 내지 않습니다.", "No median, because the original exam's scores are not available."],
  tools_differ: ["응시한 도구가 달라 중앙값을 내지 않습니다.", "No median, because the exams used different tools."],
  versions_differ: ["문제나 채점 버전이 달라 중앙값을 내지 않습니다.", "No median, because the exam or scoring version differs."],
  conditions_differ: ["응시 조건이 달라 중앙값을 내지 않습니다.", "No median, because the exam conditions differ."],
  conditions_unknown: ["모르는 응시 조건(모델·추론 강도 같은 것)이 있어 중앙값을 내지 않습니다.", "No median, because some exam conditions (such as the model or effort) are unknown."],
  no_total: ["총점이 없는 회차가 있어 중앙값을 내지 않습니다.", "No median, because a run has no total."],
};

const known = (code: string): boolean => Object.prototype.hasOwnProperty.call(states, code);

/** 성적표·결과 JSON에 싣는 상태 코드. 정해 둔 것 하나일 때만 그대로 두고 나머지(깨진 기록의 원문 같은 것)는 other로 바꾼다 */
export function reportCode(code: string): string;
export function reportCode(code: string | null): string | null;
export function reportCode(code: string | null): string | null {
  if (code === null) return null;
  return known(code) ? code : "other";
}

/** 성적표·결과 JSON에 싣는 사유 코드. 쉼표로 이은 여러 사유(Codex 정책)는 모두 정해 둔 것일 때만 그대로 두고 나머지는 other로 바꾼다 */
export function reportReason(code: string): string;
export function reportReason(code: string | null): string | null;
export function reportReason(code: string | null): string | null {
  if (code === null) return null;
  return code.split(",").every(known) ? code : "other";
}

const style = `
:root{color-scheme:light;--paper:#fcfcfb;--ink:#242a36;--muted:#535d6e;--line:#d6dbe3;--blue:#235e9d;--orange:#a65306}
*{box-sizing:border-box}
body{margin:0;background:#f1f2f4;color:var(--ink);font:1rem/1.6 system-ui,"Malgun Gothic",sans-serif;word-break:keep-all}
main{max-width:1000px;margin:auto;padding:clamp(24px,5vw,64px) clamp(16px,4vw,40px)}
header{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:16px;margin-bottom:24px}
h1{font-size:clamp(1.85rem,5vw,3rem);letter-spacing:-.055em;line-height:1.18;margin:4px 0}
.brand{font-weight:660;margin:0;color:var(--blue)}p{margin:6px 0;color:var(--muted)}
a{display:inline-flex;align-items:center;min-height:44px;color:var(--blue);padding:8px 14px;border:1px solid var(--line);border-radius:6px;background:var(--paper)}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,285px),1fr));gap:16px}
section{background:var(--paper);border:1px solid var(--line);border-top:3px solid var(--blue);border-radius:8px;padding:clamp(18px,3vw,28px);min-width:0;overflow-wrap:anywhere}
section.codex{border-top-color:var(--orange)}
h2{font-size:1.15rem;margin:0 0 12px}
h3{font-size:1rem;margin:14px 0 4px}
.runs{margin-top:14px}
.metric{font-size:clamp(2.5rem,8vw,4rem);font-weight:730;line-height:1.18;font-variant-numeric:tabular-nums}
.metric small{font-size:1.1rem;color:var(--muted);font-weight:500}
.metric.state{font-size:clamp(1.35rem,4vw,2.15rem)}
code{font:.9rem/1.5 ui-monospace,Consolas,monospace;background:#e9ecf1;border-radius:4px;padding:2px 6px;color:var(--ink)}
code.cmd{display:block;width:fit-content;max-width:100%;margin-top:4px;padding:4px 10px}
code .arg{display:inline-block;max-width:100%}
details{margin-top:18px;border-top:1px solid var(--line)}
summary{min-height:44px;padding:10px 2px;cursor:pointer;font-weight:600}
ul{padding:0;list-style:none;margin:0}
li{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 14px;border-top:1px solid var(--line);padding:7px 0}
li strong{font-variant-numeric:tabular-nums}
:focus-visible{outline:2px solid var(--blue);outline-offset:4px}
`;
const screen = `
function showCurrent() {
  const now = Date.now();
  for (const card of document.querySelectorAll('section[data-expiry]')) {
    const target = card.querySelector('[data-content]');
    const deadline = Number(card.dataset.expiry);
    const original = Number(card.dataset.original);
    const state = deadline && now >= deadline ? (now >= Number(card.dataset.summary) ? 'missing' : 'expired') : original && now >= original ? 'later' : 'detail';
    if (target.dataset.state === state) continue;
    target.dataset.state = state;
    target.replaceChildren(card.querySelector('template[data-' + state + ']').content.cloneNode(true));
  }
}
showCurrent();
window.addEventListener('pageshow', showCurrent);
document.addEventListener('visibilitychange', showCurrent);
setInterval(showCurrent, 1000);
`;
const SCRIPT_HASH = createHash("sha256").update(screen, "utf8").digest("base64");
const CSP = `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${SCRIPT_HASH}'; base-uri 'none'; form-action 'none'`;

/** 다시 확인해도 풀리지 않는 대기의 까닭. 이때 보이는 명령은 앞 도구의 프로그램이 남았을 수 있음을 받아들이고 잇는 명령이다 */
export const UNSETTLED_REASONS: readonly string[] = ["writer_exit_unconfirmed", "earlier_writer_unknown"];

const ACTIVE = ["reserved", "running", "grading", "cancelling"];

/**
 * 명령을 이름표 아래 한 상자로, 인자마다 한 칸으로 그린다. 좁은 화면에서도 인자가 붙임표(--confirm 같은 것)에서 갈라지지 않고, 칸보다 긴 인자(좁은 화면의 접수 번호)만 안에서 줄을 바꾼다.
 * 복사하면 한 줄이다
 */
const command = (text: string): string => '<code class="cmd">' + text.split(" ").map(part => '<span class="arg">' + esc(part) + "</span>").join(" ") + "</code>";

export function practiceReportHtml({ id, asOf, lang, rows }: { id: string; asOf: string; lang: PracticeLang; rows: PracticeReportRow[] }): string {
  const ko = lang === "ko";
  const title = ko ? "2교시 실전 성적표" : "Practical exam results";
  const words = (codes: string) => codes.split(",").map((part) => (states[part] ?? states.other!)[ko ? 0 : 1]).join(" ");
  const phrase = (code: string) => words(reportCode(code));
  const reasonPhrase = (code: string) => words(reportReason(code));
  const number = (value: number) => value.toLocaleString(lang);
  const cards = rows.map(row => {
    const detail = row.expiry === null ? 0 : Date.parse(row.expiry.detailUntil);
    const summary = row.expiry === null ? 0 : Date.parse(row.expiry.summaryUntil);
    const outOf = (total: number) => String(total) + "<small> / 100</small>";
    const count = row.measured === null ? "" : (ko ? "측정 문항 " : "Items measured ") + row.measured + "/" + row.of;
    const progress = ACTIVE.includes(row.phase) && row.progress !== null
      ? (ko ? "처리한 문항 " : "Items processed ") + row.progress.done + "/" + row.progress.total : "";
    const reason = row.reason === null ? "" : "<p>" + esc(reasonPhrase(row.reason)) + "</p>";
    const exit = row.exitUnconfirmed > 0 ? "<p>" + esc(ko ? "응시 프로그램 종료 미확인 " + row.exitUnconfirmed + "문항" : "Exam program exit not confirmed for " + row.exitUnconfirmed + " item(s)") + "</p>" : "";
    const anyway = UNSETTLED_REASONS.includes(row.reason ?? "");
    // 취소 명령은 채점에 들어간 회차에서는 채점을 마치고, 취소를 이미 적은 회차에서는 그것을 끝낸다
    const label = row.next?.startsWith("practice cancel ")
      ? (row.phase === "grading" ? (ko ? "채점 마치기 " : "Finish grading with ") : ["cancelling", "cancelled"].includes(row.phase) ? (ko ? "취소 끝내기 " : "Finish cancelling with ") : ko ? "취소하기 " : "Cancel with ")
      : ko ? (anyway ? "그래도 이어 가기 " : "이어 가기 ") : anyway ? "Continue anyway with " : "Continue with ";
    const next = row.next === null ? "" : "<p>" + label + command(row.next) + "</p>";
    const waiting = row.waitingFor === undefined ? "" : "<p>" + (ko ? "기다리는 회차 " : "Waiting for ") + command(row.waitingFor) + "</p>";
    const roundName = (round: number) => ko ? "재시험 " + round + "회차" : "Retest " + round;
    const itemList = (views: readonly ItemView[]) => "<ul>" + views.map(item => "<li><span>" + esc(item.title) + "</span><strong>" +
      (item.total === null ? esc(item.status) : esc(String(item.total)) + " / " + item.max.total) + "</strong></li>").join("") + "</ul>";
    const items = row.items.length === 0 ? "" : row.comparison === undefined ? itemList(row.items) :
      [...new Set(row.items.map(item => item.round))].map(round => "<h3>" + esc(roundName(round)) + "</h3>" + itemList(row.items.filter(item => item.round === round))).join("");
    const partial = row.usageItems !== null && row.usageItems.observed < row.usageItems.launched
      ? (ko ? " · 일부 문항만 측정(" : " · Partial (") + row.usageItems.observed + "/" + row.usageItems.launched + (ko ? "문항)" : " items)") : "";
    const usage = row.usage === null ? (ko ? "사용량 미측정" : "Usage not measured") :
      (ko ? "입력 " : "Input ") + number(row.usage.inputTokens) + (ko ? " · 출력 " : " · Output ") + number(row.usage.outputTokens) + partial;
    // 큰 글자 자리와 그 아래 줄. 재시험은 점수 하나를 고르지 않고 중앙값이나 회차별 점수를 둔다
    const metric = (score: string, plain: boolean) => '<div class="metric' + (plain ? ' state' : '') + '">' + score + '</div>';
    // 상태 문구가 두 문장이면 첫 문장만 크게 둔다
    const stateOf = (text: string): string => {
      const end = text.indexOf(". ") + 1;
      return end === 0 ? metric(esc(text), true) : metric(esc(text.slice(0, end)), true) + "<p>" + esc(text.slice(end + 1)) + "</p>";
    };
    const headOf = (comparison: Comparison | undefined): string => {
      if (comparison === undefined) return row.total === null ? stateOf(phrase(row.phase)) : metric(outOf(row.total), false);
      const { spread, reason: why } = comparison;
      if (spread !== null) return metric(outOf(spread.median), false) + "<p>" + esc(ko ? "세 번의 중앙값 · 최저 " + spread.min + " · 최고 " + spread.max : "Median of three runs · lowest " + spread.min + " · highest " + spread.max) + "</p>";
      return (row.phase === "done" ? metric(ko ? "회차별 점수" : "Scores by run", true) : stateOf(phrase(row.phase))) + "<p>" + esc(noMedian[why ?? "no_total"][ko ? 0 : 1]) + "</p>";
    };
    const runsOf = (comparison: Comparison | undefined) => comparison === undefined ? "" : '<ul class="runs">' + comparison.runs.map(run => "<li><span>" +
      esc((run.examId === row.examId ? roundName(run.round) : ko ? "원시험" : "Original exam") + " · " + new Date(run.finishedAt).toLocaleDateString(lang)) + "</span><strong>" +
      (run.total === null ? (ko ? "총점 없음" : "No total") : run.total + " / 100") + "</strong></li>").join("") + "</ul>";
    const content = (comparison: Comparison | undefined) => headOf(comparison) + (count ? '<p>' + esc(count) + '</p>' : '') + (progress ? '<p>' + esc(progress) + '</p>' : '') + reason + waiting + exit + next + runsOf(comparison) +
      (items ? '<details><summary>' + (ko ? "문항별 결과" : "Item results") + '</summary>' + items + '<p>' + esc(usage) + '</p></details>' : '');
    // 원시험의 자세한 성적은 재시험보다 먼저 만료된다. 열어 둔 화면도 그때부터 원시험 점수와 그 점수로 낸 중앙값을 뺀다
    const original = row.comparison?.runs.find(run => run.examId !== row.examId);
    const originalUntil = original === undefined ? null : expiryOf(original.finishedAt);
    const later = row.comparison === undefined || originalUntil === null ? "" :
      '<template data-later>' + content({ runs: row.comparison.runs.filter(run => run !== original), spread: null, reason: "original_unavailable" }) + '</template>';
    return '<section class="' + row.tool + '" data-expiry="' + (detail || 0) + '" data-summary="' + (summary || 0) + '"' +
      (originalUntil === null ? '' : ' data-original="' + Date.parse(originalUntil.detailUntil) + '"') + '><h2>' +
      esc(practiceToolName(row.tool)) + '</h2><div data-content></div><template data-detail>' + content(row.comparison) + '</template>' + later + '<template data-expired><p>' + esc(phrase("expired")) + '</p></template><template data-missing><p>' + esc(phrase("missing")) + '</p></template></section>';
  });
  return '<!doctype html><html lang="' + lang + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="' + CSP + '">' +
    '<title>' + title + '</title><style>' + style + '</style></head><body><main><header><div><p class="brand">' + (ko ? '춘식이 정비소' : 'Chunsik Garage') +
    '</p><h1>' + title + '</h1><p>' + (ko ? '갱신 ' : 'Updated ') + '<time datetime="' + esc(asOf) + '">' + esc(new Date(asOf).toLocaleString(lang)) +
    '</time></p></div><a href="">' + (ko ? '새로고침' : 'Refresh') + '</a></header><div class="cards">' + cards.join("") +
    '</div><noscript><p>' + command('practice result ' + id) + '</p></noscript></main><script>' + screen + '</script></body></html>';
}
