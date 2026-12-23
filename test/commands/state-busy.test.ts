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
  return { ...real, open: vi.fn(real.open), readFile: vi.fn(real.readFile) };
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

describe("지금 읽지 못하는 상태 폴더의 기록", () => {
  it("상태 파일: 알림과 그대로 두기의 조회·변경", async () => {
    await saveState(stateDir, { ...newState(), lastCheckupAt: "2026-11-11T03:00:00.000Z", notify: { on: true, lang: "ko", names: [] }, ignoredRules: ["F1"] });
    await whileUnread("state.json", [["notify", "status"], ["notify", "on"], ["notify", "off"], ["ignore", "list"], ["ignore", "add", "S2"], ["ignore", "remove", "F1"]]);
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

});
