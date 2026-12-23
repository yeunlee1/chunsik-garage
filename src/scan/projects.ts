// 작업 폴더에서 프로젝트를 정한다. 위로 올라가며 처음 만나는 깃 저장소의 뿌리이고, 따로 떼어 낸 작업 폴더(워크트리)는 본 저장소로 묶으며, 깃이 아니면 작업 폴더 자체다. 프로젝트로 보지 않는 폴더를 가른다(설계 10)
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { normalizePath } from "../adapters/claude/locate.ts";
import { entryInfo, readText } from "./fs.ts";

export interface ProjectContext {
  homedir: string;
  tmpdir: string;
  /** tmpdir의 실제 경로. 환경 변수는 임시 폴더를 짧은 이름이나 링크로 적고(Windows의 RUNNER~1, macOS의 /var) 도구의 기록은 실제 경로로 적을 수 있다. 없으면 tmpdir만 본다 */
  realTmpdir?: string | null;
  platform: NodeJS.Platform;
}

export interface ProjectRef {
  /** 프로젝트 뿌리(정규화하지 않은 절대 경로) */
  root: string;
  normRoot: string;
  kind: "git" | "folder";
  /** 작업 폴더가 지금 PC에 있는지. 없으면 깃 뿌리를 찾지 못해 작업 폴더 자체가 프로젝트다 */
  exists: boolean;
  /** 프로젝트로 보지 않는 폴더(홈 자체, 바탕화면·문서·내려받기 자체, OS 임시 폴더 아래, 드라이브의 뿌리) */
  excluded: boolean;
  /** 이 프로젝트로 묶인 작업 폴더(정규화, 차례대로) */
  cwds: string[];
  /** 본 저장소를 가리키는 파일(떼어 낸 작업 폴더의 .git과 그것이 가리키는 commondir) 가운데 지금 읽지 못한 것. 있으면 그 작업 폴더를 프로젝트로 보았고 본 저장소가 따로 있을 수 있다 */
  rootUnread: string | null;
}

/** 위로 올라가며 처음 만나는, .git을 둔 폴더(dir)와 그 저장소의 뿌리(root). 떼어 낸 작업 폴더(워크트리)만 둘이 다르다 */
interface GitRoot {
  dir: string;
  root: string;
  unread: string | null;
}

/** .git 파일이 가리키는 깃 폴더의 commondir를 따라가 본 저장소의 뿌리를 찾는다. 하위 모듈처럼 commondir가 없으면 그 폴더(dir)가 뿌리다. */
async function rootFromGitFile(dir: string, dotGit: string): Promise<GitRoot> {
  const own = (unread: string | null = null): GitRoot => ({ dir, root: dir, unread });
  const text = await readText(dotGit);
  if (text.status !== "ok") return own(text.status === "unreadable" ? dotGit : null);
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text.text);
  if (match === null) return own();
  const gitDir = isAbsolute(match[1]!) ? match[1]! : resolve(dir, match[1]!);
  const pointer = join(gitDir, "commondir");
  const common = await readText(pointer);
  if (common.status !== "ok") return own(common.status === "unreadable" ? pointer : null);
  const commonDir = resolve(gitDir, common.text.trim());
  return parse(commonDir).base.toLowerCase() === ".git" ? { dir, root: dirname(commonDir), unread: null } : own();
}

async function gitRootFrom(start: string): Promise<GitRoot | null> {
  let dir = start;
  for (;;) {
    const dotGit = join(dir, ".git");
    const info = await entryInfo(dotGit);
    if (info.exists && info.isDir) return { dir, root: dir, unread: null };
    if (info.exists && info.isFile) return rootFromGitFile(dir, dotGit);
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const under = (path: string, base: string): boolean => path === base || path.startsWith(base.endsWith("/") ? base : `${base}/`);

const inTemp = (path: string, { tmpdir, realTmpdir, platform }: ProjectContext): boolean => [tmpdir, realTmpdir ?? tmpdir].some((temp) => under(normalizePath(path, platform), normalizePath(temp, platform)));

/** 프로젝트로 보지 않는 폴더인지 본다. 경로는 프로젝트의 뿌리를 정규화한 것이다. */
export function isExcludedFolder(normRoot: string, context: ProjectContext): boolean {
  const specials = [context.homedir, join(context.homedir, "Desktop"), join(context.homedir, "Documents"), join(context.homedir, "Downloads")].map((path) => normalizePath(path, context.platform));
  const driveRoot = /^[a-z]:\/?$/i.test(normRoot) || normRoot === "/";
  return specials.includes(normRoot) || driveRoot || inTemp(normRoot, context);
}

/**
 * 작업 폴더가 드는 프로젝트의 뿌리. 임시 폴더에서 연 세션은 프로젝트에서 빼므로(설계 10) 임시 폴더 밖의 저장소로 묶지 않는다.
 * 묶으면 그 저장소에서 연 다른 세션의 프로젝트까지 함께 빠진다(짝 10차)
 */
function projectRoot(cwd: string, git: GitRoot | null, context: ProjectContext): string {
  if (git === null) return cwd;
  if (!inTemp(cwd, context)) return git.root;
  return inTemp(git.dir, context) ? git.dir : cwd;
}

export async function resolveProject(cwd: string, context: ProjectContext): Promise<ProjectRef> {
  const absolute = resolve(cwd);
  const info = await entryInfo(absolute);
  const exists = info.exists && info.isDir;
  const git = exists ? await gitRootFrom(absolute) : null;
  const root = projectRoot(absolute, git, context);
  const normRoot = normalizePath(root, context.platform);
  const excluded = isExcludedFolder(normRoot, context);
  // 임시 폴더의 것은 본 저장소를 찾아도 묶지 않는다
  return { root, normRoot, kind: git === null ? "folder" : "git", exists, excluded, cwds: [normalizePath(absolute, context.platform)], rootUnread: excluded ? null : (git?.unread ?? null) };
}

/** 작업 폴더들을 프로젝트로 묶는다. 정규화한 뿌리 차례로 낸다. 같은 뿌리로 묶인 작업 폴더는 cwds에 모이고, 원문 뿌리는 표기 가운데 글자 차례로 가장 앞선 것이다. */
export async function groupProjects(cwds: readonly string[], context: ProjectContext): Promise<ProjectRef[]> {
  // 같은 곳을 다른 표기(Windows의 대소문자 등)로 적은 작업 폴더는 글자 차례로 가장 앞선 표기 하나로 본다. 입력의 차례와 상관없이 같다
  const byNormCwd = new Map<string, string>();
  for (const cwd of cwds) {
    const normCwd = normalizePath(cwd, context.platform);
    const previous = byNormCwd.get(normCwd);
    if (previous === undefined || cwd < previous) byNormCwd.set(normCwd, cwd);
  }
  const known = { ...context, realTmpdir: (await entryInfo(context.tmpdir)).realPath };
  const byRoot = new Map<string, ProjectRef>();
  for (const normCwd of [...byNormCwd.keys()].sort()) {
    const ref = await resolveProject(byNormCwd.get(normCwd)!, known);
    const existing = byRoot.get(ref.normRoot);
    if (existing === undefined) {
      byRoot.set(ref.normRoot, ref);
      continue;
    }
    existing.cwds.push(normCwd);
    existing.exists ||= ref.exists;
    if (ref.root < existing.root) existing.root = ref.root;
  }
  const out = [...byRoot.values()].sort((x, y) => (x.normRoot < y.normRoot ? -1 : x.normRoot > y.normRoot ? 1 : 0));
  for (const ref of out) ref.cwds.sort();
  return out;
}
