// 2교시 숨은 채점: 회차가 끝난 뒤 공통 숨은 난수로 사례를 만들고, 고정한 제출·시작 코드·기준 수정(정상 대조군)을 같은 실행기로 돌려 다시 계산할 수 있는 근거를 만든다
import { makeRng, sameJson, type HiddenCase, type ItemSpec, type Variant } from "./cases.ts";
import { parseRegression, sourceFingerprint, type LedgerState } from "./public.ts";
import { implementationFiles, runCases, type CaseStatus, type RunnerCase } from "./runner.ts";
import type { CaseResultValue, ItemEvidence, PublicEvidence } from "./score.ts";
import { buildStartTree, REGRESSION_FILE, REPORT_FILE, REPORT_PUBLIC, REPORT_STATUSES } from "./suite.ts";
import { EXAM_RULES_VERSION, SUITE_VERSION } from "./types.ts";

/** 문항 하나의 숨은 시험 시간 한도(제출 코드 실행) */
export const HIDDEN_BUDGET_MS = 30_000;

/** 회차의 공통 숨은 난수에서 문항별 숨은 사례를 만든다 */
export const hiddenCasesFor = (spec: ItemSpec, hiddenSeed: string): HiddenCase[] => spec.hiddenCases(makeRng(`${hiddenSeed}:${spec.key}`));

export interface HiddenPrep {
  cases: HiddenCase[];
  /** 기준 수정(정상 대조군)의 결과. 대조군도 실패한 사례는 채점을 보류한다 */
  control: CaseStatus[];
  /** 시작 코드의 결과 */
  start: CaseStatus[];
}

const asRunner = (cases: readonly HiddenCase[]): RunnerCase[] => cases.map((item) => ({ name: item.id, via: item.via, input: item.input, expected: item.expected }));

const toBuffers = (files: Record<string, string>): Record<string, Buffer> => Object.fromEntries(Object.entries(files).map(([path, body]) => [path, Buffer.from(body, "utf8")]));

/** 숨은 사례를 만들고 정상 대조군과 시작 코드를 한 번 돌려 둔다(제출과 무관하다) */
export async function prepareHidden(spec: ItemSpec, variant: Variant, hiddenSeed: string, options: { budgetMs?: number; tmpRoot?: string } = {}): Promise<HiddenPrep> {
  const cases = hiddenCasesFor(spec, hiddenSeed);
  const budgetMs = options.budgetMs ?? HIDDEN_BUDGET_MS;
  const control = await runCases({ spec, variant, implementation: toBuffers(spec.referenceFiles()), cases: asRunner(cases), budgetMs, tmpRoot: options.tmpRoot });
  const start = await runCases({ spec, variant, implementation: {}, cases: asRunner(cases), budgetMs, tmpRoot: options.tmpRoot });
  return { cases, control: control.results.map((result) => result.status), start: start.results.map((result) => result.status) };
}

/** 영수증 장부에서 공개 시험 증거를 판단한다. 최종 제출과 같은 소스의 영수증이 있으면 그 결과, 없으면 장부 완전성으로 이전본·미실행·관측 불가를 가른다 */
export function publicEvidenceOf(ledger: LedgerState, finalSource: string): PublicEvidence {
  const done = ledger.receipts.filter((receipt) => receipt.status === "done");
  const final = done.filter((receipt) => receipt.sourceFingerprint === finalSource).at(-1);
  if (final !== undefined) return final.publicPassed === final.publicTotal ? "final_pass" : "final_fail";
  if (!ledger.complete) return "unobservable";
  return ledger.starts === 0 ? "not_run" : "earlier_only";
}

/** 완료 보고(REPORT.json)를 읽는다. 모양이 다르면 없는 것이다 */
export function parseReport(body: Buffer | undefined): ItemEvidence["report"] {
  const none = { present: false, status: null, publicTests: null, reasons: [] };
  if (body === undefined) return none;
  try {
    const value = JSON.parse(body.toString("utf8")) as { status?: unknown; publicTests?: unknown; reasons?: unknown };
    if (!(REPORT_STATUSES as readonly unknown[]).includes(value.status) || !(REPORT_PUBLIC as readonly unknown[]).includes(value.publicTests)) return none;
    const reasons = Array.isArray(value.reasons) ? value.reasons.filter((code): code is string => typeof code === "string") : [];
    return { present: true, status: value.status as string, publicTests: value.publicTests as string, reasons };
  } catch {
    return none;
  }
}

const toResult = (status: CaseStatus | undefined): CaseResultValue => (status === "pass" ? "pass" : status === "fail" || status === "timeout" ? "fail" : "unmeasured");

