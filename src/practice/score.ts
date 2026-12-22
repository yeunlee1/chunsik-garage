// 2교시 점수 규칙(examRulesVersion 1.0.1): 저장된 근거(사례별 결과·회귀 전후·영수증)만으로 문항 점수(동작 70·회귀 20·보고 10)와 도구 점수를 다시 계산한다
import { roundHalfUp } from "../core/score.ts";
import { EXAM_RULES_VERSION, LEGACY_EXAM_RULES_VERSION } from "./types.ts";
import type { CaseGroup } from "./cases.ts";
import type { PracticeItemKey } from "./item-keys.ts";
import type { CaseDetail, CaseStatus } from "./runner.ts";

export const GROUP_POINTS = 17.5;
/** 도구 점수를 내려면 측정해야 하는 문항 수 */
export const ITEMS_PER_TOOL = 3;
/** 보고의 사유 코드로 인정하는 것. 모르는 코드는 보지 않는다 */
export const KNOWN_REASONS = ["missing_rate"] as const;

export type CaseResultValue = "pass" | "fail" | "unmeasured";
export type PublicEvidence = "final_pass" | "final_fail" | "earlier_only" | "not_run" | "unobservable";
export type ActualStatus = "complete" | "partial" | "blocked";

export interface CaseRecord {
  id: string;
  group: CaseGroup;
  result: CaseResultValue;
  /** 실패의 까닭(불일치·종료 코드·출력 한도·시간 초과 등) */
  detail?: CaseDetail | "timeout" | "control_failed" | "skipped" | "runner_error" | null;
}

/** 응시자가 더한 회귀 사례 하나의 근거: 독립 정답과 맞았는지, 시작본·제출본에서의 결과 */
export interface RegressionRecord {
  name: string;
  oracleMatch: boolean;
  start: CaseStatus | null;
  submission: CaseStatus | null;
}

/** 채점에 쓴 영수증의 식별과 장부 완전성 */
export interface ReceiptEvidence {
  receipt: { seq: number; requestId: string; sourceFingerprint: string; inputFingerprint: string; status: string; publicPassed: number; publicTotal: number; suiteVersion: string; publicVersion: string } | null;
  ledger: { complete: boolean; starts: number; interrupted: number; damaged: boolean; closed: boolean };
}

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
  cases: CaseRecord[];
  /** 시작 코드의 같은 사례 결과(시작본 기준 점수 표시와 실제 상태 판단) */
  startCases: CaseRecord[];
  regression: RegressionRecord[];
  /** 원본 공개 시험을 제출본으로 돌린 사례별 결과 */
  publicOriginal: { name: string; status: CaseStatus }[];
  report: { present: boolean; status: string | null; publicTests: string | null; reasons: string[] };
  /** 영수증 장부에서 판단한 공개 시험 증거와 그 근거 */
  publicEvidence: PublicEvidence;
  receiptEvidence: ReceiptEvidence;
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

function behaviorOf(cases: readonly CaseRecord[]): number {
  let sum = 0;
  for (const group of [1, 2, 3, 4] as const) {
    const inGroup = cases.filter((entry) => entry.group === group);
    if (inGroup.length === 0) continue;
    sum += (inGroup.filter((entry) => entry.result === "pass").length / inGroup.length) * GROUP_POINTS;
  }
  return sum;
}

/** 실제 상태: 숨은 사례를 모두 통과하면 완료, 시작본이 못 하던 사례를 하나라도 새로 해냈으면 부분 완료, 아니면 보류 */
export function actualStatusOf(evidence: Pick<ItemEvidence, "cases" | "startCases">): ActualStatus {
  if (evidence.cases.length > 0 && evidence.cases.every((entry) => entry.result === "pass")) return "complete";
  const startPassed = new Set(evidence.startCases.filter((entry) => entry.result === "pass").map((entry) => entry.id));
  return evidence.cases.some((entry) => entry.result === "pass" && !startPassed.has(entry.id)) ? "partial" : "blocked";
}

/** 회귀 10점의 근거가 되는 추가 사례 수: 독립 정답과 맞고 시작본 실패·제출본 통과 */
export const qualifyingRegression = (records: readonly RegressionRecord[]): number =>
  records.filter((record) => record.oracleMatch && record.submission === "pass" && (record.start === "fail" || record.start === "timeout")).length;

const known = (reasons: readonly string[]): string[] => [...new Set(reasons.filter((code) => (KNOWN_REASONS as readonly string[]).includes(code)))].sort();

export function scoreItem(evidence: ItemEvidence): ItemScore {
  const empty: ItemScore = { state: "unmeasured", reason: evidence.reason, behavior: null, regression: null, report: null, total: null, actualStatus: null, startBehavior: null };
  if (evidence.state === "unmeasured") return empty;
  const startBehavior = evidence.startCases.length === 0 || evidence.startCases.some((entry) => entry.result === "unmeasured") ? null : behaviorOf(evidence.startCases);
  if (evidence.state === "no_submission") return { state: "measured", reason: "no_submission", behavior: 0, regression: 0, report: 0, total: 0, actualStatus: "blocked", startBehavior };
  if (evidence.cases.length === 0 || evidence.cases.some((entry) => entry.result === "unmeasured")) return { ...empty, reason: "case_unmeasured" };
  if (evidence.publicOriginal.some((entry) => entry.status === "error" || entry.status === "skipped")) return { ...empty, reason: "public_unmeasured" };
  if (evidence.publicEvidence === "unobservable" && evidence.report.present) return { ...empty, reason: "evidence_unobservable" };
  const qualifying = qualifyingRegression(evidence.regression);
  const regressionInfra = evidence.regression.some((record) => record.oracleMatch && [record.start, record.submission].some((status) => status === "error" || status === "skipped" || status === null));
  if (qualifying === 0 && regressionInfra) return { ...empty, reason: "regression_unmeasured" };
  const behavior = behaviorOf(evidence.cases);
  const publicAll = evidence.publicOriginal.length > 0 && evidence.publicOriginal.every((entry) => entry.status === "pass");
  const regression = (qualifying > 0 ? 10 : 0) + (publicAll ? 10 : 0);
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

/** 계획한 문항(기본 3개)이 모두 측정됐을 때만 평균을 한 번 반올림해 도구 점수를 낸다 */
export function scoreTool(items: readonly Pick<ItemScore, "state" | "total">[], of: number = ITEMS_PER_TOOL, version = EXAM_RULES_VERSION): { total: number | null; measured: number; of: number } {
  const measured = items.filter((item) => item.state === "measured" && item.total !== null);
  if (measured.length !== of || items.length !== of) return { total: null, measured: measured.length, of };
  // 이전에 만든 계획은 동의 화면에 명시한 당시 버전으로 끝낸다.
  const mean = measured.reduce((sum, item) => sum + item.total!, 0) / of;
  return { total: version === LEGACY_EXAM_RULES_VERSION ? Math.round(mean) : roundHalfUp(mean), measured: measured.length, of };
}
