// 작업 폴더의 목록에 더하는 것과, Claude Code의 전역 파일에서 프로젝트를 읽는 것을 임시 폴더에서 시험한다(설계 16.4, 16.7)
import { readFile, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FOLDERS_FILE, knownFolders, rememberFolders } from "../../src/tune/folders.ts";
import { makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

let root: string;
beforeEach(async () => {
  root = await makeTemp();
});
afterEach(async () => removeTemp(root));

it("새로 안 것만 목록에 더하고 알던 것은 남긴다. 더할 것이 없으면 다시 쓰지 않는다", async () => {
  const file = join(root, FOLDERS_FILE);
  const saved = async (): Promise<unknown> => JSON.parse(await readFile(file, "utf8"));
  await rememberFolders(root, []);
  await expect(stat(file)).rejects.toThrow();
  await rememberFolders(root, ["/b", "/a", "/b"]);
  expect(await saved()).toEqual({ folders: ["/a", "/b"] });
  await utimes(file, 1000, 1000);
  await rememberFolders(root, ["/a"]);
  expect((await stat(file)).mtimeMs).toBe(1_000_000);
  await rememberFolders(root, ["/c"]);
  expect(await saved()).toEqual({ folders: ["/a", "/b", "/c"] });
});

it("전역 파일의 절대 경로만 작업 폴더로 본다. 두 자리의 것과 목록을 합치고, 겹치는 것은 하나다", async () => {
  const [a, b, c] = ["a", "b", "c"].map((name) => join(root, "work", name)) as [string, string, string];
  const projects = (...paths: string[]): string => JSON.stringify({ projects: Object.fromEntries(paths.map((path) => [path, {}])) });
  await put(join(root, "home", ".claude.json"), projects(a, "work/a", ""));
  await put(join(root, "home", ".claude", ".claude.json"), projects(a, b));
  await rememberFolders(root, [b, c]);
  const known = await knownFolders({ stateDir: root, env: {}, homedir: join(root, "home") });
  expect([known.folders.sort(), known.unread]).toEqual([[a, b, c], []]);
});
