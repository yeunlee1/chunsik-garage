// 2교시 자식 프로세스 실행기: 셸 없이 띄우고 생성 실패·직접 자식 종료(exit)·출력 마감(close)을 따로 기록, 시간·출력 한도와 취소, 하나의 정리 한도 안에서 확정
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
  /** keep이면 표준 입력을 닫지 않는다(onSpawn에서 받은 자식에 이어 쓰고 닫는다). 기본은 stdin을 다 쓰고 닫는다 */
  stdinMode?: "end" | "keep";
  /** 생성부터 이 시간이 지나면 끝낸다 */
  timeoutMs: number;
  /** 정리 한도. 끝내기를 시작한 때(시간 초과·취소·출력 한도) 또는 직접 자식이 스스로 끝난 때부터 이 시간 안에 결과를 확정한다. 기본 15초 */
  closeGraceMs?: number;
  /** 표준 출력·오류 원시 바이트 합계 한도. 닿으면 끝내기를 시작한다. 기본 1 MiB */
  maxOutputBytes?: number;
  /** 취소 */
  signal?: AbortSignal;
  /** 생성 직후 자식 핸들을 받는다(감독자가 소유 자식을 기록할 때). 수명 처리와 취소 수신을 건 뒤에 부른다 */
  onSpawn?: (child: ChildProcess) => void;
  /** 표준 출력 조각을 받는다(진행 해석용). 한도 안의 바이트만 온다 */
  onStdout?: (chunk: string) => void;
}

export type ManagedOutcome = "exited" | "timeout" | "cancelled" | "output_limit" | "spawn_failed" | "callback_error";

export interface ManagedResult {
  outcome: ManagedOutcome;
  /** 생성 실패(spawn 전 error, 또는 동기 예외)의 코드. 생성 뒤의 error는 종료로 보지 않는다 */
  spawnError: string | null;
  pid: number | null;
  startedAtMs: number;
  /** 직접 자식의 종료 */
  exit: { code: number | null; signal: string | null; atMs: number } | null;
  /** 표준 입출력이 스스로 닫혔는지 */
  closed: boolean;
  /** 스스로 닫힌 시각, 또는 정리 한도에 부모가 닫은 시각 */
  closeAtMs: number | null;
  stdout: string;
  stderr: string;
  /** 원시 바이트 합계가 한도에 닿았다 */
  limitReached: boolean;
  /** 한도를 넘은 바이트를 버렸다 */
  truncated: boolean;
  /** 정리 한도 안에 출력 통로가 스스로 닫히지 않아 부모가 닫았다 */
  outputIncomplete: boolean;
  /** 출력 통로를 물려받은 외부 자식이 남았을 수 있다 */
  externalChildren: "none_observed" | "unverified";
  /** 부모가 끝내라는 신호를 보낸 횟수(첫 신호와 강제 신호) */
  signals: number;
  killed: boolean;
  /** 끝내라고 했는데 정리 한도 안에 직접 자식의 종료를 받지 못했다 */
  unreaped: boolean;
  /** 표준 입력 전송 오류의 코드(입력을 다 넘기지 못했을 수 있다) */
  stdinError: string | null;
  /** 콜백(onSpawn·onStdout)이 던진 오류의 이름 */
  callbackError: string | null;
}

const posixGroup = process.platform !== "win32";

/** 살아 있는 직접 자식(POSIX는 그 소유 그룹)에만 신호를 보낸다. 저장된 번호만 보고 끝내지 않는다. 보냈으면 true다 */
function terminate(child: ChildProcess, force: boolean): boolean {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return false;
  try {
    if (posixGroup) {
      process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
      return true;
    }
    return child.kill();
  } catch {
    try {
      return child.kill(force ? "SIGKILL" : "SIGTERM");
    } catch {
      return false;
    }
  }
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : "Error");

/**
 * 고정 실행 파일과 인수 배열을 셸 없이 실행하고 끝날 때까지 기다린다. 던지지도 거절하지도 않는다.
 * 끝내기를 시작하거나 직접 자식이 끝나면 정리 한도 하나를 걸고, 그 안에 출력이 닫히지 않거나 자식이 끝나지 않으면 관측한 그대로 확정한다.
 * 확정한 결과는 복사본이라 늦게 오는 이벤트가 바꾸지 못한다. 확정할 때 자식의 통로를 모두 닫고 수신기와 타이머를 거둔다.
 */
