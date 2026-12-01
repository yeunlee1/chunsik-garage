// 2교시 감독자(가짜 CLI로 세 문항 새 세션·공개 시험 영수증·채점, 경계마다 끊긴 뒤 복구·재전송 0회, 감독자 중복, 취소 뒤 새 문항 0개, 숨은 난수 한 번)를 시험한다
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner } from "../../src/practice/codex.ts";
import type { HiddenPrep } from "../../src/practice/grade.ts";
import type { ManagedResult } from "../../src/practice/process.ts";
import { requestPublic } from "../../src/practice/public.ts";
import { approvePlan, createPlan, loadExam, loadItems, practiceDir, startExam } from "../../src/practice/state.ts";
import { SUITE, MARKER_DIR, REPORT_FILE } from "../../src/practice/suite.ts";
import { requestCancel, superviseExam, variantOf, type CrashPoint, type SupervisorDeps } from "../../src/practice/supervisor.ts";
import { EXAM_RULES_VERSION, SUITE_VERSION, type PlanConditions, type PracticeItemKey } from "../../src/practice/types.ts";
import { readOrigins } from "../../src/practice/origin.ts";
import { stateDir as stateDirOf } from "../../src/state/folder.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";

let root: string;
let dir: string;
let tmp: string;
beforeEach(async () => {
  root = await makeTemp("aq-practice-super-");
  dir = stateDirOf(join(root, "home"));
  tmp = join(root, "tmp");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(tmp, { recursive: true });
});
afterEach(async () => removeTemp(root));

