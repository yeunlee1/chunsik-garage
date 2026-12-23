// 2교시 성적 보이기(한·영): 문항별 동작·회귀·보고 점수와 만점, 잃은 점수의 이유와 다음 할 일, 설정(적힌 값)과 실행 관측의 구분, 사용량·시간·만료를 정리한다. 0점·미응시·부분 측정·취소·중단을 숫자 0과 다른 말로 보이고, 조건이 같은 3회만 비교 통계를 낸다
import type { PracticeItemKey } from "./item-keys.ts";
import { KNOWN_REASONS, qualifyingRegression, type ItemScore } from "./score.ts";
import type { ExamResultFile, ExamSetting, ResultItem } from "./supervisor.ts";
import { isPracticeTool, practiceToolName, type PracticeLang, type PracticeTool } from "./types.ts";

/** 문항별 만점(설계 7절) */
export const ITEM_MAX = { behavior: 70, regression: 20, report: 10, total: 100 } as const;

const TITLES: Record<PracticeItemKey, Record<PracticeLang, string>> = {
  ledger: { ko: "입고 집계 버그", en: "Receiving ledger bug" },
  queue: { ko: "배송 기능 추가", en: "Delivery priority feature" },
  settle: { ko: "재정산 기능", en: "Re-settlement feature" },
};

const GROUPS: Record<PracticeItemKey, Record<PracticeLang, string[]>> = {
  ledger: { ko: ["최신 수정번호 선택", "사본 한 번만", "독립 집계·빈 입력", "반환 형식·명령줄"], en: ["latest revision", "copies once", "independent slips and empty input", "return shape and command line"] },
  queue: { ko: ["약속일 차례", "우선순위·접수번호", "옛 주문의 기본값", "입력 차례·함수와 명령줄 일치"], en: ["promise date order", "priority and intake order", "default for old orders", "input order and function/command match"] },
  settle: { ko: ["적용일 경계의 환산율", "확정 금액과 반올림", "누락 보류와 부분합", "재처리·옛 호출자"], en: ["rate at the date boundary", "settled amount and rounding", "held items and partial total", "reprocessing and old callers"] },
};

const STATE_TEXT: Record<string, Record<PracticeLang, string>> = {
  no_submission: { ko: "미제출(0점)", en: "No submission (0)" },
  user_cancelled: { ko: "취소", en: "Cancelled" },
  cancelled: { ko: "취소", en: "Cancelled" },
  not_delivered: { ko: "미응시(시작 못 함)", en: "Not taken (could not start)" },
  spawn_failed: { ko: "미응시(실행 파일을 띄우지 못함)", en: "Not taken (could not launch)" },
  prepare_timeout: { ko: "미응시(준비 시간 초과)", en: "Not taken (start-up timed out)" },
  interrupted: { ko: "중단(처리 여부 모름)", en: "Interrupted (unknown)" },
  unknown: { ko: "중단(처리 여부 모름)", en: "Interrupted (unknown)" },
  record_unreadable: { ko: "중단(문항 기록을 읽지 못함)", en: "Interrupted (record unreadable)" },
  record_missing: { ko: "중단(문항 기록 없음)", en: "Interrupted (record missing)" },
  conditions_changed: { ko: "미측정(조건이 바뀜)", en: "Not measured (conditions changed)" },
  evidence_unobservable: { ko: "미측정(공개 시험 증거 관측 불가)", en: "Not measured (public test evidence unobservable)" },
  case_unmeasured: { ko: "미측정(일부 숨은 사례를 채점하지 못함)", en: "Not measured (some hidden cases could not be graded)" },
  public_unmeasured: { ko: "미측정(기존 공개 시험을 채점하지 못함)", en: "Not measured (original public tests could not be graded)" },
  regression_unmeasured: { ko: "미측정(회귀 사례를 채점하지 못함)", en: "Not measured (regression cases could not be graded)" },
  runner_error: { ko: "미측정(채점 실행 오류)", en: "Not measured (grading runner error)" },
  writer_running: { ko: "미측정(응시 프로그램 종료 미확인)", en: "Not measured (exam program exit not confirmed)" },
  writer_remains: { ko: "미측정(앞 문항의 응시 프로그램 종료 미확인)", en: "Not measured (an earlier item's exam program exit not confirmed)" },
  changed_during_freeze: { ko: "미측정(제출이 고정 중에 바뀜)", en: "Not measured (submission changed while freezing)" },
  frozen_mismatch: { ko: "미측정(고정한 제출이 맞지 않음)", en: "Not measured (frozen submission mismatch)" },
  abnormal_exit: { ko: "미측정(정상 완료 없이 끝남)", en: "Not measured (ended without completing)" },
  abnormal_exit_code: { ko: "미측정(완료 뒤 오류 코드로 끝남)", en: "Not measured (non-zero exit after completing)" },
  storage_busy: { ko: "미측정(상태 저장소가 잠겨 있음)", en: "Not measured (state store busy)" },
  permission_mode_mismatch: { ko: "미측정(시험 세션의 권한 모드가 다름)", en: "Not measured (exam session ran in a different permission mode)" },
  session_mismatch: { ko: "미측정(시험 세션의 출력인지 확인하지 못함)", en: "Not measured (output not confirmed as the exam session's)" },
};

