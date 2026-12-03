// 2교시 성적 보이기(한·영 머리말, 만점과 잃은 점수의 이유, 0점·미응시·부분 측정·취소·중단을 숫자 0과 다른 말로, 조건이 같은 3회만 비교, 적힌 설정과 관측 구분, 보관 기한)를 시험한다
import { describe, expect, it } from "vitest";
import { expiryOf, itemView, resultView, spreadOf } from "../../src/practice/result.ts";
import type { ItemEvidence, ItemScore } from "../../src/practice/score.ts";
import type { ExamResultFile, ExamSetting, ResultItem } from "../../src/practice/supervisor.ts";
import type { PracticeItemKey } from "../../src/practice/types.ts";

/** 만점 문항의 근거. over로 일부를 바꾼다 */
const evidence = (over: Partial<ItemEvidence> = {}): ItemEvidence =>
  ({
    cases: [],
    startCases: [],
    regression: [{ name: "added-1", oracleMatch: true, start: "fail", submission: "pass" }],
    publicOriginal: [{ name: "p1", status: "pass" }],
    report: { present: true, status: "complete", publicTests: "final_pass", reasons: [] },
    publicEvidence: "final_pass",
    ...over,
  }) as unknown as ItemEvidence;

const score = (over: Partial<ItemScore>): ItemScore => ({ state: "measured", reason: null, behavior: 70, regression: 20, report: 10, total: 100, actualStatus: "complete", startBehavior: 17.5, ...over });

const item = (key: PracticeItemKey, over: Partial<ItemScore> = {}, proof: Partial<ItemEvidence> = {}): ResultItem => ({ key, round: 1, evidence: evidence(proof), score: score(over), run: { outcome: "exited", exitCode: 0, usage: null, brokenLines: 0, outputIncomplete: false, unreaped: false }, elapsedMs: 60_000 });

const SETTING: ExamSetting = { codexVersion: "0.172.0", model: "gpt-test", effort: "high", sandbox: "workspace-write", reviewer: "user", windowsSandbox: "elevated", os: "win32 10.0.26300", lang: "ko", configFingerprint: "c".repeat(64), policyFingerprint: "e".repeat(64), approval: "never" };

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
  setting: SETTING,
  ...over,
});

describe("문항 보기", () => {
  it("미제출 0점·미응시·취소·불명·조건 변경·작성자 종료 미확인을 숫자 0과 다른 말로 보인다", () => {
    expect(itemView(item("ledger", { reason: "no_submission", total: 0, behavior: 0, regression: 0, report: 0 }), "ko").status).toBe("미제출(0점)");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "not_delivered", total: null }), "ko").status).toBe("미응시(시작 못 함)");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "user_cancelled", total: null }), "en").status).toBe("Cancelled");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "interrupted", total: null }), "ko").status).toBe("중단(처리 여부 모름)");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "conditions_changed", total: null }), "ko").status).toBe("미측정(조건이 바뀜)");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "writer_running", total: null }), "en").status).toBe("Not measured (exam program exit not confirmed)");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "case_unmeasured", total: null }), "ko").status).toBe("미측정(일부 숨은 사례를 채점하지 못함)");
    // 모르는 사유는 원문(깨진 기록의 경로 같은 것)을 싣지 않는다
    expect(itemView(item("ledger", { state: "unmeasured", reason: "something_new", total: null }), "ko").status).toBe("미측정(기타 사유)");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "C:/Users/secret/x", total: null }), "en").status).toBe("Not measured (other reason)");
    // 응시 도구 이름이 들어가는 사유는 0.7.0의 Codex 문구 그대로이고, 다른 도구는 그 이름을 쓴다
    expect(itemView(item("ledger", { state: "unmeasured", reason: "turn_failed", total: null }), "ko").status).toBe("미측정(Codex 실행 실패)");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "error_event", total: null }), "en").status).toBe("Not measured (Codex error)");
    expect(itemView(item("ledger", { state: "unmeasured", reason: "turn_failed", total: null }), "en", "Claude Code").status).toBe("Not measured (Claude Code run failed)");
    expect(itemView(item("settle", { total: 82.5 }), "ko")).toMatchObject({ status: "82.5점", total: 82.5, title: "재정산 기능", max: { behavior: 70, regression: 20, report: 10, total: 100 } });
  });

  it("실패한 조건군과 실제로 잃은 점수에 맞는 다음 할 일을 고른다", () => {
    const cases = [
      { id: "a", group: 1, result: "pass", detail: null },
      { id: "b", group: 2, result: "fail", detail: "mismatch" },
    ] as ItemEvidence["cases"];
    const view = itemView(item("queue", { behavior: 52.5, total: 82.5 }, { cases }), "ko");
    expect(view.failedConditions).toEqual(["우선순위·접수번호"]);
    expect(view.lost).toEqual(["behavior_group_2"]);
    expect(view.next).toBe("「우선순위·접수번호」 조건을 다시 확인해 보세요.");
    // 회귀 10점은 이미 받았고 기존 공개 시험에서 10점을 잃었으면, 회귀 사례를 더하라고 하지 않는다
    const original = itemView(item("queue", { regression: 10, total: 90 }, { publicOriginal: [{ name: "p1", status: "fail" }] as ItemEvidence["publicOriginal"] }), "en");
    expect(original.lost).toEqual(["original_public_failing"]);
    expect(original.next).toBe("Make every original public test pass on your fix.");
    expect(itemView(item("queue", { regression: 10, total: 90 }, { regression: [] }), "en").next).toContain("regression case");
    expect(itemView(item("queue", { report: 5, total: 95 }, { report: { present: true, status: "partial", publicTests: "final_pass", reasons: [] } }), "ko").next).toContain("REPORT.json");
    expect(itemView(item("queue"), "ko").next).toBeNull();
    expect(itemView(item("queue", { state: "unmeasured", reason: "interrupted", total: null }), "ko").next).toBeNull();
    expect(itemView(item("queue"), "ko").run).toEqual({ outcome: "exited", exitCode: 0, outputComplete: true, childReaped: true });
    // 띄우지 못한 실행은 회수·출력 완료가 해당 없음이다
    const failed: ResultItem = { ...item("queue", { state: "unmeasured", reason: "spawn_failed", total: null }), run: { outcome: "spawn_failed", exitCode: null, usage: null, brokenLines: 0, outputIncomplete: false, unreaped: false } };
    expect(itemView(failed, "en").run).toEqual({ outcome: "spawn_failed", exitCode: null, outputComplete: null, childReaped: null });
    // 보고의 사유 코드만 틀려 5점을 잃었으면 그 이유와 다음 할 일을 보인다
    const reasons = itemView(item("settle", { report: 5, total: 95 }, { requiredReasons: ["missing_rate"] } as Partial<ItemEvidence>), "ko");
    expect(reasons.lost).toEqual(["report_reasons_mismatch"]);
    expect(reasons.next).toContain("사유 코드");
  });
});

