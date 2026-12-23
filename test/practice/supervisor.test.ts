// 2교시 감독자(가짜 CLI로 세 문항 새 세션·공개 시험 영수증·채점, 경계마다 끊긴 뒤 복구·재전송 0회, 감독자 중복, 취소 뒤 새 문항 0개, 숨은 난수 한 번)를 시험한다
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runner } from "../../src/practice/codex.ts";
import type { HiddenPrep } from "../../src/practice/grade.ts";
import type { ManagedResult } from "../../src/practice/process.ts";
import { requestPublic } from "../../src/practice/public.ts";
import { createGroup, newGroupId } from "../../src/practice/group.ts";
import { approvePlan, createPlan, examDir, loadExam, loadItems, practiceDir, startExam, takePracticeLock } from "../../src/practice/state.ts";
import { SUITE, MARKER_DIR, REGRESSION_FILE, REPORT_FILE } from "../../src/practice/suite.ts";
import { readLedger } from "../../src/practice/public.ts";
import type { ChildProcess } from "node:child_process";
import { requestCancel, superviseExam, variantOf, type CrashPoint, type SupervisorDeps } from "../../src/practice/supervisor.ts";
import { EXAM_RULES_VERSION, SUITE_VERSION, type PlanConditions, type PracticeItemKey } from "../../src/practice/types.ts";
import { readOrigins } from "../../src/practice/origin.ts";
import { stateDir as stateDirOf } from "../../src/state/folder.ts";
import { makeTemp, removeTemp, seal } from "../helpers/temp-fs.ts";
import { existsSync, readdirSync } from "node:fs";
import { prunePractice } from "../../src/practice/retention.ts";

/** 제품의 파일 작업마다 먼저 불리는 고장. 던지면 그 작업이 실패한다. 가짜 CLI와 시험이 직접 쓰는 파일 작업에는 걸리지 않는다 */
const disk = vi.hoisted(() => ({ fault: null as ((name: string, path: string) => void) | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const names = ["appendFile", "link", "mkdir", "open", "readdir", "readFile", "rename", "rm", "rmdir", "unlink", "writeFile"] as const;
  const watched = names.map((name) => [name, async (...args: unknown[]) => {
    disk.fault?.(name, String(args[name === "link" || name === "rename" ? 1 : 0]));
    return (real[name] as (...given: unknown[]) => Promise<unknown>)(...args);
  }]);
  return { ...real, ...Object.fromEntries(watched) };
});
const { readdir, readFile, writeFile } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const held = (): Error => Object.assign(new Error("resource busy or locked"), { code: "EPERM" });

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
afterEach(async () => {
  disk.fault = null;
  await removeTemp(root);
});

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

async function startedExam(over: Partial<PlanConditions> = {}): Promise<{ examId: string; fingerprint: string }> {
  const clock = { nowMs: Date.parse("2026-12-01T09:00:00Z") };
  const plan = await createPlan(dir, { ...conditions(), ...over }, clock);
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
  early?: string;
}

/** 끝난 프로세스로 보이는 번호(살아 있지 않다) */
const DEAD_PID = 999_999_996;

interface FakeOptions {
  waitForCancel?: boolean;
  publicRequest?: boolean;
  /** 띄운 프로세스 번호를 알리지 않는다 */
  noPid?: boolean;
  /** 그 문항에서 실행 결과를 바꾼다 */
  result?: Partial<Record<PracticeItemKey, Partial<ManagedResult>>>;
  /** 그 문항에서 턴 실패를 내고 완료를 내지 않는다 */
  failOn?: PracticeItemKey;
  /** 스레드를 알리지 않고 공개 시험만 요청하고 끝난다 */
  noThreadOn?: PracticeItemKey;
  /** 보고 사유와 회귀 사례 이름에 자유 문장을 넣는다 */
  freeText?: boolean;
}

/** 가짜 Codex: 스레드를 알리고, 기준 수정·보고를 쓰고, 공개 시험을 공식 명령으로 한 번 요청한다 */
function fakeCodex(examId: string, log: FakeLog, options: FakeOptions = {}): Runner {
  return async (spec) => {
    const at = spec.args.indexOf("--cd");
    const workdir = spec.args[at + 1]!;
    const marker = JSON.parse(await readFile(join(workdir, MARKER_DIR, "item.json"), "utf8")) as { item: PracticeItemKey };
    const exam = await loadExam(dir, examId);
    log.calls.push({ dir: workdir, key: marker.item, hiddenSeedAtSolve: exam?.hiddenSeed });
    if (!options.noPid) spec.onSpawn?.({ pid: DEAD_PID } as ChildProcess);
    if (options.noThreadOn === marker.item) {
      const early = await requestPublic({ cwd: workdir, timeoutMs: 3000, pollMs: 50 });
      log.early = early.status === "answered" ? early.response.status : early.status;
      return managed();
    }
    spec.onStdout?.(`${JSON.stringify({ type: "thread.started", thread_id: `019b0000-0000-7000-8000-00000000000${log.calls.length}` })}\n`);
    if (options.failOn === marker.item) {
      spec.onStdout?.(`${JSON.stringify({ type: "turn.failed", error: { message: "provider" } })}\n`);
      return managed({ exit: { code: 9, signal: null, atMs: 0 } });
    }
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
      // 창구는 인도를 적은 뒤 열린다. 열릴 때까지 다시 묻는다
      let answer = await requestPublic({ cwd: workdir, timeoutMs: 30_000, pollMs: 50 });
      for (let tries = 0; answer.status === "not_in_exam" && tries < 100; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        answer = await requestPublic({ cwd: workdir, timeoutMs: 30_000, pollMs: 50 });
      }
      if (answer.status === "answered") publicTests = answer.response.status === "done" && answer.response.cases.filter((c) => c.source === "public").every((c) => c.status === "pass") ? "final_pass" : "final_fail";
    }
    const reasons = [...item.requiredReasons(variantOf(examId, "ko")), ...(options.freeText ? ["FREE-TEXT-REASON 제 생각에는"] : [])];
    if (options.freeText) {
      const path = join(workdir, REGRESSION_FILE);
      const current = JSON.parse(await readFile(path, "utf8").catch(() => '{"cases":[]}')) as { cases?: unknown[] };
      const sample = item.publicCases(variantOf(examId, "ko"))[0]!;
      await writeFile(path, JSON.stringify({ cases: [...(current.cases ?? []), { ...sample, name: "FREE-TEXT-CASE 이름" }] }));
    }
    await writeFile(join(workdir, REPORT_FILE), JSON.stringify({ status: "complete", publicTests, reasons }));
    spec.onStdout?.(`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 20 } })}\n`);
    return managed(options.result?.[marker.item] ?? {});
  };
}

