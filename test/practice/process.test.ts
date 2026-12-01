// 문항별 실행 한도와 자식 종료 처리(생성 실패·직접 자식 exit와 출력 close 구분·출력 한도·시간 초과·취소 경합·무관한 프로세스 보존)를 시험한다
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BUDGETS, runManaged } from "../../src/practice/process.ts";

const sample = join(import.meta.dirname, "..", "helpers", "practice-process.mjs");
const node = process.execPath;
const env = { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" };

const controls: ChildProcess[] = [];
afterAll(() => {
  for (const child of controls) if (child.exitCode === null) child.kill();
});

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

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

describe("실행과 종료", () => {
  it("정상 종료는 exit와 close를 모두 받고 출력·종료 코드를 남긴다", async () => {
    const result = await runManaged({ command: node, args: [sample, "exit-fast"], env, timeoutMs: 5000, closeGraceMs: 2000 });
    expect(result).toMatchObject({ outcome: "exited", spawnError: null, closed: true, outputIncomplete: false, killed: false, truncated: false });
    expect(result.exit).toMatchObject({ code: 0, signal: null });
    expect(result.stdout).toBe("hello\n");
    expect(result.stderr).toBe("warn\n");
    const coded = await runManaged({ command: node, args: [sample, "exit-code"], env, timeoutMs: 5000 });
    expect(coded.exit?.code).toBe(7);
  });

  it("표준 입력을 넘기고 셸 없이 인수 배열 그대로 실행한다", async () => {
    const result = await runManaged({ command: node, args: [sample, "echo-stdin"], env, stdin: "a & b | c", timeoutMs: 5000 });
    expect(result.stdout).toBe("A & B | C");
  });

  it("넘긴 환경 값만 쓴다(NODE_OPTIONS·응시 인증값은 넘기지 않으면 없다)", async () => {
    process.env.AQ_SECRET_TOKEN = "SECRET";
    try {
      const result = await runManaged({ command: node, args: [sample, "env"], env: { ...env, AQ_KEEP: "yes" }, timeoutMs: 5000 });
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
    const result = await runManaged({ command: node, args: [sample, "grandchild-holds-pipe"], env, timeoutMs: 10_000, closeGraceMs: 300 });
    expect(result.outcome).toBe("exited");
    expect(result.exit?.code).toBe(0);
    expect(result.outputIncomplete).toBe(true);
    expect(result.externalChildren).toBe("unverified");
    expect(result.killed).toBe(false);
    expect(result.closeAtMs! - result.exit!.atMs).toBeGreaterThanOrEqual(250);
    expect(result.closeAtMs! - result.exit!.atMs).toBeLessThan(1400);
  });

  it("정리 한도가 넉넉하면 손자가 끝난 뒤 close가 늦게 와도 출력은 완전하다", async () => {
    const result = await runManaged({ command: node, args: [sample, "grandchild-holds-pipe"], env, timeoutMs: 10_000, closeGraceMs: 8000 });
    expect(result.outputIncomplete).toBe(false);
    expect(result.closeAtMs! - result.exit!.atMs).toBeGreaterThan(500);
  });

  it("출력·오류 합계가 한도를 넘으면 수집을 끊고 자식을 끝낸다", async () => {
    const result = await runManaged({ command: node, args: [sample, "flood"], env, timeoutMs: 10_000, maxOutputBytes: 200_000 });
    expect(result.outcome).toBe("output_limit");
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(200_000);
    expect(result.killed).toBe(true);
    expect(result.exit).not.toBeNull();
  });

  it("시간 초과는 살아 있는 직접 자식만 끝내고 무관한 프로세스는 그대로 둔다", async () => {
    const control = spawn(node, [sample, "sleep", "4000"], { windowsHide: true, stdio: "ignore" });
    controls.push(control);
    const result = await runManaged({ command: node, args: [sample, "sleep", "4000"], env, timeoutMs: 200, closeGraceMs: 2000 });
    expect(result.outcome).toBe("timeout");
    expect(result.killed).toBe(true);
    expect(result.exit).not.toBeNull();
    expect(isAlive(control.pid!)).toBe(true);
  });

  it("취소하면 그 자식만 끝내고, 이미 끝난 자식에는 신호를 다시 보내지 않는다", async () => {
    const abort = new AbortController();
    const pending = runManaged({ command: node, args: [sample, "sleep", "4000"], env, timeoutMs: 10_000, signal: abort.signal });
    setTimeout(() => abort.abort(), 100);
    const cancelled = await pending;
    expect(cancelled.outcome).toBe("cancelled");
    expect(cancelled.killed).toBe(true);

    const late = new AbortController();
    const done = await runManaged({ command: node, args: [sample, "exit-fast"], env, timeoutMs: 5000, signal: late.signal });
    late.abort();
    expect(done).toMatchObject({ outcome: "exited", killed: false });

    const already = new AbortController();
    already.abort();
    const never = await runManaged({ command: node, args: [sample, "exit-fast"], env, timeoutMs: 5000, signal: already.signal });
    expect(never).toMatchObject({ outcome: "cancelled", spawnError: null, exit: null, killed: false });
  });

  it("취소와 정상 종료가 겹쳐도 결과는 하나이고 예외가 없다", async () => {
    const outcomes = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const abort = new AbortController();
      const pending = runManaged({ command: node, args: [sample, "sleep", "60"], env, timeoutMs: 5000, signal: abort.signal });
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
