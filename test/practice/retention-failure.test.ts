// 다른 프로그램이 파일을 쥐고 있어 만료된 2교시 자료를 지우지 못할 때를 시험한다. 조회와 성적표는 남은 파일이 아니라 끝난 시각의 보관 기한을 따르고, 정리는 실패를 알리고 다음에 마저 지운다
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clean } from "../../src/commands/clean.ts";
import { runPracticeResult, runPracticeStatus, writeGroupReport } from "../../src/commands/practice.ts";
import { createGroup, groupDir, groupReportPath, newGroupId } from "../../src/practice/group.ts";
import { cleanAllPractice, prunePractice } from "../../src/practice/retention.ts";
import { approvePlan, createPlan, examDir, loadExam, loadPlan, planPath, practiceDir, saveItem, startExam, startLinkPath, updateExam } from "../../src/practice/state.ts";
import { MARKER_DIR } from "../../src/practice/suite.ts";
import { EXAM_RULES_VERSION, SUITE_VERSION, type ExamRecord, type PlanConditions, type PracticeItemKey } from "../../src/practice/types.ts";
import { stateDir as stateDirOf } from "../../src/state/folder.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, unlink: vi.fn(real.unlink), rm: vi.fn(real.rm), rmdir: vi.fn(real.rmdir) };
});
const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

let root: string;
let dir: string;
/** 다른 프로그램이 쥐고 있어 지울 수 없는 파일 이름들. 비우면 모두 지워진다 */
let held: string[];
beforeEach(async () => {
  root = await makeTemp("aq-practice-held-");
  dir = stateDirOf(join(root, "home"));
  held = [];
  const refuse = (path: unknown): void => {
    if (held.some((name) => String(path).endsWith(name))) throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
  };
  vi.mocked(fsp.unlink).mockImplementation(async (path) => (refuse(path), actual.unlink(path)));
  vi.mocked(fsp.rm).mockImplementation(async (path, options) => (refuse(path), actual.rm(path, options)));
  vi.mocked(fsp.rmdir).mockImplementation(async (path) => (refuse(path), actual.rmdir(path)));
});
afterEach(async () => {
  vi.mocked(fsp.unlink).mockImplementation(actual.unlink);
  vi.mocked(fsp.rm).mockImplementation(actual.rm);
  vi.mocked(fsp.rmdir).mockImplementation(actual.rmdir);
  await removeTemp(root);
});

const DAY = 86_400_000;
const T = Date.parse("2026-12-01T09:00:00.000Z");
const FINISHED = "2026-12-01T10:00:00.000Z";
const F = Date.parse(FINISHED);
const KEYS: PracticeItemKey[] = ["ledger", "queue", "settle"];

const conditions = (over: Partial<PlanConditions> = {}): PlanConditions => ({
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
  ...over,
});

let seq = 0;
/** 끝난 회차 하나. items를 끄면 띄우기 전에 닫은 예약처럼 문항 기록도 성적도 없다 */
async function exam(phase: ExamRecord["phase"], over: { conditions?: Partial<PlanConditions>; items?: boolean; result?: boolean } = {}): Promise<{ examId: string; planId: string }> {
  const clock = { nowMs: T + ++seq * 1000 };
  const plan = await createPlan(dir, conditions(over.conditions), clock);
  await approvePlan(dir, plan.planId, "start", plan.fingerprint, clock);
  const started = await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, clock);
  if (started.status !== "started") throw new Error("start");
  const { examId } = started;
  await updateExam(dir, examId, (current) => ({ ...current, phase, finishedAt: FINISHED }));
  if (over.items !== false) for (const key of KEYS) await saveItem(dir, { examId, key, phase: "graded", reason: null, updatedAt: FINISHED });
  if (over.result !== false) {
    const tool = { total: 90, measured: 3, of: 3 };
    await actual.writeFile(join(examDir(dir, examId), "result.json"), JSON.stringify({ examSchema: 1, examId, planId: plan.planId, examinee: plan.conditions.tool, examRulesVersion: EXAM_RULES_VERSION, suiteVersion: SUITE_VERSION, finishedAt: FINISHED, outcome: "done", items: [], tool, rounds: [{ round: 1, tool }], retestOf: null, usage: null, setting: null }));
  }
  return { examId, planId: plan.planId };
}

