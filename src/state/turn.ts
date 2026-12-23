// 상태 폴더에 쓰는 차례. 점검의 저장(결과, 상태, 이력), 설정과 웹 채팅 목록 고치기, 배지, 정리가 한 명령씩 한다. 동시에 부른 두 명령이 서로가 쓴 것을 옛 내용으로 덮거나 일부만 지우지 않게 한다
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { open, orBusy, stat, StateBusy, unlink, waitLimit } from "./held.ts";

/** 차례 표시. 차례를 잡은 동안만 있다 */
export const TURN_FILE = "state.lock";
/** 한 차례는 몇 초면 끝나므로, 만든 때가 이보다 먼(시계를 뒤로 돌려 앞날로 보이는 것도) 표시는 쓰다 꺼진 명령이 남긴 것이다 */
const STALE_MS = 30_000;

/** 차례 표시를 배타로 만든다. 다른 명령의 것이 있으면 거짓이다 */
async function claim(path: string): Promise<boolean> {
  try {
    await (await open(path, "wx")).close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const at = await stat(path).then(({ mtimeMs }) => mtimeMs, () => Date.now());
  if (Math.abs(Date.now() - at) > STALE_MS) await unlink(path).catch(() => undefined);
  return false;
}

/** 차례를 잡고 act를 한다. 남이 버린 표시는 치우고 잡으며, 기다려도 차례가 오지 않으면 StateBusy를 낸다. 전체 정리도 이 차례에 지운다 */
export const inTurn = <T>(stateDir: string, act: () => Promise<T>): Promise<T> =>
  orBusy(async () => {
    const path = join(stateDir, TURN_FILE);
    // 앞 명령도 막힌 파일을 읽을 때와 바꿔칠 때 한 번씩 기다린다
    const until = Date.now() + 3 * waitLimit();
    await mkdir(stateDir, { recursive: true });
    while (!(await claim(path))) {
      if (Date.now() >= until) throw new StateBusy("ELOCKED");
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    try {
      return await act();
    } finally {
      await unlink(path).catch(() => undefined);
    }
  });

/** 고쳐 쓸 기록 하나. change가 null을 돌려주면 고칠 것이 없는 것이다 */
export interface Rewrite<Now, Next> {
  read(): Promise<Now>;
  change(now: Now): Next | null;
  write(next: Next): Promise<void>;
}

/** 기록을 읽어 고쳐 쓴다. 차례가 온 뒤 다시 읽은 것(now)과 쓴 것(next)을 돌려준다. 고칠 것이 없으면 폴더도 차례 표시도 만들지 않는다 */
export async function rewrite<Now, Next>(stateDir: string, record: Rewrite<Now, Next>): Promise<{ now: Now; next: Next | null }> {
  const seen = await record.read();
  if (record.change(seen) === null) return { now: seen, next: null };
  return inTurn(stateDir, async () => {
    const now = await record.read();
    const next = record.change(now);
    if (next !== null) await record.write(next);
    return { now, next };
  });
}
