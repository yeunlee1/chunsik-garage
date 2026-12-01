// 2교시 자식 프로세스 실행기: 셸 없이 띄우고 생성 실패·직접 자식 종료(exit)·출력 마감(close)을 따로 기록, 시간·출력 한도와 취소, 정리 한도 뒤 통로 닫기
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { PracticeItemKey } from "./item-keys.ts";

/** 설계 4·5절의 시범 예산 */
export const BUDGETS = (() => {
  const prepareMs = 60_000;
  const cleanupMs = 15_000;
  const hiddenPerItemMs = 30_000;
  const solveMs: Record<PracticeItemKey, number> = { ledger: 3 * 60_000, queue: 5 * 60_000, settle: 8 * 60_000 };
  const toolSolveMs = solveMs.ledger + solveMs.queue + solveMs.settle;
  return {
    prepareMs,
    cleanupMs,
    hiddenPerItemMs,
    solveMs,
    outputBytes: 1024 * 1024,
    toolSolveMs,
    toolTotalMs: toolSolveMs + 3 * (prepareMs + cleanupMs + hiddenPerItemMs),
  } as const;
})();

export interface ManagedSpec {
  command: string;
  args: readonly string[];
  /** 자식에 넘길 환경 값 전부. 부모 환경을 따로 물려주지 않는다 */
  env: Record<string, string>;
  cwd?: string;
  stdin?: string;
  /** 생성부터 이 시간이 지나면 끝낸다 */
  timeoutMs: number;
  /** 직접 자식이 끝난 뒤(또는 끝내라고 한 뒤) 출력 통로가 닫히기를 기다리는 한도. 기본 15초 */
  closeGraceMs?: number;
  /** 표준 출력·오류 합계 한도. 기본 1 MiB */
  maxOutputBytes?: number;
  /** 취소 */
  signal?: AbortSignal;
  /** 생성 직후 자식 핸들을 받는다(감독자가 소유 자식을 기록할 때) */
  onSpawn?: (child: ChildProcess) => void;
  /** 표준 출력 조각을 받는다(진행 해석용). 한도를 넘은 뒤의 조각은 오지 않는다 */
  onStdout?: (chunk: string) => void;
}

export type ManagedOutcome = "exited" | "timeout" | "cancelled" | "output_limit" | "spawn_failed";

export interface ManagedResult {
  outcome: ManagedOutcome;
  /** spawn 전 error의 코드. 생성 뒤의 error는 종료로 보지 않는다 */
  spawnError: string | null;
  pid: number | null;
  startedAtMs: number;
  /** 직접 자식의 종료 */
  exit: { code: number | null; signal: string | null; atMs: number } | null;
  /** 표준 입출력까지 닫혔는지(정리 한도에 닫았으면 그 시각) */
  closed: boolean;
  closeAtMs: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** 정리 한도 안에 출력 통로가 스스로 닫히지 않아 부모가 닫았다 */
  outputIncomplete: boolean;
  /** 출력 통로를 물려받은 외부 자식이 남았을 수 있다 */
  externalChildren: "none_observed" | "unverified";
  /** 부모가 끝내라는 신호를 보냈다 */
  killed: boolean;
  /** 끝내라고 했는데 정리 한도 안에 직접 자식의 종료를 받지 못했다 */
  unreaped: boolean;
}

const posixGroup = process.platform !== "win32";

/** 살아 있는 직접 자식(POSIX는 그 소유 그룹)에만 신호를 보낸다. 저장된 번호만 보고 끝내지 않는다 */
function terminate(child: ChildProcess, force: boolean): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  try {
    if (posixGroup) process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
    else child.kill();
  } catch {
    try {
      child.kill(force ? "SIGKILL" : "SIGTERM");
    } catch {
      // 이미 끝났다
    }
  }
}

