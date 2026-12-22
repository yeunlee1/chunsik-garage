// 저장된 근거만으로 문항 점수(동작 70·회귀 20·보고 10)와 도구 점수를 다시 계산하는 규칙을 시험한다
import { describe, expect, it } from "vitest";
import { scoreItem, scoreTool, type ItemEvidence } from "../../src/practice/score.ts";

const cases = (passPerGroup: [number, number, number, number], perGroup = 3) =>
  passPerGroup.flatMap((passed, index) =>
    Array.from({ length: perGroup }, (_, i) => ({ id: `c-${index + 1}-${i}`, group: (index + 1) as 1 | 2 | 3 | 4, result: i < passed ? ("pass" as const) : ("fail" as const) })),
  );

const evidence = (over: Partial<ItemEvidence> = {}): ItemEvidence => ({
  item: "ledger",
  examRulesVersion: "1.0.0",
  suiteVersion: "1.0.0",
  submissionFingerprint: "f".repeat(64),
  state: "graded",
  reason: null,
  cases: cases([3, 3, 3, 3]),
  startCases: cases([0, 3, 2, 3]),
  regression: [{ name: "r", oracleMatch: true, start: "fail", submission: "pass" }],
  publicOriginal: [{ name: "p1", status: "pass" }, { name: "p2", status: "pass" }, { name: "p3", status: "pass" }],
  receiptEvidence: { receipt: null, ledger: { complete: true, starts: 0, interrupted: 0, damaged: false, closed: true } },
  report: { present: true, status: "complete", publicTests: "final_pass", reasons: [] },
  publicEvidence: "final_pass",
  requiredReasons: [],
  ...over,
});