/** Claude Code 하나를 응시한 접수 */
async function group(): Promise<{ groupId: string; examId: string; planId: string }> {
  const groupId = newGroupId(T);
  const { examId, planId } = await exam("done", { conditions: { tool: "claude-code", groupId } });
  await createGroup(dir, { groupSchema: 1, groupId, lang: "ko", createdAt: new Date(T).toISOString(), rows: [{ tool: "claude-code", initialPlanId: planId, planId, examId, status: "done", reason: null }] });
  return { groupId, examId, planId };
}

const at = (nowMs: number) => ({ stateDir: dir, lang: "ko" as const, nowMs: () => nowMs });
const rowOf = async (groupId: string, nowMs: number) => (await writeGroupReport(at(nowMs), groupId, false) as { rows?: { phase: string; total: number | null; progress: unknown }[] }).rows?.[0];

describe("지우지 못한 만료 자료", () => {
  it("문항 파일 하나를 지우지 못해도 점수는 지우고 실패를 알리며, 상태·성적·접수의 진행 수는 남은 문항을 세지 않고 만료로 나온다", async () => {
    const { groupId, examId } = await group();
    const items = join(examDir(dir, examId), "items");
    held = ["queue.json"];
    const first = await clean(dir, "clean", F + 30 * DAY);
    expect(first.practice).toEqual({ status: "ok" });
    expect(first.failed).toEqual([{ name: `practice/${examId}`, code: "EBUSY" }]);
    expect([existsSync(join(items, "queue.json")), existsSync(join(examDir(dir, examId), "result.json"))]).toEqual([true, false]);
    expect(await runPracticeStatus(at(F + 30 * DAY), examId)).toMatchObject({ status: "ok", items: [], text: "Claude Code · 완료 · 상세 성적 만료" });
    expect(await runPracticeResult(at(F + 30 * DAY), examId)).toMatchObject({ status: "expired" });
    expect(await rowOf(groupId, F + 30 * DAY)).toMatchObject({ phase: "expired", total: null, progress: null });
    // 놓아주면 다음 정리가 마저 지우고 실패도 없다
    held = [];
    expect((await clean(dir, "clean", F + 31 * DAY)).failed).toEqual([]);
    expect(existsSync(items)).toBe(false);
  }, 20_000);

  it("성적과 문항 밖의 상세 기록만 막혀 남아도 다음 정리가 다 지웠다고 하지 않고 다시 지운다", async () => {
    const { examId } = await exam("done");
    const receipts = join(examDir(dir, examId), "receipts-queue.jsonl");
    await fsp.writeFile(receipts, "{}\n");
    held = ["receipts-queue.jsonl"];
    for (let tries = 0; tries < 2; tries++) expect((await clean(dir, "clean", F + 30 * DAY)).failed).toEqual([{ name: `practice/${examId}`, code: "EBUSY" }]);
    held = [];
    expect((await clean(dir, "clean", F + 30 * DAY)).failed).toEqual([]);
    expect((await fsp.readdir(examDir(dir, examId))).sort()).toEqual(["exam.json", "summary.json", "writers.json"]);
    // 성적이 지워진 뒤의 정리도 처음에 남긴 요약(채점 버전)을 덜 아는 것으로 덮지 않는다
    expect(await runPracticeResult(at(F + 30 * DAY), examId)).toMatchObject({ status: "expired", summary: { outcome: "done", tool: "codex", examRulesVersion: EXAM_RULES_VERSION } });
  }, 20_000);

  it("90일이 지난 회차를 지우다 막히면 회차 기록과 계획을 남겨 다음 정리가 마저 지우고, 그동안 조회에는 없는 회차다", async () => {
    const { groupId, examId, planId } = await group();
    held = ["queue.json"];
    expect((await clean(dir, "clean", F + 90 * DAY)).failed).toEqual([{ name: `practice/${examId}`, code: "EBUSY" }]);
    expect([await loadExam(dir, examId), await loadPlan(dir, planId)].every((record) => record !== null)).toBe(true);
    expect(await runPracticeStatus(at(F + 90 * DAY), examId)).toEqual({ status: "missing" });
    expect(await runPracticeResult(at(F + 90 * DAY), examId)).toEqual({ status: "missing" });
    expect(await writeGroupReport(at(F + 90 * DAY), groupId, false)).toMatchObject({ status: "missing", reportPath: null });
    held = [];
    expect((await clean(dir, "clean", F + 90 * DAY)).failed).toEqual([]);
    expect([existsSync(examDir(dir, examId)), existsSync(planPath(dir, planId))]).toEqual([false, false]);
  }, 20_000);

  it("90일이 지난 도구의 회차 기록만 지우지 못했어도 접수의 그 행은 지워진 것과 같이 기록 없음이고, 문항 수를 말하지 않는다", async () => {
    const groupId = newGroupId(T);
    const gone = await exam("done", { conditions: { tool: "claude-code", groupId } });
    const kept = await exam("done", { conditions: { groupId } });
    await updateExam(dir, kept.examId, (current) => ({ ...current, finishedAt: new Date(F + 10 * DAY).toISOString() }));
    await createGroup(dir, { groupSchema: 1, groupId, lang: "ko", createdAt: new Date(T).toISOString(), rows: [{ tool: "claude-code", ...gone }, { tool: "codex", ...kept }].map((row) => ({ ...row, initialPlanId: row.planId, tool: row.tool as "claude-code" | "codex", status: "done", reason: null })) });
    held = ["exam.json"];
    expect((await clean(dir, "clean", F + 90 * DAY)).failed).toEqual([{ name: `practice/${gone.examId}`, code: "EBUSY" }]);
    expect(await fsp.readdir(examDir(dir, gone.examId))).toEqual(["exam.json"]);
    const blocked = await rowOf(groupId, F + 90 * DAY);
    held = [];
    expect((await clean(dir, "clean", F + 90 * DAY)).failed).toEqual([]);
    expect(blocked).toEqual(await rowOf(groupId, F + 90 * DAY));
    expect(blocked).toMatchObject({ phase: "missing", reason: null, progress: null, next: null });
  }, 20_000);

  it("전체 정리가 파일 하나에서 막혀도 다음 전체 정리는 진행 중 시험이 있다고 하지 않고 마저 지운다", async () => {
    await exam("done");
    held = ["queue.json"];
    for (let tries = 0; tries < 2; tries++) {
      const report = await clean(dir, "all", F);
      expect(report.failed).toEqual([{ name: "practice", code: "EBUSY" }]);
      expect(report.practice).toBeUndefined();
    }
    held = [];
    expect((await clean(dir, "all", F)).practice).toMatchObject({ status: "removed" });
    expect(existsSync(join(practiceDir(dir), "exams"))).toBe(false);
  }, 20_000);
});