/** 고정 실행 파일과 인수 배열을 셸 없이 실행하고 끝날 때까지 기다린다. 던지지 않는다 */
export function runManaged(spec: ManagedSpec): Promise<ManagedResult> {
  const closeGraceMs = spec.closeGraceMs ?? BUDGETS.cleanupMs;
  const maxOutput = spec.maxOutputBytes ?? BUDGETS.outputBytes;
  const startedAtMs = Date.now();
  const result: ManagedResult = {
    outcome: "exited",
    spawnError: null,
    pid: null,
    startedAtMs,
    exit: null,
    closed: false,
    closeAtMs: null,
    stdout: "",
    stderr: "",
    truncated: false,
    outputIncomplete: false,
    externalChildren: "none_observed",
    killed: false,
    unreaped: false,
  };
  if (spec.signal?.aborted) return Promise.resolve({ ...result, outcome: "cancelled" });

  return new Promise((resolve) => {
    let settled = false;
    let reason: ManagedOutcome | null = null;
    let used = 0;
    const timers: NodeJS.Timeout[] = [];
    const finish = (): void => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      spec.signal?.removeEventListener("abort", onAbort);
      if (reason !== null && result.outcome !== "spawn_failed") result.outcome = reason;
      resolve(result);
    };

    let child: ChildProcess;
    try {
      child = spawn(spec.command, [...spec.args], {
        cwd: spec.cwd,
        env: spec.env,
        shell: false,
        windowsHide: true,
        detached: posixGroup,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      result.outcome = "spawn_failed";
      result.spawnError = (error as NodeJS.ErrnoException).code ?? "EUNKNOWN";
      resolve(result);
      return;
    }

    /** 끝난 직접 자식을 기다린 뒤 출력 통로를 정리 한도까지 기다리고, 그래도 열려 있으면 닫는다 */
    const awaitClose = (): void => {
      timers.push(
        setTimeout(() => {
          if (result.closed) return;
          result.outputIncomplete = true;
          result.externalChildren = "unverified";
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.stdin?.destroy();
          result.closed = true;
          result.closeAtMs = Date.now();
          finish();
        }, closeGraceMs),
      );
    };

    /** 끝내기: 살아 있으면 신호를 보내고, 정리 한도 안에 종료가 오지 않으면 강제로 한 번 더, 그래도 없으면 미회수로 남긴다 */
    const stop = (why: ManagedOutcome): void => {
      if (reason !== null || result.exit !== null || settled) return;
      reason = why;
      if (child.exitCode !== null || child.signalCode !== null) return;
      result.killed = true;
      terminate(child, false);
      timers.push(
        setTimeout(() => {
          if (result.exit !== null) return;
          terminate(child, true);
          timers.push(
            setTimeout(() => {
              if (result.exit !== null) return;
              result.unreaped = true;
              result.externalChildren = "unverified";
              child.stdout?.destroy();
              child.stderr?.destroy();
              result.outputIncomplete = !result.closed;
              finish();
            }, closeGraceMs),
          );
        }, Math.min(closeGraceMs, 2000)),
      );
    };

    function onAbort(): void {
      stop("cancelled");
    }

    child.once("error", (error: NodeJS.ErrnoException) => {
      if (child.pid === undefined) {
        result.outcome = "spawn_failed";
        result.spawnError = error.code ?? "EUNKNOWN";
        result.closed = true;
        finish();
      }
    });
    if (child.pid === undefined) return;
    result.pid = child.pid;
    spec.onSpawn?.(child);

    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const collect = (which: "stdout" | "stderr") => (chunk: Buffer) => {
      if (result.truncated) return;
      const room = maxOutput - used;
      if (chunk.length > room) {
        result[which] += decoders[which].write(chunk.subarray(0, Math.max(room, 0)));
        used = maxOutput;
        result.truncated = true;
        stop("output_limit");
        return;
      }
      used += chunk.length;
      const text = decoders[which].write(chunk);
      result[which] += text;
      if (which === "stdout") spec.onStdout?.(text);
    };
    child.stdout?.on("data", collect("stdout"));
    child.stderr?.on("data", collect("stderr"));
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(spec.stdin ?? "");

    child.once("exit", (code, signal) => {
      result.exit = { code, signal, atMs: Date.now() };
      if (!result.closed) awaitClose();
    });
    child.once("close", () => {
      result.closed = true;
      result.closeAtMs = Date.now();
      if (result.exit === null) result.exit = { code: child.exitCode, signal: child.signalCode, atMs: Date.now() };
      finish();
    });

    timers.push(setTimeout(() => stop("timeout"), spec.timeoutMs));
    spec.signal?.addEventListener("abort", onAbort, { once: true });
  });
}
