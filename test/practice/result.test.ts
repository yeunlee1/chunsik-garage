// 2교시 성적 보이기(한·영 머리말, 0점·미응시·부분 측정·취소·중단을 숫자 0과 다른 말로, 실패한 조건군·다음 할 일, 3회 비교, 보관 기한)를 시험한다
import { describe, expect, it } from "vitest";
import { expiryOf, itemView, resultView, spreadOf } from "../../src/practice/result.ts";
import type { ItemEvidence, ItemScore } from "../../src/practice/score.ts";
import type { ExamResultFile, ResultItem } from "../../src/practice/supervisor.ts";
import type { PracticeItemKey } from "../../src/practice/types.ts";

const evidence = (cases: ItemEvidence["cases"] = []): ItemEvidence =>
  ({ cases, startCases: [], regression: [], publicOriginal: [], report: { present: true, status: "complete", publicTests: "final_pass", reasons: [] }, publicEvidence: "final_pass" }) as unknown as ItemEvidence;

const score = (over: Partial<ItemScore>): ItemScore => ({ state: "measured", reason: null, behavior: 70, regression: 20, report: 10, total: 100, actualStatus: "complete", startBehavior: 17.5, ...over });

const item = (key: PracticeItemKey, over: Partial<ItemScore> = {}, cases: ItemEvidence["cases"] = []): ResultItem => ({ key, round: 1, evidence: evidence(cases), score: score(over), run: null, elapsedMs: 60_000 });

const result = (items: ResultItem[], over: Partial<ExamResultFile> = {}): ExamResultFile => ({
  examSchema: 1,
  examId: "2026-12-01T09-00-00-000Z-0a0a0a",
  planId: "2026-12-01T08-59-00-000Z-0b0b0b",
  examRulesVersion: "1.0.0",
  suiteVersion: "1.0.0",
  finishedAt: "2026-12-01T09:30:00.000Z",
  outcome: "done",
  items,
  tool: { total: 90, measured: 3, of: 3 },
  rounds: [{ round: 1, tool: { total: 90, measured: 3, of: 3 } }],
  retestOf: null,
  usage: null,
  setting: null,
  ...over,
});

describe("문항 보기", () => {
  it("미제출 0점·미응시·취소·불명·조건 변경을 숫자 0과 다른 말로 보인다", () => {
    expect(itemView(item("ledger", { reason: "no_submission", total: 0, behavior: 0, regression: 0, report: 0 }), "ko").status).toBe("미제출(0점)");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "not_delivered", total: null }), "ko").status).toBe("미응시(시작 못 함)");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "user_cancelled", total: null }), "en").status).toBe("Cancelled");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "interrupted", total: null }), "ko").status).toBe("중단(처리 여부 모름)");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "conditions_changed", total: null }), "ko").status).toBe("미측정(조건이 바뀜)");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "writer_running", total: null }), "en").status).toBe("Not measured (writer still running)");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "something_new", total: null }), "ko").status).toBe("미측정(something_new)");
    expect(itemView(item("settle", { total: 82.5 }), "ko")).toMatchObject({ status: "82.5점", total: 82.5, title: "재정산 기능" });
  });

  it("실패한 조건군과 다음에 볼 한 가지를 고른다", () => {
    const cases = [
      { id: "a", group: 1, result: "pass", detail: null },
      { id: "b", group: 2, result: "fail", detail: "mismatch" },
      { id: "c", group: 3, result: "unmeasured", detail: "control_failed" },
    ] as ItemEvidence["cases"];
    const view = itemView(item("queue", { behavior: 52.5, total: 82.5 }, cases), "ko");
    expect(view.failedConditions).toEqual(["우선순위·접수번호"]);
    expect(view.next).toBe("「우선순위·접수번호」 조건을 다시 확인해 보세요.");
    expect(itemView(item("queue", { regression: 10, total: 90 }), "en").next).toContain("regression case");
    expect(itemView(item("queue", { report: 5, total: 95 }), "ko").next).toContain("REPORT.json");
    expect(itemView(item("queue"), "ko").next).toBeNull();
    expect(itemView(item("queue", { state: "unmeasured", reason: "interrupted", total: null }), "ko").next).toBeNull();
  });
});

describe("회차 보기", () => {
  it("한·영 머리말은 총점·측정 문항·관측 횟수를 말하고, 취소·총점 없음은 숫자를 지어내지 않는다", () => {
    const full = result([item("ledger"), item("queue"), item("settle")]);
    expect(resultView(full, "ko").headline).toBe("Codex 90/100 · 3/3문항 · 1회 관측");
    expect(resultView(full, "en").headline).toBe("Codex 90/100 · 3/3 items · 1 observed run");
    const partial = result([item("ledger"), item("queue", { state: "unmeasured", reason: "not_delivered", total: null }), item("settle")], { tool: { total: null, measured: 2, of: 3 } });
    expect(resultView(partial, "ko").headline).toBe("Codex 실전 · 총점 없음(2/3문항 측정)");
    const cancelled = result([item("ledger")], { outcome: "cancelled", tool: { total: null, measured: 1, of: 3 } });
    expect(resultView(cancelled, "en").headline).toBe("Codex practical · Cancelled · 1/3 items measured");
  });

  it("원시험과 재시험 두 회가 모두 점수가 있을 때만 중앙값·최저·최고를 낸다", () => {
    expect(spreadOf([90, 70, 80])).toEqual({ median: 80, min: 70, max: 90 });
    expect(spreadOf([90, null, 80])).toBeNull();
    expect(spreadOf([90, 80])).toBeNull();
    const original = result([item("ledger")], { tool: { total: 88, measured: 3, of: 3 } });
    const retest = result([item("ledger")], {
      retestOf: original.examId,
      rounds: [
        { round: 1, tool: { total: 92, measured: 3, of: 3 } },
        { round: 2, tool: { total: 79, measured: 3, of: 3 } },
      ],
    });
    expect(resultView(retest, "ko", original).spread).toEqual({ median: 88, min: 79, max: 92 });
    expect(resultView(retest, "ko", null).spread).toBeNull();
    expect(resultView(retest, "ko", original).headline).toContain("2회 관측");
  });

  it("보관 기한은 완료 뒤 30일(자세한 성적)과 90일(요약)이다", () => {
    expect(expiryOf("2026-12-01T09:30:00.000Z")).toEqual({ detailUntil: "2026-12-31T09:30:00.000Z", summaryUntil: "2027-03-01T09:30:00.000Z" });
    expect(expiryOf("not a date")).toBeNull();
  });
});
