// 제미나이 CLI 기록 폴더를 찾고, 수집 구간에 걸리는 세션 파일(주 세션과 하위 에이전트 세션)의 목록을 정규화한 경로 차례로 만든다. 자리는 공개 소스 v0.68.0의 config/storage.ts·services/chatRecordingService.ts다(설계 「0.4.0에서 정한 것」)
import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { normalizePath } from "../claude/locate.ts";
import type { SessionKind } from "../types.ts";

export interface GeminiLogFile {
  path: string;
  normPath: string;
  size: number;
  mtimeMs: number;
  /** 파일 이름에서 뺀 식별자. 세션 정보 줄에 sessionId가 없을 때 쓴다 */
  sessionId: string;
  kind: SessionKind;
  parentSessionId: string | null;
  /** 기록 폴더의 .project_root에 적힌 프로젝트 폴더. 옛 해시 폴더처럼 적힌 것이 없으면 null이다 */
  cwd: string | null;
  /** .project_root가 있는데 지금 읽지 못해 cwd가 null이다. 적힌 것이 없는 것과 다르다 */
  cwdUnread: boolean;
  /** 옛 꼴(메시지 목록이 든 JSON 한 덩어리, .json)이다 */
  legacy: boolean;
  /** 같은 파일을 가리는 열쇠. 장치와 파일 번호이고, 파일 번호를 모르면 정규화한 경로다. 연결로 두 자리에 보이는 같은 파일을 한 번만 넣는 데 쓴다 */
  identity: string;
}

export interface GeminiFileList {
  /** 기록 폴더(tmp)를 찾았다 */
  tmpFound: boolean;
  files: GeminiLogFile[];
  /** 수정 시각이 아래 경계보다 앞서 열지 않은 파일의 수 */
  olderThanWindow: number;
  /** 목록을 읽지 못해 안을 모르는 폴더(설계 9.8) */
  unreadableDirs: string[];
  /** 목록에는 있지만 크기와 수정 시각을 보지 못한 파일과, 읽지 못해 그 폴더의 기록이 어느 프로젝트의 것인지 모르는 .project_root */
  unreadableFiles: string[];
  /** 기록 폴더에 적힌 프로젝트 폴더 모두. 그 안의 기록을 읽지 못했어도 든다 */
  folders: string[];
  /** 읽지 못해 어느 프로젝트의 기록인지 모르는 곳. 기록 폴더(tmp) 전체이거나 .project_root다 */
  unplaced: string[];
}

/** 제미나이 CLI의 전역 폴더. GEMINI_CLI_HOME이 있으면 그 아래, 없으면 홈 아래의 .gemini다(소스 utils/paths.ts의 homedir, config/storage.ts의 getGlobalGeminiDir) */
export function geminiHome(env: Record<string, string | undefined>, homedir: string): string {
  const fromEnv = env.GEMINI_CLI_HOME?.trim();
  return join(fromEnv ? resolve(fromEnv) : homedir, ".gemini");
}

/**
 * 제미나이 기록이 놓이는 곳들. 보통은 전역 폴더(<홈>/.gemini)이고, macOS의 sandbox-exec 샌드박스에서 돌린 세션은 <홈>/.cache/.gemini에 기록이 남는다(설정은 그대로 <홈>/.gemini다).
 * 점검하는 프로세스는 그 세션의 SANDBOX 값을 모르므로 둘 다 본다. 홈은 GEMINI_CLI_HOME이 있으면 그것이다(공개 소스 config/storage.ts의 getGlobalRuntimeDir, utils/paths.ts의 homedir)
 */
export function geminiRecordHomes(env: Record<string, string | undefined>, homedir: string): string[] {
  const fromEnv = env.GEMINI_CLI_HOME?.trim();
  const base = fromEnv ? resolve(fromEnv) : homedir;
  return [join(base, ".gemini"), join(base, ".cache", ".gemini")];
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
const MAIN_FILE = /^session-.*\.(jsonl|json)$/;
const PROJECT_ROOT_FILE = ".project_root";
/** .project_root는 경로 하나다. 터무니없이 크면 읽지 않는다 */
const PROJECT_ROOT_MAX = 4096;

/** 기록 폴더에 적힌 프로젝트 폴더. 적힌 것이 없으면 cwd가 null이고, 파일이 있는데 읽지 못했으면 unread다 */
async function projectRootOf(path: string): Promise<{ cwd: string | null; unread: boolean }> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > PROJECT_ROOT_MAX) return { cwd: null, unread: false };
    const text = (await readFile(path, "utf8")).trim();
    return { cwd: text === "" ? null : text, unread: false };
  } catch (error) {
    return { cwd: null, unread: !isMissing(error) };
  }
}

/**
 * 기록 파일의 목록. tmp/<프로젝트>/chats/session-*.jsonl(옛 꼴은 .json)이 주 세션이고, tmp/<프로젝트>/chats/<부모 세션 ID>/*.jsonl이 하위 에이전트 세션이다.
 * minMtimeMs보다 오래 고치지 않은 파일은 열지 않는다
 */
