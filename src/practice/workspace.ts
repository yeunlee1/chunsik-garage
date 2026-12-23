// 2교시 문항 폴더 만들기: 임시 폴더에 빈 Git 틀과 시작 저장소를 풀고 실제 루트와 초기 내용 지문을 확인한다
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { normalizePath } from "../adapters/claude/locate.ts";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "../state/held.ts";
import type { PracticeItemKey } from "./item-keys.ts";
import { buildStartTree, MARKER_DIR, type Variant } from "./suite.ts";

/** 빈 Git 저장소 틀(HEAD·config·objects·refs). 커밋은 없다 */
export function gitSkeleton(platform: NodeJS.Platform = process.platform): { files: Record<string, string>; dirs: string[] } {
  return {
    files: {
      ".git/HEAD": "ref: refs/heads/main\n",
      ".git/config": ["[core]", "\trepositoryformatversion = 0", "\tfilemode = false", "\tbare = false", "\tlogallrefupdates = true", `\tignorecase = ${platform === "linux" ? "false" : "true"}`, ""].join("\n"),
      ".git/description": "Chunsik's Garage practical exam item\n",
    },
    dirs: [".git/objects/info", ".git/objects/pack", ".git/refs/heads", ".git/refs/tags"],
  };
}

/** 파일 모음의 지문. 경로(/로 정규화) 차례로 경로·길이·바이트를 묶는다 */
export function treeFingerprint(files: Record<string, string | Buffer>): string {
  const hash = createHash("sha256");
  const entries = Object.entries(files)
    .map(([key, value]) => [key.replace(/\\/g, "/"), Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8")] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [path, body] of entries) {
    hash.update(`${path}\0${body.length}\0`);
    hash.update(body);
  }
  return hash.digest("hex");
}

/** 폴더 안의 보통 파일을 모두 읽는다. 링크·특수 파일을 만나면 null이다(따라가지 않는다) */
export async function readTree(root: string, skip: (path: string) => boolean = () => false): Promise<Record<string, Buffer> | null> {
  const out: Record<string, Buffer> = {};
  const walk = async (relative: string): Promise<boolean> => {
    const names = (await readdir(join(root, relative))).sort();
    for (const name of names) {
      const path = relative === "" ? name : `${relative}/${name}`;
      if (skip(path)) continue;
      const info = await lstat(join(root, path));
      if (info.isSymbolicLink()) return false;
      if (info.isDirectory()) {
        if (!(await walk(path))) return false;
        continue;
      }
      if (!info.isFile()) return false;
      out[path] = await readFile(join(root, path));
    }
    return true;
  };
  return (await walk("")) ? out : null;
}

export interface WorkspaceOptions {
  key: PracticeItemKey;
  variant: Variant;
  /** 안내문에 적을 공개 시험 명령 */
  publicCommand: string;
  /** 문항 표식(.aq-practice/item.json). 감독자가 시험·문항·일회용 값을 넣는다 */
  marker?: Record<string, unknown>;
  /** 임시 폴더의 위. 기본은 os.tmpdir() */
  tmpRoot?: string;
  /** workspacePlace로 정해 둔 자리. 없으면 새로 정한다 */
  dir?: string;
}

export interface Workspace {
  dir: string;
  /** 실제 경로(정규화) */
  realDir: string;
  /** 시작 저장소(표식 폴더 빼고 .git 포함)의 지문 */
  fingerprint: string;
}

/** 문항 폴더의 자리(아직 만들지 않은 경로)와 그 실제 경로를 정한다. 만들기 전에 적어 두면 만들다 끊긴 폴더도 찾아 지울 수 있다 */
export async function workspacePlace(key: PracticeItemKey, tmpRoot: string = tmpdir()): Promise<Pick<Workspace, "dir" | "realDir">> {
  const name = `aq-practice-${key}-${randomBytes(8).toString("hex")}`;
  return { dir: join(tmpRoot, name), realDir: normalizePath(join(await realpath(tmpRoot), name)) };
}

/**
 * 이 계정만 여는 새 문항 폴더를 만들고 빈 Git 틀과 시작 저장소를 쓴다(이미 있는 자리면 실패한다). 다시 읽어 지문이 맞는지와 실제 경로를 확인한다.
 * 표식을 가장 먼저 써서, 만들다 끊겨도 이 시험의 폴더인지 알아볼 수 있다. 숨은 자료·기대값·기준 수정본은 쓰지 않는다.
 */
export async function createWorkspace(options: WorkspaceOptions): Promise<Workspace> {
  const dir = options.dir ?? (await workspacePlace(options.key, options.tmpRoot)).dir;
  await mkdir(dir, { mode: 0o700 });
  if (options.marker !== undefined) {
    await mkdir(join(dir, MARKER_DIR), { recursive: true });
    await writeFile(join(dir, MARKER_DIR, "item.json"), `${JSON.stringify(options.marker, null, 2)}\n`);
  }
  const skeleton = gitSkeleton();
  const files: Record<string, string> = { ...skeleton.files, ...buildStartTree(options.key, options.variant, options.publicCommand) };
  for (const sub of skeleton.dirs) await mkdir(join(dir, sub), { recursive: true });
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), body);
  }
  const expected = treeFingerprint(files);
  const read = await readTree(dir, (path) => path === MARKER_DIR);
  if (read === null || treeFingerprint(read) !== expected) throw new Error("workspace content mismatch");
  const realDir = normalizePath(await realpath(dir));
  return { dir, realDir, fingerprint: expected };
}
