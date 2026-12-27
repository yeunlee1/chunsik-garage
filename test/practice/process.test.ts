// 문항별 실행 한도와 자식 종료 처리(생성 실패·직접 자식 exit와 출력 close 구분·출력 한도·시간 초과·취소 경합·무관한 프로세스 보존)를 시험한다
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { BUDGETS, runManaged } from "../../src/practice/process.ts";

const sample = join(import.meta.dirname, "..", "helpers", "practice-process.mjs");
const node = process.execPath;
const env = { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" };

const controls: ChildProcess[] = [];
/** 시험이 끝내야 하는 프로세스의 번호. 중간에 실패해도 남기지 않는다 */
const leftovers = new Set<number>();
afterAll(() => {
  for (const child of controls) if (child.exitCode === null) child.kill();
  for (const pid of leftovers) if (isAlive(pid)) process.kill(pid);
});

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** 한도를 보지 않는 자리에 주는 넉넉한 시간. 바쁜 PC에서는 자식이 뜨는 데만 몇 초가 걸린다. 손자가 스스로 끝나는 2분보다 짧다 */
const ENOUGH_MS = 60_000;

/** 실행기의 한도를 시험이 넘긴다. 바쁜 PC에서도 한도 앞뒤를 정확히 본다. 자식의 실제 종료와 출력은 그대로 온다 */
async function withClock(act: (advance: (ms: number) => Promise<void>) => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async (ms) => {
      vi.advanceTimersByTime(ms);
      await new Promise((resolve) => setImmediate(resolve));
    });
  } finally {
    vi.useRealTimers();
  }
}

/** 확정했는지 볼 수 있게 감싼다 */
const watched = (pending: ReturnType<typeof runManaged>) => {
  const seen = { settled: false, pending };
  void pending.then(() => (seen.settled = true));
  return seen;
};

/**
 * 출력 통로를 쥔 손자를 남기는 자식을 띄울 거리. 손자는 시험이 end를 부를 때까지 산다.
 * 손자가 정해 둔 시간 뒤 스스로 끝나면, 바쁜 PC에서는 부모가 직접 자식의 종료를 알기 전에 통로가 닫혀 차례가 뒤집힌다
 */
function holding(mode: "grandchild-holds-pipe" | "grandchild-then-sleep" = "grandchild-holds-pipe") {
  let text = "";
  let pid = 0;
  let spawned: ChildProcess | null = null;
  let onKnown: () => void = () => undefined;
  let onExited: () => void = () => undefined;
  const known = new Promise<void>((resolve) => (onKnown = resolve));
  const exit = new Promise<void>((resolve) => (onExited = resolve));
  return {
    spec: {
      command: node,
      args: [sample, mode],
      env,
      timeoutMs: ENOUGH_MS,
      onSpawn: (child: ChildProcess): void => {
        spawned = child;
        child.once("exit", onExited);
      },
      onStdout: (chunk: string): void => {
        if (pid !== 0) return;
        text += chunk;
        pid = Number(/grandchild (\d+)\n/.exec(text)?.[1] ?? 0);
        if (pid === 0) return;
        leftovers.add(pid);
        onKnown();
      },
    },
    /** 부모 쪽 통로 셋이 모두 닫혔는지 */
    released: (): boolean => [spawned?.stdin, spawned?.stdout, spawned?.stderr].every((one) => one?.destroyed === true),
    /** 손자가 떠서 번호를 안 때 */
    known,
    /** 부모가 직접 자식의 종료까지 안 때 */
    exited: Promise.all([known, exit]),
    /** 손자를 끝내 통로를 닫는다. 그때까지 살아 있었으면 true이고, 이미 끝났으면 던진다 */
    end: async (): Promise<boolean> => {
      await known;
      leftovers.delete(pid);
      return process.kill(pid);
    },
  };
}

