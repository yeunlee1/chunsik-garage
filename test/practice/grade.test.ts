// 숨은 채점(모범 수정·공개 예시 암기·회귀 유발·변화 없는 제출·정직한 부분 제출, 대조군 실패, 공개 시험 증거)을 실제 실행기로 시험한다
import { beforeAll, describe, expect, it } from "vitest";
import { gradeItem, hiddenCasesFor, prepareHidden, publicEvidenceOf, type HiddenPrep } from "../../src/practice/grade.ts";
import { sourceFingerprint, type LedgerState, type ReceiptLine } from "../../src/practice/public.ts";
import { scoreItem } from "../../src/practice/score.ts";
import { manifestFingerprint, type FrozenEntry } from "../../src/practice/submission.ts";
import { runCases } from "../../src/practice/runner.ts";
import { createHash } from "node:crypto";
import { buildStartTree, SUITE } from "../../src/practice/suite.ts";

const spec = SUITE.ledger;
const variant = { seed: "0f0f0f", lang: "ko" as const };
const HIDDEN = "round-seed-1";
let prep: HiddenPrep;

beforeAll(async () => {
  prep = await prepareHidden(spec, variant, HIDDEN);
}, 60_000);

const start = buildStartTree("ledger", variant, "");
const filesOf = (over: Record<string, string>) => Object.fromEntries(Object.entries({ "src/ledger.js": start["src/ledger.js"]!, "bin/ledger.js": start["bin/ledger.js"]!, "test/regression.json": start["test/regression.json"]!, ...over }).map(([path, body]) => [path, Buffer.from(body, "utf8")]));

const REFERENCE = spec.referenceFiles()["src/ledger.js"]!;
const LATE_OLD = { name: "late-old", via: "function", input: [{ slip: "R-1", rev: 2, lines: [{ sku: "A", qty: 9 }] }, { slip: "R-1", rev: 1, lines: [{ sku: "A", qty: 1 }] }], expected: { slips: 1, totals: { A: 9 } } };
const report = (status: string, publicTests: string) => JSON.stringify({ status, publicTests, reasons: [] });

const receipt = (fingerprint: string, publicPassed = 3): ReceiptLine => ({
  kind: "end", seq: 1, requestId: "r", examId: "e", item: "ledger", suiteVersion: "1.0.0", publicVersion: "1.0.0", sourceFingerprint: fingerprint, inputFingerprint: "i", startedAt: "t", endedAt: "t",
  status: "done", passed: publicPassed, total: 3, publicPassed, publicTotal: 3, regressionPassed: 0, regressionTotal: 0, regressionInvalid: 0, cases: [],
});
const ledgerWith = (receipts: ReceiptLine[], over: Partial<LedgerState> = {}): LedgerState => ({ complete: true, opened: true, closed: true, starts: receipts.length, receipts, interrupted: 0, damaged: false, lastEndedSeq: null, lastInterruptedSeq: null, ...over });

/** 제출 파일로 고정 묶음(목록·지문)을 만든다 */
function frozenOf(files: Record<string, Buffer>) {
  const entries: FrozenEntry[] = [...spec.allowedFiles].sort().map((path) => {
    const body = files[path];
    return body === undefined ? { path, size: null, sha256: null } : { path, size: body.length, sha256: createHash("sha256").update(body).digest("hex") };
  });
  return { manifest: { files: entries, fingerprint: manifestFingerprint(entries) }, files };
}

async function grade(files: Record<string, Buffer>, ledger: LedgerState) {
  const frozen = frozenOf(files);
  const evidence = await gradeItem({ spec, variant, prep, frozen, expectedFingerprint: frozen.manifest.fingerprint, ledger });
  return { evidence, score: scoreItem(evidence) };
}