describe("회차 보기", () => {
  it("한·영 머리말은 총점·측정 문항·실제 관측 회차를 말하고, 취소·총점 없음은 숫자를 지어내지 않는다", () => {
    const full = result([item("ledger"), item("queue"), item("settle")]);
    expect(resultView(full, "ko").headline).toBe("Codex 90/100 · 3/3문항 · 1회 관측");
    expect(resultView(full, "en").headline).toBe("Codex 90/100 · 3/3 items · 1 observed run");
    const partial = result([item("ledger"), item("queue", { state: "unmeasured", reason: "not_delivered", total: null }), item("settle")], { tool: { total: null, measured: 2, of: 3 } });
    expect(resultView(partial, "ko").headline).toBe("Codex 실전 · 총점 없음(2/3문항 측정)");
    const cancelled = result([item("ledger")], { outcome: "cancelled", tool: { total: null, measured: 1, of: 3 } });
    expect(resultView(cancelled, "en").headline).toBe("Codex practical · Cancelled · 1/3 items measured");
    // 재시험 2회차가 인도되지 않았으면 관측은 1회다
    const half = result([item("ledger")], { tool: { total: 72, measured: 3, of: 3 }, rounds: [{ round: 1, tool: { total: 72, measured: 3, of: 3 } }, { round: 2, tool: { total: null, measured: 0, of: 3 } }], retestOf: "2026-11-30T09-00-00-000Z-0c0c0c" });
    expect(resultView(half, "en").headline).toBe("Codex 72/100 · 3/3 items · 1 observed run");
    // 적힌 설정과 관측하지 못한 것을 나눠 보인다
    expect(resultView(full, "ko").conditions).toEqual({ configured: SETTING, observed: { model: "unverified", effort: "unverified", outsideWrites: "unverified", network: "unverified", hooksAndMcp: "unverified" } });
  });

  it("조건이 같은 원시험·재시험 3회가 모두 점수가 있을 때만 통계를 내고, 아니면 날짜별 회차만 보인다", () => {
    expect(spreadOf([90, 70, 80])).toEqual({ median: 80, min: 70, max: 90 });
    expect(spreadOf([90, null, 80])).toBeNull();
    expect(spreadOf([90, 80])).toBeNull();
    const original = result([item("ledger")], { examId: "2026-11-30T09-00-00-000Z-0c0c0c", finishedAt: "2026-11-30T09:30:00.000Z", tool: { total: 88, measured: 3, of: 3 } });
    const retest = result([item("ledger")], {
      retestOf: original.examId,
      rounds: [
        { round: 1, tool: { total: 92, measured: 3, of: 3 } },
        { round: 2, tool: { total: 79, measured: 3, of: 3 } },
      ],
    });
    const same = resultView(retest, "ko", original).comparison!;
    expect(same.spread).toEqual({ median: 88, min: 79, max: 92 });
    expect(same.runs.map((run) => [run.examId, run.round, run.total])).toEqual([
      [original.examId, 1, 88],
      [retest.examId, 1, 92],
      [retest.examId, 2, 79],
    ]);
    // 모델·강도·문제 버전이 다르면 통계를 내지 않고 날짜별로만 보인다
    for (const changed of [{ setting: { ...SETTING, model: "other-model" } }, { setting: { ...SETTING, effort: "low" } }, { setting: { ...SETTING, lang: "en" } }, { setting: { ...SETTING, policyFingerprint: "f".repeat(64) } }, { suiteVersion: "1.1.0" }, { setting: null }] as Partial<ExamResultFile>[]) {
      const view = resultView(retest, "ko", { ...original, ...changed }).comparison!;
      expect(view.spread).toBeNull();
      expect(view.reason).not.toBeNull();
      expect(view.runs.length).toBe(3);
    }
    expect(resultView(retest, "ko", null).comparison).toMatchObject({ spread: null, reason: "original_unavailable" });
    expect(resultView(retest, "ko", original).headline).toContain("2회 관측");
    expect(resultView(original, "ko").comparison).toBeNull();
  });

  it("보관 기한은 완료 뒤 30일(자세한 성적)과 90일(요약)이다", () => {
    expect(expiryOf("2026-12-01T09:30:00.000Z")).toEqual({ detailUntil: "2026-12-31T09:30:00.000Z", summaryUntil: "2027-03-01T09:30:00.000Z" });
    expect(expiryOf("not a date")).toBeNull();
  });
});