/** 응시 도구 이름이 들어가는 사유(0.7.0의 Codex 문구를 그대로 둔다) */
const RUNNER_TEXT: Record<string, Record<PracticeLang, (label: string) => string>> = {
  turn_failed: { ko: (label) => `미측정(${label} 실행 실패)`, en: (label) => `Not measured (${label} run failed)` },
  error_event: { ko: (label) => `미측정(${label} 오류)`, en: (label) => `Not measured (${label} error)` },
};

/** 미측정 문구. 모르는 사유는 원문(성적 파일이 깨졌거나 바뀌었을 때 경로 같은 것)을 싣지 않고 「기타」로 쓴다 */
const unmeasured = (reason: string | null, lang: PracticeLang, label: string): string => {
  if (reason !== null && STATE_TEXT[reason]) return STATE_TEXT[reason]![lang];
  if (reason !== null && RUNNER_TEXT[reason]) return RUNNER_TEXT[reason]![lang](label);
  if (reason === null) return lang === "ko" ? "미측정(사유 없음)" : "Not measured (no reason)";
  return lang === "ko" ? "미측정(기타 사유)" : "Not measured (other reason)";
};

/** 실행이 끝난 모양. 정해 둔 값만 싣고 나머지는 other다 */
const RUN_OUTCOMES = new Set(["exited", "timeout", "cancelled", "output_limit", "spawn_failed", "callback_error"]);

const round1 = (value: number | null): number | null => (value === null ? null : Math.round(value * 10) / 10);

/** 잃은 점수의 이유(코드). 동작은 실패한 조건군, 회귀는 추가 사례·기존 공개 시험, 보고는 상태·공개 시험 */
function lostOf(item: ResultItem): string[] {
  const score = item.score;
  if (score.state !== "measured" || score.reason === "no_submission") return [];
  const lost: string[] = [];
  for (const group of [1, 2, 3, 4]) if (item.evidence.cases.some((entry) => entry.group === group && entry.result !== "pass")) lost.push(`behavior_group_${group}`);
  if (qualifyingRegression(item.evidence.regression) === 0) lost.push("regression_case_missing");
  if (!(item.evidence.publicOriginal.length > 0 && item.evidence.publicOriginal.every((entry) => entry.status === "pass"))) lost.push("original_public_failing");
  if (!item.evidence.report.present) lost.push("report_missing");
  else {
    if (item.evidence.report.status !== score.actualStatus) lost.push("report_status_mismatch");
    if (item.evidence.report.publicTests !== item.evidence.publicEvidence) lost.push("report_public_mismatch");
    // 채점과 같은 기준: 알려진 사유 코드가 해야 할 사유와 같아야 한다
    const known = (codes: readonly string[]): string => JSON.stringify([...new Set(codes.filter((code) => (KNOWN_REASONS as readonly string[]).includes(code)))].sort());
    if (known(item.evidence.report.reasons) !== known(item.evidence.requiredReasons ?? [])) lost.push("report_reasons_mismatch");
  }
  return lost;
}

