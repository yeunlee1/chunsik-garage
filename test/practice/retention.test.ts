// 2교시 보관 기한(완료+30일 자세한 성적, +90일 요약)의 직전·정각, 진행 중 회차 보호, 링크 대상 보존, 일반·전체 정리, 전체 정리와 새 시작의 배타, 만료 뒤 조회를 합성 시계·임시 홈으로 시험한다
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clean } from "../../src/commands/clean.ts";
import { registerOrigin } from "../../src/practice/origin.ts";
import { cleanAllPractice, loadSummary, prunePractice } from "../../src/practice/retention.ts";
import { approvePlan, createPlan, examDir, loadExam, practiceDir, startExam, takeFileLock, takePracticeLock, updateExam } from "../../src/practice/state.ts";
import { EXAM_RULES_VERSION, SUITE_VERSION, type PlanConditions } from "../../src/practice/types.ts";
import { stateDir as stateDirOf } from "../../src/state/folder.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

let root: string;
let dir: string;
let tmp: string;
beforeEach(async () => {
  root = await makeTemp("aq-practice-keep-");
  dir = stateDirOf(join(root, "home"));
  tmp = join(root, "tmp");
  await mkdir(tmp, { recursive: true });
});
afterEach(async () => removeTemp(root));

const DAY = 86_400_000;
const T = Date.parse("2026-12-01T09:00:00.000Z");
const FINISHED = "2026-12-01T10:00:00.000Z";
const F = Date.parse(FINISHED);

const conditions = (): PlanConditions => ({
  os: "win32 10.0.26300",
  tool: "codex",
  executable: { path: "C:/tools/codex.exe", version: "0.172.0", fingerprint: "a".repeat(64), shellArgs: [] },
  configFingerprint: "c".repeat(64),
  permissions: "p".repeat(64),
  costCap: null,
  suiteVersion: SUITE_VERSION,
  examRulesVersion: EXAM_RULES_VERSION,
  runs: 1,
  lang: "ko",
  retestOf: null,
  policy: { status: "checked", fingerprint: "e".repeat(64) },
});

let seq = 0;
async function exam(phase: "done" | "running"): Promise<string> {
  const clock = { nowMs: T + ++seq * 1000 };
  const plan = await createPlan(dir, conditions(), clock);
  await approvePlan(dir, plan.planId, "start", plan.fingerprint, clock);
  const started = await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, clock);
  if (started.status !== "started") throw new Error("start");
  const examId = started.examId;
  await updateExam(dir, examId, (current) => ({ ...current, phase, finishedAt: phase === "done" ? FINISHED : null, hiddenSeed: "seed-1" }));
  const at = examDir(dir, examId);
  await writeFile(join(at, "result.json"), JSON.stringify({ examSchema: 1, examId, planId: plan.planId, examRulesVersion: "1.0.0", suiteVersion: "1.0.0", finishedAt: FINISHED, outcome: "done", items: [], tool: { total: 90, measured: 3, of: 3 }, rounds: [], retestOf: null, usage: null, setting: null }));
  await writeFile(join(at, "receipts-ledger.jsonl"), "{}\n");
  await mkdir(join(at, "items"), { recursive: true });
  await writeFile(join(at, "items", "ledger.json"), JSON.stringify({ examId, key: "ledger", phase: "graded", updatedAt: FINISHED }));
  await registerOrigin(dir, examId, { item: "ledger", workspace: join(tmp, "aq-practice-ledger-x"), marker: "m", registeredAt: FINISHED });
  return examId;
}

