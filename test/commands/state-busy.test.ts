// 상태 폴더의 기록을 지금 읽지 못할 때(다른 프로그램이 쥐고 있는 것 따위) 명령마다 없음·꺼짐·깨짐으로 답하거나 기록을 덮지 않고 state-busy로 끝나는지 시험한다
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.ts";
import { waitingUpTo } from "../../src/state/held.ts";
import { newState, saveState } from "../../src/state/state.ts";
import { makeTemp, put, removeTemp, seal } from "../helpers/temp-fs.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, open: vi.fn(real.open), readFile: vi.fn(real.readFile), rename: vi.fn(real.rename) };
});
const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const { readFile } = actual;

const PLAN = "2026-11-12T03-00-00-000Z-abc123";

let home: string;
let stateDir: string;
beforeEach(async () => {
  home = await makeTemp("aq-busy-");
  stateDir = join(home, ".chunsik-garage");
});
afterEach(async () => {
  vi.mocked(fsp.open).mockImplementation(actual.open);
  vi.mocked(fsp.readFile).mockImplementation(actual.readFile);
  vi.mocked(fsp.rename).mockImplementation(actual.rename);
  await removeTemp(home);
});

async function cli(args: string[]): Promise<{ code: number; body: { error?: { code: string; message: string } } & Record<string, unknown> }> {
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => ((out += String(chunk)), true));
  try {
    const code = await main(args, { env: {}, homedir: home, tmpdir: join(home, "tmp"), managedDir: join(home, "managed"), locale: "ko-KR", clock: { nowMs: Date.parse("2026-11-12T03:00:00Z"), timeZone: "Asia/Seoul" } });
    return { code, body: JSON.parse(out) };
  } finally {
    spy.mockRestore();
  }
}

/** 그 기록만 읽지 못하는 동안 명령을 부르고, 되돌린 뒤 기록이 그대로인지 본다 */
async function whileUnread(name: string, commands: string[][]): Promise<void> {
  const path = join(stateDir, name);
  const before = await readFile(path, "utf8");
  const release = await seal(path);
  for (const args of commands) {
    const { code, body } = await cli(args);
    expect([args.join(" "), code, body.error?.code]).toEqual([args.join(" "), 1, "state-busy"]);
    expect(body.error?.message).toContain("EISDIR");
  }
  await release();
  expect(await readFile(path, "utf8")).toBe(before);
}

describe("바꿔치지 못한 상태 폴더의 기록", () => {
  it("앞의 내용을 그대로 두고, 쓰려던 내용이 든 임시 파일도 남기지 않는다", async () => {
    const chats = async (name: string) => {
      const path = join(home, name, "conversations.json");
      await put(path, JSON.stringify([{ uuid: name, created_at: "2026-11-01T00:00:00Z", chat_messages: [{ sender: "human", created_at: "2026-11-01T00:00:00Z" }] }]));
      return path;
    };
    await put(join(stateDir, "history.jsonl"), '{"at":"2026-11-10T01:00:00.000Z","aq":70}\n');
    for (const args of [["import", "add", await chats("first")], ["notify", "on"], ["badge"]]) expect((await cli(args)).code).toBe(0);
    const files = async () => (await actual.readdir(stateDir)).sort();
    const kept = ["badge.svg", "cache", "history.jsonl", "state.json", "web-exports.json"];
    expect(await files()).toEqual(kept);
    const texts = async () => Promise.all(["state.json", "web-exports.json", "badge.svg"].map((name) => readFile(join(stateDir, name), "utf8")));
    const before = await texts();
    vi.mocked(fsp.rename).mockImplementation(async () => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });
    for (const [args, code] of [[["import", "add", await chats("second")], "state-busy"], [["notify", "off"], "state-busy"], [["badge"], "badge-unwritten"]] as const) {
      const { body } = await waitingUpTo(0, () => cli([...args]));
      expect([args[0], body.error?.code, await files()]).toEqual([args[0], code, kept]);
    }
    expect(await texts()).toEqual(before);
  });
});

