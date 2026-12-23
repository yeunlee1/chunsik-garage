// 2교시 제출 고정: 작성자 종료 뒤 허용 파일 전체를 한 시점의 묶음으로 복사·대조해 풀이 폴더 밖에 원자적으로 게시하고, 채점 직전에 다시 대조한다
import { createHash, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isHeldError, lstat, mkdir, readdir, readFile, realpath, rename, writeFile } from "../state/held.ts";

export interface FrozenEntry {
  path: string;
  /** 없던 파일이면 null이다 */
  size: number | null;
  sha256: string | null;
}

export interface FrozenManifest {
  files: FrozenEntry[];
  /** 항목 전체의 지문 */
  fingerprint: string;
}

export type FreezeOutcome =
  | { status: "frozen"; dir: string; manifest: FrozenManifest }
  | { status: "unmeasured"; reason: "writer_running" | "changed_during_freeze" | "special_file" | "outside_workspace" | "copy_mismatch" | "io_error" };

const hashOf = (body: Buffer): string => createHash("sha256").update(body).digest("hex");

export function manifestFingerprint(files: readonly FrozenEntry[]): string {
  const hash = createHash("sha256");
  for (const entry of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) hash.update(`${entry.path}\0${entry.size ?? "-"}\0${entry.sha256 ?? "-"}\n`);
  return hash.digest("hex");
}

type Snapshot = { status: "ok"; entries: { entry: FrozenEntry; body: Buffer | null }[] } | { status: "special_file" | "outside_workspace" | "io_error" };

/**
 * 허용 파일을 읽는다. 경로는 /로 정규화한 상대 경로이고, 파일과 그 위 폴더 어느 것도 링크(정션 포함)·특수 파일이면 거절한다.
 * 실제 경로가 풀이 폴더 밖이면 거절한다. 없는 파일은 없음으로 둔다.
 */
export async function snapshotAllowed(workspace: string, allowed: readonly string[]): Promise<Snapshot> {
  let root: string;
  try {
    // 작업 폴더 뿌리 자체가 링크(정션)면 따라가지 않는다
    const top = await lstat(workspace);
    if (top.isSymbolicLink() || !top.isDirectory()) return { status: "special_file" };
    root = await realpath(workspace);
  } catch {
    return { status: "io_error" };
  }
  const entries: { entry: FrozenEntry; body: Buffer | null }[] = [];
  for (const path of [...allowed].sort()) {
    const parts = path.split("/");
    if (parts.some((part) => part === "" || part === "." || part === "..")) return { status: "outside_workspace" };
    let missing = false;
    for (let depth = 1; depth <= parts.length; depth++) {
      const current = join(workspace, ...parts.slice(0, depth));
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          missing = true;
          break;
        }
        return { status: "io_error" };
      }
      if (info.isSymbolicLink()) return { status: "special_file" };
      if (depth < parts.length ? !info.isDirectory() : !info.isFile() || info.nlink > 1) return { status: "special_file" };
    }
    if (missing) {
      entries.push({ entry: { path, size: null, sha256: null }, body: null });
      continue;
    }
    const full = join(workspace, ...parts);
    try {
      const real = await realpath(full);
      const inside = relative(root, real);
      if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return { status: "outside_workspace" };
      const body = await readFile(full);
      entries.push({ entry: { path, size: body.length, sha256: hashOf(body) }, body });
    } catch {
      return { status: "io_error" };
    }
  }
  return { status: "ok", entries };
}

const sameEntries = (a: readonly FrozenEntry[], b: readonly FrozenEntry[]): boolean =>
  a.length === b.length && a.every((entry, index) => entry.path === b[index]!.path && entry.size === b[index]!.size && entry.sha256 === b[index]!.sha256);

export interface FreezeOptions {
  workspace: string;
  allowed: readonly string[];
  /** 감독자가 관리하는 작성자(응시 CLI)의 exit를 확인했는지 */
  writerExited: boolean;
  /** 게시할 곳(풀이 폴더 밖). 이 이름의 폴더가 원자적으로 생긴다 */
  dest: string;
  /** 복사를 마친 뒤 다시 읽기 전에 부른다. 시험에서 작성자의 늦은 쓰기를 흉내 낼 때만 쓴다 */
  afterCopy?: () => Promise<void>;
}

/**
 * 작성자가 끝난 것을 확인한 뒤에만 고정한다. 허용 파일 목록·길이·지문을 구하고 내용을 임시 폴더에 복사한 다음,
 * 원본 전체를 다시 읽어 처음 목록·지문과 복사본 전체를 대조한다. 모두 같을 때만 임시 폴더를 dest로 이름을 바꿔 한 묶음으로 게시한다.
 * 어긋나면 혼합본을 채점하지 않도록 미측정이다. 같은 계정의 의도적인 조작까지 막지는 못한다.
 */
