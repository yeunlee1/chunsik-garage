// 다른 프로그램이 쥔 파일을 기다리는 파일 작업을 시험한다: 풀리면 이어서 하고, 한도까지 막혀 있으면 그 오류를 내고, 막힌 것이 아닌 오류는 바로 낸다
import { open, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isHeldError, readFile as patientRead, waitingUpTo, whenFree } from "../../src/state/held.ts";
import { loadState, newState, saveState } from "../../src/state/state.ts";
import { writeDurable } from "../../src/tune/work.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

let root: string;
beforeEach(async () => void (root = await makeTemp("aq-held-")));
afterEach(async () => removeTemp(root));

/** times번 막힌 뒤 풀리는 작업. 부른 횟수를 센다 */
const blocked = (times: number, code: string) => {
  const act = async (): Promise<string> => {
    act.calls++;
    if (act.calls <= times) throw Object.assign(new Error("resource busy or locked"), { code });
    return "done";
  };
  act.calls = 0;
  return act;
};

describe("쥔 파일 기다리기", () => {
  it("막혔다 풀리면 이어서 하고, 막힌 것이 아닌 오류는 다시 하지 않는다", async () => {
    for (const code of ["EBUSY", "EPERM", "EACCES"]) {
      const act = blocked(3, code);
      expect([await whenFree(act), act.calls]).toEqual(["done", 4]);
    }
    for (const code of ["ENOENT", "EEXIST", "ENOSPC", "EISDIR"]) {
      const act = blocked(1, code);
      await expect(whenFree(act)).rejects.toMatchObject({ code });
      expect(act.calls).toBe(1);
    }
    expect([isHeldError(null), isHeldError(new Error("x")), isHeldError({ code: "EBUSY" })]).toEqual([false, false, true]);
  });

  it("한도가 지나도 막혀 있으면 그 오류를 낸다. 한도는 가장 안쪽에서 정한 것이고 바깥 작업에는 남지 않는다", async () => {
    const forever = blocked(Number.POSITIVE_INFINITY, "EBUSY");
    const spent = async (act: () => Promise<unknown>): Promise<number> => {
      const began = performance.now();
      await expect(act()).rejects.toMatchObject({ code: "EBUSY" });
      return performance.now() - began;
    };
    await spent(() => waitingUpTo(0, () => whenFree(forever)));
    // 한도가 0이면 한 번만 해 본다
    expect(forever.calls).toBe(1);
    // 바깥의 1분이 아니라 안쪽의 0.1초다. 바쁜 PC를 생각해 넉넉히 둔다
    expect(await spent(() => waitingUpTo(60_000, () => waitingUpTo(100, () => whenFree(forever))))).toBeLessThan(10_000);
    const longer = await spent(() => waitingUpTo(400, async () => {
      await waitingUpTo(0, () => whenFree(forever)).catch(() => undefined);
      return whenFree(forever);
    }));
    // 제품은 1ms 단위의 시계로 재므로 1ms까지는 짧을 수 있다
    expect(longer).toBeGreaterThanOrEqual(399);
  });

  it("다른 프로그램이 읽고 있는 동안 저장해도 실패하지 않고 임시 파일을 남기지 않는다", async () => {
    const path = join(root, "record.json");
    await writeFile(path, "old");
    // 윈도우에서는 열려 있는 파일을 바꿔치면 EPERM이다
    const reader = await open(path, "r");
    setTimeout(() => void reader.close(), 120);
    await writeDurable(path, "new");
    expect([await readFile(path, "utf8"), await readdir(root)]).toEqual(["new", ["record.json"]]);

    const state = newState();
    await saveState(root, state);
    const other = await open(join(root, "state.json"), "r");
    setTimeout(() => void other.close(), 120);
    await saveState(root, { ...state, lastCheckupAt: "2026-12-01T09:00:00.000Z" });
    expect(await loadState(root)).toMatchObject({ status: "ok", state: { salt: state.salt, lastCheckupAt: "2026-12-01T09:00:00.000Z" } });
    expect(await patientRead(path, "utf8")).toBe("new");
  });
});