/** 가짜 Claude Code: 가짜 Codex의 풀이를 그대로 쓰고 출력만 Claude 결과 이벤트로 바꾼다 */
function fakeClaude(examId: string, log: FakeLog, usage: Record<string, number>, options: FakeOptions = {}): Runner {
  const codex = fakeCodex(examId, log, options);
  return async (spec) => {
    const session = spec.args[spec.args.indexOf("--session-id") + 1]!;
    return codex({
      ...spec,
      args: ["--cd", spec.cwd!],
      onStdout: (line) => {
        const event = JSON.parse(line) as { type: string };
        if (event.type === "thread.started") spec.onStdout?.(`${JSON.stringify({ type: "system", subtype: "init", session_id: session, permissionMode: "acceptEdits" })}\n`);
        if (event.type === "turn.completed") spec.onStdout?.(`${JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: session, usage })}\n`);
      },
    });
  };
}

const CLAUDE: Partial<PlanConditions> = { tool: "claude-code", executable: { path: "C:/tools/claude.exe", version: "2.1.336", fingerprint: "a".repeat(64), shellArgs: [] } };
const CLAUDE_USAGE = { input_tokens: 1, cache_creation_input_tokens: 5, cache_read_input_tokens: 20, output_tokens: 3 };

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
    const outcome = await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { freeText: true }), makeSeed: () => `seed-${++seeds}` }));
    expect(outcome.status).toBe("done");
    if (outcome.status !== "done") return;
    // 성적 파일에는 참가자가 적은 자유 문장이 남지 않는다(사유는 알려진 코드만, 회귀 사례는 순번)
    const stored = await readFile(join(examDir(dir, examId), "result.json"), "utf8");
    expect(stored).not.toContain("FREE-TEXT");
    expect(outcome.result.items[0]!.evidence.regression.some((record) => record.name.startsWith("added-"))).toBe(true);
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
    // 입고 문항은 시작 코드에서 실패하는 공개 사례를 회귀 사례로 더해 회귀 점수를 모두 받는다(100), 나머지는 90이다
    expect(outcome.result.tool).toEqual({ total: 93, measured: 3, of: 3 });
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

  for (const point of ["registered", "delivered", "frozen", "before_result", "before_finish"] as CrashPoint[]) {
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
      // 띄우기 전에 끊긴 문항(registered)만 새로 시작하고, 띄운 뒤에 끊긴 문항은 다시 보내지 않는다
      expect(after.filter((key) => key === "queue").length).toBe(1);
      expect(after.filter((key) => key === "ledger").length).toBe(1);
      expect(after.filter((key) => key === "settle").length).toBe(1);
      expect(after.slice(0, before.length)).toEqual(before);
      expect(seeds).toBe(1);
      const items = await loadItems(dir, examId);
      const queue = items.find((item) => item.key === "queue")!;
      expect(queue.phase).toBe(point === "delivered" ? "unknown" : "graded");
    }, 60_000);
  }

  it("옛 개발 버전이 새 입력만 센 Claude 문항을 이어 간 회차는 그 문항의 사용량을 모름으로 두고 합계에 넣지 않는다", async () => {
    const { examId, fingerprint } = await startedExam(CLAUDE);
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    const usage = CLAUDE_USAGE;
    const crashAt = (at: CrashPoint) => {
      if (at === "before_result") throw new Error("crash");
    };
    await expect(superviseExam(deps(examId, fingerprint, { run: fakeClaude(examId, log, usage, { publicRequest: false }), crashAt, grader: fakeGrader(counts) }))).rejects.toThrow("crash");
    const path = join(examDir(dir, examId), "items", "ledger.json");
    const ledger = JSON.parse(await readFile(path, "utf8")) as { run: Record<string, unknown> };
    expect(ledger.run).toMatchObject({ usage: { inputTokens: 26, cachedInputTokens: 20, outputTokens: 3 }, inputBasis: "total" });
    // 첫 문항은 옛 개발 버전이 실행해 새 입력만 담았다(입력 기준 표시 없음)
    const { inputBasis: _basis, ...oldRun } = ledger.run;
    await writeFile(path, JSON.stringify({ ...ledger, run: { ...oldRun, usage: { inputTokens: 1, cachedInputTokens: 20, outputTokens: 3 } } }));
    const outcome = await superviseExam(deps(examId, fingerprint, { run: fakeClaude(examId, log, usage, { publicRequest: false }), grader: fakeGrader(counts) }));
    expect(outcome.status).toBe("done");
    if (outcome.status !== "done") return;
    expect(log.calls.map((call) => call.key)).toEqual(["ledger", "queue", "settle"]);
    expect(outcome.result.items.map((item) => [item.key, item.run?.usage ?? null])).toEqual([
      ["ledger", null],
      ["queue", { inputTokens: 26, cachedInputTokens: 20, outputTokens: 3 }],
      ["settle", { inputTokens: 26, cachedInputTokens: 20, outputTokens: 3 }],
    ]);
    expect(outcome.result.usage).toEqual({ inputTokens: 52, cachedInputTokens: 40, outputTokens: 6 });
  }, 60_000);

  it("문항 기록이 깨졌으면 그 문항을 다시 보내지 않고 불명으로 두며, 작성자를 모르니 다음 문항을 멈춘다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    const crashAt = (at: CrashPoint, key: PracticeItemKey | null) => {
      if (at === "frozen" && key === "ledger") throw new Error("crash");
    };
    await expect(superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), crashAt, grader: fakeGrader(counts) }))).rejects.toThrow("crash");
    await writeFile(join(examDir(dir, examId), "items", "ledger.json"), "{ broken");
    const outcome = await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), grader: fakeGrader(counts) }));
    expect(outcome.status).toBe("done");
    expect(log.calls.map((call) => call.key)).toEqual(["ledger"]);
    expect((await loadItems(dir, examId)).map((item) => [item.key, item.phase, item.reason])).toEqual([
      ["ledger", "unknown", "record_unreadable"],
      ["queue", "unmeasured", "writer_remains"],
      ["settle", "unmeasured", "writer_remains"],
    ]);
  }, 30_000);

  it("기록 파일이 없어도 인도 흔적(고정 묶음·스레드가 적힌 출처)이 있으면 다시 보내지 않는다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    const crashAt = (at: CrashPoint, key: PracticeItemKey | null) => {
      if (at === "frozen" && key === "ledger") throw new Error("crash");
    };
    await expect(superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), crashAt, grader: fakeGrader(counts) }))).rejects.toThrow("crash");
    const { rm } = await import("node:fs/promises");
    await rm(join(examDir(dir, examId), "items", "ledger.json"));
    await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), grader: fakeGrader(counts) }));
    expect(log.calls.filter((call) => call.key === "ledger").length).toBe(1);
    expect((await loadItems(dir, examId)).find((item) => item.key === "ledger")).toMatchObject({ phase: "unknown", reason: "record_missing" });
  }, 30_000);

  it("기록을 지금 읽지 못하면 깨진 것이나 없는 것으로 적지 않고 멈췄다가, 읽을 수 있게 되면 다시 묻지 않고 남은 것만 잇는다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    const supervise = (crash?: CrashPoint) =>
      superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), grader: fakeGrader(counts), waitMs: 50, crashAt: (at) => { if (at === crash) throw new Error("crash"); } }));
    const record = (name: string) => join(examDir(dir, examId), name);
    const phases = async () => (await loadItems(dir, examId)).map((item) => [item.key, item.phase]);
    /** 그 기록을 readable번 읽은 뒤부터 읽기만 막고(덮어쓸 수는 있다) 부른다 */
    const superviseUnread = async (target: string, readable = 0) => {
      let reads = 0;
      disk.fault = (name, path) => { if (name === "readFile" && path === target && reads++ >= readable) throw held(); };
      try {
        return await supervise();
      } finally {
        disk.fault = null;
      }
    };

    // 문항 기록: 끝난 문항을 불명으로 바꾸지 않는다
    await expect(supervise("frozen")).rejects.toThrow("crash");
    expect(await superviseUnread(record(join("items", "ledger.json")))).toEqual({ status: "storage_error" });
    expect(await phases()).toEqual([["ledger", "frozen"]]);
    // 출처 등록부: 띄웠다고 짐작하지 않는다. 띄운 흔적을 본 뒤 등록하다 막혀도 같다(문항 기록만 등록된 채 멈추고, 띄운 적이 없으니 다음에 띄운다)
    const origins = join(practiceDir(dir), "origins", `${examId}.json`);
    for (const readable of [0, 1]) expect(await superviseUnread(origins, readable)).toEqual({ status: "storage_error" });
    expect([await phases(), log.calls.length]).toEqual([[["ledger", "frozen"], ["queue", "registered"]], 1]);
    // 저장된 성적: 없는 것으로 보고 다시 채점하지 않는다
    await expect(supervise("before_finish")).rejects.toThrow("crash");
    expect([log.calls.length, counts.grade]).toEqual([3, 3]);
    expect(await superviseUnread(record("result.json"))).toEqual({ status: "storage_error" });
    expect((await supervise()).status).toBe("done");
    expect([log.calls.length, counts.grade, (await loadExam(dir, examId))?.phase]).toEqual([3, 3, "done"]);
  }, 60_000);

  it("채점 직전에 문항 기록을 읽지 못하면 응시하지 않은 것으로 채점하지 않고 멈췄다가, 읽을 수 있게 되면 이어 채점한다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    let unseal: (() => Promise<void>) | null = null;
    // 마지막 문항을 고정한 뒤 앞 문항의 기록을 읽을 수 없게 한다
    const crashAt = async (at: CrashPoint, key: PracticeItemKey | null) => {
      if (at === "frozen" && key === "settle") unseal = await seal(join(examDir(dir, examId), "items", "ledger.json"));
    };
    expect(await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), crashAt, grader: fakeGrader(counts) }))).toEqual({ status: "storage_error" });
    expect([counts.grade, (await loadExam(dir, examId))?.phase]).toEqual([0, "running"]);
    await unseal!();
    expect((await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), grader: fakeGrader(counts) }))).status).toBe("done");
    expect([log.calls.length, counts.grade]).toEqual([3, 3]);
  }, 60_000);

  it("채점할 때 고정한 답을 지금 읽지 못하면 어긋난 답으로 채점하지 않고 멈췄다가, 읽을 수 있게 되면 이어 채점한다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    const supervise = () => superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), grader: fakeGrader(counts), waitMs: 50 }));
    // 답을 고정하고 되읽는 것까지는 되고, 채점하려고 읽는 것부터 막힌다
    disk.fault = (name, path) => { if (name === "readFile" && log.calls.length === 3 && path.startsWith(join(examDir(dir, examId), "frozen", "queue"))) throw held(); };
    expect(await supervise()).toEqual({ status: "storage_error" });
    expect((await loadExam(dir, examId))?.phase).toBe("grading");
    disk.fault = null;
    const outcome = await supervise();
    expect(outcome.status === "done" && outcome.result.items.map((item) => [item.evidence.state, item.evidence.reason])).toEqual([["graded", null], ["graded", null], ["graded", null]]);
    expect(log.calls.length).toBe(3);
  }, 60_000);

  it("접수의 취소를 확인할 수 없으면 취소가 없다고 보고 문항을 띄우지 않는다", async () => {
    const groupId = newGroupId(Date.parse("2026-12-01T09:00:00Z"));
    const { examId, fingerprint } = await startedExam({ groupId });
    const { planId } = (await loadExam(dir, examId))!;
    const row = { tool: "codex" as const, initialPlanId: planId, planId, examId, reason: null };
    await createGroup(dir, { groupSchema: 1, groupId, lang: "ko", createdAt: "2026-12-01T09:00:00.000Z", rows: [{ ...row, status: "cancelled", reason: "user_cancelled" }] });
    const log: FakeLog = { calls: [] };
    const run = () => superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), grader: fakeGrader({ prepare: 0, grade: 0 }) }));
    const unseal = await seal(join(practiceDir(dir), "groups", groupId, "group.json"));
    expect(await run()).toEqual({ status: "storage_error" });
    expect([log.calls, await loadItems(dir, examId)]).toEqual([[], []]);
    await unseal();
    expect((await run()).status).toBe("cancelled");
    expect(log.calls).toEqual([]);
  }, 30_000);

  it("파일 작업이 자리마다 한 번씩 막혔다 풀려도 세 문항을 모두 채점하고, 잠금·임시 파일·문항 폴더를 남기지 않는다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const grader = fakeGrader({ prepare: 0, grade: 0 })!;
    const ledgers: unknown[] = [];
    const grade: typeof grader.grade = (options) => (ledgers.push([options.ledger.complete, options.ledger.receipts.length]), grader.grade(options));
    const seen = new Set<string>();
    disk.fault = (name, path) => {
      const place = `${name} ${path}`;
      // 공개 시험 실행기의 임시 폴더와 뒤 두 문항의 시작 파일은 같은 길이라 뺀다(시험 시간)
      if (seen.has(place) || /aq-practice-(run|queue|settle)-/.test(path)) return;
      seen.add(place);
      throw held();
    };
    const outcome = await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log), grader: { ...grader, grade } }));
    disk.fault = null;
    expect(outcome.status === "done" && outcome.result.items.map((item) => item.evidence.state)).toEqual(["graded", "graded", "graded"]);
    expect([log.calls.length, ledgers]).toEqual([3, [[true, 1], [true, 1], [true, 1]]]);
    expect(seen.size).toBeGreaterThan(150);
    expect(readdirSync(practiceDir(dir), { recursive: true }).map(String).filter((name) => /lock|\.tmp$/.test(name))).toEqual([]);
    expect(await readdir(tmp)).toEqual([]);
  }, 60_000);

  it("감독자는 1초 넘게 막힌 저장도 기다려 응시를 잃지 않고, 끝내 풀리지 않으면 저장된 자리까지 두고 멈춘다", async () => {
    const stuckAfterLaunch = async (freeAfterMs: number, waitMs?: number) => {
      const { examId, fingerprint } = await startedExam();
      const log: FakeLog = { calls: [] };
      const codex = fakeCodex(examId, log, { publicRequest: false });
      const run: Runner = (spec) => {
        // 응시 프로그램을 띄운 직후부터 첫 문항의 기록이 막힌다
        const until = performance.now() + freeAfterMs;
        if (log.calls.length === 0) disk.fault = (name, path) => { if (name === "rename" && path.endsWith("ledger.json") && performance.now() < until) throw held(); };
        return codex(spec);
      };
      const supervise = () => superviseExam(deps(examId, fingerprint, { run, grader: fakeGrader({ prepare: 0, grade: 0 }), waitMs }));
      return { examId, log, supervise };
    };
    const slow = await stuckAfterLaunch(1500);
    expect((await slow.supervise()).status).toBe("done");
    expect((await loadItems(dir, slow.examId)).map((item) => item.phase)).toEqual(["graded", "graded", "graded"]);

    const never = await stuckAfterLaunch(Number.POSITIVE_INFINITY, 50);
    expect(await never.supervise()).toEqual({ status: "storage_error" });
    disk.fault = null;
    expect((await loadItems(dir, never.examId)).map((item) => [item.key, item.phase, item.launchedAt !== null])).toEqual([["ledger", "registered", true]]);
    expect((await never.supervise()).status).toBe("done");
    // 보낸 문항은 다시 보내지 않는다
    expect(never.log.calls.map((call) => call.key)).toEqual(["ledger"]);
  }, 60_000);

  it("문항 폴더를 만들다 어디서 끊겨도 다시 부르면 그 폴더를 지운다", async () => {
    let cut = 0;
    for (let reached = true; reached; cut++) {
      const { examId, fingerprint } = await startedExam();
      let left = cut;
      reached = false;
      disk.fault = (name, path) => {
        if ((name !== "mkdir" && name !== "writeFile") || !path.includes("aq-practice-ledger-") || left-- > 0) return;
        reached = true;
        throw new Error("crash");
      };
      const stop = { crashAt: () => { throw new Error("crash"); } };
      await expect(superviseExam(deps(examId, fingerprint, stop))).rejects.toThrow("crash");
      disk.fault = null;
      await requestCancel(dir, examId, "2026-12-01T09:01:00.000Z");
      expect((await superviseExam(deps(examId, fingerprint))).status).toBe("cancelled");
      expect([cut, await readdir(tmp)]).toEqual([cut, []]);
    }
    expect(cut).toBeGreaterThan(20);
  }, 60_000);

  it("만들다 끊긴 폴더를 취소할 때 지우지 못했으면 자리를 기록에 남겨, 보관 기한의 정리가 찾아 지운다", async () => {
    const { examId, fingerprint } = await startedExam();
    await expect(superviseExam(deps(examId, fingerprint, { crashAt: () => { throw new Error("crash"); } }))).rejects.toThrow("crash");
    await requestCancel(dir, examId, "2026-12-01T09:01:00.000Z");
    disk.fault = (name, path) => { if (name === "rm" && path.includes("aq-practice-ledger-")) throw Object.assign(new Error("resource busy or locked"), { code: "ENOTEMPTY" }); };
    expect((await superviseExam(deps(examId, fingerprint, { now: () => Date.parse("2026-12-01T09:02:00Z") }))).status).toBe("cancelled");
    disk.fault = null;
    expect((await readdir(tmp)).length).toBe(1);
    expect((await prunePractice(dir, Date.parse("2027-01-02T09:00:00Z"), { tmpRoot: tmp })).failed).toEqual([]);
    expect(await readdir(tmp)).toEqual([]);
  }, 30_000);

  it("Claude 시험은 세션 번호를 미리 등록하지만, 띄우기 전에 어디서 끊겨도 다시 부르면 그 문항을 한 번 띄우고 나머지도 잇는다", async () => {
    let cut = 0;
    for (let reached = true; reached; cut++) {
      const { examId, fingerprint } = await startedExam(CLAUDE);
      const log: FakeLog = { calls: [] };
      const run = fakeClaude(examId, log, CLAUDE_USAGE, { publicRequest: false });
      const grader = fakeGrader({ prepare: 0, grade: 0 });
      let left = cut;
      let launching = false;
      reached = false;
      // 기록 하나가 제자리에 놓이기 직전마다 끊는다. 기동 시각을 적으려던 때까지가 띄우기 전이다
      disk.fault = (name, path) => {
        if (name !== "rename" || log.calls.length > 0 || launching || left-- > 0) return;
        reached = true;
        throw new Error(`crash ${path}`);
      };
      const crashAt = (at: CrashPoint) => { if (at === "launching") launching = true; };
      const first = await superviseExam(deps(examId, fingerprint, { run, grader, crashAt })).catch((error: Error) => error.message.slice(0, 5));
      disk.fault = null;
      if (reached) expect([cut, first, log.calls.length]).toEqual([cut, "crash", 0]);
      const outcome = reached ? await superviseExam(deps(examId, fingerprint, { run, grader })) : first;
      expect([cut, typeof outcome === "string" ? outcome : outcome.status]).toEqual([cut, "done"]);
      expect([cut, log.calls.map((call) => call.key)]).toEqual([cut, ["ledger", "queue", "settle"]]);
      expect((await loadItems(dir, examId)).map((item) => [cut, item.key, item.phase, item.reason])).toEqual(["ledger", "queue", "settle"].map((key) => [cut, key, "graded", null]));
      expect(await readdir(tmp)).toEqual([]);
    }
    // 회차 상태 → 문항 등록 → 출처 등록 → 기동 시각이 차례로 놓인다
    expect(cut).toBeGreaterThan(4);
  }, 60_000);

  it("띄운 뒤 끊겼거나 기록을 잃은 Claude 문항은 미리 등록한 세션 번호가 있어도 다시 보내지 않는다", async () => {
    for (const [point, lost, reason] of [["launching", false, "interrupted"], ["launching", true, "record_missing"], ["frozen", true, "record_missing"]] as const) {
      const { examId, fingerprint } = await startedExam(CLAUDE);
      const log: FakeLog = { calls: [] };
      const run = fakeClaude(examId, log, CLAUDE_USAGE, { publicRequest: false });
      const crashAt = (at: CrashPoint) => { if (at === point) throw new Error("crash"); };
      await expect(superviseExam(deps(examId, fingerprint, { run, crashAt, grader: fakeGrader({ prepare: 0, grade: 0 }) }))).rejects.toThrow("crash");
      const sent = log.calls.length;
      if (lost) {
        // 문항 기록과 고정 묶음, 영수증 장부를 함께 잃어 남은 흔적은 출처뿐이다
        const { readdir, rm } = await import("node:fs/promises");
        const names = (await readdir(examDir(dir, examId))).filter((name) => name === "frozen" || name.startsWith("receipts-"));
        for (const name of [join("items", "ledger.json"), ...names]) await rm(join(examDir(dir, examId), name), { recursive: true });
        const file = join(practiceDir(dir), "origins", `${examId}.json`);
        const origin = JSON.parse(await readFile(file, "utf8")) as { entries: { endedAt: string | null }[] };
        await writeFile(file, JSON.stringify({ ...origin, entries: origin.entries.map((entry) => ({ ...entry, endedAt: null })) }));
      }
      expect((await superviseExam(deps(examId, fingerprint, { run, grader: fakeGrader({ prepare: 0, grade: 0 }) }))).status).toBe("done");
      expect([point, log.calls.length]).toEqual([point, sent]);
      expect((await loadItems(dir, examId)).map((item) => [item.phase, item.reason])).toEqual([["unknown", reason], ["unmeasured", "writer_remains"], ["unmeasured", "writer_remains"]]);
    }
  }, 30_000);

  it("띄운 뒤 끊긴 문항의 작성자가 끝났는지 모르면(프로세스 번호 없음) 폴더를 두고 다음 문항을 멈춘다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    const crashAt = (at: CrashPoint, key: PracticeItemKey | null) => {
      if (at === "delivered" && key === "ledger") throw new Error("crash");
    };
    await expect(superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false, noPid: true }), crashAt, grader: fakeGrader(counts) }))).rejects.toThrow("crash");
    const outcome = await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false, noPid: true }), grader: fakeGrader(counts) }));
    expect(outcome.status).toBe("done");
    expect(log.calls.map((call) => call.key)).toEqual(["ledger"]);
    expect(existsSync(log.calls[0]!.dir)).toBe(true);
    expect((await loadItems(dir, examId)).map((item) => [item.phase, item.reason])).toEqual([
      ["unknown", "interrupted"],
      ["unmeasured", "writer_remains"],
      ["unmeasured", "writer_remains"],
    ]);
  }, 30_000);

  it("저장된 성적이 있으면 그것을 기준으로 마무리만 하고, 회차 완료를 못 적으면 완료라고 하지 않으며 고정 묶음을 지우지 않는다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    let seeds = 0;
    let held: Awaited<ReturnType<typeof takePracticeLock>> = null;
    const crashAt = async (at: CrashPoint) => {
      // 성적을 쓴 뒤 회차 완료 갱신이 막히게 2교시 잠금을 쥔다
      if (at === "before_finish") held = await takePracticeLock(dir);
    };
    const first = await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), crashAt, waitMs: 50, makeSeed: () => `seed-${++seeds}` }));
    expect(first.status).toBe("storage_error");
    expect((await loadExam(dir, examId))?.phase).toBe("grading");
    expect(existsSync(join(examDir(dir, examId), "frozen"))).toBe(true);
    const stored = JSON.parse(await readFile(join(examDir(dir, examId), "result.json"), "utf8"));
    await held!.release();
    const second = await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), makeSeed: () => `seed-${++seeds}` }));
    expect(second.status).toBe("done");
    if (second.status !== "done") return;
    expect(second.result).toEqual(stored);
    expect(log.calls.length).toBe(3);
    expect(seeds).toBe(1);
    expect((await loadExam(dir, examId))?.phase).toBe("done");
    expect(existsSync(join(examDir(dir, examId), "frozen"))).toBe(false);
  }, 120_000);

  it("띄우기 직전에 취소가 들어오면 그 문항부터 띄우지 않고, 채점에 들어간 뒤의 취소는 받지 않는다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    const cancelAtRegister = async (at: CrashPoint, key: PracticeItemKey | null) => {
      if (at === "registered" && key === "ledger") expect(await requestCancel(dir, examId, "2026-12-01T09:01:00.000Z")).toBe("requested");
    };
    const outcome = await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), crashAt: cancelAtRegister, grader: fakeGrader(counts) }));
    expect(outcome.status).toBe("cancelled");
    expect(log.calls.length).toBe(0);
    expect((await loadItems(dir, examId)).map((item) => item.phase)).toEqual(["cancelled", "cancelled", "cancelled"]);

    const other = await startedExam();
    const late: string[] = [];
    const cancelWhileGrading = async (at: CrashPoint) => {
      if (at === "before_result") late.push(await requestCancel(dir, other.examId, "2026-12-01T09:02:00.000Z"));
    };
    const graded = await superviseExam(deps(other.examId, other.fingerprint, { run: fakeCodex(other.examId, { calls: [] }, { publicRequest: false }), crashAt: cancelWhileGrading, grader: fakeGrader(counts) }));
    expect(late).toEqual(["finished"]);
    expect(graded.status).toBe("done");
    expect(await loadExam(dir, other.examId)).toMatchObject({ phase: "done", cancelRequestedAt: null });
  }, 60_000);

  it("인도 전에는 공개 창구를 열지 않는다(스레드 없이 끝난 문항의 공개 요청은 닫힘으로 답하고 실행·영수증이 없다)", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false, noThreadOn: "ledger" }), grader: fakeGrader(counts) }));
    // 인도 전에는 창구가 열리지 않아 요청을 쓰지 않는다
    expect(log.early).toBe("not_in_exam");
    const ledger = await readLedger(join(examDir(dir, examId), "receipts-ledger.jsonl"), { examId, item: "ledger" });
    expect(ledger.receipts).toEqual([]);
    expect((await loadItems(dir, examId)).find((item) => item.key === "ledger")).toMatchObject({ phase: "unmeasured", reason: "not_delivered" });
  }, 30_000);

  it("작성자가 남았을 수 있으면(출력 통로 미완·외부 자식 미확인) 고정하지 않고 다음 문항을 멈추며, 턴 실패는 제출 실패가 아니라 미측정이다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false, result: { ledger: { outputIncomplete: true, externalChildren: "unverified" } } }), grader: fakeGrader(counts) }));
    expect(log.calls.map((call) => call.key)).toEqual(["ledger"]);
    expect((await loadItems(dir, examId)).map((item) => [item.phase, item.reason])).toEqual([
      ["unmeasured", "writer_running"],
      ["unmeasured", "writer_remains"],
      ["unmeasured", "writer_remains"],
    ]);

    const other = await startedExam();
    const log2: FakeLog = { calls: [] };
    await superviseExam(deps(other.examId, other.fingerprint, { run: fakeCodex(other.examId, log2, { publicRequest: false, failOn: "ledger" }), grader: fakeGrader(counts) }));
    expect(log2.calls.map((call) => call.key)).toEqual(["ledger", "queue", "settle"]);
    expect((await loadItems(dir, other.examId)).map((item) => [item.key, item.phase, item.reason])).toEqual([
      ["ledger", "unmeasured", "turn_failed"],
      ["queue", "graded", null],
      ["settle", "graded", null],
    ]);
  }, 60_000);

  it("끝난 감독자의 잠금이 남아 있을 때 둘이 동시에 와도 하나만 잠금을 잡고 문항은 세 번만 인도한다", async () => {
    const { examId, fingerprint } = await startedExam();
    await writeFile(join(examDir(dir, examId), "supervisor.lock"), JSON.stringify({ pid: DEAD_PID, token: "old", at: "2026-12-01T08:00:00.000Z" }));
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    const both = await Promise.all([0, 1].map(() => superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), grader: fakeGrader(counts) }))));
    expect(both.map((outcome) => outcome.status).sort()).toEqual(["busy", "done"]);
    expect(log.calls.length).toBe(3);
  }, 60_000);

  it("옛 형식(띄운 표시 없이 인도 시각·스레드만 있는) 기록도 띄운 것으로 보고 다시 보내지 않는다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    const crashAt = (at: CrashPoint, key: PracticeItemKey | null) => {
      if (at === "delivered" && key === "queue") throw new Error("crash");
    };
    await expect(superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), crashAt, grader: fakeGrader(counts) }))).rejects.toThrow("crash");
    const path = join(examDir(dir, examId), "items", "queue.json");
    const old = JSON.parse(await readFile(path, "utf8"));
    delete old.launchedAt;
    delete old.writerPid;
    await writeFile(path, JSON.stringify(old));
    await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), grader: fakeGrader(counts) }));
    expect(log.calls.map((call) => call.key)).toEqual(["ledger", "queue"]);
    expect((await loadItems(dir, examId)).map((item) => [item.key, item.phase, item.reason])).toEqual([
      ["ledger", "graded", null],
      ["queue", "unknown", "interrupted"],
      ["settle", "unmeasured", "writer_remains"],
    ]);
  }, 30_000);

  it("회차 완료를 적은 뒤 정리 전에 끊겨도 다시 부르면 정리를 잇는다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    const crashAt = (at: CrashPoint) => {
      if (at === "before_cleanup") throw new Error("crash");
    };
    await expect(superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), crashAt, grader: fakeGrader(counts) }))).rejects.toThrow("crash");
    expect((await loadExam(dir, examId))?.phase).toBe("done");
    expect(existsSync(join(examDir(dir, examId), "frozen"))).toBe(true);
    expect(await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false }), grader: fakeGrader(counts) }))).toEqual({ status: "finished" });
    expect(existsSync(join(examDir(dir, examId), "frozen"))).toBe(false);
    for (const call of log.calls) expect(existsSync(call.dir)).toBe(false);
    expect(log.calls.length).toBe(3);
  }, 30_000);

  it("실행 중 감독자 잠금을 잃으면 그 뒤로 문항·고정 묶음을 쓰지 않고 lost로 끝낸다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const inner = fakeCodex(examId, log, { publicRequest: false });
    const takeover: Runner = async (spec) => {
      const outcome = await inner(spec);
      await writeFile(join(examDir(dir, examId), "supervisor.lock"), JSON.stringify({ pid: process.pid, token: "someone-else", at: "2026-12-01T09:00:00.000Z" }));
      return outcome;
    };
    const outcome = await superviseExam(deps(examId, fingerprint, { run: takeover, grader: fakeGrader({ prepare: 0, grade: 0 }) }));
    expect(outcome).toEqual({ status: "lost" });
    expect(log.calls.length).toBe(1);
    expect(existsSync(join(examDir(dir, examId), "frozen", "ledger"))).toBe(false);
    expect((await loadItems(dir, examId))[0]!.phase).not.toBe("frozen");
    expect(JSON.parse(await readFile(join(examDir(dir, examId), "supervisor.lock"), "utf8")).token).toBe("someone-else");
  }, 30_000);

  it("문항이 도는 동안 감독자 잠금을 잃어도 인도 기록의 실패가 처리되지 않은 오류로 새지 않고 lost로 끝낸다", async () => {
    const { examId, fingerprint } = await startedExam();
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", listener);
    try {
      // 스레드를 알리기 전에 다른 감독자가 잠금을 가져가고, 응시 CLI는 그 뒤로도 한동안 돈다(인도 기록이 실행 중에 실패한다)
      const lostDuringRun: Runner = async (spec) => {
        await writeFile(join(examDir(dir, examId), "supervisor.lock"), JSON.stringify({ pid: process.pid, token: "someone-else", at: "2026-12-01T09:00:00.000Z" }));
        spec.onStdout?.(`${JSON.stringify({ type: "thread.started", thread_id: "019b0000-0000-7000-8000-000000000001" })}\n`);
        await new Promise((resolve) => setTimeout(resolve, 300));
        return managed();
      };
      const outcome = await superviseExam(deps(examId, fingerprint, { run: lostDuringRun, grader: fakeGrader({ prepare: 0, grade: 0 }) }));
      expect(outcome).toEqual({ status: "lost" });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  }, 30_000);

  it("띄우기로 정한 뒤 들어온 취소는 기동 뒤에 적혀, 취소가 적힌 뒤에 기동된 문항은 없다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const seenAtSpawn: unknown[] = [];
    const inner = fakeCodex(examId, log, { waitForCancel: true });
    const watching: Runner = async (spec) => {
      seenAtSpawn.push((await loadExam(dir, examId))?.cancelRequestedAt ?? null);
      return inner(spec);
    };
    let cancel: Promise<string> | null = null;
    const crashAt = (at: CrashPoint, key: PracticeItemKey | null) => {
      if (at === "launching" && key === "ledger") cancel = requestCancel(dir, examId, "2026-12-01T09:01:00.000Z");
    };
    const outcome = await superviseExam(deps(examId, fingerprint, { run: watching, crashAt, grader: fakeGrader({ prepare: 0, grade: 0 }) }));
    expect(await cancel).toBe("requested");
    expect(seenAtSpawn).toEqual([null]);
    expect(outcome.status).toBe("cancelled");
    expect(log.calls.map((call) => call.key)).toEqual(["ledger"]);
  }, 30_000);

  it("작성자가 남았을 수 있는 문항이 있으면 숨은 난수를 만들지 않고 앞서 고정한 문항도 숨은 채점을 미루며, 그 폴더는 남긴다. 완료 뒤 0이 아닌 종료 코드는 미측정이다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    let seeds = 0;
    const counts = { prepare: 0, grade: 0 };
    await superviseExam(deps(examId, fingerprint, { run: fakeCodex(examId, log, { publicRequest: false, result: { queue: { outputIncomplete: true, externalChildren: "unverified" } } }), makeSeed: () => `seed-${++seeds}`, grader: fakeGrader(counts) }));
    expect(seeds).toBe(0);
    expect(counts.prepare).toBe(0);
    expect(existsSync(log.calls[1]!.dir)).toBe(true);
    const result = JSON.parse(await readFile(join(examDir(dir, examId), "result.json"), "utf8"));
    expect(result.items.map((item: { key: string; evidence: { reason: string } }) => [item.key, item.evidence.reason])).toEqual([
      ["ledger", "writer_remains"],
      ["queue", "writer_running"],
      ["settle", "writer_remains"],
    ]);

    const other = await startedExam();
    const log2: FakeLog = { calls: [] };
    await superviseExam(deps(other.examId, other.fingerprint, { run: fakeCodex(other.examId, log2, { publicRequest: false, result: { ledger: { exit: { code: 9, signal: null, atMs: 0 } } } }), grader: fakeGrader(counts) }));
    expect((await loadItems(dir, other.examId))[0]).toMatchObject({ key: "ledger", phase: "unmeasured", reason: "abnormal_exit_code" });
  }, 60_000);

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

  it("진행 알림은 2교시 잠금이 빈 때 풀이 시작·문항 등록·문항 끝·채점 시작에 부르고, 알림이 실패해도 시험은 끝난다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    const counts = { prepare: 0, grade: 0 };
    const seen: string[] = [];
    const outcome = await superviseExam(deps(examId, fingerprint, {
      run: fakeCodex(examId, log, { publicRequest: false }),
      grader: fakeGrader(counts),
      onProgress: async () => {
        // 잠금을 쥔 채 부르면 성적표를 그리는 쪽이 잠금을 잡지 못한다(기다리지 않고 바로 본다)
        const lock = await takePracticeLock(dir, { waitMs: 0 });
        await lock?.release();
        seen.push(`${lock === null ? "locked" : "free"} ${(await loadExam(dir, examId))?.phase}/${(await loadItems(dir, examId)).length}`);
        throw new Error("report failed");
      },
    }));
    expect(outcome.status).toBe("done");
    expect(seen).toEqual(["free running/0", "free running/1", "free running/1", "free running/2", "free running/2", "free running/3", "free running/3", "free grading/3"]);
    expect((await loadExam(dir, examId))?.phase).toBe("done");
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

  it("문항을 등록하고 진행을 알리는 사이에 조건이 바뀌면 그 문항을 띄우지 않고 작업 폴더를 지운다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    let progress = 0;
    // 둘째 알림은 첫 문항을 등록한 직후다(그 성적표를 그리는 동안 사용자가 설정을 바꾼 경우)
    const outcome = await superviseExam(deps(examId, fingerprint, {
      run: fakeCodex(examId, log, { publicRequest: false }),
      grader: fakeGrader({ prepare: 0, grade: 0 }),
      onProgress: async () => {
        progress++;
      },
      currentFingerprint: async () => (progress >= 2 ? "0".repeat(64) : fingerprint),
    }));
    expect(log.calls).toEqual([]);
    const items = await loadItems(dir, examId);
    expect(items.map((item) => [item.key, item.phase, item.reason])).toEqual([
      ["ledger", "unmeasured", "conditions_changed"],
      ["queue", "unmeasured", "conditions_changed"],
      ["settle", "unmeasured", "conditions_changed"],
    ]);
    expect(items[0]!.launchedAt).toBeNull();
    expect(existsSync(items[0]!.workspace!)).toBe(false);
    expect(outcome.status).toBe("done");
  }, 30_000);

  it("문항을 등록한 뒤 띄우기 전에 취소되면 그 문항을 띄우지 않고 작업 폴더를 지운다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    let progress = 0;
    const outcome = await superviseExam(deps(examId, fingerprint, {
      run: fakeCodex(examId, log, { publicRequest: false }),
      grader: fakeGrader({ prepare: 0, grade: 0 }),
      onProgress: async () => {
        // 둘째 알림은 첫 문항을 등록한 직후, 기동 관문 앞이다
        if (++progress === 2) await requestCancel(dir, examId, "2026-12-01T09:05:00.000Z");
      },
    }));
    expect(outcome.status).toBe("cancelled");
    expect(log.calls).toEqual([]);
    const items = await loadItems(dir, examId);
    expect(items[0]).toMatchObject({ key: "ledger", phase: "cancelled", launchedAt: null });
    expect(existsSync(items[0]!.workspace!)).toBe(false);
  }, 30_000);

  it("문항을 등록한 뒤 기동 관문의 잠금을 잡지 못하면 그 문항을 미측정으로 닫고 작업 폴더를 지운다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    let progress = 0;
    let held: Awaited<ReturnType<typeof takePracticeLock>> = null;
    const outcome = await superviseExam(deps(examId, fingerprint, {
      run: fakeCodex(examId, log, { publicRequest: false }),
      grader: fakeGrader({ prepare: 0, grade: 0 }),
      onProgress: async () => {
        // 첫 문항 등록 직후부터 그 문항이 끝날 때까지 다른 쪽이 2교시 잠금을 쥔다
        progress++;
        if (progress === 2) held = await takePracticeLock(dir);
        if (progress === 3) await held?.release();
      },
      waitMs: 50,
    }));
    expect(outcome.status).toBe("done");
    expect(log.calls.map((call) => call.key)).toEqual(["queue", "settle"]);
    const items = await loadItems(dir, examId);
    expect(items[0]).toMatchObject({ key: "ledger", phase: "unmeasured", reason: "storage_busy", launchedAt: null });
    expect(existsSync(items[0]!.workspace!)).toBe(false);
  }, 30_000);

  it("다른 명령이 2교시 잠금을 쥔 채 막힌 파일을 몇 초 기다려도, 감독자는 잠금을 기다려 그 문항을 띄운다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    let progress = 0;
    const outcome = await superviseExam(deps(examId, fingerprint, {
      run: fakeCodex(examId, log, { publicRequest: false }),
      grader: fakeGrader({ prepare: 0, grade: 0 }),
      onProgress: async () => {
        if (++progress !== 2) return;
        const held = await takePracticeLock(dir);
        setTimeout(() => void held?.release(), 3300);
      },
    }));
    expect(outcome.status).toBe("done");
    expect(log.calls.map((call) => call.key)).toEqual(["ledger", "queue", "settle"]);
  }, 30_000);

  it("조건을 다시 본 뒤 기동 관문을 기다리는 동안 조건이 바뀌면, 기다려 잡은 관문을 놓고 조건부터 다시 봐 그 문항을 띄우지 않는다", async () => {
    const { examId, fingerprint } = await startedExam();
    const log: FakeLog = { calls: [] };
    let progress = 0;
    let current = fingerprint;
    let held: boolean | null = null;
    const outcome = await superviseExam(deps(examId, fingerprint, {
      run: fakeCodex(examId, log, { publicRequest: false }),
      grader: fakeGrader({ prepare: 0, grade: 0 }),
      onProgress: async () => {
        progress++;
      },
      // 첫 문항을 등록하고 알린 뒤 조건을 다시 볼 때, 같다고 답한 직후 다른 쪽이 2교시 잠금을 잡고 그 잠금을 쥔 동안 설정을 바꾼 뒤 놓는다
      currentFingerprint: async () => {
        const seen = current;
        if (progress >= 2 && held === null) {
          const lock = await takePracticeLock(dir, { waitMs: 0 });
          held = lock !== null;
          setTimeout(() => {
            current = "0".repeat(64);
            void lock?.release();
          }, 140);
        }
        return seen;
      },
    }));
    expect(held).toBe(true);
    expect(log.calls).toEqual([]);
    const items = await loadItems(dir, examId);
    expect(items.map((item) => [item.key, item.phase, item.reason])).toEqual([
      ["ledger", "unmeasured", "conditions_changed"],
      ["queue", "unmeasured", "conditions_changed"],
      ["settle", "unmeasured", "conditions_changed"],
    ]);
    expect(items[0]!.launchedAt).toBeNull();
    expect(existsSync(items[0]!.workspace!)).toBe(false);
    expect(outcome.status).toBe("done");
  }, 30_000);
});
