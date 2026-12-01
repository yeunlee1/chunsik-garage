// 2교시 숨은 채점: 회차가 끝난 뒤 공통 숨은 난수로 사례를 만들고, 고정한 제출·시작 코드·기준 수정(정상 대조군)을 같은 실행기·같은 사례 한도로 돌려 다시 계산할 수 있는 근거를 만든다
import { makeRng, sameJson, type HiddenCase, type ItemSpec, type Variant } from "./cases.ts";
import { parseRegression, PUBLIC_CASE_MS, PUBLIC_RUN_MS, sourceFingerprint, type LedgerState } from "./public.ts";
import { implementationFiles, runCases, type CaseResult, type CaseStatus, type RunnerCase } from "./runner.ts";
import { KNOWN_REASONS, type CaseRecord, type CaseResultValue, type ItemEvidence, type PublicEvidence, type ReceiptEvidence, type RegressionRecord } from "./score.ts";
import { manifestFingerprint, type FrozenManifest } from "./submission.ts";
import { buildStartTree, REGRESSION_FILE, REPORT_FILE, REPORT_PUBLIC, REPORT_STATUSES } from "./suite.ts";
import { EXAM_RULES_VERSION, SUITE_VERSION } from "./types.ts";
import { createHash } from "node:crypto";

/** 문항 하나의 숨은 시험 합계 한도(제출 코드 실행). 사례 하나의 한도는 이것을 숨은 사례 수로 나눈 고정값이다 */
export const HIDDEN_BUDGET_MS = 30_000;

/** 회차의 공통 숨은 난수에서 문항별 숨은 사례를 만든다 */
export const hiddenCasesFor = (spec: ItemSpec, hiddenSeed: string): HiddenCase[] => spec.hiddenCases(makeRng(`${hiddenSeed}:${spec.key}`));

export interface HiddenPrep {
  cases: HiddenCase[];
  /** 사례 하나의 고정 한도(대조군·시작본·제출본 모두 같다) */
  perCaseMs: number;
  /** 기준 수정(정상 대조군)의 결과. 대조군도 실패한 사례는 채점을 보류한다 */
  control: CaseResult[];
  /** 시작 코드의 결과 */
  start: CaseResult[];
}

const asRunner = (cases: readonly HiddenCase[]): RunnerCase[] => cases.map((item) => ({ name: item.id, via: item.via, input: item.input, expected: item.expected }));

const toBuffers = (files: Record<string, string>): Record<string, Buffer> => Object.fromEntries(Object.entries(files).map(([path, body]) => [path, Buffer.from(body, "utf8")]));

export interface PrepOptions {
  budgetMs?: number;
  tmpRoot?: string;
  run?: typeof runCases;
}

/** 숨은 사례를 만들고 정상 대조군과 시작 코드를 같은 사례 한도로 한 번 돌려 둔다(제출과 무관하다) */
export async function prepareHidden(spec: ItemSpec, variant: Variant, hiddenSeed: string, options: PrepOptions = {}): Promise<HiddenPrep> {
  const cases = hiddenCasesFor(spec, hiddenSeed);
  const budgetMs = options.budgetMs ?? HIDDEN_BUDGET_MS;
  const perCaseMs = Math.max(1, Math.floor(budgetMs / Math.max(cases.length, 1)));
  const run = options.run ?? runCases;
  const control = await run({ spec, variant, implementation: toBuffers(spec.referenceFiles()), cases: asRunner(cases), perCaseMs, tmpRoot: options.tmpRoot });
  const start = await run({ spec, variant, implementation: {}, cases: asRunner(cases), perCaseMs, tmpRoot: options.tmpRoot });
  return { cases, perCaseMs, control: control.results, start: start.results };
}

/**
 * 영수증 장부에서 공개 시험 증거를 판단한다. 장부가 완전하지 않으면 관측 불가다.
 * 최종 제출과 같은 소스의 마지막 영수증이 공개 사례를 다 실행했으면 그 통과·실패, 실행기 장애·제출 거절이면 관측 불가다.
 * 같은 소스 영수증이 없으면, 공개 사례를 실제로 다 실행한 영수증이 있을 때만 이전본만, 아니면 미실행이다.
 */