describe("예산", () => {
  it("준비 60초·정리 15초·풀이 3·5·8분·숨은 시험 문항 합계 30초·출력 1 MiB, 도구 하나의 풀이 16분과 합계 21분 15초", () => {
    expect(BUDGETS.prepareMs).toBe(60_000);
    expect(BUDGETS.cleanupMs).toBe(15_000);
    expect(BUDGETS.solveMs).toEqual({ ledger: 180_000, queue: 300_000, settle: 480_000 });
    expect(BUDGETS.hiddenPerItemMs).toBe(30_000);
    expect(BUDGETS.outputBytes).toBe(1024 * 1024);
    expect(BUDGETS.toolSolveMs).toBe(16 * 60_000);
    expect(BUDGETS.toolTotalMs).toBe(21 * 60_000 + 15_000);
  });
});

describe("실행과 종료", { timeout: ENOUGH_MS }, () => {
  it("정상 종료는 exit와 close를 모두 받고 출력·종료 코드를 남긴다", async () => {
    const result = await runManaged({ command: node, args: [sample, "exit-fast"], env, timeoutMs: ENOUGH_MS, closeGraceMs: 2000 });
    expect(result).toMatchObject({ outcome: "exited", spawnError: null, closed: true, outputIncomplete: false, killed: false, truncated: false });
    expect(result.exit).toMatchObject({ code: 0, signal: null });
    expect(result.stdout).toBe("hello\n");
    expect(result.stderr).toBe("warn\n");
    const coded = await runManaged({ command: node, args: [sample, "exit-code"], env, timeoutMs: ENOUGH_MS });
    expect(coded.exit?.code).toBe(7);
  });

  it("표준 입력을 넘기고 셸 없이 인수 배열 그대로 실행한다", async () => {
    const result = await runManaged({ command: node, args: [sample, "echo-stdin"], env, stdin: "a & b | c", timeoutMs: ENOUGH_MS });
    expect(result.stdout).toBe("A & B | C");
  });

  it("넘긴 환경 값만 쓴다(NODE_OPTIONS·응시 인증값은 넘기지 않으면 없다)", async () => {
    process.env.AQ_SECRET_TOKEN = "SECRET";
    try {
      const result = await runManaged({ command: node, args: [sample, "env"], env: { ...env, AQ_KEEP: "yes" }, timeoutMs: ENOUGH_MS });
      expect(JSON.parse(result.stdout)).toEqual({ opts: null, token: null, keep: "yes" });
    } finally {
      delete process.env.AQ_SECRET_TOKEN;
    }
  });

  it("생성 실패는 exit 없이 spawn_failed로 남는다", async () => {
    const result = await runManaged({ command: join(import.meta.dirname, "no-such-program.exe"), args: [], env, timeoutMs: 2000 });
    expect(result.outcome).toBe("spawn_failed");
    expect(result.spawnError).toBe("ENOENT");
    expect(result.exit).toBeNull();
    expect(result.killed).toBe(false);
  });

  it("직접 자식이 끝난 뒤 손자가 출력 통로를 쥐고 있으면 exit는 먼저 오고, 정리 한도에 통로를 닫아 출력 불완전·외부 자식 미확인을 남긴다", async () => {
    const held = holding();
    const result = await runManaged({ ...held.spec, closeGraceMs: 300 });
    // 손자가 끝나서 닫힌 것이 아니라 정리 한도에 부모가 닫은 것이다
    expect([held.released(), await held.end()]).toEqual([true, true]);
    expect(result.outcome).toBe("exited");
    expect(result.exit?.code).toBe(0);
    expect(result.outputIncomplete).toBe(true);
    expect(result.externalChildren).toBe("unverified");
    expect(result.killed).toBe(false);
    expect(result.closeAtMs! - result.exit!.atMs).toBeGreaterThanOrEqual(250);
  });

  it("정리 한도가 넉넉하면 손자가 끝난 뒤 close가 늦게 와도 출력은 완전하다", async () => {
    const held = holding();
    const pending = runManaged({ ...held.spec, closeGraceMs: 20_000 });
    await held.exited;
    await new Promise((resolve) => setTimeout(resolve, 600));
    await held.end();
    const result = await pending;
    expect(result.outputIncomplete).toBe(false);
    expect(result.closeAtMs! - result.exit!.atMs).toBeGreaterThan(500);
  });

  it("출력·오류 합계가 한도를 넘으면 수집을 끊고 자식을 끝낸다", async () => {
    const result = await runManaged({ command: node, args: [sample, "flood"], env, timeoutMs: ENOUGH_MS, maxOutputBytes: 200_000 });
    expect(result.outcome).toBe("output_limit");
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(200_000);
    expect(result.killed).toBe(true);
    expect(result.exit).not.toBeNull();
  });

  it("시간 초과는 살아 있는 직접 자식만 끝내고 무관한 프로세스는 그대로 둔다", async () => {
    const control = spawn(node, [sample, "sleep", "60000"], { windowsHide: true, stdio: "ignore" });
    controls.push(control);
    const result = await runManaged({ command: node, args: [sample, "sleep", "4000"], env, timeoutMs: 200, closeGraceMs: 2000 });
    expect(result.outcome).toBe("timeout");
    expect(result.killed).toBe(true);
    expect(result.exit).not.toBeNull();
    expect(isAlive(control.pid!)).toBe(true);
  });

  it("취소하면 그 자식만 끝내고, 이미 끝난 자식에는 신호를 다시 보내지 않는다", async () => {
    const abort = new AbortController();
    const pending = runManaged({ command: node, args: [sample, "sleep", "4000"], env, timeoutMs: ENOUGH_MS, signal: abort.signal });
    setTimeout(() => abort.abort(), 100);
    const cancelled = await pending;
    expect(cancelled.outcome).toBe("cancelled");
    expect(cancelled.killed).toBe(true);

    const late = new AbortController();
    const done = await runManaged({ command: node, args: [sample, "exit-fast"], env, timeoutMs: ENOUGH_MS, signal: late.signal });
    late.abort();
    expect(done).toMatchObject({ outcome: "exited", killed: false });

    const already = new AbortController();
    already.abort();
    const never = await runManaged({ command: node, args: [sample, "exit-fast"], env, timeoutMs: ENOUGH_MS, signal: already.signal });
    expect(never).toMatchObject({ outcome: "cancelled", spawnError: null, exit: null, killed: false });
  });

  it("끝내기를 시작한 때부터 정리 한도 하나 안에 확정하고, 확정한 결과는 늦은 이벤트로 바뀌지 않는다", async () => {
    await withClock(async (advance) => {
      const abort = new AbortController();
      const held = holding("grandchild-then-sleep");
      const run = watched(runManaged({ ...held.spec, closeGraceMs: 400, signal: abort.signal }));
      await held.known;
      abort.abort();
      await advance(200);
      // 직접 자식이 끝나도 한도를 새로 걸지 않는다
      await held.exited;
      await advance(199);
      expect(run.settled).toBe(false);
      await advance(1);
      expect(run.settled).toBe(true);
      const result = await run.pending;
      expect(result).toMatchObject({ outcome: "cancelled", killed: true, closed: false, outputIncomplete: true, externalChildren: "unverified" });
      const snapshot = JSON.stringify(result);
      expect(await held.end()).toBe(true);
      await advance(5000);
      expect(JSON.stringify(result)).toBe(snapshot);
    });
  });

  it("끝내라는 신호가 먹지 않아도 정리 한도에 미회수로 확정하고, 자식이 나중에 끝나도 결과는 그대로다", async () => {
    await withClock(async (advance) => {
      let ended: Promise<unknown> = Promise.resolve();
      let pid = 0;
      const run = watched(
        runManaged({
          command: node,
          args: [sample, "sleep", "60000"],
          env,
          timeoutMs: 100,
          closeGraceMs: 300,
          onSpawn: (child) => {
            leftovers.add((pid = child.pid!));
            ended = new Promise((resolve) => child.once("exit", resolve));
            // 신호 전달이 실패하는 상황을 흉내 낸다(Windows 분기는 child.kill을 쓴다)
            child.kill = () => true;
          },
        }),
      );
      await advance(100);
      await advance(299);
      expect(run.settled).toBe(false);
      await advance(1);
      expect(run.settled).toBe(true);
      const result = await run.pending;
      expect(result).toMatchObject({ outcome: "timeout", unreaped: true, exit: null, externalChildren: "unverified" });
      const snapshot = JSON.stringify(result);
      leftovers.delete(pid);
      process.kill(pid);
      await ended;
      await advance(5000);
      expect(JSON.stringify(result)).toBe(snapshot);
    });
  });

  it("onSpawn 안의 취소도 받고, 콜백이 던지면 거절하지 않고 자식을 끝낸 뒤 callback_error다", async () => {
    const abort = new AbortController();
    const cancelled = await runManaged({ command: node, args: [sample, "sleep", "4000"], env, timeoutMs: ENOUGH_MS, signal: abort.signal, onSpawn: () => abort.abort() });
    expect(cancelled).toMatchObject({ outcome: "cancelled", killed: true });
    const thrown = await runManaged({ command: node, args: [sample, "sleep", "4000"], env, timeoutMs: ENOUGH_MS, onSpawn: () => { throw new TypeError("boom"); } });
    expect(thrown).toMatchObject({ outcome: "callback_error", callbackError: "TypeError", killed: true });
    expect(thrown.exit).not.toBeNull();
    const fromStdout = await runManaged({ command: node, args: [sample, "exact", "10"], env, timeoutMs: ENOUGH_MS, onStdout: () => { throw new RangeError("bad"); } });
    expect(fromStdout).toMatchObject({ outcome: "callback_error", callbackError: "RangeError" });
  });

  it("출력이 정확히 한도에 닿아도 끝내기를 시작하고, 버린 바이트가 없으면 잘림은 아니다", async () => {
    const result = await runManaged({ command: node, args: [sample, "exact", "5000"], env, timeoutMs: ENOUGH_MS, maxOutputBytes: 5000 });
    expect(result).toMatchObject({ outcome: "output_limit", limitReached: true, truncated: false, killed: true });
    expect(result.stdout.length).toBe(5000);
  });

  it("생성 실패는 실제로 닫힌 시각을 남기고, 동기 생성 오류는 닫힘 없이 spawn_failed다", async () => {
    const missing = await runManaged({ command: join(import.meta.dirname, "no-such-program.exe"), args: [], env, timeoutMs: 2000 });
    expect(missing.outcome).toBe("spawn_failed");
    expect(missing.closed === (missing.closeAtMs !== null)).toBe(true);
    const invalid = await runManaged({ command: node, args: ["bad\u0000arg"], env, timeoutMs: 2000 });
    expect(invalid).toMatchObject({ outcome: "spawn_failed", closed: false, closeAtMs: null, exit: null });
    expect(invalid.spawnError).not.toBeNull();
  });

  it("자식이 표준 입력을 읽지 않고 끝나 입력을 다 넘기지 못하면 그 오류를 남긴다", async () => {
    const result = await runManaged({ command: node, args: [sample, "ignore-stdin"], env, timeoutMs: ENOUGH_MS, stdin: "z".repeat(16 * 1024 * 1024) });
    expect(result.outcome).toBe("exited");
    expect(result.stdout).toBe("ok");
    expect(typeof result.stdinError).toBe("string");
  });

  it("실행기에서 표준 입력을 다 넘기지 못한 함수 사례는 제출 탓이 아니라 실행기 장애다", async () => {
    const { runCases } = await import("../../src/practice/runner.ts");
    const { SUITE } = await import("../../src/practice/suite.ts");
    const fakeRun: typeof runManaged = async (spec) => ({ ...(await runManaged(spec)), stdinError: "EOF" });
    const report = await runCases({ spec: SUITE.ledger, variant: { seed: "0f0f0f", lang: "ko" }, implementation: {}, cases: [{ name: "x", via: "function", input: [], expected: { slips: 0, totals: {} } }], perCaseMs: ENOUGH_MS, run: fakeRun });
    expect(report.results[0]!.status).toBe("error");
  });

  it("미회수로 확정하면 그 자식 핸들이 부모를 붙들지 않고, 신호 전달이 실패하면 보낸 것으로 세지 않는다", async () => {
    const before = process.getActiveResourcesInfo().filter((name) => name === "ProcessWrap").length;
    const result = await runManaged({
      command: node,
      args: [sample, "sleep", "60000"],
      env,
      timeoutMs: 100,
      closeGraceMs: 300,
      onSpawn: (child) => {
        leftovers.add(child.pid!);
        child.kill = () => false;
      },
    });
    expect(result).toMatchObject({ outcome: "timeout", unreaped: true, signals: 0, killed: false });
    expect(process.getActiveResourcesInfo().filter((name) => name === "ProcessWrap").length).toBeLessThanOrEqual(before);
  });

  it("직접 자식이 스스로 끝난 뒤에는 풀이 타이머가 사유를 바꾸지 않고, 취소는 통로 기다림만 끝낸다", async () => {
    await withClock(async (advance) => {
      const late = holding();
      const lateRun = watched(runManaged({ ...late.spec, timeoutMs: 250, closeGraceMs: 5000 }));
      await late.exited;
      await advance(300);
      expect(lateRun.settled).toBe(false);
      await late.end();
      expect(await lateRun.pending).toMatchObject({ outcome: "exited", signals: 0, killed: false, outputIncomplete: false });
      const abort = new AbortController();
      const held = holding();
      const run = watched(runManaged({ ...held.spec, closeGraceMs: 5000, signal: abort.signal }));
      await held.exited;
      await advance(0);
      expect(run.settled).toBe(false);
      abort.abort();
      // 시계를 돌리지 않았으니 한도가 아니라 취소가 끝낸 것이다
      await advance(0);
      expect(run.settled).toBe(true);
      expect(await held.end()).toBe(true);
      const cancelled = await run.pending;
      expect(cancelled).toMatchObject({ outcome: "exited", killed: false, outputIncomplete: true });
      expect(cancelled.exit?.code).toBe(0);
    });
  });

  it("onSpawn에서 단 출력 수신기는 확정 뒤에도 실행기가 지우지 않는다", async () => {
    let mine: ((chunk: Buffer) => void) | null = null;
    let stdout: import("node:stream").Readable | null = null;
    await runManaged({
      command: node,
      args: [sample, "exit-fast"],
      env,
      timeoutMs: ENOUGH_MS,
      onSpawn: (child) => {
        stdout = child.stdout;
        mine = () => undefined;
        child.stdout?.on("data", mine);
      },
    });
    expect(stdout!.listeners("data")).toContain(mine);
  });

  it("취소와 정상 종료가 겹쳐도 결과는 하나이고 예외가 없다", async () => {
    const outcomes = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const abort = new AbortController();
      const pending = runManaged({ command: node, args: [sample, "sleep", "60"], env, timeoutMs: ENOUGH_MS, signal: abort.signal });
      setTimeout(() => abort.abort(), 55);
      const result = await pending;
      outcomes.add(result.outcome);
      expect(["exited", "cancelled"]).toContain(result.outcome);
      if (result.outcome === "exited") expect(result.killed).toBe(false);
      expect(result.exit).not.toBeNull();
    }
    expect(outcomes.size).toBeGreaterThanOrEqual(1);
  });
});