describe("지금 읽지 못하는 상태 폴더의 기록", () => {
  it("상태 파일: 알림과 그대로 두기의 조회·변경, 정비 계획", async () => {
    await saveState(stateDir, { ...newState(), lastCheckupAt: "2026-11-11T03:00:00.000Z", notify: { on: true, lang: "ko", names: [] }, ignoredRules: ["F1"] });
    await whileUnread("state.json", [["notify", "status"], ["notify", "on"], ["notify", "off"], ["ignore", "list"], ["ignore", "add", "S2"], ["ignore", "remove", "F1"], ["tune", "plan"]]);
    expect((await cli(["notify", "status"])).body).toMatchObject({ notify: { on: true }, lastCheckupAt: "2026-11-11T03:00:00.000Z" });
    expect((await cli(["ignore", "list"])).body).toMatchObject({ ignored: ["F1"] });
  });

  it("웹 채팅 내보내기의 목록: 보기·넣기·빼기. 자가 점검은 깨짐과 가른다", async () => {
    const chats = join(home, "conversations.json");
    await put(chats, JSON.stringify([{ uuid: "c", created_at: "2026-11-01T00:00:00Z", chat_messages: [{ sender: "human", created_at: "2026-11-01T00:00:00Z" }] }]));
    await put(join(stateDir, "web-exports.json"), JSON.stringify({ schema: 1, exports: [{ tool: "web-chatgpt", path: "C:/gone.zip", addedAt: "2026-11-10T00:00:00.000Z" }] }));
    await whileUnread("web-exports.json", [["import", "list"], ["import", "add", chats], ["import", "remove", "chatgpt"]]);
    const release = await seal(join(stateDir, "web-exports.json"));
    expect((await cli(["doctor"])).body.web).toEqual({ list: "unread", exports: [] });
    await release();
  });

  it("점수 이력: 배지는 저장한 점검이 없다고 하지 않는다", async () => {
    await put(join(stateDir, "history.jsonl"), '{"at":"2026-11-10T01:00:00.000Z","aq":70}\n');
    await whileUnread("history.jsonl", [["badge"]]);
    expect((await cli(["badge"])).body).toMatchObject({ badge: { aq: 70 } });
  });

  it("정비 계획과 작업 기록: 다시 계획하라거나 그런 작업이 없다고 하지 않는다", async () => {
    await put(join(stateDir, "tune", "plans", `${PLAN}.json`), JSON.stringify({ planId: PLAN, items: [], files: [] }));
    await whileUnread(`tune/plans/${PLAN}.json`, [["tune", "apply", PLAN, "A1:claude-code:x"]]);
    await put(join(stateDir, "tune", `${PLAN}.json`), JSON.stringify({ workId: PLAN, kind: "apply", planId: PLAN, of: null, items: [], files: [] }));
    await whileUnread(`tune/${PLAN}.json`, [["tune", "undo", PLAN], ["tune", "undo"], ["tune", "verify", PLAN]]);
  });

  it("정비의 잠금이나 첫 작업 기록을 쓰지 못하면 설정을 바꾸지 않고 끝낸다", async () => {
    const settings = join(home, ".claude", "settings.json");
    const written = '{\n  "deniedMcpServers": [\n    { "serverName": "db" }\n  ]\n}\n';
    await put(settings, written);
    const item = { id: "A3:claude-code:db", unit: "A3", tool: "claude-code", target: "db", file: settings, key: { kind: "json-list-add", parent: "deniedMcpServers", entry: { serverName: "db" } }, before: { present: false }, after: { present: true }, state: "written", reason: null };
    await put(join(stateDir, "tune", `${PLAN}.json`), JSON.stringify({ workId: PLAN, kind: "apply", planId: PLAN, of: null, items: [item], files: [] }));
    for (const blocked of ["lock", ".tmp"]) {
      vi.mocked(fsp.open).mockImplementation(async (path, ...rest) => {
        if (String(path).startsWith(join(stateDir, "tune")) && String(path).endsWith(blocked)) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
        return actual.open(path, ...rest);
      });
      const { code, body } = await waitingUpTo(0, () => cli(["tune", "undo", PLAN]));
      expect([blocked, code, body.error?.code]).toEqual([blocked, 1, "state-busy"]);
      expect(body.error?.message).toContain("EPERM");
      expect(await readFile(settings, "utf8")).toBe(written);
    }
    vi.mocked(fsp.open).mockImplementation(actual.open);
    // 바꿀 설정 파일이 잠깐 막혔다 풀리면 이어서 바꾼다
    let held = 2;
    vi.mocked(fsp.readFile).mockImplementation((async (path: string, ...rest: []) => {
      if (path === settings && held-- > 0) throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      return actual.readFile(path, ...rest);
    }) as typeof actual.readFile);
    expect((await cli(["tune", "undo", PLAN])).body).toMatchObject({ work: { items: [{ state: "written" }] } });
    expect(held).toBeLessThan(0);
    expect(await readFile(settings, "utf8")).toBe('{\n  "deniedMcpServers": []\n}\n');
  });
});