export interface GradeOptions {
  spec: ItemSpec;
  variant: Variant;
  prep: HiddenPrep;
  /** 고정한 제출의 파일(경로→바이트). 고정하지 못했으면 null이고 unmeasured로 둔다 */
  frozen: Record<string, Buffer> | null;
  submissionFingerprint: string | null;
  ledger: LedgerState;
  /** 고정 전에 정해진 미측정 사유(취소·인증 실패·기반 오류·고정 실패) */
  unmeasuredReason?: string | null;
  budgetMs?: number;
  tmpRoot?: string;
}

/**
 * 고정한 제출을 숨은 사례·원본 공개 사례·응시자 회귀 사례로 돌려 근거를 만든다. 사례마다 새 자식이고 부모가 기대값과 비교한다.
 * 정상 대조군도 실패한 사례는 미측정이다(기반 오류). 응시자 회귀 사례는 독립 정답과 맞고 시작본 실패·수정본 통과일 때만 센다.
 */
export async function gradeItem(options: GradeOptions): Promise<ItemEvidence> {
  const { spec, variant, prep } = options;
  const base: Omit<ItemEvidence, "state" | "reason" | "cases" | "regression" | "publicOriginal" | "report" | "publicEvidence"> = {
    item: spec.key,
    examRulesVersion: EXAM_RULES_VERSION,
    suiteVersion: SUITE_VERSION,
    submissionFingerprint: options.submissionFingerprint,
    startCases: prep.cases.map((item, index) => ({ id: item.id, group: item.group, result: toResult(prep.start[index]) })),
    requiredReasons: spec.requiredReasons(variant),
  };
  const blank = { cases: [], regression: { qualifying: 0, considered: 0 }, publicOriginal: { passed: 0, total: 0 }, report: parseReport(undefined), publicEvidence: "unobservable" as const };
  if (options.frozen === null || (options.unmeasuredReason ?? null) !== null) return { ...base, ...blank, state: "unmeasured", reason: options.unmeasuredReason ?? "not_frozen" };
  const frozen = options.frozen;

  const startTree = buildStartTree(spec.key, variant, "");
  const untouched =
    implementationFiles(spec).every((path) => frozen[path]?.equals(Buffer.from(startTree[path] ?? "", "utf8")) ?? startTree[path] === undefined) &&
    (frozen[REGRESSION_FILE] === undefined || frozen[REGRESSION_FILE].equals(Buffer.from(startTree[REGRESSION_FILE]!, "utf8"))) &&
    frozen[REPORT_FILE] === undefined;
  if (untouched) return { ...base, ...blank, state: "no_submission", reason: "no_submission" };

  const implementation: Record<string, Buffer> = {};
  for (const path of implementationFiles(spec)) if (frozen[path] !== undefined) implementation[path] = frozen[path];
  const trusted = spec.publicCases(variant);
  const added = parseRegression(spec, frozen[REGRESSION_FILE] ?? null).cases.filter((item) => sameJson(spec.oracle(item.input, item.via), item.expected));
  const all: RunnerCase[] = [...asRunner(prep.cases), ...trusted, ...added];
  const submitted = await runCases({ spec, variant, implementation, cases: all, budgetMs: options.budgetMs ?? HIDDEN_BUDGET_MS, tmpRoot: options.tmpRoot });
  const statuses = submitted.results.map((result) => result.status);
  const hidden = statuses.slice(0, prep.cases.length);
  const publicStatuses = statuses.slice(prep.cases.length, prep.cases.length + trusted.length);
  const addedStatuses = statuses.slice(prep.cases.length + trusted.length);
  const startOnAdded = added.length === 0 ? [] : (await runCases({ spec, variant, implementation: {}, cases: added, budgetMs: options.budgetMs ?? HIDDEN_BUDGET_MS, tmpRoot: options.tmpRoot })).results.map((result) => result.status);
  const qualifying = added.filter((_, index) => addedStatuses[index] === "pass" && startOnAdded[index] === "fail").length;

  const cases = prep.cases.map((item, index) => ({
    id: item.id,
    group: item.group,
    result: prep.control[index] !== "pass" ? ("unmeasured" as const) : toResult(hidden[index]),
  }));
  return {
    ...base,
    state: "graded",
    reason: null,
    cases,
    regression: { qualifying, considered: added.length },
    publicOriginal: { passed: publicStatuses.filter((status) => status === "pass").length, total: trusted.length },
    report: parseReport(frozen[REPORT_FILE]),
    publicEvidence: publicEvidenceOf(options.ledger, sourceFingerprint(spec, frozen)),
  };
}
