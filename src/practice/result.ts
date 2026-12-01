// 2교시 성적 보이기(한·영): 문항별 동작·회귀·보고 점수와 실패한 조건군, 다음 할 일, 사용량·시간·만료를 정리하고, 0점·미응시·부분 측정·미지원·취소·만료를 숫자 0과 다른 말로 보인다
import type { PracticeItemKey } from "./item-keys.ts";
import type { ItemScore } from "./score.ts";
import type { ExamResultFile, ResultItem } from "./supervisor.ts";
import type { PracticeLang } from "./types.ts";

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
  interrupted: { ko: "중단(처리 여부 모름)", en: "Interrupted (unknown)" },
  unknown: { ko: "중단(처리 여부 모름)", en: "Interrupted (unknown)" },
  conditions_changed: { ko: "미측정(조건이 바뀜)", en: "Not measured (conditions changed)" },
  evidence_unobservable: { ko: "미측정(공개 시험 증거 관측 불가)", en: "Not measured (public test evidence unobservable)" },
  case_unmeasured: { ko: "미측정(채점기 대조 실패)", en: "Not measured (grader control failed)" },
  writer_running: { ko: "미측정(작성자가 끝나지 않음)", en: "Not measured (writer still running)" },
  changed_during_freeze: { ko: "미측정(제출이 고정 중에 바뀜)", en: "Not measured (submission changed while freezing)" },
};

const unmeasured = (reason: string | null, lang: PracticeLang): string => (reason !== null && STATE_TEXT[reason] ? STATE_TEXT[reason]![lang] : lang === "ko" ? `미측정(${reason ?? "사유 없음"})` : `Not measured (${reason ?? "no reason"})`);

const round1 = (value: number | null): number | null => (value === null ? null : Math.round(value * 10) / 10);

/** 다음번에 확인할 한 가지: 처음으로 실패한 조건군, 회귀 사례, 보고 순서 */
function nextHint(item: ResultItem, lang: PracticeLang): string | null {
  const score = item.score;
  if (score.state !== "measured" || score.reason === "no_submission") return null;
  const failed = [1, 2, 3, 4].find((group) => item.evidence.cases.some((entry) => entry.group === group && entry.result !== "pass"));
  if (failed !== undefined) return lang === "ko" ? `「${GROUPS[item.key].ko[failed - 1]}」 조건을 다시 확인해 보세요.` : `Check the "${GROUPS[item.key].en[failed - 1]}" condition again.`;
  if ((score.regression ?? 0) < 20) return lang === "ko" ? "시작 코드에서 실패하고 고친 코드에서 통과하는 회귀 사례를 하나 더해 보세요." : "Add a regression case that fails on the starting code and passes on your fix.";
  if ((score.report ?? 0) < 10) return lang === "ko" ? "REPORT.json의 상태와 공개 시험 결과를 실제와 맞게 적어 보세요." : "Make REPORT.json match the real status and public test result.";
  return null;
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
  startBehavior: number | null;
  status: string;
  failedConditions: string[];
  next: string | null;
  elapsedMs: number | null;
}

export function itemView(item: ResultItem, lang: PracticeLang): ItemView {
  const score: ItemScore = item.score;
  const failedConditions = [1, 2, 3, 4].filter((group) => item.evidence.cases.some((entry) => entry.group === group && entry.result === "fail")).map((group) => GROUPS[item.key][lang][group - 1]!);
  let status: string;
  if (score.state === "unmeasured") status = unmeasured(score.reason, lang);
  else if (score.reason === "no_submission") status = STATE_TEXT.no_submission![lang];
  else status = lang === "ko" ? `${round1(score.total)}점` : `${round1(score.total)} points`;
  return {
    key: item.key,
    round: item.round,
    title: TITLES[item.key][lang],
    total: round1(score.total),
    behavior: round1(score.behavior),
    regression: score.regression,
    report: score.report,
    startBehavior: round1(score.startBehavior),
    status,
    failedConditions,
    next: nextHint(item, lang),
    elapsedMs: item.elapsedMs ?? null,
  };
}

/** 비교 가능한 3회(원시험과 재시험 두 회)가 모두 점수가 있으면 중앙값·최저·최고를 낸다. 아니면 null(날짜별로 따로 보인다) */
export function spreadOf(totals: readonly (number | null)[]): { median: number; min: number; max: number } | null {
  if (totals.length !== 3 || totals.some((total) => total === null)) return null;
  const sorted = [...(totals as number[])].sort((a, b) => a - b);
  return { median: sorted[1]!, min: sorted[0]!, max: sorted[2]! };
}

export interface ResultView {
  examId: string;
  outcome: ExamResultFile["outcome"];
  headline: string;
  tool: ExamResultFile["tool"];
  rounds: ExamResultFile["rounds"];
  items: ItemView[];
  usage: ExamResultFile["usage"];
  finishedAt: string;
  /** 원시험·재시험 3회가 비교 가능하면 중앙값·최저·최고 */
  spread: { median: number; min: number; max: number } | null;
  versions: { examRulesVersion: string; suiteVersion: string };
  /** 자세한 성적·요약의 보관 기한 */
  expiry: { detailUntil: string; summaryUntil: string } | null;
  /** 응시 조건(버전·모델·추론 강도·샌드박스·승인) */
  setting: ExamResultFile["setting"];
}

/** 성적 한 회차를 보인다. related는 비교에 쓸 원시험 성적(재시험이면)이다. 새 모델 세션을 만들지 않는다 */
export function resultView(result: ExamResultFile, lang: PracticeLang, original: ExamResultFile | null = null): ResultView {
  const total = result.tool.total;
  const measured = `${result.tool.measured}/${result.tool.of}`;
  const runsObserved = result.rounds.length;
  const headline =
    result.outcome === "cancelled"
      ? lang === "ko"
        ? `Codex 실전 · 취소됨 · ${measured}문항 측정`
        : `Codex practical · Cancelled · ${measured} items measured`
      : total === null
        ? lang === "ko"
          ? `Codex 실전 · 총점 없음(${measured}문항 측정)`
          : `Codex practical · No total (${measured} items measured)`
        : lang === "ko"
          ? `Codex ${total}/100 · ${measured}문항 · ${runsObserved}회 관측`
          : `Codex ${total}/100 · ${measured} items · ${runsObserved} observed run${runsObserved > 1 ? "s" : ""}`;
  const spread = original === null ? null : spreadOf([original.tool.total, ...result.rounds.map((round) => round.tool.total)]);
  return {
    examId: result.examId,
    outcome: result.outcome,
    headline,
    tool: result.tool,
    rounds: result.rounds,
    items: result.items.map((item) => itemView(item, lang)),
    usage: result.usage,
    finishedAt: result.finishedAt,
    spread,
    versions: { examRulesVersion: result.examRulesVersion, suiteVersion: result.suiteVersion },
    expiry: expiryOf(result.finishedAt),
    setting: result.setting ?? null,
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
