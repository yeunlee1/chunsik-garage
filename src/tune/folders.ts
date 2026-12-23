// 정비가 아는 작업 폴더. 한 번 안 것은 상태 폴더의 목록(tune/folders.json)에 남기고, Claude Code의 전역 파일과 플러그인의 설치 기록에 적힌 프로젝트와 함께 낸다(설계 16.4, 16.7, 19.1)
import { isAbsolute, join } from "node:path";
import { claudeHome } from "../adapters/claude/locate.ts";
import { unread } from "../core/readability.ts";
import { readClaudeJson } from "../scan/claude-json.ts";
import { isObject } from "../scan/json.ts";
import { installedPluginsPath, readPluginProjects } from "../scan/plugins.ts";
import { groupProjects, type ProjectContext } from "../scan/projects.ts";
import { mkdir, orBusy, readText } from "../state/held.ts";
import type { ToolPath } from "./still-on.ts";
import { TUNE_DIR, writeDurable } from "./work.ts";

/** 작업 기록에 넣지 않는다. 앞 버전은 작업 기록을 통째로 명령의 출력에 싣는다 */
export const FOLDERS_FILE = join(TUNE_DIR, "folders.json");

/** 적어 둔 목록. 없으면 비었고, 풀리지 않으면 null이다. 지금 읽지 못한 것이면 StateBusy를 낸다 */
async function savedFolders(stateDir: string): Promise<string[] | null> {
  const text = await readText(join(stateDir, FOLDERS_FILE));
  if (text === null) return [];
  try {
    const value: unknown = JSON.parse(text);
    const folders = isObject(value) ? value.folders : null;
    return Array.isArray(folders) && folders.every((path) => typeof path === "string") ? folders : null;
  } catch {
    return null;
  }
}

/**
 * 새로 안 작업 폴더와 그 프로젝트의 뿌리를 목록에 더한다. 떼어 낸 작업 사본(워크트리)은 일이 끝나면 지우거나 옮기고, 그 뒤에는 그 폴더에서 본 저장소를 찾지 못한다(짝 11차).
 * 풀리지 않는 목록은 무엇이 들었는지 몰라 덮어쓰지 않는다. 지금 쓰지 못하면 StateBusy를 낸다
 */
export async function rememberFolders(stateDir: string, found: readonly string[], context: ProjectContext): Promise<void> {
  const saved = await savedFolders(stateDir);
  if (saved === null) return;
  const known = [...found, ...(await groupProjects(found, context)).flatMap(({ kind, root }) => (kind === "git" ? [root] : []))];
  if (known.every((path) => saved.includes(path))) return;
  const folders = [...new Set([...saved, ...known])].sort();
  await orBusy(async () => {
    await mkdir(join(stateDir, TUNE_DIR), { recursive: true });
    await writeDurable(join(stateDir, FOLDERS_FILE), `${JSON.stringify({ folders }, null, 2)}\n`);
  });
}

export interface KnownFolders {
  /** 적어 둔 목록과, 전역 파일과 플러그인의 설치 기록에 적힌 프로젝트 */
  folders: string[];
  /** 그 가운데 읽지 못한 파일. 여기에만 적힌 프로젝트가 있을 수 있다. 그 프로젝트가 다시 켜거나 함께 꺼지는 것은 Claude Code의 것이다 */
  unread: ToolPath[];
}

/** 세 도구의 기록이 없어도 아는 작업 폴더 */
export async function knownFolders({ stateDir, env, homedir }: { stateDir: string; env: Record<string, string | undefined>; homedir: string }): Promise<KnownFolders> {
  const saved = await savedFolders(stateDir);
  const folders = [...(saved ?? [])];
  const missed = saved === null ? [join(stateDir, FOLDERS_FILE)] : [];
  const home = claudeHome(env, homedir);
  // 전역 파일의 자리는 설정 폴더를 정해 쓰는지에 따라 둘이다(claudeJsonPath). 같은 설정 폴더를 어느 쪽으로 열었든 그 프로젝트의 설정이 듣는다
  for (const path of new Set([homedir, home].map((dir) => join(dir, ".claude.json")))) {
    const { status, projects } = await readClaudeJson(path);
    if (unread(status)) missed.push(path);
    folders.push(...projects.map(({ key }) => key).filter((key) => isAbsolute(key)));
  }
  const { file, paths } = await readPluginProjects(home);
  if (unread(file)) missed.push(installedPluginsPath(home));
  folders.push(...paths.filter((path) => isAbsolute(path)));
  return { folders: [...new Set(folders)], unread: missed.map((path) => ({ tool: "claude-code", path })) };
}
