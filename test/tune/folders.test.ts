// 작업 폴더의 목록에 더하는 것과, Claude Code의 전역 파일에서 프로젝트를 읽는 것을 임시 폴더에서 시험한다(설계 16.4, 16.7)
import { mkdir, readFile, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ProjectContext } from "../../src/scan/projects.ts";
import { FOLDERS_FILE, knownFolders, rememberFolders } from "../../src/tune/folders.ts";
import { makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

let root: string;
let context: ProjectContext;
beforeEach(async () => {
  root = await makeTemp();
  context = { homedir: join(root, "home"), tmpdir: join(root, "os-tmp"), platform: process.platform };
});
afterEach(async () => removeTemp(root));

it("새로 안 것만 목록에 더하고 알던 것은 남긴다. 더할 것이 없으면 다시 쓰지 않는다", async () => {
  const file = join(root, FOLDERS_FILE);
  const saved = async (): Promise<unknown> => JSON.parse(await readFile(file, "utf8"));
  await rememberFolders(root, [], context);
  await expect(stat(file)).rejects.toThrow();
  await rememberFolders(root, ["/b", "/a", "/b"], context);
  expect(await saved()).toEqual({ folders: ["/a", "/b"] });
  await utimes(file, 1000, 1000);
  await rememberFolders(root, ["/a"], context);
  expect((await stat(file)).mtimeMs).toBe(1_000_000);
  await rememberFolders(root, ["/c"], context);
  expect(await saved()).toEqual({ folders: ["/a", "/b", "/c"] });
  // 저장소 안의 폴더나 떼어 낸 작업 사본이면 그 뿌리도 남긴다
  const [inside, copy, repo] = [join(root, "work", "repo", "src"), join(root, "work", "copy"), join(root, "work", "repo")];
  const git = join(repo, ".git", "worktrees", "copy");
  await put(join(git, "commondir"), "../..\n");
  await put(join(copy, ".git"), `gitdir: ${git}\n`);
  await rememberFolders(root, [copy], context);
  expect(await saved()).toEqual({ folders: ["/a", "/b", "/c", copy, repo] });
  await mkdir(inside);
  await rememberFolders(root, [inside], context);
  expect(await saved()).toEqual({ folders: ["/a", "/b", "/c", copy, repo, inside] });
});

it("전역 파일의 절대 경로만 작업 폴더로 본다. 두 자리의 것과 목록을 합치고, 겹치는 것은 하나다", async () => {
  const [a, b, c] = ["a", "b", "c"].map((name) => join(root, "work", name)) as [string, string, string];
  const projects = (...paths: string[]): string => JSON.stringify({ projects: Object.fromEntries(paths.map((path) => [path, {}])) });
  await put(join(root, "home", ".claude.json"), projects(a, "work/a", ""));
  await put(join(root, "home", ".claude", ".claude.json"), projects(a, b));
  await rememberFolders(root, [b, c], context);
  const known = await knownFolders({ stateDir: root, env: {}, homedir: join(root, "home") });
  expect([known.folders.sort(), known.unread]).toEqual([[a, b, c], []]);
});

it("플러그인의 설치 기록에 적힌 프로젝트도 작업 폴더로 본다. 읽지 못하면 알린다. 설정 폴더를 정해 쓰면 그 폴더의 것을 본다", async () => {
  const [a, b] = [join(root, "work", "a"), join(root, "work", "b")];
  const home = join(root, "home");
  const look = async (env: Record<string, string> = {}) => {
    const { folders, unread } = await knownFolders({ stateDir: root, env, homedir: home });
    return [folders, unread];
  };
  const file = join(home, ".claude", "plugins", "installed_plugins.json");
  const installs = (...projectPaths: unknown[]): string => JSON.stringify({ version: 2, plugins: { "one@m": projectPaths.map((projectPath) => ({ scope: "project", projectPath, installPath: "/x" })), "two@m": [{ scope: "user", installPath: "/y" }], "tool@builtin": [{ scope: "local", projectPath: a }] } });
  expect(await look()).toEqual([[], []]);
  await put(file, installs(b, b, "work/a", 1, null));
  expect(await look()).toEqual([[b, a], []]);
  for (const text of ["{", "[]", "{}", '{"plugins":[]}']) {
    await put(file, text);
    expect(await look(), text).toEqual([[], [{ tool: "claude-code", path: file }]]);
  }
  await put(file, '{"plugins":{"one@m":{"projectPath":"/a"},"two@m":[null,1]}}');
  expect(await look()).toEqual([[], []]);
  const other = join(root, "other");
  await put(join(other, "plugins", "installed_plugins.json"), installs(a));
  expect(await look({ CLAUDE_CONFIG_DIR: other })).toEqual([[a], []]);
});