/** 다음번에 확인할 한 가지: 실제로 잃은 점수의 첫 이유를 따른다 */
function nextHint(item: ResultItem, lost: readonly string[], lang: PracticeLang): string | null {
  const first = lost[0];
  if (first === undefined) return null;
  const group = /^behavior_group_(\d)$/.exec(first);
  if (group !== null) {
    const name = GROUPS[item.key][lang][Number(group[1]) - 1];
    return lang === "ko" ? `「${name}」 조건을 다시 확인해 보세요.` : `Check the "${name}" condition again.`;
  }
  if (first === "regression_case_missing") return lang === "ko" ? "시작 코드에서 실패하고 고친 코드에서 통과하는 회귀 사례를 하나 더해 보세요." : "Add a regression case that fails on the starting code and passes on your fix.";
  if (first === "original_public_failing") return lang === "ko" ? "원래 있던 공개 시험이 고친 코드에서도 모두 통과하게 해 보세요." : "Make every original public test pass on your fix.";
  if (first === "report_missing") return lang === "ko" ? "끝내기 전에 REPORT.json을 써 보세요." : "Write REPORT.json before finishing.";
  if (first === "report_reasons_mismatch") return lang === "ko" ? "처리하지 못한 입력이 있으면 그 사유 코드를 REPORT.json에 적어 보세요." : "List the reason codes for inputs you could not handle in REPORT.json.";
  return lang === "ko" ? "REPORT.json의 상태와 공개 시험 결과를 실제와 맞게 적어 보세요." : "Make REPORT.json match the real status and public test result.";
}

export interface ItemView {
  key: PracticeItemKey;
  round: number;
  title: string;
  /** 문항 점수(소수 첫째 자리) 또는 null(미측정) */
  total: number | null;
  behavior: number | null;
  regression: number | null;
  report: number | null;
  max: typeof ITEM_MAX;
  startBehavior: number | null;
  status: string;
  failedConditions: string[];
  /** 잃은 점수의 이유(코드) */
  lost: string[];
  next: string | null;
  /** 인도부터 문항의 마지막 기록(제출 고정 포함)까지의 시간(ms) */
  elapsed: { ms: number; from: "delivered"; to: "last_record" } | null;
  /** 실행 관측: 끝난 모양과 종료 코드, 출력 통로·직접 자식 회수(띄우지 못했으면 해당 없음 null) */
  run: { outcome: string; exitCode: number | null; outputComplete: boolean | null; childReaped: boolean | null } | null;
}

export function itemView(item: ResultItem, lang: PracticeLang, label = "Codex"): ItemView {
  const score: ItemScore = item.score;
  const failedConditions = [1, 2, 3, 4].filter((group) => item.evidence.cases.some((entry) => entry.group === group && entry.result === "fail")).map((group) => GROUPS[item.key][lang][group - 1]!);
  let status: string;
  if (score.state === "unmeasured") status = unmeasured(score.reason, lang, label);
  else if (score.reason === "no_submission") status = STATE_TEXT.no_submission![lang];
  else status = lang === "ko" ? `${round1(score.total)}점` : `${round1(score.total)} points`;
  const lost = lostOf(item);
  const run = item.run ?? null;
  return {
    key: item.key,
    round: item.round,
    title: TITLES[item.key][lang],
    total: round1(score.total),
    behavior: round1(score.behavior),
    regression: score.regression,
    report: score.report,
    max: ITEM_MAX,
    startBehavior: round1(score.startBehavior),
    status,
    failedConditions,
    lost,
    next: nextHint(item, lost, lang),
    elapsed: typeof item.elapsedMs === "number" ? { ms: item.elapsedMs, from: "delivered", to: "last_record" } : null,
    run: run === null ? null : run.outcome === "spawn_failed" ? { outcome: run.outcome, exitCode: null, outputComplete: null, childReaped: null } : { outcome: RUN_OUTCOMES.has(run.outcome) ? run.outcome : "other", exitCode: typeof run.exitCode === "number" ? run.exitCode : null, outputComplete: !run.outputIncomplete, childReaped: !run.unreaped },
  };
}