describe("딸린 파일만 막혀 남은 정리", () => {
  /** 새 계획으로 시작한 결과. 끝난 회차의 시작 연결만 남아 있으면 시작하다 끊긴 예약으로 보여 busy다 */
  const startAnother = async (nowMs: number) => {
    const plan = await createPlan(dir, conditions(), { nowMs });
    await approvePlan(dir, plan.planId, "start", plan.fingerprint, { nowMs });
    return (await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, { nowMs })).status;
  };

  it("90일 정리에서 시작 연결만 지우지 못해도 새 시험을 막지 않고, 다음 정리가 마저 지운다", async () => {
    const { examId, planId } = await exam("done");
    held = [join("starts", `${planId}.json`)];
    expect((await clean(dir, "clean", F + 90 * DAY)).failed).toEqual([{ name: `practice/${examId}`, code: "EBUSY" }]);
    expect(await startAnother(F + 90 * DAY)).toBe("started");
    held = [];
    expect((await clean(dir, "clean", F + 90 * DAY)).failed).toEqual([]);
    expect([examDir(dir, examId), planPath(dir, planId), startLinkPath(dir, planId)].map((path) => existsSync(path))).toEqual([false, false, false]);
  }, 20_000);

  it("시작하다 끊긴 예약의 계획도 90일 뒤 연결을 지우지 못하면 계획을 남겨 다음 정리가 둘 다 지운다", async () => {
    const plan = await createPlan(dir, conditions(), { nowMs: T });
    await fsp.mkdir(join(practiceDir(dir), "starts"), { recursive: true });
    await fsp.writeFile(startLinkPath(dir, plan.planId), JSON.stringify({ planId: plan.planId, examId: "2026-12-01T09-00-00-000Z-abc123", fingerprint: plan.fingerprint }));
    held = [join("starts", `${plan.planId}.json`)];
    expect((await clean(dir, "clean", T + 90 * DAY)).failed).toEqual([{ name: `practice/${plan.planId}`, code: "EBUSY" }]);
    held = [];
    expect((await clean(dir, "clean", T + 90 * DAY)).failed).toEqual([]);
    expect([planPath(dir, plan.planId), startLinkPath(dir, plan.planId)].map((path) => existsSync(path))).toEqual([false, false]);
    expect(await startAnother(T + 90 * DAY)).toBe("started");
  }, 20_000);

  it("90일 정리에서 점수가 든 성적표 파일만 지우지 못해도 한 번씩 알리고, 다음 정리가 단독 성적표와 접수 폴더를 마저 지운다", async () => {
    const alone = await exam("done");
    const { groupId } = await group();
    const view = join(practiceDir(dir), "views", `${alone.examId}.html`);
    for (const [id, path] of [[alone.examId, view], [groupId, groupReportPath(dir, groupId)]] as const) {
      await writeGroupReport(at(F + DAY), id, false);
      expect(await fsp.readFile(path, "utf8")).toContain("90<small> / 100</small>");
    }
    held = [`${alone.examId}.html`, "report.html"];
    const failed = (await clean(dir, "clean", F + 90 * DAY)).failed;
    expect(failed.sort((a, b) => (a.name < b.name ? -1 : 1))).toEqual([alone.examId, groupId].map((id) => ({ name: `practice/${id}`, code: "EBUSY" })));
    held = [];
    expect((await clean(dir, "clean", F + 90 * DAY)).failed).toEqual([]);
    expect([existsSync(view), existsSync(groupDir(dir, groupId))]).toEqual([false, false]);
  }, 20_000);

  it("전체 정리가 접수 파일에서 막혀도 나머지를 지우고, 지운 시험의 시작 연결이 남아 새 시험을 막지 않는다", async () => {
    const { groupId } = await group();
    const alone = await exam("done");
    await writeGroupReport(at(F + DAY), alone.examId, false);
    // 시작 연결을 지우지 못했으면 회차를 지우지 않는다
    held = [join("starts", `${alone.planId}.json`)];
    expect((await clean(dir, "all", F)).failed).toEqual([{ name: "practice", code: "EBUSY" }]);
    expect(await loadExam(dir, alone.examId)).not.toBeNull();
    held = ["group.json"];
    expect((await clean(dir, "all", F)).failed).toEqual([{ name: "practice", code: "EBUSY" }]);
    expect(await startAnother(F)).toBe("started");
    expect([existsSync(groupReportPath(dir, groupId)), existsSync(join(practiceDir(dir), "views"))]).toEqual([false, false]);
  }, 20_000);

  it("회차 기록 없이 파일만 남은 폴더는 전체 정리가 진행 중이라고 하지 않고 지우고, 읽지 못하는 회차 기록이 있으면 지우지 않는다", async () => {
    // 0.7.0의 정리는 회차 기록부터 지워, 도중에 막히면 이런 폴더가 남았다
    const { examId } = await exam("done");
    const broken = await exam("done");
    await actual.rm(join(examDir(dir, examId), "exam.json"));
    await actual.writeFile(join(examDir(dir, broken.examId), "exam.json"), "{");
    expect((await clean(dir, "all", F)).practice).toEqual({ status: "active", limit: "past_exam_records_may_count_as_general" });
    expect(existsSync(examDir(dir, examId))).toBe(true);
    await actual.rm(examDir(dir, broken.examId), { recursive: true });
    expect((await clean(dir, "all", F)).practice).toMatchObject({ status: "removed" });
    expect(existsSync(join(practiceDir(dir), "exams"))).toBe(false);
  }, 20_000);

  /** 응시 프로그램의 종료를 확인하지 못해 남겨 둔 문항 폴더. 표식은 감독자가 쓰는 모양이다 */
  async function leftover(examId: string, writerPid = 999_999_996): Promise<{ tmpRoot: string; folder: string }> {
    const tmpRoot = join(root, "tmp");
    const folder = join(tmpRoot, `aq-practice-queue-${examId.slice(-6)}`);
    await fsp.mkdir(join(folder, MARKER_DIR), { recursive: true });
    await fsp.mkdir(join(folder, "src"), { recursive: true });
    await fsp.writeFile(join(folder, "src", "queue.mjs"), "export {};\n");
    await fsp.writeFile(join(folder, MARKER_DIR, "item.json"), JSON.stringify({ examId, item: "queue", itemToken: "t" }));
    await saveItem(dir, { examId, key: "queue", phase: "unmeasured", reason: "writer_running", updatedAt: FINISHED, workspace: folder, itemToken: "t", writerPid, writerUnverified: true });
    return { tmpRoot, folder };
  }

  it("남은 문항 폴더를 30일 정리가 지우지 못하면 점수는 지우되 그 자리를 적은 문항 기록과 폴더의 표식을 남겨, 다음 정리가 다시 확인하고 마저 지운다", async () => {
    const { examId } = await exam("done");
    const { tmpRoot, folder } = await leftover(examId);
    held = ["src", folder];
    expect((await prunePractice(dir, F + 30 * DAY, { tmpRoot })).failed).toEqual([{ name: examId, code: "EBUSY" }]);
    expect([existsSync(join(examDir(dir, examId), "result.json")), existsSync(join(folder, MARKER_DIR, "item.json"))]).toEqual([false, true]);
    expect(await runPracticeStatus(at(F + 30 * DAY), examId)).toMatchObject({ items: [], text: "Codex · 완료 · 상세 성적 만료" });
    held = [];
    expect((await prunePractice(dir, F + 30 * DAY, { tmpRoot })).failed).toEqual([]);
    expect([existsSync(folder), existsSync(join(examDir(dir, examId), "items"))]).toEqual([false, false]);
  }, 20_000);

  it("30일 정리 없이 90일이 지났거나 전체 정리를 해도 남은 문항 폴더를 지우고, 막히면 점수는 지우고 그 자리를 적은 문항 기록만 남긴다", async () => {
    const kept = (examId: string): boolean[] => ["exam.json", "items", "result.json"].map((name) => existsSync(join(examDir(dir, examId), name)));
    const first = await exam("done");
    const old = await leftover(first.examId);
    held = ["src", old.folder];
    expect((await prunePractice(dir, F + 90 * DAY, { tmpRoot: old.tmpRoot })).failed).toEqual([{ name: first.examId, code: "EBUSY" }]);
    expect(kept(first.examId)).toEqual([true, true, false]);
    held = [];
    expect(await prunePractice(dir, F + 90 * DAY, { tmpRoot: old.tmpRoot })).toMatchObject({ failed: [], examsRemoved: [first.examId] });
    expect(existsSync(old.folder)).toBe(false);
    const second = await exam("done");
    const { tmpRoot, folder } = await leftover(second.examId);
    held = ["src", folder];
    await expect(cleanAllPractice(dir, { tmpRoot })).rejects.toMatchObject({ code: "EBUSY" });
    expect(kept(second.examId)).toEqual([true, true, false]);
    held = [];
    expect((await cleanAllPractice(dir, { tmpRoot })).status).toBe("removed");
    expect(existsSync(folder)).toBe(false);
  }, 20_000);

  it("남은 프로그램이 문항 폴더를 작업 폴더로 쥐어 안만 지워졌으면 빈 폴더를 다음 정리가 지우고, 표식 없는 다른 파일이 있으면 그 폴더는 두고 기록만 지운다", async () => {
    const first = await exam("done");
    const { tmpRoot, folder } = await leftover(first.examId);
    held = [folder];
    for (let tries = 0; tries < 2; tries++) {
      expect((await prunePractice(dir, F + 30 * DAY, { tmpRoot })).failed).toEqual([{ name: first.examId, code: "EBUSY" }]);
      expect(await fsp.readdir(folder)).toEqual([]);
    }
    held = [];
    expect((await prunePractice(dir, F + 30 * DAY, { tmpRoot })).failed).toEqual([]);
    expect(existsSync(folder)).toBe(false);
    const second = await exam("done");
    const other = await leftover(second.examId);
    await actual.rm(join(other.folder, MARKER_DIR), { recursive: true });
    expect(await prunePractice(dir, F + 30 * DAY, { tmpRoot })).toMatchObject({ failed: [], detailsRemoved: [second.examId] });
    expect(await fsp.readdir(other.folder)).toEqual(["src"]);
  }, 20_000);

  it("응시 프로그램의 프로세스 번호를 다른 프로그램이 다시 쓰고 있어도 끝난 시험의 문항 폴더를 지운다", async () => {
    for (const [examId, clear] of [
      [(await exam("done")).examId, (tmpRoot: string) => prunePractice(dir, F + 30 * DAY, { tmpRoot })],
      [(await exam("done")).examId, (tmpRoot: string) => cleanAllPractice(dir, { tmpRoot })],
    ] as const) {
      const { tmpRoot, folder } = await leftover(examId, process.pid);
      await clear(tmpRoot);
      expect([existsSync(folder), existsSync(join(examDir(dir, examId), "items"))]).toEqual([false, false]);
    }
  }, 20_000);
});

