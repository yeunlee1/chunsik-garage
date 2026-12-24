// 제미나이 CLI 기록 폴더의 자리와 세션 파일 목록(주 세션, 옛 꼴, 하위 에이전트, 프로젝트 폴더)을 시험한다. 폴더 모양은 공개 소스 v0.68.0을 따른 합성 폴더다(설계 「0.4.0에서 정한 것」)
import * as fsp from "node:fs/promises";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { geminiHome, geminiRecordHomes, listGeminiFiles, listGeminiRecordFiles } from "../../../src/adapters/gemini/locate.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, readFile: vi.fn(real.readFile), stat: vi.fn(real.stat) };
});

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "aq-gemini-locate-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const put = async (path: string, text = "{}\n"): Promise<void> => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
};

describe("geminiHome", () => {
  it("GEMINI_CLI_HOME이 있으면 그 아래 .gemini, 없으면 홈 아래 .gemini다", () => {
    expect(geminiHome({ GEMINI_CLI_HOME: join(root, "other") }, join(root, "home"))).toBe(join(root, "other", ".gemini"));
    expect(geminiHome({ GEMINI_CLI_HOME: "  " }, join(root, "home"))).toBe(join(root, "home", ".gemini"));
    expect(geminiHome({}, join(root, "home"))).toBe(join(root, "home", ".gemini"));
  });
});