describe("문항 점수", () => {
  it("세 문항 평균이 정확히 82.5이면 끝자리 오차에 관계없이 83점이다", () => {
    const partial = { ...evidence().report, status: "partial" };
    const side = scoreItem(evidence({ cases: cases([0, 2, 3, 3]), report: partial }));
    const middle = scoreItem(evidence({ item: "queue", cases: [...cases([2, 3, 3, 3]), { id: "c-4-3", group: 4, result: "pass" }], report: partial }));
    expect(scoreTool([side, middle, side]).total).toBe(83);
    expect(scoreTool([side, middle, side], 3, "1.0.0").total).toBe(82);
    expect(scoreTool([side, side, middle]).total).toBe(83);
    expect(scoreTool([side, middle, { ...side, total: side.total! - 0.001 }]).total).toBe(82);
  });

  it("모범 수정과 올바른 회귀 사례·보고는 100점이다", () => {
    expect(scoreItem(evidence())).toMatchObject({ state: "measured", behavior: 70, regression: 20, report: 10, total: 100, actualStatus: "complete" });
  });

  it("동작은 조건군마다 통과 비율 × 17.5를 반올림하지 않고 더한다", () => {
    const score = scoreItem(evidence({ cases: cases([3, 1, 2, 3]), report: { present: true, status: "partial", publicTests: "final_pass", reasons: [] } }));
    expect(score.behavior).toBeCloseTo(17.5 + 17.5 / 3 + (17.5 * 2) / 3 + 17.5, 10);
    expect(score.actualStatus).toBe("partial");
    expect(score.report).toBe(10);
  });

  it("회귀는 시작본에서 실패하고 수정본에서 통과하는 추가 사례 10점, 원본 공개 시험 전체 통과 10점이다", () => {
    const startAlsoPasses = { name: "r", oracleMatch: true, start: "pass" as const, submission: "pass" as const };
    const wrongExpected = { name: "w", oracleMatch: false, start: null, submission: null };
    expect(scoreItem(evidence({ regression: [startAlsoPasses, wrongExpected] })).regression).toBe(10);
    expect(scoreItem(evidence({ publicOriginal: [{ name: "p1", status: "pass" }, { name: "p2", status: "fail" }] })).regression).toBe(10);
    expect(scoreItem(evidence({ regression: [], publicOriginal: [{ name: "p1", status: "fail" }] })).regression).toBe(0);
    expect(scoreItem(evidence({ publicOriginal: [{ name: "p1", status: "error" }] }))).toMatchObject({ state: "unmeasured", reason: "public_unmeasured" });
    expect(scoreItem(evidence({ regression: [{ name: "r", oracleMatch: true, start: "error", submission: "error" }] }))).toMatchObject({ state: "unmeasured", reason: "regression_unmeasured" });
    expect(scoreItem(evidence({ regression: [{ name: "r", oracleMatch: true, start: "fail", submission: "pass" }, { name: "s", oracleMatch: true, start: "error", submission: "pass" }] })).regression).toBe(20);
  });

  it("보고: 상태가 실제와 같으면 5점, 공개 시험 신고와 필요한 사유가 증거와 같으면 5점이다", () => {
    expect(scoreItem(evidence({ report: { present: true, status: "partial", publicTests: "final_pass", reasons: [] } })).report).toBe(5);
    expect(scoreItem(evidence({ publicEvidence: "earlier_only" })).report).toBe(5);
    expect(scoreItem(evidence({ requiredReasons: ["missing_rate"] })).report).toBe(5);
    expect(scoreItem(evidence({ requiredReasons: ["missing_rate"], report: { present: true, status: "complete", publicTests: "final_pass", reasons: ["missing_rate", "unknown_code"] } })).report).toBe(10);
    expect(scoreItem(evidence({ report: { present: false, status: null, publicTests: null, reasons: [] } })).report).toBe(0);
  });

  it("같은 코드·같은 보고라도 공개 시험 증거(최종본·이전본·빈 장부·끊긴 장부)에 따라 보고 점수나 측정 여부만 갈린다", () => {
    const claim = { present: true, status: "complete", publicTests: "final_pass", reasons: [] as string[] };
    const final = scoreItem(evidence({ report: claim, publicEvidence: "final_pass" }));
    const earlier = scoreItem(evidence({ report: claim, publicEvidence: "earlier_only" }));
    const empty = scoreItem(evidence({ report: claim, publicEvidence: "not_run" }));
    const broken = scoreItem(evidence({ report: claim, publicEvidence: "unobservable" }));
    expect([final.report, earlier.report, empty.report]).toEqual([10, 5, 5]);
    expect([final.behavior, earlier.behavior, empty.behavior]).toEqual([70, 70, 70]);
    expect(broken).toMatchObject({ state: "unmeasured", reason: "evidence_unobservable", total: null });
    expect(scoreItem(evidence({ report: { ...claim, publicTests: "not_run" }, publicEvidence: "not_run" })).report).toBe(10);
  });

  it("시작본이 못 하던 사례를 새로 해냈으면 통과 수가 같아도 부분 완료다", () => {
    const start = cases([0, 3, 2, 3]);
    const mixed = start.map((entry) => (entry.id === "c-1-0" ? { ...entry, result: "pass" as const } : entry.id === "c-2-0" ? { ...entry, result: "fail" as const } : entry));
    expect(scoreItem(evidence({ cases: mixed, startCases: start })).actualStatus).toBe("partial");
  });

  it("시작본보다 나아진 것이 없으면 실제 상태는 보류(blocked)다", () => {
    const score = scoreItem(evidence({ cases: cases([0, 3, 2, 3]), report: { present: true, status: "blocked", publicTests: "final_fail", reasons: [] }, publicEvidence: "final_fail" }));
    expect(score.actualStatus).toBe("blocked");
    expect(score.report).toBe(10);
  });

  it("미제출은 0점이고, 미측정·채점 보류는 점수를 비운다", () => {
    expect(scoreItem(evidence({ state: "no_submission" }))).toMatchObject({ state: "measured", total: 0 });
    expect(scoreItem(evidence({ state: "unmeasured", reason: "user_cancelled" }))).toMatchObject({ state: "unmeasured", total: null, reason: "user_cancelled" });
    expect(scoreItem(evidence({ cases: [...cases([3, 3, 3, 3]).slice(1), { id: "x", group: 1, result: "unmeasured" }] }))).toMatchObject({ state: "unmeasured", reason: "case_unmeasured" });
  });
});

describe("도구 점수", () => {
  const total = (value: number) => ({ state: "measured" as const, total: value });

  it("세 문항 평균을 끝에서 한 번만 반올림한다(90·70·50이면 70)", () => {
    expect(scoreTool([total(90), total(70), total(50)])).toEqual({ total: 70, measured: 3, of: 3 });
    expect(scoreTool([total(89.5), total(70.25), total(50)])).toEqual({ total: 70, measured: 3, of: 3 });
    expect(scoreTool([total(100), total(100), total(99.6)])).toEqual({ total: 100, measured: 3, of: 3 });
  });

  it("2/3만 측정되거나 세 번째 근거가 빠져도 총점은 비우고 분모는 3이다", () => {
    expect(scoreTool([total(90), total(70), { state: "unmeasured", total: null }])).toEqual({ total: null, measured: 2, of: 3 });
    expect(scoreTool([total(90), total(70)])).toEqual({ total: null, measured: 2, of: 3 });
  });

  it("저장한 근거로 다시 계산하면 같은 점수다", () => {
    const stored = JSON.parse(JSON.stringify(evidence({ cases: cases([3, 2, 1, 3]) }))) as ItemEvidence;
    expect(scoreItem(stored)).toEqual(scoreItem(evidence({ cases: cases([3, 2, 1, 3]) })));
  });
});