export function runManaged(spec: ManagedSpec): Promise<ManagedResult> {
  const closeGraceMs = spec.closeGraceMs ?? BUDGETS.cleanupMs;
  const maxOutput = spec.maxOutputBytes ?? BUDGETS.outputBytes;
  const state: ManagedResult = {
    outcome: "exited",
    spawnError: null,
    pid: null,
    startedAtMs: Date.now(),
    exit: null,
    closed: false,
    closeAtMs: null,
    stdout: "",
    stderr: "",
    limitReached: false,
    truncated: false,
    outputIncomplete: false,
    externalChildren: "none_observed",
    signals: 0,
    killed: false,
    unreaped: false,
    stdinError: null,
    callbackError: null,
  };
  if (spec.signal?.aborted) return Promise.resolve({ ...state, outcome: "cancelled" });

  return new Promise((resolve) => {
    let settled = false;
    let reason: ManagedOutcome | null = null;
    let used = 0;
    let cleanupDeadline: NodeJS.Timeout | null = null;
    const timers: NodeJS.Timeout[] = [];
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    let child: ChildProcess | null = null;
    let onStdoutData: (chunk: Buffer) => void = () => undefined;
    let onStderrData: (chunk: Buffer) => void = () => undefined;
    let onExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => undefined;
    let onClose: () => void = () => undefined;
    let solveTimer: NodeJS.Timeout | null = null;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      if (cleanupDeadline !== null) clearTimeout(cleanupDeadline);
      spec.signal?.removeEventListener("abort", onAbort);
      if (!state.outputIncomplete) {
        state.stdout += decoders.stdout.end();
        state.stderr += decoders.stderr.end();
      }
      if (child !== null) {
        child.stdout?.off("data", onStdoutData);
        child.stderr?.off("data", onStderrData);
        child.off("exit", onExit);
        child.off("close", onClose);
        if (state.unreaped) child.unref();
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      if (reason !== null && state.outcome !== "spawn_failed") state.outcome = reason;
      resolve({ ...state, exit: state.exit === null ? null : { ...state.exit } });
    };

    /** 정리 한도: 이 시각에 아직 확정하지 못했으면 지금 관측한 상태로 확정한다. 한 번만 건다 */
    const armDeadline = (): void => {
      if (cleanupDeadline !== null || settled) return;
      cleanupDeadline = setTimeout(() => {
        if (settled) return;
        if (state.exit === null && state.spawnError === null && state.pid !== null) {
          state.unreaped = true;
          state.externalChildren = "unverified";
        }
        if (!state.closed) {
          state.outputIncomplete = true;
          state.externalChildren = "unverified";
          state.closeAtMs = Date.now();
        }
        finish();
      }, closeGraceMs);
    };

    /** 끝내기: 사유를 한 번만 정하고, 살아 있으면 신호를 보낸 뒤 같은 정리 한도 안에서 한 번 강제한다 */
    const stop = (why: ManagedOutcome): void => {
      if (settled || reason !== null) return;
      if (state.exit !== null && why !== "output_limit") {
        // 직접 자식은 이미 스스로 끝났다. 취소는 남은 출력 통로 기다림만 끝내고 결과는 exited로 둔다
        if (why === "cancelled" && !state.closed) {
          state.outputIncomplete = true;
          state.externalChildren = "unverified";
          state.closeAtMs = Date.now();
          finish();
        }
        return;
      }
      reason = why;
      armDeadline();
      if (child === null || state.exit !== null) return;
      if (terminate(child, false)) {
        state.signals++;
        state.killed = true;
      }
      timers.push(
        setTimeout(
          () => {
            if (settled || state.exit !== null || child === null) return;
            if (terminate(child, true)) {
              state.signals++;
              state.killed = true;
            }
          },
          Math.max(1, Math.floor(closeGraceMs / 3)),
        ),
      );
    };

    function onAbort(): void {
      stop("cancelled");
    }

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
      state.outcome = "spawn_failed";
      state.spawnError = (error as NodeJS.ErrnoException).code ?? errorName(error);
      resolve({ ...state });
      return;
    }
    const proc = child;

    // 생성 뒤의 error(신호 전달 실패 등)도 받아 두어 처리되지 않은 오류로 번지지 않게 한다
    proc.on("error", (error: NodeJS.ErrnoException) => {
      if (proc.pid === undefined && state.spawnError === null) {
        state.outcome = "spawn_failed";
        state.spawnError = error.code ?? "EUNKNOWN";
        armDeadline();
      }
    });
    onExit = (code, signal) => {
      if (settled) return;
      state.exit = { code, signal, atMs: Date.now() };
      if (solveTimer !== null) clearTimeout(solveTimer);
      armDeadline();
    };
    proc.once("exit", onExit);
    onClose = () => {
      if (settled) return;
      state.closed = true;
      state.closeAtMs = Date.now();
      if (state.exit === null && state.spawnError === null) state.exit = { code: proc.exitCode, signal: proc.signalCode, atMs: Date.now() };
      finish();
    };
    proc.once("close", onClose);
    proc.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      state.stdinError ??= error.code ?? errorName(error);
    });

    const collect = (which: "stdout" | "stderr") => (chunk: Buffer) => {
      if (settled) return;
      const room = maxOutput - used;
      const kept = chunk.length > room ? chunk.subarray(0, Math.max(room, 0)) : chunk;
      used += kept.length;
      if (kept.length > 0) {
        const text = decoders[which].write(kept);
        state[which] += text;
        if (which === "stdout" && text !== "" && spec.onStdout !== undefined) {
          try {
            spec.onStdout(text);
          } catch (error) {
            state.callbackError ??= errorName(error);
            stop("callback_error");
          }
        }
      }
      if (chunk.length > room) state.truncated = true;
      if (used >= maxOutput) {
        state.limitReached = true;
        stop("output_limit");
      }
    };
    onStdoutData = collect("stdout");
    onStderrData = collect("stderr");
    proc.stdout?.on("data", onStdoutData);
    proc.stderr?.on("data", onStderrData);

    solveTimer = setTimeout(() => stop("timeout"), spec.timeoutMs);
    timers.push(solveTimer);
    spec.signal?.addEventListener("abort", onAbort, { once: true });

    if (proc.pid === undefined) return;
    state.pid = proc.pid;
    if (spec.stdinMode === "keep") {
      if (spec.stdin !== undefined) proc.stdin?.write(spec.stdin);
    } else proc.stdin?.end(spec.stdin ?? "");
    if (spec.onSpawn !== undefined) {
      try {
        spec.onSpawn(proc);
      } catch (error) {
        state.callbackError ??= errorName(error);
        stop("callback_error");
      }
    }
    if (spec.signal?.aborted) stop("cancelled");
  });
}
