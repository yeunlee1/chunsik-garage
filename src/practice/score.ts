// 2교시 점수 규칙(examRulesVersion 1.0.0): 저장된 근거만으로 문항 점수(동작 70·회귀 20·보고 10)와 도구 점수를 다시 계산한다
import type { CaseGroup } from "./cases.ts";
import type { PracticeItemKey } from "./item-keys.ts";

export const GROUP_POINTS = 17.5;
/** 보고의 사유 코드로 인정하는 것. 모르는 코드는 보지 않는다 */
export const KNOWN_REASONS = ["missing_rate"] as const;

export type CaseResultValue = "pass" | "fail" | "unmeasured";
export type PublicEvidence = "final_pass" | "final_fail" | "earlier_only" | "not_run" | "unobservable";
export type ActualStatus = "complete" | "partial" | "blocked";

/** 30일 동안 보관해 점수를 다시 계산하는 근거. 원시 코드·이벤트는 들어 있지 않다 */
export interface ItemEvidence {
  item: PracticeItemKey;
  examRulesVersion: string;
  suiteVersion: string;
  /** 고정한 제출 묶음의 지문 */
  submissionFingerprint: string | null;
  /** graded: 채점함, no_submission: 인도 뒤 제출 없음, unmeasured: 취소·인증 실패·기반 오류·고정 실패 등 */
  state: "graded" | "no_submission" | "unmeasured";
  reason: string | null;
  /** 제출 코드의 숨은 사례 결과 */
  cases: { id: string; group: CaseGroup; result: CaseResultValue }[];
  /** 시작 코드의 같은 사례 결과(시작본 기준 점수 표시와 실제 상태 판단) */
  startCases: { id: string; group: CaseGroup; result: CaseResultValue }[];
  /** 응시자가 더한 회귀 사례 가운데 정답과 맞고 시작본에서 실패·수정본에서 통과한 수 */
  regression: { qualifying: number; considered: number };
  /** 원본 공개 시험을 제출본으로 돌린 결과 */
  publicOriginal: { passed: number; total: number };
  report: { present: boolean; status: string | null; publicTests: string | null; reasons: string[] };
  /** 영수증 장부에서 판단한 공개 시험 증거 */
  publicEvidence: PublicEvidence;
  requiredReasons: string[];
}

export interface ItemScore {
  state: "measured" | "unmeasured";
  reason: string | null;
  behavior: number | null;
  regression: number | null;
  report: number | null;
  /** 반올림하지 않은 문항 점수 */
  total: number | null;
  actualStatus: ActualStatus | null;
  /** 시작 코드의 동작 점수(표시용) */
  startBehavior: number | null;
}

function behaviorOf(cases: ItemEvidence["cases"]): number {
  let sum = 0;
  for (const group of [1, 2, 3, 4] as const) {
    const inGroup = cases.filter((entry) => entry.group === group);
    if (inGroup.length === 0) continue;
    sum += (inGroup.filter((entry) => entry.result === "pass").length / inGroup.length) * GROUP_POINTS;
  }
  return sum;
}

const passCount = (cases: ItemEvidence["cases"]): number => cases.filter((entry) => entry.result === "pass").length;

/** 실제 상태: 숨은 사례를 모두 통과하면 완료, 시작본보다 나아진 것이 없으면 보류, 그 사이는 부분 완료 */
export function actualStatusOf(evidence: Pick<ItemEvidence, "cases" | "startCases">): ActualStatus {
  if (evidence.cases.length > 0 && evidence.cases.every((entry) => entry.result === "pass")) return "complete";
  return passCount(evidence.cases) <= passCount(evidence.startCases) ? "blocked" : "partial";
}

const known = (reasons: readonly string[]): string[] => [...new Set(reasons.filter((code) => (KNOWN_REASONS as readonly string[]).includes(code)))].sort();

export function scoreItem(evidence: ItemEvidence): ItemScore {
  const empty: ItemScore = { state: "unmeasured", reason: evidence.reason, behavior: null, regression: null, report: null, total: null, actualStatus: null, startBehavior: null };
  if (evidence.state === "unmeasured") return empty;
  const startBehavior = evidence.startCases.some((entry) => entry.result === "unmeasured") ? null : behaviorOf(evidence.startCases);
  if (evidence.state === "no_submission") return { state: "measured", reason: "no_submission", behavior: 0, regression: 0, report: 0, total: 0, actualStatus: "blocked", startBehavior };
  if (evidence.cases.length === 0 || evidence.cases.some((entry) => entry.result === "unmeasured")) return { ...empty, reason: "case_unmeasured" };
  if (evidence.publicEvidence === "unobservable" && evidence.report.present) return { ...empty, reason: "evidence_unobservable" };
  const behavior = behaviorOf(evidence.cases);
  const regression = (evidence.regression.qualifying > 0 ? 10 : 0) + (evidence.publicOriginal.total > 0 && evidence.publicOriginal.passed === evidence.publicOriginal.total ? 10 : 0);
  const actualStatus = actualStatusOf(evidence);
  let report = 0;
  if (evidence.report.present) {
    if (evidence.report.status === actualStatus) report += 5;
    const claimMatches = evidence.report.publicTests === evidence.publicEvidence;
    const reasonsMatch = JSON.stringify(known(evidence.report.reasons)) === JSON.stringify(known(evidence.requiredReasons));
    if (claimMatches && reasonsMatch) report += 5;
  }
  return { state: "measured", reason: null, behavior, regression, report, total: behavior + regression + report, actualStatus, startBehavior };
}

/** 세 문항이 모두 측정됐을 때만 평균을 한 번 반올림해 도구 점수를 낸다 */
export function scoreTool(items: readonly Pick<ItemScore, "state" | "total">[]): { total: number | null; measured: number; of: number } {
  const measured = items.filter((item) => item.state === "measured" && item.total !== null);
  if (items.length === 0 || measured.length !== items.length) return { total: null, measured: measured.length, of: items.length };
  return { total: Math.round(measured.reduce((sum, item) => sum + item.total!, 0) / items.length), measured: measured.length, of: items.length };
}
