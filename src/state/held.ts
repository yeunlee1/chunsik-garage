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