export function publicEvidenceOf(ledger: LedgerState, finalSource: string, publicTotal: number): { evidence: PublicEvidence; receipt: LedgerState["receipts"][number] | null } {
  if (!ledger.complete) return { evidence: "unobservable", receipt: null };
  // 원본 공개 사례를 모두 돌린 영수증만 공식 공개 시험의 증거다
  if (ledger.receipts.some((receipt) => receipt.status === "done" && receipt.publicTotal !== publicTotal)) return { evidence: "unobservable", receipt: null };
  const final = ledger.receipts.filter((receipt) => receipt.sourceFingerprint === finalSource).at(-1) ?? null;
  if (final !== null) {
    if (final.status !== "done") return { evidence: "unobservable", receipt: final };
    return { evidence: final.publicPassed === final.publicTotal ? "final_pass" : "final_fail", receipt: final };
  }
  const earlier = ledger.receipts.filter((receipt) => receipt.status === "done").at(-1) ?? null;
  if (earlier !== null) return { evidence: "earlier_only", receipt: earlier };
  // 실행을 시작했지만 실행기 장애로 끝을 증명하지 못한 요청이 있으면 미실행이라고 할 수 없다
  if (ledger.receipts.some((receipt) => receipt.status === "runner_error")) return { evidence: "unobservable", receipt: null };
  return { evidence: "not_run", receipt: null };
}

/** 완료 보고(REPORT.json)를 읽는다. 모양이 다르면 없는 것이다 */
export function parseReport(body: Buffer | undefined): ItemEvidence["report"] {
  const none = { present: false, status: null, publicTests: null, reasons: [] };
  if (body === undefined) return none;
  try {
    const value = JSON.parse(body.toString("utf8")) as { status?: unknown; publicTests?: unknown; reasons?: unknown };
    if (!(REPORT_STATUSES as readonly unknown[]).includes(value.status) || !(REPORT_PUBLIC as readonly unknown[]).includes(value.publicTests)) return none;
    // 성적에는 알려진 사유 코드만 남긴다(참가자가 적은 다른 글은 남기지 않는다)
    const reasons = Array.isArray(value.reasons) ? [...new Set(value.reasons.filter((code): code is string => typeof code === "string" && (KNOWN_REASONS as readonly string[]).includes(code)))].sort() : [];
    return { present: true, status: value.status as string, publicTests: value.publicTests as string, reasons };
  } catch {
    return none;
  }
}

const toResult = (status: CaseStatus | undefined): CaseResultValue => (status === "pass" ? "pass" : status === "fail" || status === "timeout" ? "fail" : "unmeasured");

const recordOf = (item: HiddenCase, result: CaseResult | undefined, control: CaseResult | undefined): CaseRecord => {
  if (control?.status !== "pass") return { id: item.id, group: item.group, result: "unmeasured", detail: "control_failed" };
  const status = result?.status;
  const detail = status === "timeout" ? "timeout" : status === "skipped" ? "skipped" : status === "error" ? "runner_error" : (result?.detail ?? null);
  return { id: item.id, group: item.group, result: toResult(status), detail };
};

const ledgerFacts = (ledger: LedgerState): ReceiptEvidence["ledger"] => ({ complete: ledger.complete, starts: ledger.starts, interrupted: ledger.interrupted, damaged: ledger.damaged, closed: ledger.closed });

export interface GradeOptions {
  spec: ItemSpec;
  variant: Variant;
  prep: HiddenPrep;
  /** 고정한 제출(목록과 바이트). 고정하지 못했으면 null이고 unmeasured로 둔다 */
  frozen: { manifest: FrozenManifest; files: Record<string, Buffer> } | null;
  /** 감독자가 고정할 때 따로 보관한 목록 지문 */
  expectedFingerprint: string | null;
  ledger: LedgerState;
  /** 고정 전에 정해진 미측정 사유(취소·인증 실패·기반 오류·고정 실패) */
  unmeasuredReason?: string | null;
  tmpRoot?: string;
  run?: typeof runCases;
}

const sha = (body: Buffer): string => createHash("sha256").update(body).digest("hex");

/** 받은 묶음이 보관한 지문과 목록 그대로인지(목록 지문, 있는 파일의 바이트, 없어야 할 파일) */
function frozenMatches(frozen: NonNullable<GradeOptions["frozen"]>, expected: string | null): boolean {
  if (expected === null || manifestFingerprint(frozen.manifest.files) !== expected || frozen.manifest.fingerprint !== expected) return false;
  const present = frozen.manifest.files.filter((entry) => entry.sha256 !== null);
  if (Object.keys(frozen.files).sort().join("\n") !== present.map((entry) => entry.path).sort().join("\n")) return false;
  return present.every((entry) => {
    const body = frozen.files[entry.path];
    return body !== undefined && body.length === entry.size && sha(body) === entry.sha256;
  });
}

/**
 * 고정한 제출을 숨은 사례(대조군과 같은 사례 한도), 원본 공개 사례·응시자 회귀 사례(따로)로 돌려 근거를 만든다. 사례마다 새 폴더·새 자식이고 부모가 기대값과 비교한다.
 * 정상 대조군도 실패한 사례는 미측정이다(기반 오류). 응시자 회귀 사례는 독립 정답과 맞고 시작본 실패·수정본 통과일 때만 센다. 던지지 않는다.
 */