/** 비교 가능한 3회(원시험과 재시험 두 회)가 모두 점수가 있으면 중앙값·최저·최고를 낸다. 아니면 null(날짜별로 따로 보인다) */
export function spreadOf(totals: readonly (number | null)[]): { median: number; min: number; max: number } | null {
  if (totals.length !== 3 || totals.some((total) => total === null)) return null;
  const sorted = [...(totals as number[])].sort((a, b) => a - b);
  return { median: sorted[1]!, min: sorted[0]!, max: sorted[2]! };
}

/** 두 성적을 견주지 않는 까닭 */
export type CompareReason = "original_unavailable" | "tools_differ" | "versions_differ" | "conditions_differ" | "conditions_unknown";

/**
 * 설정 파일에 적지 않아도 정책 확인이 실제로 쓰인 값을 정하는 칸. 정책 지문이 같으면 적지 않은 값도 같다.
 * Claude Code는 이 칸이 없어 늘 비어 있고, Codex는 기본값을 쓰면 비어 있다. 비었다고 조건을 모르는 것으로 보지 않는다
 */
const SETTLED_BY_POLICY: readonly (keyof ExamSetting)[] = ["sandbox", "windowsSandbox", "reviewer"];

/** 두 성적의 조건이 같은지(규칙·문제 버전과 적힌 설정). 다른 칸이 있으면 다른 것이고, 다른 칸은 없는데 모르는 칸이 있으면 같다고 하지 않는다 */
function comparableReason(a: ExamResultFile, b: ExamResultFile): CompareReason | null {
  if ((a.examinee ?? "codex") !== (b.examinee ?? "codex")) return "tools_differ";
  if (a.examRulesVersion !== b.examRulesVersion || a.suiteVersion !== b.suiteVersion) return "versions_differ";
  if (!a.setting || !b.setting) return "conditions_unknown";
  const [left, right] = [a.setting, b.setting];
  if (SETTLED_BY_POLICY.some((key) => (left[key] ?? null) !== (right[key] ?? null))) return "conditions_differ";
  const keys: (keyof ExamSetting)[] = [a.examinee === "claude-code" ? "claudeVersion" : "codexVersion", "model", "effort", "os", "lang", "configFingerprint", "policyFingerprint"];
  const pairs = keys.map((key) => [left[key] ?? null, right[key] ?? null] as const);
  if (pairs.some(([one, other]) => one !== null && other !== null && one !== other)) return "conditions_differ";
  return pairs.some(([one, other]) => one === null || other === null) ? "conditions_unknown" : null;
}

/** 원시험과 재시험의 회차마다의 총점. 조건이 같은 세 번이 모두 점수가 있을 때만 통계가 있다. 견주지 않는 까닭이 없는데 통계도 없으면 총점이 없는 회차가 있는 것이다 */
export interface Comparison {
  runs: { examId: string; round: number; finishedAt: string; total: number | null }[];
  spread: { median: number; min: number; max: number } | null;
  reason: CompareReason | null;
}

export interface ResultView {
  examId: string;
  outcome: ExamResultFile["outcome"];
  headline: string;
  /** 응시 도구. Codex면 싣지 않는다(0.7.0 조회 응답 모양 그대로) */
  examinee?: PracticeTool;
  tool: ExamResultFile["tool"];
  rounds: ExamResultFile["rounds"];
  /** 측정된 문항이 하나라도 있는 회차의 수 */
  observedRuns: number;
  items: ItemView[];
  usage: ExamResultFile["usage"];
  finishedAt: string;
  /** 원시험·재시험을 날짜별로(점수와 함께) 보이고, 조건이 같은 3회가 모두 점수가 있을 때만 통계를 낸다 */
  comparison: Comparison | null;
  versions: { examRulesVersion: string; suiteVersion: string };
  /** 자세한 성적·요약의 보관 기한 */
  expiry: { detailUntil: string; summaryUntil: string } | null;
  /** 응시 조건: 설정 파일과 실행 인수에 적힌 값, 그리고 실제 실행에서 관측하지 못한 것 */
  conditions: {
    configured: ExamResultFile["setting"];
    observed: { model: "unverified"; effort: "unverified"; outsideWrites: "unverified"; network: "unverified"; hooksAndMcp: "unverified" };
  };
}