describe("보관 기한", () => {
  it("완료+30일 직전에는 그대로, 정각에는 자세한 성적을 지우고 요약만 두며, +90일 정각에 회차를 지운다. 출처 색인은 남긴다", async () => {
    const examId = await exam("done");
    const at = examDir(dir, examId);
    expect((await prunePractice(dir, F + 30 * DAY - 1, { tmpRoot: tmp })).detailsRemoved).toEqual([]);
    expect(existsSync(join(at, "result.json"))).toBe(true);
    const pruned = await prunePractice(dir, F + 30 * DAY, { tmpRoot: tmp });
    expect(pruned.detailsRemoved).toEqual([examId]);
    expect(["result.json", "receipts-ledger.jsonl", "items"].map((name) => existsSync(join(at, name)))).toEqual([false, false, false]);
    const summary = await loadSummary(dir, examId);
    expect(summary).toEqual({ examId, finishedAt: FINISHED, tool: "codex", outcome: "done", examRulesVersion: "1.0.0", suiteVersion: "1.0.0" });
    // 회차 번호의 무작위 끝자리에 90이 들어갈 수 있어 번호는 빼고 점수가 없는지 본다
    expect(JSON.stringify({ ...summary, examId: "" })).not.toContain("90");
    expect((await loadExam(dir, examId))?.hiddenSeed).toBeNull();
    expect((await prunePractice(dir, F + 90 * DAY - 1, { tmpRoot: tmp })).examsRemoved).toEqual([]);
    expect((await prunePractice(dir, F + 90 * DAY, { tmpRoot: tmp })).examsRemoved).toEqual([examId]);
    expect(existsSync(at)).toBe(false);
    expect(existsSync(join(practiceDir(dir), "origins", `${examId}.json`))).toBe(true);
  });

  it("진행 중 회차는 기한이 지나도 지우지 않는다", async () => {
    const examId = await exam("running");
    const pruned = await prunePractice(dir, F + 365 * DAY, { tmpRoot: tmp });
    expect(pruned).toMatchObject({ detailsRemoved: [], examsRemoved: [] });
    expect(existsSync(join(examDir(dir, examId), "result.json"))).toBe(true);
  });

  it("회차 안의 링크는 링크만 지우고 그 대상은 그대로 둔다", async () => {
    const examId = await exam("done");
    const outside = join(root, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "keep.txt"), "keep");
    await symlink(outside, join(examDir(dir, examId), "frozen"), "junction");
    await prunePractice(dir, F + 30 * DAY, { tmpRoot: tmp });
    expect(existsSync(join(examDir(dir, examId), "frozen"))).toBe(false);
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep");
  });

  it("2교시 잠금을 다른 쪽이 쥐고 있으면 지우지 않고 locked다", async () => {
    await exam("done");
    const held = await takePracticeLock(dir);
    expect((await prunePractice(dir, F + 90 * DAY, { tmpRoot: tmp })).status).toBe("locked");
    await held!.release();
  });

  it("성적표를 쓰는 쪽이 게시 차례를 쥐고 있으면 정리·전체 정리는 지우지 않고 locked이며, 끝난 뒤 차례 표시를 남기지 않는다", async () => {
    const examId = await exam("done");
    // 성적표 파일은 2교시 잠금 밖에서 쓴다. 정리가 지운 뒤 앞서 그린 옛 성적표가 다시 써지지 않게, 정리도 같은 게시 차례를 기다린다
    const held = await takeFileLock(join(practiceDir(dir), "report.lock"));
    expect((await prunePractice(dir, F + 90 * DAY, { tmpRoot: tmp })).status).toBe("locked");
    expect((await cleanAllPractice(dir)).status).toBe("locked");
    expect(existsSync(examDir(dir, examId))).toBe(true);
    await held!.release();
    expect((await cleanAllPractice(dir)).status).toBe("removed");
    expect(existsSync(join(practiceDir(dir), "report.lock"))).toBe(false);
  }, 20_000);
});

describe("정리 명령", () => {
  it("일반 정리는 기한이 지난 것만 지우고, 전체 정리는 진행 중 회차가 있으면 아무것도 지우지 않는다", async () => {
    const done = await exam("done");
    const running = await exam("running");
    const general = await clean(dir, "clean", F + 30 * DAY);
    expect(general.practice).toEqual({ status: "ok" });
    expect(existsSync(join(examDir(dir, done), "result.json"))).toBe(false);
    expect(existsSync(join(examDir(dir, running), "result.json"))).toBe(true);
    const all = await clean(dir, "all", F + 30 * DAY);
    expect(all.practice).toEqual({ status: "active", limit: "past_exam_records_may_count_as_general" });
    expect(all.skipped).toContain("practice");
    expect(existsSync(examDir(dir, running))).toBe(true);
  });

  it("진행 중 회차가 없으면 전체 정리가 제외 색인까지 지우고, 그동안 새 시작은 같은 잠금에서 기다린다", async () => {
    await exam("done");
    const all = await clean(dir, "all", F);
    expect(all.practice).toEqual({ status: "removed", limit: "past_exam_records_may_count_as_general" });
    expect(all.removed.map((item) => item.name)).toContain("practice");
    expect(existsSync(join(practiceDir(dir), "origins"))).toBe(false);
    expect(existsSync(join(practiceDir(dir), "exams"))).toBe(false);

    // 새 시작이 잠금을 쥐고 있는 동안에는 전체 정리가 지우지 않는다
    const examId = await exam("done");
    const held = await takePracticeLock(dir);
    expect((await cleanAllPractice(dir)).status).toBe("locked");
    await held!.release();
    expect(existsSync(examDir(dir, examId))).toBe(true);
  });
});