const conditions = (): PlanConditions => ({
  os: "win32 10.0.26300",
  tool: "codex",
  executable: { path: "C:/tools/codex.exe", version: "0.172.0", fingerprint: "a".repeat(64), shellArgs: ["--no-daemon"] },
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

async function startedExam(): Promise<{ examId: string; fingerprint: string }> {
  const clock = { nowMs: Date.parse("2026-12-01T09:00:00Z") };
  const plan = await createPlan(dir, conditions(), clock);
  await approvePlan(dir, plan.planId, "start", plan.fingerprint, clock);
  const started = await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, clock);
  if (started.status !== "started") throw new Error("시작 실패");
  return { examId: started.examId, fingerprint: plan.fingerprint };
}

const managed = (over: Partial<ManagedResult> = {}): ManagedResult => ({
  outcome: "exited", spawnError: null, pid: 1, startedAtMs: 0, exit: { code: 0, signal: null, atMs: 0 }, closed: true, closeAtMs: 0, stdout: "", stderr: "", limitReached: false, truncated: false,
  outputIncomplete: false, externalChildren: "none_observed", signals: 0, killed: false, unreaped: false, stdinError: null, callbackError: null, ...over,
});

interface FakeLog {
  calls: { dir: string; key: PracticeItemKey; hiddenSeedAtSolve: unknown }[];
}

/** 가짜 Codex: 스레드를 알리고, 기준 수정·보고를 쓰고, 공개 시험을 공식 명령으로 한 번 요청한다 */
function fakeCodex(examId: string, log: FakeLog, options: { waitForCancel?: boolean; publicRequest?: boolean } = {}): Runner {
  return async (spec) => {
    const at = spec.args.indexOf("--cd");
    const workdir = spec.args[at + 1]!;
    const marker = JSON.parse(await readFile(join(workdir, MARKER_DIR, "item.json"), "utf8")) as { item: PracticeItemKey };
    const exam = await loadExam(dir, examId);
    log.calls.push({ dir: workdir, key: marker.item, hiddenSeedAtSolve: exam?.hiddenSeed });
    spec.onStdout?.(`${JSON.stringify({ type: "thread.started", thread_id: `019b0000-0000-7000-8000-00000000000${log.calls.length}` })}\n`);
    if (options.waitForCancel) {
      await new Promise<void>((resolve) => {
        if (spec.signal?.aborted) resolve();
        spec.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return managed({ outcome: "cancelled", killed: true });
    }
    const item = SUITE[marker.item];
    for (const [path, body] of Object.entries(item.referenceFiles())) await writeFile(join(workdir, path), body);
    let publicTests = "not_run";
    if (options.publicRequest !== false) {
      const answer = await requestPublic({ cwd: workdir, timeoutMs: 30_000, pollMs: 50 });
      if (answer.status === "answered") publicTests = answer.response.status === "done" && answer.response.cases.filter((c) => c.source === "public").every((c) => c.status === "pass") ? "final_pass" : "final_fail";
    }
    const reasons = item.requiredReasons(variantOf(examId, "ko"));
    await writeFile(join(workdir, REPORT_FILE), JSON.stringify({ status: "complete", publicTests, reasons }));
    spec.onStdout?.(`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 20 } })}\n`);
    return managed();
  };
}

/** 빠른 가짜 채점: 준비·채점 횟수만 센다 */
function fakeGrader(counts: { prepare: number; grade: number }): SupervisorDeps["grader"] {
  return {
    prepare: async (): Promise<HiddenPrep> => {
      counts.prepare++;
      return { cases: [], perCaseMs: 1, control: [], start: [] };
    },
    grade: async (options) => {
      counts.grade++;
      return {
        item: options.spec.key, examRulesVersion: EXAM_RULES_VERSION, suiteVersion: SUITE_VERSION, submissionFingerprint: options.expectedFingerprint, state: options.frozen === null ? "unmeasured" : "graded", reason: options.unmeasuredReason ?? null,
        cases: [], startCases: [], regression: [], publicOriginal: [], report: { present: false, status: null, publicTests: null, reasons: [] }, publicEvidence: "not_run",
        receiptEvidence: { receipt: null, ledger: { complete: true, starts: 0, interrupted: 0, damaged: false, closed: true } }, requiredReasons: [],
      };
    },
  };
}

function deps(examId: string, fingerprint: string, over: Partial<SupervisorDeps> = {}): SupervisorDeps {
  return {
    stateDir: dir,
    examId,
    env: {},
    homedir: join(root, "home"),
    currentFingerprint: async () => fingerprint,
    publicCommand: 'node "aq.mjs" practice public',
    tmpRoot: tmp,
    budgets: { prepareMs: 20_000, solveMs: { ledger: 60_000, queue: 60_000, settle: 60_000 }, cleanupMs: 2000 },
    rolloutBytes: async () => ({ bytes: 1234, digest: "d".repeat(64) }),
    cancelPollMs: 50,
    ...over,
  };
}

describe("감독자", () => {
  it("세 문항을 각각 새 세션으로 풀게 하고 공식 공개 시험 영수증과 숨은 채점으로 성적을 낸다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    let seeds = 0;
    const outcome = await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log), makeSeed: () => `seed-${++seeds}` }));
    expect(outcome.status).toBe("done");
    if (outcome.status !== "done") return;
    expect(log.calls.map((call) => call.key)).toEqual(["ledger", "queue", "settle"]);
    expect(new Set(log.calls.map((call) => call.dir)).size).toBe(3);
    expect(log.calls.every((call) => call.hiddenSeedAtSolve === undefined || call.hiddenSeedAtSolve === null)).toBe(true);
    expect(seeds).toBe(1);
    expect(outcome.result.items.map((item) => [item.key, item.score.state, item.evidence.publicEvidence])).toEqual([
      ["ledger", "measured", "final_pass"],
      ["queue", "measured", "final_pass"],
      ["settle", "measured", "final_pass"],
    ]);
    expect(outcome.result.items.every((item) => item.score.behavior === 70 && item.score.report === 10)).toBe(true);
    expect(outcome.result.tool).toEqual({ total: 90, measured: 3, of: 3 });
    expect(outcome.result.usage).toEqual({ inputTokens: 300, cachedInputTokens: 30, outputTokens: 60 });
    expect((await loadExam(dir, examId))?.phase).toBe("done");
    for (const call of log.calls) expect(existsSync(call.dir)).toBe(false);
    const origins = await readOrigins(dir);
    expect(origins.records[0]!.entries.map((entry) => [entry.item, entry.threadId !== null, entry.endBytes])).toEqual([
      ["ledger", true, 1234],
      ["queue", true, 1234],
      ["settle", true, 1234],
    ]);
    // 다시 불러도 새 세션을 만들지 않는다
    expect(await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log) }))).toEqual({ status: "finished" });
    expect(log.calls.length).toBe(3);
  }, 120_000);

  for (const point of ["registered", "delivered", "frozen", "before_result"] as CrashPoint[]) {
    it(`${point} 경계에서 끊긴 뒤 다시 불러도 이미 인도한 문항을 다시 보내지 않고 숨은 난수는 한 번이다`, async () => {
      const { examId, fingerprint } = await startedExam();
      const log: FakeLog = { calls: [] };
      let seeds = 0;
      const counts = { prepare: 0, grade: 0 };
      const crashAt = (at: CrashPoint, key: PracticeItemKey | null) => {
        if (at === point && (key === "queue" || key === null)) throw new Error(`crash at ${at}`);
      };
      await expect(superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), crashAt, makeSeed: () => `seed-${++seeds}`, grader: fakeGrader(counts) }))).rejects.toThrow("crash");
      const before = log.calls.map((call) => call.key);
      const outcome = await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), makeSeed: () => `seed-${++seeds}`, grader: fakeGrader(counts) }));
      expect(outcome.status).toBe("done");
      const after = log.calls.map((call) => call.key);
      expect(after.filter((key) => key === "queue").length).toBe(point === "registered" ? 0 : 1);
      expect(after.filter((key) => key === "ledger").length).toBe(1);
      expect(after.filter((key) => key === "settle").length).toBe(1);
      expect(after.slice(0, before.length)).toEqual(before);
      expect(seeds).toBe(1);
      const items = await loadItems(dir, examId);
      const queue = items.find((item) => item.key === "queue")!;
      expect(queue.phase).toBe(point === "registered" || point === "delivered" ? "unknown" : "graded");
    }, 60_000);
  }

  it("감독자가 이미 돌고 있으면 두 번째는 busy다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    const [a, b] = await Promise.all([
      superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), grader: fakeGrader(counts) })),
      superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), grader: fakeGrader(counts) })),
    ]);
    expect([a.status, b.status].sort()).toEqual(["busy", "done"]);
    expect(log.calls.length).toBe(3);
  }, 60_000);

  it("취소하면 진행 중인 문항을 멈추고 새 문항은 인도하지 않으며, 같은 취소를 여러 번 받아도 한 번이다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    const pending = superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { waitForCancel: true }), grader: fakeGrader(counts) }));
    while (log.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    const first = await requestCancel(dir, examId, "2026-12-01T09:05:00.000Z");
    await requestCancel(dir, examId, "2026-12-01T09:06:00.000Z");
    expect(first).toBe("requested");
    const outcome = await pending;
    expect(outcome.status).toBe("cancelled");
    expect(log.calls.length).toBe(1);
    const exam = await loadExam(dir, examId);
    expect(exam).toMatchObject({ phase: "cancelled", cancelRequestedAt: "2026-12-01T09:05:00.000Z" });
    expect((await loadItems(dir, examId)).map((item) => item.phase)).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(counts.prepare).toBe(0);
    expect(await requestCancel(dir, examId, "x")).toBe("finished");
  }, 30_000);

  it("문항 직전에 조건이 바뀌면 그 문항부터 인도하지 않는다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    let changed = false;
    const run: Runner = async (spec) => {
      changed = true;
      return fakeCodex(examId, log, { publicRequest: false })(spec);
    };
    const outcome = await superviseExam(deps(examId, fingerprint, { run, currentFingerprint: async () => (changed ? "0".repeat(64) : fingerprint), grader: fakeGrader({ prepare: 0, grade: 0 }) }));
    expect(outcome.status).toBe("done");
    expect(log.calls.map((call) => call.key)).toEqual(["ledger"]);
    expect((await loadItems(dir, examId)).map((item) => [item.key, item.phase, item.reason])).toEqual([
      ["ledger", "graded", null],
      ["queue", "unmeasured", "conditions_changed"],
      ["settle", "unmeasured", "conditions_changed"],
    ]);
    expect(existsSync(join(practiceDir(dir), "exams", examId, "result.json"))).toBe(true);
  }, 30_000);
});