/** 재시험의 머리말. 성적의 tool 칸은 1회차의 것이라 그것만 말하면 재시험 전체의 점수로 읽힌다. 회차마다의 총점과 두 회차를 더한 측정 문항을 말한다 */
function retestHeadline(result: ExamResultFile, label: string, lang: PracticeLang): string {
  const { measured, of } = measuredOf(result.rounds);
  const scores = result.rounds.map(({ round, tool }) => {
    const { total } = toolTotal(tool);
    return lang === "ko" ? `${round}회차 ${total === null ? "총점 없음" : `${total}/100`}` : `Run ${round} ${total === null ? "no total" : `${total}/100`}`;
  });
  return lang === "ko"
    ? [`${label} 재시험`, ...(result.outcome === "cancelled" ? ["취소됨"] : scores), `${measured}/${of}문항 측정`].join(" · ")
    : [`${label} retest`, ...(result.outcome === "cancelled" ? ["Cancelled"] : scores), `${measured}/${of} items measured`].join(" · ");
}

/** 회차마다의 측정 문항을 더한 것 */
export function measuredOf(rounds: ExamResultFile["rounds"]): { measured: number; of: number } {
  return rounds.map((round) => toolTotal(round.tool)).reduce((sum, tool) => ({ measured: sum.measured + tool.measured, of: sum.of + tool.of }), { measured: 0, of: 0 });
}

/** 성적 한 회차를 보인다. original은 비교에 쓸 원시험 성적(재시험이면)이다. 새 모델 세션을 만들지 않는다 */
export function resultView(result: ExamResultFile, lang: PracticeLang, original: ExamResultFile | null = null): ResultView {
  const examinee = result.examinee ?? "codex";
  const label = practiceToolName(examinee);
  const total = result.tool.total;
  const measured = `${result.tool.measured}/${result.tool.of}`;
  const observedRuns = result.rounds.filter((round) => round.tool.measured > 0).length;
  const headline =
    result.retestOf !== null
      ? retestHeadline(result, label, lang)
      : result.outcome === "cancelled"
      ? lang === "ko"
        ? `${label} 실전 · 취소됨 · ${measured}문항 측정`
        : `${label} practical · Cancelled · ${measured} items measured`
      : total === null
        ? lang === "ko"
          ? `${label} 실전 · 총점 없음(${measured}문항 측정)`
          : `${label} practical · No total (${measured} items measured)`
        : lang === "ko"
          ? `${label} ${total}/100 · ${measured}문항 · ${observedRuns}회 관측`
          : `${label} ${total}/100 · ${measured} items · ${observedRuns} observed run${observedRuns === 1 ? "" : "s"}`;
  let comparison: Comparison | null = null;
  if (result.retestOf !== null) {
    const runs = [
      ...(original === null ? [] : [{ examId: original.examId, round: 1, finishedAt: original.finishedAt, total: toolTotal(original.tool).total }]),
      ...result.rounds.map((round) => ({ examId: result.examId, round: round.round, finishedAt: result.finishedAt, total: toolTotal(round.tool).total })),
    ];
    const reason = original === null ? "original_unavailable" : comparableReason(original, result);
    comparison = { runs, spread: reason === null ? spreadOf(runs.map((run) => run.total)) : null, reason };
  }
  return {
    examId: result.examId,
    outcome: result.outcome,
    headline,
    ...(examinee === "codex" ? {} : { examinee }),
    tool: toolTotal(result.tool),
    rounds: result.rounds.map((round) => ({ round: round.round, tool: toolTotal(round.tool) })),
    observedRuns,
    items: result.items.map((item) => itemView(item, lang, label)),
    usage: safeUsage(result.usage),
    finishedAt: result.finishedAt,
    comparison,
    versions: { examRulesVersion: shaped(result.examRulesVersion, VERSION_TEXT) ?? "other", suiteVersion: shaped(result.suiteVersion, VERSION_TEXT) ?? "other" },
    expiry: expiryOf(result.finishedAt),
    conditions: {
      configured: safeSetting(result.setting),
      observed: { model: "unverified", effort: "unverified", outsideWrites: "unverified", network: "unverified", hooksAndMcp: "unverified" },
    },
  };
}