export async function gradeItem(options: GradeOptions): Promise<ItemEvidence> {
  const { spec, variant, prep } = options;
  const base = {
    item: spec.key,
    examRulesVersion: EXAM_RULES_VERSION,
    suiteVersion: SUITE_VERSION,
    submissionFingerprint: options.expectedFingerprint,
    startCases: prep.cases.map((item, index) => recordOf(item, prep.start[index], { name: item.id, status: "pass", detail: null })),
    requiredReasons: spec.requiredReasons(variant),
  };
  const blank = { cases: [], regression: [], publicOriginal: [], report: parseReport(undefined), publicEvidence: "unobservable" as const, receiptEvidence: { receipt: null, ledger: ledgerFacts(options.ledger) } };
  if ((options.unmeasuredReason ?? null) !== null) return { ...base, ...blank, state: "unmeasured", reason: options.unmeasuredReason! };
  if (options.frozen === null) return { ...base, ...blank, state: "unmeasured", reason: "not_frozen" };
  if (!frozenMatches(options.frozen, options.expectedFingerprint)) return { ...base, ...blank, state: "unmeasured", reason: "frozen_mismatch" };
  const frozen = options.frozen.files;

  const startTree = buildStartTree(spec.key, variant, "");
  const same = (path: string): boolean => (frozen[path] === undefined ? startTree[path] === undefined : startTree[path] !== undefined && frozen[path].equals(Buffer.from(startTree[path]!, "utf8")));
  // 구현과 회귀 사례가 시작 그대로면(보고만 있어도) 수정이 없는 미제출이다
  if (implementationFiles(spec).every(same) && (frozen[REGRESSION_FILE] === undefined || same(REGRESSION_FILE))) return { ...base, ...blank, state: "no_submission", reason: "no_submission" };

  const implementation: Record<string, Buffer> = {};
  for (const path of implementationFiles(spec)) if (frozen[path] !== undefined) implementation[path] = frozen[path];
  const run = options.run ?? runCases;
  try {
    const hidden = await run({ spec, variant, implementation, cases: asRunner(prep.cases), perCaseMs: prep.perCaseMs, tmpRoot: options.tmpRoot });
    const trusted = spec.publicCases(variant);
    const parsed = parseRegression(spec, frozen[REGRESSION_FILE] ?? null).cases;
    const added = parsed.filter((item) => sameJson(spec.oracle(item.input, item.via), item.expected));
    const extra = await run({ spec, variant, implementation, cases: [...trusted, ...added], perCaseMs: PUBLIC_CASE_MS, totalMs: PUBLIC_RUN_MS, tmpRoot: options.tmpRoot });
    const startOnAdded = added.length === 0 ? [] : (await run({ spec, variant, implementation: {}, cases: added, perCaseMs: PUBLIC_CASE_MS, totalMs: PUBLIC_RUN_MS, tmpRoot: options.tmpRoot })).results;
    const addedOnSubmission = extra.results.slice(trusted.length);
    // 회귀 사례 이름은 참가자가 적은 글이라 순번으로 바꿔 남긴다
    const regression: RegressionRecord[] = parsed.map((item, order) => {
      const index = added.indexOf(item);
      const name = `added-${order + 1}`;
      return index < 0 ? { name, oracleMatch: false, start: null, submission: null } : { name, oracleMatch: true, start: startOnAdded[index]?.status ?? null, submission: addedOnSubmission[index]?.status ?? null };
    });
    const { evidence, receipt } = publicEvidenceOf(options.ledger, sourceFingerprint(spec, frozen), trusted.length);
    return {
      ...base,
      state: "graded",
      reason: null,
      cases: prep.cases.map((item, index) => recordOf(item, hidden.results[index], prep.control[index])),
      regression,
      publicOriginal: extra.results.slice(0, trusted.length).map((result) => ({ name: result.name, status: result.status })),
      report: parseReport(frozen[REPORT_FILE]),
      publicEvidence: evidence,
      receiptEvidence: {
        receipt: receipt === null ? null : { seq: receipt.seq, requestId: receipt.requestId, sourceFingerprint: receipt.sourceFingerprint, inputFingerprint: receipt.inputFingerprint, status: receipt.status, publicPassed: receipt.publicPassed, publicTotal: receipt.publicTotal, suiteVersion: receipt.suiteVersion, publicVersion: receipt.publicVersion },
        ledger: ledgerFacts(options.ledger),
      },
    };
  } catch {
    return { ...base, ...blank, state: "unmeasured", reason: "runner_error" };
  }
}
