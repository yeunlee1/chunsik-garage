// 상태 폴더 바로 아래의 기록을 고치는 차례를 시험한다: 동시에 부른 명령들의 설정이 모두 남고, 꺼진 명령이 남긴 표시는 치우고, 차례가 오지 않으면 고치지 않는다
import { existsSync } from "node:fs";
import { open, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clean } from "../../src/commands/clean.ts";
import { runIgnore } from "../../src/commands/ignore.ts";
import { runNotify } from "../../src/commands/notify.ts";
import { StateBusy, waitingUpTo } from "../../src/state/held.ts";
import { loadState, newState, saveState } from "../../src/state/state.ts";
import { rewrite, TURN_FILE } from "../../src/state/turn.ts";
import { emptyPc } from "../helpers/empty-pc.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

let home: string;
let stateDir: string;
beforeEach(async () => {
  home = await makeTemp("aq-turn-");
  stateDir = join(home, ".chunsik-garage");
});
afterEach(async () => removeTemp(home));

const ignore = (action: "add" | "remove", rule: string) => runIgnore(action, rule, { stateDir, lang: "ko" });
const notify = (action: "on" | "off") => runNotify(action, { env: {}, homedir: home, stateDir, lang: "ko" });
const kept = async () => {
  const loaded = await loadState(stateDir);
  return loaded.status === "ok" ? { rules: loaded.state.ignoredRules ?? [], on: loaded.state.notify?.on ?? null } : loaded.status;
};

describe("상태 파일을 고치는 차례", () => {
  it("동시에 부른 명령들의 설정이 모두 남고 차례 표시와 임시 파일이 남지 않는다", async () => {
    const rules = ["S1", "S2", "S3", "E1", "E2", "F1", "F3", "F4"];
    await Promise.all([...rules.map((rule) => ignore("add", rule)), notify("on")]);
    expect(await kept()).toEqual({ rules, on: true });
    await Promise.all([ignore("remove", "S2"), notify("off"), ignore("remove", "F4")]);
    expect(await kept()).toEqual({ rules: rules.filter((rule) => rule !== "S2" && rule !== "F4"), on: false });
    expect(await readdir(stateDir)).toEqual(["state.json"]);
  });

  it("다른 프로그램이 상태 파일을 읽고 있어 바꿔치기를 기다리는 동안 부른 명령의 설정도 남는다", async () => {
    await saveState(stateDir, { ...newState(), notify: { on: true, lang: "ko", names: [] } });
    // 윈도우에서는 열려 있는 파일을 바꿔치면 EPERM이다
    const reader = await open(join(stateDir, "state.json"), "r");
    const first = ignore("add", "F1");
    await new Promise((resolve) => setTimeout(resolve, 60));
    const second = notify("off");
    setTimeout(() => void reader.close(), 200);
    await Promise.all([first, second]);
    expect(await kept()).toEqual({ rules: ["F1"], on: false });
  });

  it("쓰다 꺼진 명령이 남긴 표시는 30초가 지나면 치우고, 그 전에는 기다리다 고치지 않고 끝난다", async () => {
    await saveState(stateDir, newState());
    const before = await readFile(join(stateDir, "state.json"), "utf8");
    const mark = join(stateDir, TURN_FILE);
    await writeFile(mark, "");
    const blocked = await waitingUpTo(50, () => ignore("add", "F1")).catch((error: unknown) => error);
    expect(blocked).toBeInstanceOf(StateBusy);
    expect(await readFile(join(stateDir, "state.json"), "utf8")).toBe(before);
    expect(existsSync(mark)).toBe(true);
    const old = Date.now() / 1000 - 40;
    await utimes(mark, old, old);
    await ignore("add", "F1");
    expect(await kept()).toEqual({ rules: ["F1"], on: null });
    expect(existsSync(mark)).toBe(false);
  });

  it.runIf(process.platform === "win32")("끝내 바꿔치지 못하면 파일 오류가 아니라 StateBusy로 끝나고, 기록은 그대로이며 남기는 것이 없다", async () => {
    await saveState(stateDir, newState());
    const path = join(stateDir, "state.json");
    const before = await readFile(path, "utf8");
    // 윈도우에서는 열려 있는 파일을 바꿔치면 EPERM이다. 쓰기 권한이 없는 샌드박스도 같은 코드다
    const reader = await open(path, "r");
    try {
      const blocked = await waitingUpTo(50, () => ignore("add", "F1")).catch((error: unknown) => error);
      expect(blocked).toBeInstanceOf(StateBusy);
      expect(blocked).toMatchObject({ code: "EPERM" });
    } finally {
      await reader.close();
    }
    expect(await readFile(path, "utf8")).toBe(before);
    expect(await readdir(stateDir)).toEqual(["state.json"]);
  });

  it("전체 정리는 고치는 명령의 차례가 끝난 뒤에 지운다. 그 명령이 뒤늦게 써서 지운 설정이 돌아오지 않는다", async () => {
    await saveState(stateDir, { ...newState(), notify: { on: true, lang: "ko", names: [] } });
    const slow = rewrite(stateDir, {
      read: () => loadState(stateDir),
      change: (now) => (now.status === "ok" ? now.state : null),
      write: async (state) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        await saveState(stateDir, state);
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const [report] = await Promise.all([clean(stateDir, "all", { environment: emptyPc(home) }), slow]);
    expect(report).toMatchObject({ failed: [], removed: [{ name: "state.json", files: 1 }] });
    expect(await readdir(stateDir)).toEqual([]);
  });

  it("전체 정리는 차례가 오지 않으면 그 기록을 지우지 않고 알리며, 꺼진 명령이 남긴 표시는 치운다", async () => {
    await saveState(stateDir, newState());
    const mark = join(stateDir, TURN_FILE);
    await writeFile(mark, "");
    const blocked = await waitingUpTo(50, () => clean(stateDir, "all", { environment: emptyPc(home) }));
    expect(blocked.failed).toEqual([{ name: "state.json", code: "ELOCKED" }, { name: TURN_FILE, code: "ELOCKED" }]);
    expect((await readdir(stateDir)).sort()).toEqual(["state.json", TURN_FILE]);
    // 시계를 뒤로 돌려 앞날에 만든 것으로 보이는 표시도 버려진 것이다
    for (const seconds of [-40, 3600]) {
      await saveState(stateDir, newState());
      await writeFile(mark, "");
      const at = Date.now() / 1000 + seconds;
      await utimes(mark, at, at);
      expect(await clean(stateDir, "all", { environment: emptyPc(home) })).toMatchObject({ failed: [], removed: [{ name: "state.json", files: 1 }] });
      expect(await readdir(stateDir)).toEqual([]);
    }
  });

  it("고칠 것이 없으면 상태 폴더를 만들지 않는다", async () => {
    expect([(await ignore("remove", "F1")).ignored, (await notify("off")).notify.on]).toEqual([[], false]);
    expect(existsSync(stateDir)).toBe(false);
  });
});
