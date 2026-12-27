// Claude Code 기록 폴더를 찾고, 수집 구간에 걸리는 세션 파일(주 세션과 하위 세션)의 목록을 정규화한 경로 차례로 만든다(설계 9.1, 9.2)
import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { SessionKind } from "../types.ts";

export interface LogFile {
  path: string;
  normPath: string;
  size: number;
  mtimeMs: number;
  sessionId: string;
  kind: SessionKind;
  parentSessionId: string | null;
}

export interface FileList {
  projectsFound: boolean;
  files: LogFile[];
  /** 수정 시각이 아래 경계보다 앞서 열지 않은 파일의 수 */
  olderThanWindow: number;
  /** 목록을 읽지 못해 안을 모르는 폴더(설계 9.8) */
  unreadableDirs: string[];
  /** 목록에는 있지만 크기와 수정 시각을 보지 못한 파일 */
  unreadableFiles: string[];
}

export function claudeHome(env: Record<string, string | undefined>, homedir: string): string {
  const fromEnv = env.CLAUDE_CONFIG_DIR?.trim();
  return fromEnv ? resolve(fromEnv) : join(homedir, ".claude");
}

/** Claude Code의 전역 파일(MCP 서버와 도구의 집계). 설정 폴더를 정해 쓰면(기본 폴더를 적어도) 그 폴더 안의 것이고, 정하지 않으면 홈의 것이다 */
export function claudeJsonPath(env: Record<string, string | undefined>, homedir: string): string {
  return join(env.CLAUDE_CONFIG_DIR?.trim() ? claudeHome(env, homedir) : homedir, ".claude.json");
}

export function normalizePath(path: string, platform: NodeJS.Platform = process.platform): string {
  const absolute = resolve(path).replace(/\\/g, "/");
  return platform === "win32" ? absolute.toLowerCase() : absolute;
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/** 하위 세션의 기록이나 그 기록이 든 폴더의 경로이면 부모 세션 ID다. 아니면 null */
export function parentSessionOf(home: string, path: string): string | null {
  const [, session, folder] = relative(join(home, "projects"), path).split(sep);
  return folder === "subagents" ? session! : null;
}

/** isExam: 세션 ID(하위 세션이면 부모 세션 ID)가 2교시 시험 세션인지. 구간보다 오래된 시험 기록은 오래된 파일 수에 세지 않는다 */
export async function listClaudeFiles(home: string, minMtimeMs: number | null, isExam?: (sessionId: string) => boolean): Promise<FileList> {
  const projects = join(home, "projects");
  const files: LogFile[] = [];
  const unreadableDirs: string[] = [];
  const unreadableFiles: string[] = [];
  let olderThanWindow = 0;

  let projectEntries;
  try {
    projectEntries = await readdir(projects, { withFileTypes: true });
  } catch (error) {
    // 폴더가 없으면 기록이 없는 것이다. 그 밖의 오류(권한, 폴더가 아님 등)는 읽지 못한 것으로 알린다(설계 20.1).
    if (isMissing(error)) return { projectsFound: false, files: [], olderThanWindow: 0, unreadableDirs: [], unreadableFiles: [] };
    return { projectsFound: true, files: [], olderThanWindow: 0, unreadableDirs: [projects], unreadableFiles: [] };
  }

  const consider = async (path: string, sessionId: string, kind: SessionKind, parentSessionId: string | null): Promise<void> => {
    try {
      const info = await stat(path);
      if (minMtimeMs !== null && info.mtimeMs < minMtimeMs) {
        // 구간 밖에서 바뀌지 않은 시험 기록은 이어 쓰이지 않은 것이라 볼 것이 없다. 볼 수 있는 날짜 범위도 바꾸지 않게 세지 않는다
        if (isExam?.(parentSessionId ?? sessionId) !== true) olderThanWindow++;
        return;
      }
      files.push({ path, normPath: normalizePath(path), size: info.size, mtimeMs: info.mtimeMs, sessionId, kind, parentSessionId });
    } catch {
      unreadableFiles.push(path);
    }
  };

  /** 하위 세션의 폴더에 든 것. 폴더가 없으면 비었고, 그 밖에 읽지 못하면 읽지 못한 폴더로 남긴다 */
  const inside = async (dir: string): Promise<Dirent[]> => {
    try {
      return await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (!isMissing(error)) unreadableDirs.push(dir);
      return [];
    }
  };

  for (const project of projectEntries) {
    if (!project.isDirectory()) continue;
    const projectDir = join(projects, project.name);
    let entries;
    try {
      entries = await readdir(projectDir, { withFileTypes: true });
    } catch {
      unreadableDirs.push(projectDir);
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        await consider(join(projectDir, entry.name), entry.name.slice(0, -".jsonl".length), "main", null);
        continue;
      }
      if (!entry.isDirectory()) continue;
      const subDir = join(projectDir, entry.name, "subagents");
      const considerSub = (dir: string, name: string): Promise<void> => consider(join(dir, name), name.slice(0, -".jsonl".length), "sub", entry.name);
      for (const sub of await inside(subDir)) {
        if (sub.isFile() && sub.name.endsWith(".jsonl")) await considerSub(subDir, sub.name);
        if (sub.name !== "workflows") continue;
        // 워크플로가 부른 하위 에이전트의 기록은 실행마다 폴더가 따로 있다. 같은 폴더의 journal.jsonl은 대화가 아니라 진행 기록이다
        for (const run of await inside(join(subDir, "workflows"))) {
          if (!run.isDirectory()) continue;
          const runDir = join(subDir, "workflows", run.name);
          for (const log of await inside(runDir)) if (log.isFile() && /^agent-.*\.jsonl$/.test(log.name)) await considerSub(runDir, log.name);
        }
      }
    }
  }

  files.sort((a, b) => (a.normPath < b.normPath ? -1 : a.normPath > b.normPath ? 1 : 0));
  unreadableDirs.sort();
  unreadableFiles.sort();
  return { projectsFound: true, files, olderThanWindow, unreadableDirs, unreadableFiles };
}