export async function freezeSubmission(options: FreezeOptions): Promise<FreezeOutcome> {
  if (!options.writerExited) return { status: "unmeasured", reason: "writer_running" };
  const first = await snapshotAllowed(options.workspace, options.allowed);
  if (first.status !== "ok") return { status: "unmeasured", reason: first.status };
  const staging = `${options.dest}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    for (const { entry, body } of first.entries) {
      if (body === null) continue;
      await mkdir(dirname(join(staging, "files", entry.path)), { recursive: true });
      await writeFile(join(staging, "files", entry.path), body);
    }
    await options.afterCopy?.();
    const second = await snapshotAllowed(options.workspace, options.allowed);
    if (second.status !== "ok") return { status: "unmeasured", reason: second.status };
    const firstList = first.entries.map((item) => item.entry);
    if (!sameEntries(firstList, second.entries.map((item) => item.entry))) return { status: "unmeasured", reason: "changed_during_freeze" };
    for (const entry of firstList) {
      if (entry.sha256 === null) continue;
      const copied = await readFile(join(staging, "files", entry.path));
      if (copied.length !== entry.size || hashOf(copied) !== entry.sha256) return { status: "unmeasured", reason: "copy_mismatch" };
    }
    const manifest: FrozenManifest = { files: firstList, fingerprint: manifestFingerprint(firstList) };
    await mkdir(staging, { recursive: true });
    await writeFile(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    await mkdir(dirname(options.dest), { recursive: true });
    await rename(staging, options.dest);
    return { status: "frozen", dir: options.dest, manifest };
  } catch {
    return { status: "unmeasured", reason: "io_error" };
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface FrozenExpectation {
  /** 감독자가 고정할 때 따로 보관한 목록 지문 */
  fingerprint: string;
  /** 허용 파일 목록 */
  allowed: readonly string[];
}

/**
 * 채점 직전에 게시한 묶음을 다시 읽는다. 목록 지문이 감독자가 따로 보관한 지문과 같고, 목록이 허용 파일 전체이고,
 * 사본 폴더에 목록의 있는 파일만 보통 파일(하드 링크 아님)로 있으며 바이트가 맞을 때만 돌려준다. 어긋나면 null이다.
 */
export async function readFrozen(dir: string, expected: FrozenExpectation): Promise<{ manifest: FrozenManifest; files: Record<string, Buffer> } | null> {
  try {
    const top = await lstat(dir);
    if (top.isSymbolicLink() || !top.isDirectory()) return null;
    const manifestInfo = await lstat(join(dir, "manifest.json"));
    if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile() || manifestInfo.nlink > 1) return null;
    try {
      const filesInfo = await lstat(join(dir, "files"));
      if (filesInfo.isSymbolicLink() || !filesInfo.isDirectory()) return null;
    } catch (error) {
      if (isHeldError(error)) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as FrozenManifest;
    if (!Array.isArray(manifest.files) || manifestFingerprint(manifest.files) !== manifest.fingerprint || manifest.fingerprint !== expected.fingerprint) return null;
    const listed = manifest.files.map((entry) => entry.path);
    if (JSON.stringify(listed) !== JSON.stringify([...expected.allowed].sort())) return null;
    const present = await readTree(join(dir, "files"));
    if (present === null) return null;
    const expectedPresent = manifest.files.filter((entry) => entry.sha256 !== null).map((entry) => entry.path).sort();
    if (JSON.stringify(Object.keys(present).sort()) !== JSON.stringify(expectedPresent)) return null;
    const files: Record<string, Buffer> = {};
    for (const entry of manifest.files) {
      if (entry.sha256 === null) continue;
      const body = present[entry.path]!;
      if (body.length !== entry.size || hashOf(body) !== entry.sha256) return null;
      files[entry.path] = body;
    }
    return { manifest, files };
  } catch (error) {
    // 지금 읽지 못한 묶음을 어긋난 것으로 채점하지 않는다
    if (isHeldError(error)) throw error;
    return null;
  }
}

/** 사본 폴더의 보통 파일을 모두 읽는다(링크·하드 링크·특수 파일이 있으면 null) */
async function readTree(root: string): Promise<Record<string, Buffer> | null> {
  const out: Record<string, Buffer> = {};
  const walk = async (relativePath: string): Promise<boolean> => {
    let names: string[];
    try {
      names = await readdir(join(root, relativePath));
    } catch (error) {
      if (isHeldError(error)) throw error;
      return relativePath === "" && (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    for (const name of names) {
      const path = relativePath === "" ? name : `${relativePath}/${name}`;
      const info = await lstat(join(root, path));
      if (info.isSymbolicLink()) return false;
      if (info.isDirectory()) {
        if (!(await walk(path))) return false;
        continue;
      }
      if (!info.isFile() || info.nlink > 1) return false;
      out[path] = await readFile(join(root, path));
    }
    return true;
  };
  return (await walk("")) ? out : null;
}
