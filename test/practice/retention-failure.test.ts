// 다른 프로그램이 파일을 쥐고 있어 2교시 자료를 지우거나 읽지 못할 때를 시험한다. 조회와 성적표는 남은 파일이 아니라 끝난 시각의 보관 기한을 따르고, 읽지 못한 기록을 없는 것으로 보지 않으며, 정리는 실패를 알리고 다음에 마저 지운다
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { clean as cleanState } from "../../src/commands/clean.ts";
import { runPracticeResult, runPracticeStatus, writeGroupReport } from "../../src/commands/practice.ts";
import { createGroup, groupDir, groupReportPath, loadGroup, newGroupId } from "../../src/practice/group.ts";
import { cleanAllPractice, prunePractice } from "../../src/practice/retention.ts";
import { approvePlan, createPlan, examDir, loadExam, loadPlan, planPath, practiceDir, RecordUnread, saveItem, startExam, startLinkPath, updateExam } from "../../src/practice/state.ts";
import { MARKER_DIR } from "../../src/practice/suite.ts";
import { EXAM_RULES_VERSION, SUITE_VERSION, type ExamRecord, type PlanConditions, type PracticeItemKey } from "../../src/practice/types.ts";
import { stateDir as stateDirOf, type CleanLevel } from "../../src/state/folder.ts";
import { waitingUpTo } from "../../src/state/held.ts";
import { emptyPc } from "../helpers/empty-pc.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, unlink: vi.fn(real.unlink), rm: vi.fn(real.rm), rmdir: vi.fn(real.rmdir), link: vi.fn(real.link), readFile: vi.fn(real.readFile), readdir: vi.fn(real.readdir) };
});
const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

/** 막힌 파일을 기다리는 한도를 줄여 돌린다(기다렸다 이어 하는 것은 test/state/held.test.ts가 본다) */
const it = (name: string, body: () => Promise<void>, timeout: number): void => test(name, () => waitingUpTo(30, body), timeout);

let root: string;
let dir: string;
/** 다른 프로그램이 쥐고 있어 지울 수 없는 파일 이름들(경로의 끝). 비우면 모두 지워진다 */
let held: string[];
/** 읽을 수도 없는 파일과 폴더 이름들(경로의 끝) */
let sealed: string[];
/** 새로 만들 수 없는 잠금 이름들(경로의 끝) */
let unlockable: string[];
beforeEach(async () => {
  root = await makeTemp("aq-practice-held-");
  dir = stateDirOf(join(root, "home"));
  held = [];
  sealed = [];
  unlockable = [];
  const refuse = (path: unknown, names: string[]): void => {
    if (names.some((name) => String(path).endsWith(name))) throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
  };
  vi.mocked(fsp.unlink).mockImplementation(async (path) => (refuse(path, held), actual.unlink(path)));
  vi.mocked(fsp.rm).mockImplementation(async (path, options) => (refuse(path, held), actual.rm(path, options)));
  vi.mocked(fsp.rmdir).mockImplementation(async (path) => (refuse(path, held), actual.rmdir(path)));
  vi.mocked(fsp.link).mockImplementation(async (from, to) => (refuse(to, unlockable), actual.link(from, to)));
  vi.mocked(fsp.readFile).mockImplementation((async (path: string, options: BufferEncoding) => (refuse(path, sealed), actual.readFile(path, options))) as unknown as typeof fsp.readFile);
  vi.mocked(fsp.readdir).mockImplementation((async (path: string, options: { withFileTypes: true }) => (refuse(path, sealed), actual.readdir(path, options))) as unknown as typeof fsp.readdir);
});
afterEach(async () => {
  vi.mocked(fsp.unlink).mockImplementation(actual.unlink);
  vi.mocked(fsp.rm).mockImplementation(actual.rm);
  vi.mocked(fsp.rmdir).mockImplementation(actual.rmdir);
  vi.mocked(fsp.link).mockImplementation(actual.link);
  vi.mocked(fsp.readFile).mockImplementation(actual.readFile);
  vi.mocked(fsp.readdir).mockImplementation(actual.readdir);
  await removeTemp(root);
});

