// 다른 프로그램이 잠깐 쥔 파일을 기다리는 파일 작업: 윈도우에서는 백신·검색 색인이나 다른 명령이 읽고 있는 파일을 바꿔치거나 지우면 EPERM·EBUSY로 실패한다. 대개 곧 풀리므로 조금씩 기다렸다 다시 한다
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs/promises";

const HELD_CODES: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "EACCES"]);
/** 막힌 작업 하나를 기다리는 한도. 사람이 결과를 기다리는 명령은 이만큼만 기다린다 */
export const HELD_WAIT_MS = 1000;
/** 다시 해 보는 간격. 처음에는 짧게, 나중에도 자주 해 본다(여러 프로그램이 번갈아 읽는 파일은 놓이는 틈이 짧다) */
const FIRST_DELAY_MS = 10;
const LAST_DELAY_MS = 50;

const limit = new AsyncLocalStorage<number>();

/** 지금은 못 하지만 뒤에 풀릴 수 있는 오류인가 */
export const isHeldError = (error: unknown): boolean => HELD_CODES.has((error as NodeJS.ErrnoException | null)?.code ?? "");

/** act 안의 파일 작업이 막혔을 때 기다리는 한도를 정한다 */
export const waitingUpTo = <T>(ms: number, act: () => Promise<T>): Promise<T> => limit.run(ms, act);
/** 지금 정해진 그 한도(ms) */
export const waitLimit = (): number => limit.getStore() ?? HELD_WAIT_MS;

/** 막힌 작업을 한도 안에서 다시 한다. 막혀서 실패한 작업은 아무것도 바꾸지 않았으므로 다시 해도 된다. 한도가 지나도 막혀 있으면 그 오류를 낸다 */
export async function whenFree<T>(act: () => Promise<T>): Promise<T> {
  const until = Date.now() + waitLimit();
  for (let ms = FIRST_DELAY_MS; ; ms = Math.min(ms * 2, LAST_DELAY_MS)) {
    try {
      return await act();
    } catch (error) {
      if (!isHeldError(error) || Date.now() >= until) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/**
 * 상태 폴더의 기록을 지금 읽거나 쓰지 못해 그만둔다. 없거나 깨진 것으로 답하면 멀쩡한 기록을 덮거나 없다고 하게 된다.
 * code는 파일 오류의 코드다. 명령줄에는 state-busy로 나간다(src/cli.ts)
 */
export class StateBusy extends Error {
  constructor(readonly code: string) {
    super(`a file in the state folder could not be read or written now (${code}); nothing was changed`);
  }
}

/** act 안에서 상태 폴더의 파일이 한도가 지나도 막혀 있으면 StateBusy를 낸다 */
export async function orBusy<T>(act: () => Promise<T>): Promise<T> {
  try {
    return await act();
  } catch (error) {
    throw isHeldError(error) ? new StateBusy((error as NodeJS.ErrnoException).code!) : error;
  }
}

const patient = <K extends keyof typeof fs>(name: K): (typeof fs)[K] =>
  ((...args: unknown[]) => whenFree(() => (fs[name] as (...given: unknown[]) => Promise<unknown>)(...args))) as unknown as (typeof fs)[K];

export const appendFile = patient("appendFile");
export const link = patient("link");
export const lstat = patient("lstat");
export const mkdir = patient("mkdir");
export const open = patient("open");
export const readdir = patient("readdir");
export const readFile = patient("readFile");
export const realpath = patient("realpath");
export const rename = patient("rename");
export const rm = patient("rm");
export const rmdir = patient("rmdir");
export const stat = patient("stat");
export const unlink = patient("unlink");
export const writeFile = patient("writeFile");

/**
 * 옆의 임시 파일에 쓰고 이름을 바꿔친다. 쓰다 끊겨도 반쪽 파일이 되지 않는다. 실패하면 임시 파일을 지우고 그 오류를 낸다(쓰려던 내용이 남지 않게).
 * 그 사이에 프로세스가 꺼지면 임시 파일이 남는다. 상태 폴더 바로 아래에 남은 것은 leftovers(src/state/folder.ts)가 이 이름으로 알아본다
 */
export async function replaceFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temporary, text);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** 기록 파일의 글. 없으면 null이고, 있는데 지금 읽지 못하면 StateBusy를 낸다 */
export async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    // 위 폴더 자리에 파일이 있으면(ENOTDIR) 그 안에 기록이 있을 수 없다
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new StateBusy(code);
  }
}