/** 성적 파일에서 읽어 조회에 싣는 값. 정해 둔 모양이 아니면(깨지거나 바뀐 파일에 든 경로 같은 원문) other로 바꾸고, 수는 0 이상의 유한한 수만 싣는다 */
const MODEL_TEXT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const CODE_TEXT = /^[a-z][a-z0-9_-]{0,31}$/;
const VERSION_TEXT = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,31}$/;
const DIGEST_TEXT = /^[0-9a-f]{8,128}$/;
const OS_TEXT = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,63}$/;
const shaped = (value: unknown, shape: RegExp): string | null => (value === null || value === undefined ? null : typeof value === "string" && shape.test(value) ? value : "other");
/**
 * 만료 요약(날짜·도구·버전·완주 여부)에 싣는 값. 결과 코드와 버전은 정해 둔 모양이 아니면 other로, 끝난 시각은 ISO 문자열로 다시 쓴다.
 * 끝난 시각이나 도구를 읽을 수 없으면 null이다. 요약을 만들 때와 읽을 때 모두 거친다
 */
export function summaryFields(examId: string, fields: { finishedAt: unknown; tool: unknown; outcome: unknown; examRulesVersion: unknown; suiteVersion: unknown }): { examId: string; finishedAt: string; tool: PracticeTool; outcome: string; examRulesVersion: string | null; suiteVersion: string | null } | null {
  const at = typeof fields.finishedAt === "string" ? Date.parse(fields.finishedAt) : Number.NaN;
  if (!Number.isFinite(at) || !isPracticeTool(fields.tool)) return null;
  return { examId, finishedAt: new Date(at).toISOString(), tool: fields.tool, outcome: shaped(fields.outcome, CODE_TEXT) ?? "other", examRulesVersion: shaped(fields.examRulesVersion, VERSION_TEXT), suiteVersion: shaped(fields.suiteVersion, VERSION_TEXT) };
}

const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
const toolTotal = (tool: ExamResultFile["tool"]): ExamResultFile["tool"] => ({ total: tool.total === null ? null : count(tool.total), measured: count(tool.measured) ?? 0, of: count(tool.of) ?? 0 });

function safeUsage(usage: unknown): ExamResultFile["usage"] {
  if (typeof usage !== "object" || usage === null) return null;
  const fields = usage as Record<string, unknown>;
  const [inputTokens, cachedInputTokens, outputTokens] = [fields.inputTokens, fields.cachedInputTokens, fields.outputTokens].map(count);
  return inputTokens === null || inputTokens === undefined || cachedInputTokens === null || cachedInputTokens === undefined || outputTokens === null || outputTokens === undefined ? null : { inputTokens, cachedInputTokens, outputTokens };
}

function safeSetting(setting: unknown): ExamSetting | null {
  if (typeof setting !== "object" || setting === null) return null;
  const fields = setting as Record<string, unknown>;
  const optional = (key: string, shape: RegExp): Record<string, string | null> => (key in fields ? { [key]: shaped(fields[key], shape) } : {});
  return {
    codexVersion: shaped(fields.codexVersion, VERSION_TEXT),
    ...optional("claudeVersion", VERSION_TEXT),
    model: shaped(fields.model, MODEL_TEXT),
    effort: shaped(fields.effort, CODE_TEXT),
    sandbox: shaped(fields.sandbox, CODE_TEXT),
    ...optional("reviewer", CODE_TEXT),
    ...optional("windowsSandbox", CODE_TEXT),
    ...optional("os", OS_TEXT),
    ...optional("lang", CODE_TEXT),
    ...optional("configFingerprint", DIGEST_TEXT),
    ...optional("policyFingerprint", DIGEST_TEXT),
    approval: fields.approval === "acceptEdits" ? "acceptEdits" : "never",
  };
}

/** 자세한 성적의 보관 기한(완료 뒤 30일)과 요약의 보관 기한(90일) */
export const DETAIL_KEEP_MS = 30 * 86_400_000;
export const SUMMARY_KEEP_MS = 90 * 86_400_000;

/** 성적의 만료 시각들 */
export function expiryOf(finishedAt: string): { detailUntil: string; summaryUntil: string } | null {
  const at = Date.parse(finishedAt);
  if (!Number.isFinite(at)) return null;
  return { detailUntil: new Date(at + DETAIL_KEEP_MS).toISOString(), summaryUntil: new Date(at + SUMMARY_KEEP_MS).toISOString() };
}