/** 정리 명령. 이 시험의 임시 폴더를 이 PC로 본다 */
const clean = (where: string, level: CleanLevel, nowMs?: number) => cleanState(where, level, { environment: emptyPc(root), nowMs });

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

const at = (nowMs: number) => ({ stateDir: dir, lang: "ko" as const, nowMs: () => nowMs, environment: emptyPc(root) });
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

  it("90일이 지난 회차를 지우다 막히면 회차 기록만 남겨 다음 정리가 마저 지우고, 그동안 조회에는 없는 회차다", async () => {
    const { groupId, examId, planId } = await group();
    held = ["queue.json"];
    expect((await clean(dir, "clean", F + 90 * DAY)).failed).toEqual([{ name: `practice/${examId}`, code: "EBUSY" }]);
    // 승인이 든 계획과 시작 연결은 먼저 지워졌다
    expect([await loadExam(dir, examId) !== null, existsSync(planPath(dir, planId)), existsSync(startLinkPath(dir, planId))]).toEqual([true, false, false]);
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

  it("시작하다 끊긴 예약의 계획도 90일 뒤 지우고, 연결을 지우지 못하면 알려 다음 정리가 마저 지우며 새 시험을 막지 않는다", async () => {
    const plan = await createPlan(dir, conditions(), { nowMs: T });
    await fsp.mkdir(join(practiceDir(dir), "starts"), { recursive: true });
    await fsp.writeFile(startLinkPath(dir, plan.planId), JSON.stringify({ planId: plan.planId, examId: "2026-12-01T09-00-00-000Z-abc123", fingerprint: plan.fingerprint }));
    held = [join("starts", `${plan.planId}.json`)];
    for (let tries = 0; tries < 2; tries++) expect((await clean(dir, "clean", T + 90 * DAY)).failed).toEqual([{ name: `practice/${plan.planId}`, code: "EBUSY" }]);
    expect(await startAnother(T + 90 * DAY)).toBe("started");
    held = [];
    expect((await clean(dir, "clean", T + 90 * DAY)).failed).toEqual([]);
    expect([planPath(dir, plan.planId), startLinkPath(dir, plan.planId)].map((path) => existsSync(path))).toEqual([false, false]);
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
    // 접수 기록은 마지막에 지운다
    expect(existsSync(join(groupDir(dir, groupId), "group.json"))).toBe(true);
    held = [];
    expect((await clean(dir, "clean", F + 90 * DAY)).failed).toEqual([]);
    expect([existsSync(view), existsSync(groupDir(dir, groupId))]).toEqual([false, false]);
  }, 20_000);

  it("전체 정리가 접수 파일이나 시작 연결에서 막혀도 나머지를 지우고, 남은 것이 새 시험을 막지 않는다", async () => {
    const { groupId } = await group();
    const alone = await exam("done");
    await writeGroupReport(at(F + DAY), alone.examId, false);
    held = [join("starts", `${alone.planId}.json`), "group.json"];
    expect((await clean(dir, "all", F)).failed).toEqual([{ name: "practice", code: "EBUSY" }]);
    expect([existsSync(groupReportPath(dir, groupId)), existsSync(join(practiceDir(dir), "views")), existsSync(join(practiceDir(dir), "exams"))]).toEqual([false, false, false]);
    expect(await startAnother(F)).toBe("started");
  }, 20_000);

  it("회차 기록 없이 파일만 남은 폴더와 기록이 깨진 회차는 전체 정리가 지우고, 지금 읽지 못하거나 감독자가 있는 회차가 있으면 아무것도 지우지 않는다", async () => {
    // 0.7.0의 정리는 회차 기록부터 지워, 도중에 막히면 이런 폴더가 남았다
    const { examId } = await exam("done");
    const other = await exam("done");
    await actual.rm(join(examDir(dir, examId), "exam.json"));
    const active = { status: "active", limit: "past_exam_records_may_count_as_general" };
    sealed = [join(other.examId, "exam.json")];
    expect((await clean(dir, "all", F)).practice).toEqual(active);
    sealed = [];
    await actual.writeFile(join(examDir(dir, other.examId), "exam.json"), "{");
    const lock = join(examDir(dir, other.examId), "supervisor.lock");
    await actual.writeFile(lock, JSON.stringify({ pid: process.pid, token: "t", at: FINISHED }));
    expect((await clean(dir, "all", F)).practice).toEqual(active);
    expect([existsSync(examDir(dir, examId)), existsSync(planPath(dir, other.planId))]).toEqual([true, true]);
    await actual.rm(lock);
    expect((await clean(dir, "all", F)).practice).toMatchObject({ status: "removed" });
    expect(existsSync(join(practiceDir(dir), "exams"))).toBe(false);
  }, 20_000);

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

describe("지우다 막힌 시험의 계획과 조회", () => {
  const all = (): Promise<{ failed: unknown[] }> => clean(dir, "all", F);
  const old = (): Promise<{ failed: unknown[] }> => clean(dir, "clean", F + 90 * DAY);

  it("어느 파일에서 막혀도 지우려던 시험의 승인된 계획만 남지 않아 확인창 없이 새 시험이 시작되지 않고, 놓아주면 모두 지워진다", async () => {
    for (const run of [old, all]) {
      for (const which of ["plan", "link", "exam.json", "result.json", "queue.json", "view"]) {
        const { examId, planId } = await exam("done");
        await writeGroupReport(at(F + DAY), examId, false);
        const view = join(practiceDir(dir), "views", `${examId}.html`);
        held = [which === "plan" ? join("plans", `${planId}.json`) : which === "link" ? join("starts", `${planId}.json`) : which === "view" ? view : join(examDir(dir, examId), which === "queue.json" ? join("items", which) : which)];
        expect([which, (await run()).failed.length]).toEqual([which, 1]);
        const plan = await loadPlan(dir, planId);
        expect([which, plan !== null]).toEqual([which, which === "plan"]);
        // 계획이 남았으면 시작 연결과 그 회차도 남아 있어, 같은 계획은 새 회차를 만들지 않고 끝난 그 회차를 가리킨다
        if (plan !== null) expect(existsSync(startLinkPath(dir, planId))).toBe(true);
        if (plan !== null) expect(await startExam(dir, { planId, fingerprint: plan.fingerprint }, { nowMs: F + 90 * DAY })).toEqual({ status: "started", examId, created: false });
        held = [];
        expect([which, (await run()).failed]).toEqual([which, []]);
        expect([planPath(dir, planId), startLinkPath(dir, planId), examDir(dir, examId), view].map((file) => existsSync(file))).toEqual([false, false, false, false]);
      }
    }
  }, 30_000);

  it("전체 정리에서 일부만 지워진 Claude Code 시험은 다른 도구나 다른 진행 수로 나오지 않고 없는 시험이며, 계획이 막혔으면 접수까지 그대로다", async () => {
    for (const which of ["queue.json", "exam.json", "result.json"]) {
      const { groupId, examId } = await group();
      await writeGroupReport(at(F), groupId, false);
      held = [join(examId, which === "queue.json" ? join("items", which) : which)];
      expect((await all()).failed).toEqual([{ name: "practice", code: "EBUSY" }]);
      expect([which, existsSync(examDir(dir, examId))]).toEqual([which, true]);
      expect([await runPracticeStatus(at(F), examId), await runPracticeResult(at(F), examId), (await writeGroupReport(at(F), groupId, false)).status]).toEqual([{ status: "missing" }, { status: "missing" }, "missing"]);
      held = [];
      // 앞선 정리가 막혀 남은 것은 다음의 보통 정리도 나이와 상관없이 지운다
      expect((await clean(dir, "clean", F)).failed).toEqual([]);
      expect(existsSync(examDir(dir, examId))).toBe(false);
    }
    const { groupId, examId, planId } = await group();
    await writeGroupReport(at(F), groupId, false);
    held = [join("plans", `${planId}.json`)];
    expect((await all()).failed).toEqual([{ name: "practice", code: "EBUSY" }]);
    expect(await runPracticeStatus(at(F), examId)).toMatchObject({ examinee: "claude-code", text: "Claude Code · 3/3 · 완료" });
    expect([(await rowOf(groupId, F))?.total, existsSync(groupReportPath(dir, groupId))]).toEqual([90, true]);
  }, 30_000);
});

describe("지금 읽지 못한 기록", () => {
  it("끝나지 않은 회차의 기록을 읽지 못하는 동안 정리는 그 계획·연결·접수를 두고 알리며, 전체 정리도 진행 중으로 본다", async () => {
    const { groupId, examId, planId } = await group();
    await updateExam(dir, examId, (current) => ({ ...current, phase: "reserved", finishedAt: null }));
    const kept = (): boolean[] => [planPath(dir, planId), startLinkPath(dir, planId), examDir(dir, examId), join(groupDir(dir, groupId), "group.json")].map((file) => existsSync(file));
    sealed = [join(examId, "exam.json")];
    // 기한이 지났을 수 없는 동안에는 알릴 것이 없다
    expect((await clean(dir, "clean", T + 29 * DAY)).failed).toEqual([]);
    for (const days of [31, 91, 400]) {
      expect((await clean(dir, "clean", T + days * DAY)).failed).toEqual([{ name: `practice/${examId}`, code: "EBUSY" }]);
      expect(kept()).toEqual([true, true, true, true]);
    }
    expect((await clean(dir, "all", T + 91 * DAY)).practice).toEqual({ status: "active", limit: "past_exam_records_may_count_as_general" });
    // 접수의 그 행은 없는 회차가 아니라 읽지 못한 것이다
    expect(await rowOf(groupId, T + 91 * DAY)).toMatchObject({ phase: "record_unreadable", total: null, progress: null });
    await expect(runPracticeStatus(at(T + 91 * DAY), examId)).rejects.toBeInstanceOf(RecordUnread);
    sealed = [];
    expect((await clean(dir, "clean", T + 91 * DAY)).failed).toEqual([]);
    // 이 시험의 PC에는 응시할 프로그램이 없다
    expect(await rowOf(groupId, T + 91 * DAY)).toMatchObject({ phase: "reserved", reason: "claude_not_found" });
    // 시작 연결까지 잃었으면 접수의 행에 적힌 번호로 안다
    sealed = [join(examId, "exam.json")];
    await fsp.rm(startLinkPath(dir, planId));
    expect((await clean(dir, "clean", T + 91 * DAY)).failed).toEqual([{ name: `practice/${examId}`, code: "EBUSY" }]);
    expect(existsSync(join(groupDir(dir, groupId), "group.json"))).toBe(true);
  }, 20_000);

  it("남은 문항 폴더의 표식이나 문항 기록을 읽지 못하면 그 자리를 적은 문항 기록을 남기고 알려, 다음 정리가 폴더를 마저 지운다", async () => {
    const clears = [
      async (tmpRoot: string) => (await prunePractice(dir, F + 30 * DAY, { tmpRoot })).failed.length,
      async (tmpRoot: string) => (await prunePractice(dir, F + 90 * DAY, { tmpRoot })).failed.length,
      async (tmpRoot: string) => cleanAllPractice(dir, { tmpRoot }).then(() => 0, () => 1),
    ];
    for (const clear of clears) {
      for (const name of [join(MARKER_DIR, "item.json"), join("items", "queue.json"), "items"]) {
        const { examId } = await exam("done");
        const { tmpRoot, folder } = await leftover(examId);
        sealed = [name];
        expect([name, await clear(tmpRoot)]).toEqual([name, 1]);
        expect([name, existsSync(folder), existsSync(join(examDir(dir, examId), "items", "queue.json")), existsSync(join(examDir(dir, examId), "result.json"))]).toEqual([name, true, true, false]);
        sealed = [];
        expect([name, await clear(tmpRoot)]).toEqual([name, 0]);
        expect([name, existsSync(folder), existsSync(join(examDir(dir, examId), "items"))]).toEqual([name, false, false]);
      }
    }
  }, 30_000);

  it("목록이나 연결을 읽지 못하면 무엇이 보관 중인지 몰라 아무것도 지우지 않고 알린다", async () => {
    const { examId, planId } = await exam("done");
    const spare = await createPlan(dir, conditions(), { nowMs: T });
    for (const name of [join("practice", "exams"), join("practice", "starts"), join("practice", "plans")]) {
      sealed = [name];
      expect([name, (await clean(dir, "clean", F + 90 * DAY)).failed]).toEqual([name, [{ name: "practice", code: "EBUSY" }]]);
      expect([name, (await clean(dir, "all", F + 90 * DAY)).failed]).toEqual([name, [{ name: "practice", code: "EBUSY" }]]);
      expect([existsSync(examDir(dir, examId)), existsSync(planPath(dir, planId))]).toEqual([true, true]);
    }
    // 연결 하나를 읽지 못하면 그 계획의 회차가 있는지 모르므로 그 계획만 둔다
    await fsp.writeFile(startLinkPath(dir, spare.planId), "{}");
    sealed = [join("starts", `${spare.planId}.json`)];
    expect((await clean(dir, "clean", F + 90 * DAY)).failed).toEqual([{ name: `practice/${spare.planId}`, code: "EBUSY" }]);
    expect([existsSync(planPath(dir, spare.planId)), existsSync(examDir(dir, examId))]).toEqual([true, false]);
    sealed = [];
    expect((await clean(dir, "clean", F + 90 * DAY)).failed).toEqual([]);
    expect(existsSync(planPath(dir, spare.planId))).toBe(false);
  }, 20_000);

  it("성적을 읽지 못한 만료 회차는 도구나 채점 버전을 짐작한 요약을 남기지 않고, 읽을 수 있게 되면 제대로 요약한다", async () => {
    const { examId } = await group();
    sealed = [join(examId, "result.json")];
    expect((await clean(dir, "clean", F + 30 * DAY)).failed).toEqual([{ name: `practice/${examId}`, code: "EBUSY" }]);
    expect([existsSync(join(examDir(dir, examId), "summary.json")), existsSync(join(examDir(dir, examId), "result.json"))]).toEqual([false, true]);
    expect(await runPracticeStatus(at(F + 30 * DAY), examId)).toMatchObject({ items: [], text: "Claude Code · 완료 · 상세 성적 만료" });
    sealed = [];
    expect((await clean(dir, "clean", F + 30 * DAY)).failed).toEqual([]);
    expect(await runPracticeResult(at(F + 30 * DAY), examId)).toMatchObject({ status: "expired", summary: { tool: "claude-code", outcome: "done", examRulesVersion: EXAM_RULES_VERSION } });
  }, 20_000);

  it("문항 기록이나 성적을 읽지 못하는 동안 조회와 성적표는 일부 문항이나 성적 없음을 말하지 않는다", async () => {
    const { groupId, examId } = await group();
    for (const name of [join("items", "queue.json"), "items", "result.json", join("plans", `${(await loadExam(dir, examId))!.planId}.json`)]) {
      sealed = [name];
      if (name !== "result.json") await expect(runPracticeStatus(at(F), examId)).rejects.toBeInstanceOf(RecordUnread);
      if (!name.includes("items")) await expect(runPracticeResult(at(F), examId)).rejects.toBeInstanceOf(RecordUnread);
      expect([name, await rowOf(groupId, F)]).toEqual([name, expect.objectContaining({ phase: "record_unreadable", total: null, progress: null, next: null })]);
      sealed = [];
      expect(await rowOf(groupId, F)).toMatchObject({ phase: "done", total: 90, progress: { done: 3, total: 3 } });
    }
  }, 20_000);

  it("내용이 깨진 회차는 번호를 붙인 지 90일이 지나고 감독자가 없을 때만 지우고, 접수 기록이 없는 접수도 90일 뒤 지운다", async () => {
    const { groupId, examId, planId } = await group();
    await actual.writeFile(join(examDir(dir, examId), "exam.json"), "{");
    const lock = join(examDir(dir, examId), "supervisor.lock");
    await actual.writeFile(lock, JSON.stringify({ pid: process.pid, token: "t", at: FINISHED }));
    const left = (): boolean[] => [examDir(dir, examId), planPath(dir, planId), groupDir(dir, groupId)].map((file) => existsSync(file));
    expect((await clean(dir, "clean", T + 91 * DAY)).failed).toEqual([]);
    expect(left()).toEqual([true, true, true]);
    await actual.rm(lock);
    expect((await clean(dir, "clean", T + 89 * DAY)).failed).toEqual([]);
    expect(left()).toEqual([true, true, true]);
    await actual.rm(join(groupDir(dir, groupId), "group.json"));
    expect((await clean(dir, "clean", T + 91 * DAY)).failed).toEqual([]);
    expect(left()).toEqual([false, false, false]);
  }, 20_000);

  it("접수 기록을 읽지 못하면 접수를 지우지 않고 알리며, 읽을 수 있게 되면 지운다", async () => {
    const { groupId } = await group();
    sealed = ["group.json"];
    await expect(loadGroup(dir, groupId)).rejects.toBeInstanceOf(RecordUnread);
    expect((await clean(dir, "clean", F + 90 * DAY)).failed).toEqual([{ name: `practice/${groupId}`, code: "EBUSY" }]);
    expect(existsSync(join(groupDir(dir, groupId), "group.json"))).toBe(true);
    sealed = [];
    expect((await clean(dir, "clean", F + 90 * DAY)).failed).toEqual([]);
    expect(existsSync(groupDir(dir, groupId))).toBe(false);
  }, 20_000);

  it("2교시 잠금을 만들 수 없으면 까닭을 그 파일 오류의 코드로 알리고, 먼저 잡은 게시 차례는 놓는다", async () => {
    const { examId } = await exam("done");
    unlockable = [join("practice", "lock")];
    for (const level of ["clean", "all"] as const) {
      expect((await clean(dir, level, F + 90 * DAY)).failed).toEqual([{ name: "practice", code: "EBUSY" }]);
      expect(existsSync(join(practiceDir(dir), "report.lock"))).toBe(false);
    }
    expect(existsSync(examDir(dir, examId))).toBe(true);
    unlockable = [];
    expect((await clean(dir, "all")).practice?.status).toBe("removed");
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
    // 성적을 쓴 직후 끊겨 끝맺지 못한 회차도 같다. 기한이 지난 성적만 보이지 않는다
    for (const result of [false, true]) {
      const grading = await exam("grading", { result });
      await updateExam(dir, grading.examId, (current) => ({ ...current, finishedAt: null }));
      for (const days of [30, 90, 365]) {
        expect(await runPracticeStatus(at(F + days * DAY), grading.examId)).toMatchObject({ status: "ok", phase: "grading", text: "Codex · 3/3 · 감독 프로그램 멈춤" });
        expect(await runPracticeResult(at(F + days * DAY), grading.examId)).toMatchObject({ status: "in_progress", phase: "grading", next: { cancel: `practice cancel ${grading.examId}` } });
      }
      await updateExam(dir, grading.examId, (current) => ({ ...current, phase: "done", finishedAt: FINISHED }));
    }
  }, 20_000);
});