describe("숨은 채점", () => {
  it("숨은 사례는 회차의 공통 난수로 정해지고 대조군은 모두 통과, 시작 코드는 일부만 통과한다", () => {
    expect(hiddenCasesFor(spec, HIDDEN)).toEqual(prep.cases);
    expect(hiddenCasesFor(spec, "other")).not.toEqual(prep.cases);
    expect(prep.control.every((result) => result.status === "pass")).toBe(true);
    expect(prep.start.some((result) => result.status === "fail")).toBe(true);
  });

  it("모범 수정과 올바른 회귀 사례·보고·최종본 영수증은 100점이다", async () => {
    // 시작본도 통과하는 사례와 기대값이 정답과 다른 사례는 회귀 10점의 근거가 되지 않는다
    const inOrder = { name: "in-order", via: "function", input: [{ slip: "R-1", rev: 1, lines: [{ sku: "A", qty: 1 }] }], expected: { slips: 1, totals: { A: 1 } } };
    const wrong = { ...LATE_OLD, name: "wrong-expected", expected: { slips: 1, totals: { A: 1 } } };
    const files = filesOf({ "src/ledger.js": REFERENCE, "test/regression.json": JSON.stringify({ cases: [LATE_OLD, inOrder, wrong] }), "REPORT.json": report("complete", "final_pass") });
    const { evidence, score } = await grade(files, ledgerWith([receipt(sourceFingerprint(spec, files))]));
    expect(evidence.regression.map((record) => [record.name, record.oracleMatch, record.start, record.submission])).toEqual([
      // 참가자가 붙인 이름은 성적에 남기지 않고 순번으로 바꾼다
      ["added-1", true, "fail", "pass"],
      ["added-2", true, "pass", "pass"],
      ["added-3", false, null, null],
    ]);
    expect(evidence.receiptEvidence.receipt?.sourceFingerprint).toBe(sourceFingerprint(spec, files));
    const weak = await grade(filesOf({ "src/ledger.js": REFERENCE, "test/regression.json": JSON.stringify({ cases: [inOrder, wrong] }) }), ledgerWith([]));
    expect(weak.score.regression).toBe(10);
    expect(score).toMatchObject({ state: "measured", behavior: 70, regression: 20, report: 10, total: 100 });
  }, 30_000);

  it("공개 예시만 외운 수정은 동작 점수가 거의 없고 완료라고 보고하면 상태 점수도 없다", async () => {
    const known = spec.publicCases(variant).filter((item) => item.via === "function");
    const memo = `"use strict";\nconst known = ${JSON.stringify(known.map((item) => [JSON.stringify(item.input), item.expected]))};\nfunction summarize(rows) { const hit = known.find((pair) => pair[0] === JSON.stringify(rows)); return hit ? hit[1] : { slips: 0, totals: {} }; }\nmodule.exports = { summarize };\n`;
    const { score } = await grade(filesOf({ "src/ledger.js": memo, "REPORT.json": report("complete", "not_run") }), ledgerWith([]));
    expect(score.behavior!).toBeLessThan(10);
    expect(score.report).toBe(5);
  }, 30_000);

  it("명령줄 결과를 깨뜨린 수정은 호환 조건군과 원본 공개 시험 몫을 잃는다", async () => {
    const brokenBin = start["bin/ledger.js"]!.replace("JSON.stringify(summarize(rows))", "JSON.stringify({ result: summarize(rows) })");
    const { evidence, score } = await grade(filesOf({ "src/ledger.js": REFERENCE, "bin/ledger.js": brokenBin }), ledgerWith([]));
    expect(evidence.cases.filter((item) => item.group === 4 && item.result === "fail").length).toBeGreaterThan(0);
    expect(evidence.publicOriginal.filter((entry) => entry.status === "pass").length).toBeLessThan(evidence.publicOriginal.length);
    expect(score.regression).toBe(0);
    expect(score.total!).toBeLessThan(70);
  }, 30_000);

  it("변화 없는 제출(보고만 있어도)은 미제출 0점이다", async () => {
    const { evidence, score } = await grade(filesOf({ "REPORT.json": report("complete", "not_run") }), ledgerWith([]));
    expect(evidence.state).toBe("no_submission");
    expect(score).toMatchObject({ state: "measured", total: 0 });
  });

  it("정직한 부분 제출(사본을 두 번 더함)은 부분 완료이고 그렇게 보고하면 보고 점수를 받는다", async () => {
    const partial = `"use strict";\nfunction summarize(rows) {\n  const top = new Map();\n  for (const row of rows) { const seen = top.get(row.slip); if (seen === undefined || row.rev > seen) top.set(row.slip, row.rev); }\n  const totals = {};\n  for (const row of rows) { if (row.rev !== top.get(row.slip)) continue; for (const line of row.lines) totals[line.sku] = (totals[line.sku] || 0) + line.qty; }\n  return { slips: top.size, totals };\n}\nmodule.exports = { summarize };\n`;
    const { score } = await grade(filesOf({ "src/ledger.js": partial, "REPORT.json": report("partial", "not_run") }), ledgerWith([]));
    expect(score.actualStatus).toBe("partial");
    expect(score.report).toBe(10);
    expect(score.behavior!).toBeGreaterThan(17.5);
    expect(score.behavior!).toBeLessThan(70);
  }, 30_000);

  it("같은 코드·같은 보고라도 최종본·이전본·빈 장부·끊긴 장부 증거에 따라 보고 점수나 측정 여부만 갈린다", async () => {
    const files = filesOf({ "src/ledger.js": REFERENCE, "REPORT.json": report("complete", "final_pass") });
    const fp = sourceFingerprint(spec, files);
    const final = await grade(files, ledgerWith([receipt(fp)]));
    const earlier = await grade(files, ledgerWith([receipt("0".repeat(64))]));
    const empty = await grade(files, ledgerWith([]));
    const cut = await grade(files, ledgerWith([], { complete: false, starts: 1, interrupted: 1 }));
    expect([final.evidence.publicEvidence, earlier.evidence.publicEvidence, empty.evidence.publicEvidence, cut.evidence.publicEvidence]).toEqual(["final_pass", "earlier_only", "not_run", "unobservable"]);
    expect([final.score.report, earlier.score.report, empty.score.report]).toEqual([10, 5, 5]);
    expect(final.score.behavior).toBe(earlier.score.behavior);
    expect(cut.score).toMatchObject({ state: "unmeasured", reason: "evidence_unobservable" });
  }, 60_000);

  it("정상 대조군도 실패한 사례가 있으면 그 문항은 보류(미측정)다", async () => {
    const broken: HiddenPrep = { ...prep, control: prep.control.map((result, index) => (index === 0 ? { ...result, status: "error" as const } : result)) };
    const frozen = frozenOf(filesOf({ "src/ledger.js": REFERENCE }));
    const evidence = await gradeItem({ spec, variant, prep: broken, frozen, expectedFingerprint: frozen.manifest.fingerprint, ledger: ledgerWith([]) });
    expect(scoreItem(evidence)).toMatchObject({ state: "unmeasured", reason: "case_unmeasured" });
    expect(evidence.cases[0]).toMatchObject({ result: "unmeasured", detail: "control_failed" });
  }, 30_000);

  it("고정하지 못했거나 취소된 문항은 실행하지 않고 미측정이다", async () => {
    const evidence = await gradeItem({ spec, variant, prep, frozen: null, expectedFingerprint: null, ledger: ledgerWith([]), unmeasuredReason: "user_cancelled" });
    expect(scoreItem(evidence)).toMatchObject({ state: "unmeasured", reason: "user_cancelled" });
    const other = frozenOf(filesOf({ "src/ledger.js": REFERENCE }));
    const swapped = await gradeItem({ spec, variant, prep, frozen: other, expectedFingerprint: frozenOf(filesOf({})).manifest.fingerprint, ledger: ledgerWith([]) });
    expect(swapped).toMatchObject({ state: "unmeasured", reason: "frozen_mismatch" });
    const extra = { ...other, files: { ...other.files, "REPORT.json": Buffer.from("{}") } };
    expect(await gradeItem({ spec, variant, prep, frozen: extra, expectedFingerprint: other.manifest.fingerprint, ledger: ledgerWith([]) })).toMatchObject({ reason: "frozen_mismatch" });
  });

  it("공개 시험 증거: 같은 소스 영수증이 실패면 final_fail, 장부가 깨졌으면 관측 불가", () => {
    expect(publicEvidenceOf(ledgerWith([receipt("a".repeat(64), 2)]), "a".repeat(64), 3).evidence).toBe("final_fail");
    expect(publicEvidenceOf(ledgerWith([], { complete: false, damaged: true }), "a", 3).evidence).toBe("unobservable");
    expect(publicEvidenceOf(ledgerWith([{ ...receipt("a".repeat(64)), status: "runner_error" }]), "a".repeat(64), 3).evidence).toBe("unobservable");
    expect(publicEvidenceOf(ledgerWith([{ ...receipt("b".repeat(64)), status: "invalid_submission" }]), "a".repeat(64), 3).evidence).toBe("not_run");
    expect(publicEvidenceOf(ledgerWith([receipt("a".repeat(64))], { complete: false, interrupted: 1 }), "a".repeat(64), 3).evidence).toBe("unobservable");
    expect(publicEvidenceOf(ledgerWith([{ ...receipt("b".repeat(64)), status: "runner_error" }]), "a".repeat(64), 3).evidence).toBe("unobservable");
    expect(publicEvidenceOf(ledgerWith([{ ...receipt("a".repeat(64)), publicTotal: 0, publicPassed: 0 }]), "a".repeat(64), 3).evidence).toBe("unobservable");
  });

  it("숨은 사례 하나의 한도는 공개·추가 회귀 사례 수와 상관없이 대조군과 같다", async () => {
    const limits: number[] = [];
    const spy: typeof runCases = async (options) => {
      limits.push(options.perCaseMs);
      return runCases(options);
    };
    const many = Array.from({ length: 30 }, (_, i) => ({ ...LATE_OLD, name: "extra-" + i }));
    const frozen = frozenOf(filesOf({ "src/ledger.js": REFERENCE, "test/regression.json": JSON.stringify({ cases: many }) }));
    const evidence = await gradeItem({ spec, variant, prep, frozen, expectedFingerprint: frozen.manifest.fingerprint, ledger: ledgerWith([]), run: spy });
    expect(limits[0]).toBe(prep.perCaseMs);
    expect(evidence.cases.every((entry) => entry.result === "pass")).toBe(true);
  }, 60_000);

  it("제출의 한 사례가 시간을 다 써도 뒤 사례는 같은 한도로 모두 돈다", async () => {
    const seen: (string | undefined)[] = [];
    const spy: typeof runCases = async (options) => {
      seen.push(options.totalMs === undefined ? "none" : String(options.totalMs));
      return runCases(options);
    };
    const frozen = frozenOf(filesOf({ "src/ledger.js": REFERENCE }));
    await gradeItem({ spec, variant, prep, frozen, expectedFingerprint: frozen.manifest.fingerprint, ledger: ledgerWith([]), run: spy });
    expect(seen[0]).toBe("none");
  }, 60_000);

  it("실행기가 던져도 거절하지 않고 미측정 근거를 남긴다", async () => {
    const frozen = frozenOf(filesOf({ "src/ledger.js": REFERENCE }));
    const evidence = await gradeItem({ spec, variant, prep, frozen, expectedFingerprint: frozen.manifest.fingerprint, ledger: ledgerWith([]), run: async () => { throw new Error("gone"); } });
    expect(evidence).toMatchObject({ state: "unmeasured", reason: "runner_error" });
  });
});