describe("정리가 돌지 못한 만료 자료의 조회", () => {
  it("끝난 지 30일·90일이 된 회차는 파일이 모두 남아 있어도 그 시각부터 만료·없음이고, 직전에는 그대로다", async () => {
    const { groupId, examId } = await group();
    expect(await runPracticeStatus(at(F + 30 * DAY - 1), examId)).toMatchObject({ text: "Claude Code · 3/3 · 완료" });
    expect(await rowOf(groupId, F + 30 * DAY - 1)).toMatchObject({ phase: "done", total: 90, progress: { done: 3, total: 3 } });
    for (const [lang, text] of [["ko", "Claude Code · 완료 · 상세 성적 만료"], ["en", "Claude Code · done · detailed results expired"]] as const) {
      expect(await runPracticeStatus({ ...at(F + 30 * DAY), lang }, examId)).toMatchObject({ items: [], text });
    }
    expect(await rowOf(groupId, F + 30 * DAY)).toMatchObject({ phase: "expired", total: null, progress: null });
    expect(await runPracticeStatus(at(F + 90 * DAY - 1), examId)).toMatchObject({ text: "Claude Code · 완료 · 상세 성적 만료" });
    expect(await runPracticeStatus(at(F + 90 * DAY), examId)).toEqual({ status: "missing" });
    expect(await runPracticeResult(at(F + 90 * DAY), examId)).toEqual({ status: "missing" });
    // 위 조회들은 아무것도 지우지 않았다
    expect(existsSync(join(examDir(dir, examId), "result.json"))).toBe(true);
  }, 20_000);

  it("성적 없이 끝난 회차도 30일부터 만료이고, 처음부터 문항이 없던 취소와 끝나지 않은 회차는 만료라고 하지 않는다", async () => {
    const unmeasured = await exam("unmeasured", { result: false });
    const empty = await exam("cancelled", { items: false, result: false });
    expect(await runPracticeResult(at(F + 30 * DAY - 1), unmeasured.examId)).toMatchObject({ status: "unmeasured" });
    expect(await runPracticeResult(at(F + 30 * DAY), unmeasured.examId)).toMatchObject({ status: "expired", summary: { outcome: "unmeasured", tool: "codex" } });
    expect(await runPracticeStatus(at(F + 30 * DAY), unmeasured.examId)).toMatchObject({ text: "Codex · 미측정 · 상세 성적 만료" });
    expect(await runPracticeResult(at(F + 90 * DAY), unmeasured.examId)).toEqual({ status: "missing" });
    expect(await runPracticeStatus(at(F + 30 * DAY), empty.examId)).toMatchObject({ text: "Codex · 0/3 · 취소" });
    expect(await runPracticeResult(at(F + 30 * DAY), empty.examId)).toMatchObject({ status: "missing_result", phase: "cancelled" });
    expect(await runPracticeStatus(at(F + 90 * DAY), empty.examId)).toEqual({ status: "missing" });
    const grading = await exam("grading", { result: false });
    await updateExam(dir, grading.examId, (current) => ({ ...current, finishedAt: null }));
    expect(await runPracticeStatus(at(F + 365 * DAY), grading.examId)).toMatchObject({ status: "ok", phase: "grading" });
  }, 20_000);
});