export async function listGeminiFiles(home: string, minMtimeMs: number | null): Promise<GeminiFileList> {
  const tmp = join(home, "tmp");
  const files: GeminiLogFile[] = [];
  const unreadableDirs: string[] = [];
  const unreadableFiles: string[] = [];
  const folders: string[] = [];
  const unplaced: string[] = [];
  let olderThanWindow = 0;

  let projectEntries;
  try {
    projectEntries = await readdir(tmp, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return { tmpFound: false, files: [], olderThanWindow: 0, unreadableDirs: [], unreadableFiles: [], folders: [], unplaced: [] };
    return { tmpFound: true, files: [], olderThanWindow: 0, unreadableDirs: [tmp], unreadableFiles: [], folders: [], unplaced: [tmp] };
  }

  const consider = async (path: string, entry: Omit<GeminiLogFile, "path" | "normPath" | "size" | "mtimeMs" | "identity">): Promise<void> => {
    try {
      const info = await stat(path);
      if (minMtimeMs !== null && info.mtimeMs < minMtimeMs) {
        olderThanWindow++;
        return;
      }
      // Windows의 파일 번호는 수로 읽으면 잘려 다른 파일이 같아질 수 있어 큰 수로 읽는다
      const big = await stat(path, { bigint: true });
      const identity = big.ino !== 0n ? `${big.dev}:${big.ino}` : normalizePath(path);
      files.push({ path, normPath: normalizePath(path), size: info.size, mtimeMs: info.mtimeMs, identity, ...entry });
    } catch {
      unreadableFiles.push(path);
    }
  };

  for (const project of projectEntries) {
    if (!project.isDirectory()) continue;
    const projectDir = join(tmp, project.name);
    const chats = join(projectDir, "chats");
    const listed = files.length;
    const unseen = unreadableDirs.length + unreadableFiles.length;
    let entries: Dirent[] = [];
    try {
      entries = await readdir(chats, { withFileTypes: true });
    } catch (error) {
      // 기록이 없는 프로젝트 폴더(검사점, 로그만 있는 것)는 chats가 없다
      if (isMissing(error)) continue;
      unreadableDirs.push(chats);
    }
    const rootFile = join(projectDir, PROJECT_ROOT_FILE);
    const { cwd, unread } = await projectRootOf(rootFile);
    if (cwd !== null) folders.push(cwd);
    const names = new Set(entries.map((entry) => entry.name));
    for (const entry of entries) {
      if (entry.isFile() && MAIN_FILE.test(entry.name)) {
        const legacy = entry.name.endsWith(".json");
        // 옛 꼴을 이어서 쓰면 제미나이가 같은 이름의 .jsonl로 모두 옮겨 적고 옛 파일을 남긴다. 둘 다 읽으면 같은 세션을 두 번 센다(소스 chatRecordingService.ts의 initialize)
        if (legacy && names.has(`${entry.name}l`)) continue;
        await consider(join(chats, entry.name), { sessionId: entry.name.slice(0, entry.name.lastIndexOf(".")), kind: "main", parentSessionId: null, cwd, cwdUnread: unread, legacy });
        continue;
      }
      if (!entry.isDirectory()) continue;
      const subDir = join(chats, entry.name);
      let subs;
      try {
        subs = await readdir(subDir, { withFileTypes: true });
      } catch {
        unreadableDirs.push(subDir);
        continue;
      }
      for (const sub of subs) {
        if (sub.isFile() && sub.name.endsWith(".jsonl")) {
          await consider(join(subDir, sub.name), { sessionId: sub.name.slice(0, -".jsonl".length), kind: "sub", parentSessionId: entry.name, cwd, cwdUnread: unread, legacy: false });
        }
      }
    }
    if (unread && (files.length > listed || unreadableDirs.length + unreadableFiles.length > unseen)) unplaced.push(rootFile);
    if (unread && files.length > listed) unreadableFiles.push(rootFile);
  }

  files.sort((a, b) => (a.normPath < b.normPath ? -1 : a.normPath > b.normPath ? 1 : 0));
  unreadableDirs.sort();
  unreadableFiles.sort();
  return { tmpFound: true, files, olderThanWindow, unreadableDirs, unreadableFiles, folders, unplaced };
}

/** 여러 기록 자리(geminiRecordHomes)의 목록을 합친다. 같은 파일(장치와 파일 번호, 연결로 두 자리에 보여도 하나)은 한 번만 넣고, 결과는 정규화한 경로 차례다 */
export async function listGeminiRecordFiles(homes: readonly string[], minMtimeMs: number | null): Promise<GeminiFileList> {
  const merged: GeminiFileList = { tmpFound: false, files: [], olderThanWindow: 0, unreadableDirs: [], unreadableFiles: [], folders: [], unplaced: [] };
  const seen = new Set<string>();
  for (const home of homes) {
    const list = await listGeminiFiles(home, minMtimeMs);
    merged.tmpFound ||= list.tmpFound;
    merged.olderThanWindow += list.olderThanWindow;
    merged.unreadableDirs.push(...list.unreadableDirs);
    merged.unreadableFiles.push(...list.unreadableFiles);
    merged.folders.push(...list.folders);
    merged.unplaced.push(...list.unplaced);
    for (const file of list.files) {
      if (seen.has(file.identity)) continue;
      seen.add(file.identity);
      merged.files.push(file);
    }
  }
  merged.files.sort((a, b) => (a.normPath < b.normPath ? -1 : a.normPath > b.normPath ? 1 : 0));
  merged.unreadableDirs.sort();
  merged.unreadableFiles.sort();
  return merged;
}