describe("listGeminiFiles", () => {
  it("주 세션(.jsonl과 옛 .json), 하위 에이전트 세션, 프로젝트 폴더를 낸다. 같은 이름의 .jsonl이 있는 옛 .json은 건너뛴다", async () => {
    const home = join(root, ".gemini");
    const chats = join(home, "tmp", "app", "chats");
    await put(join(home, "tmp", "app", ".project_root"), "c:\\work\\app\n");
    await put(join(chats, "session-2026-11-10T01-00-aaaa1111.jsonl"));
    await put(join(chats, "session-2026-11-09T01-00-bbbb2222.json"));
    await put(join(chats, "session-2026-11-08T01-00-cccc3333.json"));
    await put(join(chats, "session-2026-11-08T01-00-cccc3333.jsonl"));
    await put(join(chats, "parent-1", "agent-1.jsonl"));
    await put(join(chats, "notes.txt"));
    // 기록이 없는 프로젝트 폴더(로그만 있는 것)는 읽지 못한 폴더가 아니다
    await put(join(home, "tmp", "logs-only", "logs.json"));
    const list = await listGeminiFiles(home, null);
    expect(list.tmpFound).toBe(true);
    expect(list.unreadableDirs).toEqual([]);
    const shapes = list.files.map((file) => [file.sessionId, file.kind, file.parentSessionId, file.legacy, file.cwd]);
    expect(shapes).toEqual([
      ["agent-1", "sub", "parent-1", false, "c:\\work\\app"],
      ["session-2026-11-08T01-00-cccc3333", "main", null, false, "c:\\work\\app"],
      ["session-2026-11-09T01-00-bbbb2222", "main", null, true, "c:\\work\\app"],
      ["session-2026-11-10T01-00-aaaa1111", "main", null, false, "c:\\work\\app"],
    ]);
  });

  it("기록 폴더가 없으면 찾지 못한 것이고, 경계보다 오래 고치지 않은 파일은 열지 않고 센다", async () => {
    const home = join(root, ".gemini");
    expect(await listGeminiFiles(home, null)).toMatchObject({ tmpFound: false, files: [] });
    const old = join(home, "tmp", "hash", "chats", "session-old.jsonl");
    await put(old);
    await utimes(old, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    const list = await listGeminiFiles(home, Date.parse("2026-11-01T00:00:00Z"));
    expect([list.files.length, list.olderThanWindow]).toEqual([0, 1]);
  });

  it("macOS sandbox-exec 샌드박스가 남긴 기록(<홈>/.cache/.gemini/tmp)도 함께 찾는다. GEMINI_CLI_HOME이 있으면 그 아래다(짝 검토 2차 필수 8)", async () => {
    const base = join(root, "home");
    expect(geminiRecordHomes({}, base)).toEqual([join(base, ".gemini"), join(base, ".cache", ".gemini")]);
    expect(geminiRecordHomes({ GEMINI_CLI_HOME: join(root, "g") }, base)).toEqual([join(root, "g", ".gemini"), join(root, "g", ".cache", ".gemini")]);
    await put(join(base, ".cache", ".gemini", "tmp", "b", "chats", "session-2.jsonl"));
    let list = await listGeminiRecordFiles(geminiRecordHomes({}, base), null);
    expect([list.tmpFound, list.files.map((file) => file.sessionId)]).toEqual([true, ["session-2"]]);
    await put(join(base, ".gemini", "tmp", "a", "chats", "session-1.jsonl"));
    list = await listGeminiRecordFiles(geminiRecordHomes({}, base), null);
    expect(list.files.map((file) => file.sessionId).sort()).toEqual(["session-1", "session-2"]);
  });

  it("두 기록 자리가 연결로 같은 폴더를 가리키면 같은 파일을 한 번만 넣는다(짝 검토 3차 필수 2)", async () => {
    const base = join(root, "home");
    await put(join(base, ".gemini", "tmp", "a", "chats", "session-1.jsonl"));
    await mkdir(join(base, ".cache"), { recursive: true });
    await symlink(join(base, ".gemini"), join(base, ".cache", ".gemini"), process.platform === "win32" ? "junction" : "dir");
    const list = await listGeminiRecordFiles(geminiRecordHomes({}, base), null);
    expect(list.files.map((file) => file.sessionId)).toEqual(["session-1"]);
  });

  it(".project_root를 지금 읽지 못하면 프로젝트 폴더를 모르는 채로 세고, 그 파일을 읽지 못했다고 알린다. 볼 기록이 없는 폴더의 것은 알리지 않는다", async () => {
    const home = join(root, ".gemini");
    const session = join(home, "tmp", "app", "chats", "session-2026-11-10T01-00-aaaa1111.jsonl");
    await put(join(home, "tmp", "app", ".project_root"), "c:\\work\\app\n");
    await put(session);
    await put(join(session, "..", "parent-1", "agent-1.jsonl"));
    vi.mocked(fsp.readFile).mockRejectedValueOnce(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));
    const list = await listGeminiFiles(home, null);
    expect(list.files.map((file) => [file.kind, file.cwd, file.cwdUnread])).toEqual([["sub", null, true], ["main", null, true]]);
    const rootFile = join(home, "tmp", "app", ".project_root");
    expect([list.unreadableFiles, list.folders, list.unplaced]).toEqual([[rootFile], [], [rootFile]]);
    vi.mocked(fsp.readFile).mockRejectedValueOnce(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));
    expect(await listGeminiFiles(home, Date.now() + 60_000)).toMatchObject({ files: [], olderThanWindow: 2, unreadableFiles: [], folders: [], unplaced: [] });
    const read = await listGeminiFiles(home, null);
    expect([read.files.map((file) => [file.cwd, file.cwdUnread]), read.folders, read.unplaced]).toEqual([[["c:\\work\\app", false], ["c:\\work\\app", false]], ["c:\\work\\app"], []]);
  });

  it("기록을 읽지 못한 프로젝트도 .project_root에 적힌 폴더는 안다. 그것도 읽지 못했으면 그 파일을, 기록 폴더를 통째로 읽지 못했으면 그 폴더를 어느 프로젝트의 것인지 모르는 곳으로 낸다", async () => {
    const [home, sandbox] = [join(root, ".gemini"), join(root, ".cache", ".gemini")];
    const [rootFile, chats] = [".project_root", "chats"].map((name) => join(home, "tmp", "app", name)) as [string, string];
    await put(rootFile, "c:\\work\\app\n");
    await put(chats, "폴더가 아니다");
    expect(await listGeminiFiles(home, null)).toMatchObject({ unreadableDirs: [chats], unreadableFiles: [], folders: ["c:\\work\\app"], unplaced: [] });
    vi.mocked(fsp.readFile).mockRejectedValueOnce(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));
    expect(await listGeminiFiles(home, null)).toMatchObject({ unreadableDirs: [chats], unreadableFiles: [], folders: [], unplaced: [rootFile] });
    await put(join(sandbox, "tmp"), "폴더가 아니다");
    expect(await listGeminiRecordFiles([home, sandbox], null)).toMatchObject({ folders: ["c:\\work\\app"], unplaced: [join(sandbox, "tmp")] });
    // 크기를 보지 못한 기록 하나뿐이어도 같다. 표지와 기록의 크기를 차례로 보지 못한다
    await rm(chats);
    const session = join(chats, "session-2026-11-10T01-00-aaaaaaaa.jsonl");
    await put(session);
    for (let i = 0; i < 2; i++) vi.mocked(fsp.stat).mockRejectedValueOnce(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));
    expect(await listGeminiFiles(home, null)).toMatchObject({ files: [], unreadableFiles: [session], unplaced: [rootFile] });
  });

  it(".project_root가 없는 옛 해시 폴더의 세션은 프로젝트 폴더를 모른다. 읽지 못해서 모르는 것은 아니다", async () => {
    const home = join(root, ".gemini");
    await put(join(home, "tmp", "0123abcd", "chats", "session-x.jsonl"));
    const list = await listGeminiFiles(home, null);
    expect(list.files.map((file) => [file.cwd, file.cwdUnread])).toEqual([[null, false]]);
    expect(list.unreadableFiles).toEqual([]);
  });
});
