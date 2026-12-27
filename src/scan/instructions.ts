// 지침 파일을 읽어 크기, 글자 종류별 글자 수, 줄마다의 지문만 남기고 글은 버린다. 전역 지침에 프로젝트의 경로나 이름이 몇 번 나오는지도 센다(설계 10 「지침 파일의 범위」, 11.3 S1·F3·F4, 17)
import { createHash } from "node:crypto";
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { normalizePath } from "../adapters/claude/locate.ts";
import { fnv1a64 } from "../adapters/common/hash.ts";
import { entryInfo, listDir, readText } from "./fs.ts";
import { globHits } from "./glob.ts";

/** 낱말 하나의 지문(fnv1a64)과 UTF-8 바이트. 글은 남기지 않는다 */
export interface InstructionWord {
  hash: string;
  bytes: number;
}

export interface InstructionFile {
  path: string;
  /** 링크를 푼 실제 경로(정규화). 전역과 프로젝트가 같은 파일인지 견줄 때 쓴다 */
  realPath: string | null;
  bytes: number;
  /** 공백(줄바꿈·탭·BOM 같은 것)을 뺀 내용의 UTF-8 바이트. 전역 지침이 있는지(S1, 셋팅 단계)는 이 합으로 본다(규칙 2.0.0) */
  contentBytes: number;
  /**
   * 글의 낱말(차례대로). 같은 글을 연결 폴더·하드 링크·복사로 여러 자리에서 읽어도 한 번만 세고, 전역 지침을 옮겨 적은 곳을 프로젝트 지침으로 세지 않는 데 쓴다(짝 5차, 규칙 3.0.0).
   * 시험의 손으로 만든 사실처럼 없으면 null이고, 그때는 파일을 통째로 실제 경로로 가른다
   */
  words: InstructionWord[] | null;
  /** 공백이 아닌 글자가 하나라도 있다. 0바이트 파일과 공백만 있는 파일은 거짓이다(설계 11.3 F3 「지침이 있다는 것」) */
  hasContent: boolean;
  /** 전역 지침과 같은 파일(링크이거나 실제 경로가 같음)이다. F4에서 견주지 않으므로 줄 지문에 넣지 않는다(설계 11.3 F4) */
  sameAsGlobal: boolean;
}

export interface InstructionSet {
  /** 읽은 파일(읽은 차례. 도구가 찾는 파일을 앞에, 가져온 파일을 뒤에 둔다). 전역과 같은 파일도 든다(F3과 정밀 점검의 파일 목록에 쓴다) */
  files: InstructionFile[];
  bytes: number;
  chars: { ascii: number; other: number };
  /** 전역과 같은 파일을 뺀 파일들에서, 앞뒤 공백을 뗀 20자 이상 줄의 지문(SHA-256 앞 16바이트, 16진). 중복 없이 차례대로 */
  lineHashes: string[];
  /** 있지만 읽지 못한 파일 */
  unreadable: string[];
  /** 목록을 읽지 못한 규칙 폴더. 그 안의 지침은 보지 못했다 */
  unreadableDirs: string[];
  /**
   * files의 앞에서부터 이만큼은 읽지 못한 것(unreadable, unreadableDirs)보다 앞선 파일이다. 읽지 못한 것이 없으면 files의 수다.
   * 여러 파일에 되풀이한 글은 앞 파일의 것으로 세므로, 읽지 못한 것이 무엇이든 앞선 파일의 분량은 달라지지 않는다. 읽지 못한 파일이 가져오는 것도 그 뒤에 온다(짝 17차)
   */
  settled: number;
  /**
   * 어느 지침을 싣는지 아는 정도. 설정이 정하므로(Codex와 제미나이의 신뢰·한도·지침 이름, Claude Code의 claudeMdExcludes) 그 설정을 읽지 못하면 다 알 수 없다(짝 15·17차).
   * known은 files가 싣는 것 전부다. more는 files가 확실히 실리지만 설정이 더한 이름의 지침이 있을 수 있다. unknown은 files가 실리는지도 모른다.
   * some은 프로젝트마다의 전역 지침(제미나이, Claude Code)에만 쓴다. files가 확실히 실리고, 더 실린다면 프로젝트 밖의 전역 지침(이미 읽은 글)이다(짝 17차)
   */
  loading: "known" | "some" | "more" | "unknown";
}

export const MIN_LINE_CHARS = 20;
const RULES_MAX_DEPTH = 8;
/** Claude Code가 가져오기(@경로)를 따르는 깊이. 문서의 「maximum depth of four hops」다(설계 「0.3.0에서 정한 것」) */
export const MAX_IMPORT_HOPS = 4;

/** 가져오기를 따르는 법. 주지 않으면 따르지 않는다 */
export interface ImportOptions {
  /** `@~/`를 풀 홈 폴더 */
  homedir: string;
  /** 가져온 파일의 실제 경로가 이 폴더 안일 때만 따른다(프로젝트 지침). null이면 어디든 따른다(전역 지침, 바깥 지침을 승인한 프로젝트) */
  within: string | null;
  /** 싣지 않을 지침의 무늬(Claude Code의 claudeMdExcludes). 맞는 파일은 읽지 않고 그 파일이 가져오는 것도 따르지 않는다(짝 17차) */
  excludes?: readonly string[];
  /** 실제 경로가 프로젝트 밖인 규칙 파일. 머리말의 paths로 맞는 파일을 정해 둔 것은 싣지 않는다 */
  outerRules?: ReadonlySet<string>;
  /**
   * 가져오기 규칙. 주지 않으면 Claude Code의 것(`@~/`를 홈으로 풀고 네 단계까지)이다. gemini는 `~`를 풀지 않고 가져오는 파일의 폴더 기준으로 풀며
   * 다섯 단계까지 따른다(공개 소스 Gemini CLI v0.68.0의 utils/memoryImportProcessor.ts, 설계 「0.4.0에서 정한 것」)
   */
  style?: "claude" | "gemini";
}

/** 제미나이가 가져오기를 따르는 깊이(processImports의 maxDepth 5). 다섯째 단계의 파일까지 읽고 그 파일의 가져오기는 따르지 않는다 */
export const GEMINI_IMPORT_HOPS = 5;

export function emptyInstructionSet(): InstructionSet {
  return { files: [], bytes: 0, chars: { ascii: 0, other: 0 }, lineHashes: [], unreadable: [], unreadableDirs: [], settled: 0, loading: "known" };
}

export function lineHash(line: string): string {
  return createHash("sha256").update(line).digest("hex").slice(0, 32);
}

/** 글자 종류별 글자 수. ASCII와 그 밖의 글자(코드 포인트 단위)를 나눈다. */
export function countChars(text: string): { ascii: number; other: number } {
  let ascii = 0;
  let other = 0;
  for (const ch of text) {
    if (ch.codePointAt(0)! < 0x80) ascii++;
    else other++;
  }
  return { ascii, other };
}

/** 겹침 비교에 쓰는 줄의 지문들. 줄은 LF로 가르고 끝의 CR과 앞뒤 공백을 뗀다. */
export function linesForOverlap(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if ([...line].length >= MIN_LINE_CHARS) out.push(lineHash(line));
  }
  return out;
}

/** 띄어 쓰지 않는 글(중국어, 일본어)은 그 글의 문장부호 뒤에서도 낱말을 나눈다 */
const WORD = /[^\s\u3001\u3002\uff01\uff0c\uff1a\uff1b\uff1f]+[\u3001\u3002\uff01\uff0c\uff1a\uff1b\uff1f]*|[\u3001\u3002\uff01\uff0c\uff1a\uff1b\uff1f]+/gu;

/** 공백으로 나눈 낱말의 지문과 바이트. 바이트의 합은 공백을 뺀 글의 바이트다 */
export const instructionWords = (text: string): InstructionWord[] => (text.match(WORD) ?? []).map((word) => ({ hash: fnv1a64(word), bytes: Buffer.byteLength(word, "utf8") }));

export interface FoundFiles {
  /** 찾은 파일 */
  paths: string[];
  /** 목록을 읽지 못한 폴더(경로 차례) */
  unreadableDirs: string[];
}

/** 프로젝트의 지침 파일 */
export interface ProjectFiles extends FoundFiles {
  /** 실제 경로가 프로젝트 밖이라 넣지 않은 규칙이 있다 */
  cut: boolean;
  /** 넣은 규칙 가운데 실제 경로가 프로젝트 밖인 것 */
  outer: ReadonlySet<string>;
}

/** 같은 실제 폴더를 여러 연결로 만나도 이만큼만 연다. 서로 가리키는 연결이 여럿이면 길의 가짓수가 폴더 수보다 훨씬 빨리 는다 */
const SAME_FOLDER_VISITS = 8;

/** 폴더에 든 항목이 무엇인지. 연결은 가리키는 곳으로 가르고, 끊긴 연결과 네트워크를 가리키는 연결은 없는 것(null)이다. lost는 있는데 무엇인지 살피지 못한 것이다 */
async function entryKind(path: string, networked: boolean): Promise<"dir" | "file" | "lost" | null> {
  try {
    let info = await lstat(path);
    if (info.isSymbolicLink()) {
      // 연결을 따라가는 조회는 그것만으로 네트워크에 닿을 수 있어 그 전에 거른다(짝 검토 2차 필수 1)
      if (!networked && (await reachesNetwork(path))) return null;
      info = await stat(path);
    }
    return info.isDirectory() ? "dir" : info.isFile() ? "file" : null;
  } catch (error) {
    return ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "") ? null : "lost";
  }
}

/**
 * 폴더 아래의 .md 파일을 경로 차례로 찾는다. 다른 폴더를 가리키는 연결도 따라 내려가고(공식 문서 memory 「Share rules across projects with symlinks」, 짝 18차), 내려온 길에 이미 있는 폴더를 다시 가리키면 멈춘다.
 * 깊이를 묶고, 목록을 읽지 못한 폴더를 함께 낸다
 */
export async function markdownFilesUnder(dir: string): Promise<FoundFiles> {
  const paths: string[] = [];
  const unreadableDirs: string[] = [];
  const networked = NETWORK_PATH.test(dir);
  const visits = new Map<string, number>();
  /** trail은 여기까지 내려온 폴더들의 실제 경로다 */
  const walk = async (current: string, trail: readonly string[]): Promise<void> => {
    const real = normalizePath(await realpath(current).catch(() => current));
    const visited = visits.get(real) ?? 0;
    if (trail.includes(real) || visited >= SAME_FOLDER_VISITS) return;
    visits.set(real, visited + 1);
    const listing = await listDir(current);
    if (listing.status === "unreadable") unreadableDirs.push(current);
    if (listing.status !== "ok") return;
    for (const name of listing.names) {
      const path = join(current, name);
      const kind = await entryKind(path, networked);
      const markdown = name.toLowerCase().endsWith(".md");
      if (kind === "dir") {
        if (trail.length < RULES_MAX_DEPTH) await walk(path, [...trail, real]);
      } else if (kind !== null && markdown) paths.push(path);
      else if (kind === "lost") unreadableDirs.push(path);
    }
  };
  await walk(dir, []);
  return { paths: paths.sort(), unreadableDirs: unreadableDirs.sort() };
}

const PATHS_KEY = /^(["']?)paths\1\s*:(?=\s|$)/;
/** 맞는 파일을 정하지 않는 값. 모두를 가리키는 것, 빈 것, 글이 아닌 것이다 */
const OPEN_PATH = /^(?:\*\*|[-~]|[>|][-+]?|\{\}|null|true|false|\d+)?$/i;

/** 규칙 파일의 머리말이 paths로 맞는 파일을 정해 두었는지. 도구처럼 값을 쉼표로 나누고 끝의 /**를 떼고 본다(Claude Code 2.1.356에서 확인, 짝 19차) */
function scopedByPaths(text: string): boolean {
  const lines = text.split("\n").map((line) => line.trimEnd());
  const end = lines.findIndex((line, index) => index > 0 && line === "---");
  const at = lines.findIndex((line) => PATHS_KEY.test(line));
  if (lines[0]!.trim() !== "---" || at === -1 || at > end) return false;
  const rest = lines.slice(at + 1, end);
  const next = rest.findIndex((line) => /^[^\s#-]/.test(line));
  const value = [lines[at]!.replace(PATHS_KEY, ""), ...(next === -1 ? rest : rest.slice(0, next))].map((line) => line.replace(/(?:^|\s)#.*$/, "")).join("\n");
  const patterns = value.split(/[\n,[\]]/).map((part) => part.trim().replace(/^-\s+/, "").replace(/^["']|["']$/g, "").trim().replace(/\/\*\*$/, ""));
  return !patterns.every((pattern) => OPEN_PATH.test(pattern));
}

export interface MentionTarget {
  normRoot: string;
  root: string;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 글 안에 프로젝트의 경로(구분 기호를 맞춰 대소문자 없이)나 폴더 이름(앞뒤가 글자·숫자가 아닌 낱말, 3자 이상)이 나온 횟수. */
export function countMentions(text: string, targets: readonly MentionTarget[]): Record<string, number> {
  const unified = text.replace(/\\/g, "/").toLowerCase();
  const out: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const target of targets) {
    const path = target.normRoot.toLowerCase();
    let count = unified.split(path).length - 1;
    const name = basename(target.root).toLowerCase();
    if ([...name].length >= 3) {
      const word = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, "gu");
      const withoutPaths = path.length > 0 ? unified.split(path).join(" ") : unified;
      count += (withoutPaths.match(word) ?? []).length;
    }
    if (count > 0) out[target.normRoot] = count;
  }
  return out;
}

/**
 * 지침 글의 가져오기(@경로). 줄 어디서나 찾고, 코드 블록과 코드 칸 안, 따옴표로 감싼 경로, 앞이 빈칸이 아닌 @(메일 주소 같은 것)는 뺀다.
 * 역빗금 뒤의 빈칸은 경로의 빈칸으로 푼다(Claude Code 문서의 「Import additional files」).
 * style이 gemini면 제미나이의 규칙이다. 다음 빈칸(빈칸·탭·줄바꿈)까지가 경로이고 역빗금으로 빈칸을 잇지 않으며, 경로는 .·/·영문자로 시작해야 한다
 * (공개 소스 Gemini CLI v0.68.0의 utils/memoryImportProcessor.ts의 findImports)
 */
export function importsOf(text: string, style: "claude" | "gemini" = "claude"): string[] {
  // 코드 블록을 지운다. 줄 앞의 들여쓰기, 목록 표시(-, *, +, 1. 같은 것), 인용 표시(>)를 걷어 낸 뒤 ```나 ~~~로 열고, 같은 글자의 같거나 긴 울타리만 있는 줄에서 닫는다(짝 검토 1차 필수 1)
  const prose: string[] = [];
  let fence: string | null = null;
  for (const raw of text.split("\n")) {
    const body = raw.replace(/^(?:[ \t]*(?:[-*+]|\d{1,9}[.)]|>)(?=[ \t]|$))*[ \t]*/, "");
    const marker = /^(`{3,}|~{3,})/.exec(body)?.[1] ?? null;
    if (fence !== null) {
      if (marker !== null && marker[0] === fence[0] && marker.length >= fence.length && body.slice(marker.length).trim() === "") fence = null;
      prose.push("");
      continue;
    }
    if (marker !== null) {
      fence = marker;
      prose.push("");
      continue;
    }
    prose.push(raw);
  }
  // 코드 칸을 지운다. 같은 길이의 역따옴표 사이이고, 여러 줄에 걸칠 수 있지만 빈 줄(문단의 끝)은 넘지 않는다
  const cleaned = prose.join("\n").replace(/(`+)(?:(?!\n[ \t]*\n)[\s\S])*?\1/g, " ");
  const out: string[] = [];
  if (style === "gemini") {
    const space = (char: string | undefined): boolean => char === " " || char === "\t" || char === "\n" || char === "\r";
    let index = 0;
    while (index < cleaned.length) {
      index = cleaned.indexOf("@", index);
      if (index === -1) break;
      if (index > 0 && !space(cleaned[index - 1])) {
        index++;
        continue;
      }
      let end = index + 1;
      while (end < cleaned.length && !space(cleaned[end])) end++;
      const token = cleaned.slice(index + 1, end);
      if (/^[./A-Za-z]/.test(token)) out.push(token);
      index = end + 1;
    }
    return out;
  }
  for (const match of cleaned.matchAll(/(?<!\S)@((?:\\ |\S)+)/g)) {
    const token = match[1]!.replace(/\\ /g, " ");
    if (token.startsWith('"') || token.startsWith("'")) continue;
    out.push(token);
  }
  return out;
}

const NETWORK_PATH = /^(\\\\|\/\/)/;

/**
 * 가져오기 경로를 푼다. ~/는 홈, 상대 경로는 가져오는 파일의 폴더 기준이다.
 * 네트워크 경로(\\서버, //서버)는 파일 조회만으로도 네트워크에 닿을 수 있어 null로 두고 따르지 않는다(짝 검토 1차 필수 3)
 */
export function importTarget(token: string, from: string, homedir: string): string | null {
  if (NETWORK_PATH.test(token)) return null;
  const target = token.startsWith("~/") || token.startsWith("~\\") ? join(homedir, token.slice(2)) : isAbsolute(token) ? token : resolve(dirname(from), token);
  return NETWORK_PATH.test(target) ? null : target;
}

/**
 * 제미나이의 가져오기 경로. `~`를 풀지 않고 가져오는 파일의 폴더 기준으로 푼다(절대 경로는 그대로다). file:, http:, https: 주소와 네트워크 경로는 따르지 않는다
 * (공개 소스 Gemini CLI v0.68.0의 utils/memoryImportProcessor.ts의 validateImportPath, processImports)
 */
export function geminiImportTarget(token: string, from: string): string | null {
  if (/^(file|https?):\/\//i.test(token) || NETWORK_PATH.test(token)) return null;
  const target = resolve(dirname(from), token);
  return NETWORK_PATH.test(target) ? null : target;
}

/** 경로를 살피는 데 쓰는 파일 계층. 둘 다 연결을 따라가지 않는다(시험이 가짜로 바꾼다) */
export interface LinkOps {
  lstat(path: string): Promise<{ isSymbolicLink(): boolean }>;
  readlink(path: string): Promise<string>;
}

const MAX_LINK_HOPS = 40;

/**
 * 경로를 뿌리부터 한 칸씩, 연결을 따라가지 않고(lstat, readlink) 살펴서 어느 칸이 네트워크 경로(\\서버, //서버)를 가리키는 연결이면 참이다.
 * 연결을 따라가는 조회(stat, realpath)는 그것만으로 네트워크에 닿을 수 있어 그 전에 거른다. 그 뒤의 칸은 조회하지 않는다(짝 검토 2차 필수 1).
 * 없는 칸에 이르면 거짓이다(읽을 것도 없다). 연결이 너무 깊으면 참으로 보고 따르지 않는다. 연결된 네트워크 드라이브(Z: 같은 것)는 알아볼 수 없다
 */
export async function reachesNetwork(path: string, ops: LinkOps = { lstat, readlink }): Promise<boolean> {
  let pending = resolve(path);
  for (let hops = 0; hops <= MAX_LINK_HOPS; hops++) {
    if (NETWORK_PATH.test(pending)) return true;
    const { root } = parse(pending);
    const parts = pending.slice(root.length).split(/[\\/]+/).filter((part) => part !== "");
    let current = root;
    let followed = false;
    for (let index = 0; index < parts.length && !followed; index++) {
      current = join(current, parts[index]!);
      let info: { isSymbolicLink(): boolean };
      try {
        info = await ops.lstat(current);
      } catch {
        return false;
      }
      if (!info.isSymbolicLink()) continue;
      let target: string;
      try {
        target = await ops.readlink(current);
      } catch {
        return false;
      }
      if (NETWORK_PATH.test(target)) return true;
      pending = join(resolve(dirname(current), target), ...parts.slice(index + 1));
      followed = true;
    }
    if (!followed) return false;
  }
  return true;
}

const excludedBy = (excludes: readonly string[], path: string): boolean => excludes.some((pattern) => globHits(pattern, path));

/** 폴더의 실제 경로(정규화) 안에 든 실제 경로인지 가르는 함수를 만든다. 프로젝트 뿌리 자체가 연결이어도 안쪽 파일은 안이다 */
async function insideOf(folder: string): Promise<(realPath: string | null) => boolean> {
  const root = ((await entryInfo(folder)).realPath ?? normalizePath(folder)).replace(/\/$/, "");
  return (realPath) => realPath !== null && realPath.startsWith(`${root}/`);
}

/**
 * 파일 목록을 준 차례대로 읽어 지침 묶음을 만들고, 가져온 파일을 그 뒤에 잇는다. 없는 파일은 건너뛰고, 실제 경로가 같은 파일은 한 번만 읽는다. 글은 메모리에서 세고 버린다.
 * mentionTargets가 있으면 그 횟수도 센다. 실제 경로가 sameAsGlobal에 든 파일은 목록과 크기에는 넣고 줄 지문에서만 뺀다.
 * unreadableDirs는 paths에 든 것 가운데 목록을 읽지 못한 폴더다. 그 안의 파일이 올 자리를 알려 주려고 paths에 함께 둔다(짝 17차).
 * cut은 경계 밖이라 따르지 않은 가져오기가 있는지다. 경계를 정하는 설정을 읽지 못했을 때 놓친 글이 있을 수 있는지를 가른다(짝 16차)
 */
export async function readInstructionSet(
  paths: readonly string[],
  mentionTargets: readonly MentionTarget[] = [],
  sameAsGlobal: ReadonlySet<string> = new Set(),
  imports: ImportOptions | null = null,
  unreadableDirs: readonly string[] = [],
): Promise<{ set: InstructionSet; mentions: Record<string, number>; cut: boolean }> {
  const set = emptyInstructionSet();
  let cut = false;
  /** 아직 읽지 못한 것이 나오지 않았다 */
  let whole = true;
  const hashes = new Set<string>();
  const mentions: Record<string, number> = Object.create(null) as Record<string, number>;
  // 처음 받은 파일은 0단계다. 가져온 파일은 가져온 파일의 단계에 하나를 더한다
  const queue = [...new Set(paths)].map((path) => ({ path, hops: 0 }));
  const seen = new Set(queue.map((item) => normalizePath(item.path)));
  const readReal = new Set<string>();
  // 프로젝트 지침이면 가져올 파일의 실제 경로가 연결을 푼 프로젝트 뿌리 안이어야 한다(짝 검토 1차 필수 2)
  const inside = imports?.within ? await insideOf(imports.within) : null;
  for (let index = 0; index < queue.length; index++) {
    const { path, hops } = queue[index]!;
    if (unreadableDirs.includes(path)) {
      set.unreadableDirs.push(path);
      whole = false;
      continue;
    }
    if (hops > 0) {
      // 네트워크를 가리키는 연결을 거치는 대상은 연결을 따라가는 조회 전에 거른다(짝 검토 2차 필수 1)
      if (await reachesNetwork(path)) continue;
      // 가져오기의 대상이 파일이 아니면(없는 경로, 폴더, 경로가 아닌 낱말) 건너뛰고, 프로젝트 지침은 연결 폴더를 거쳐 밖으로 나가는 대상을 읽기 전에 거른다
      const target = await entryInfo(path);
      if (!target.isFile) continue;
      if (inside !== null && !inside(target.realPath)) {
        cut = true;
        continue;
      }
    }
    const read = await readText(path);
    if (read.status === "missing") continue;
    if (read.status === "unreadable") {
      set.unreadable.push(path);
      whole = false;
      continue;
    }
    // 프로젝트 밖의 규칙은 승인해도 paths가 없는 것만 실린다(공식 문서 memory 「Share rules across projects with symlinks」, 짝 19차)
    if (imports?.outerRules?.has(path) && scopedByPaths(read.text)) continue;
    const info = await entryInfo(path);
    if (info.realPath !== null && readReal.has(info.realPath)) continue;
    if (info.realPath !== null) readReal.add(info.realPath);
    if (imports !== null && hops < (imports.style === "gemini" ? GEMINI_IMPORT_HOPS : MAX_IMPORT_HOPS)) {
      const gemini = imports.style === "gemini";
      for (const token of importsOf(read.text, gemini ? "gemini" : "claude")) {
        const target = gemini ? geminiImportTarget(token, path) : importTarget(token, path, imports.homedir);
        // 경계는 읽기 전에 실제 경로로 본다. 글자만으로 거르면 경계 밖이라 뺀 가져오기가 있는지(cut) 모른다
        if (target === null || excludedBy(imports.excludes ?? [], target)) continue;
        const key = normalizePath(target);
        if (seen.has(key)) continue;
        seen.add(key);
        queue.push({ path: target, hops: hops + 1 });
      }
    }
    const same = info.realPath !== null && sameAsGlobal.has(info.realPath);
    const bytes = Buffer.byteLength(read.text, "utf8");
    const words = instructionWords(read.text);
    set.files.push({ path, realPath: info.realPath, bytes, contentBytes: words.reduce((sum, word) => sum + word.bytes, 0), words, hasContent: words.length > 0, sameAsGlobal: same });
    if (whole) set.settled = set.files.length;
    set.bytes += bytes;
    const chars = countChars(read.text);
    set.chars.ascii += chars.ascii;
    set.chars.other += chars.other;
    if (!same) for (const hash of linesForOverlap(read.text)) hashes.add(hash);
    for (const [key, count] of Object.entries(countMentions(read.text, mentionTargets))) mentions[key] = (mentions[key] ?? 0) + count;
  }
  set.lineHashes = [...hashes].sort();
  set.unreadable.sort();
  return { set, mentions, cut };
}

/** 읽는 차례. 뿌리의 지침 파일이 앞이고 규칙 파일은 그 뒤에 경로 차례다. 목록을 읽지 못한 폴더도 그 안의 파일이 올 자리에 둔다 */
const inReadingOrder = (main: readonly string[], rules: FoundFiles): FoundFiles => ({ paths: [...main, ...[...rules.paths, ...rules.unreadableDirs].sort()], unreadableDirs: rules.unreadableDirs });

/**
 * 규칙 폴더에서 싣는 파일. 연결을 거쳐 찾은 규칙 파일은 그 대상의 경로가 무늬에 맞아도 싣지 않는다(대소문자만 다르게 적힌 것은 연결이 아니다).
 * 프로젝트의 규칙이면 실제 경로가 그 뿌리(root) 밖인 것을 가른다. 도구는 그런 파일을 바깥 가져오기처럼 승인받은 뒤에만 싣는다(Claude Code 2.1.356에서 확인, 짝 18차).
 * 승인했으면(outside) outer에 함께 내고, 아니면 빼고 cut으로 알린다
 */
async function ruleFilesUnder(dir: string, excludes: readonly string[], project: { root: string; outside: boolean } | null): Promise<ProjectFiles> {
  const found = await markdownFilesUnder(dir);
  const inside = project === null ? null : await insideOf(project.root);
  let cut = false;
  const outer = new Set<string>();
  const kept = async (paths: readonly string[], excluding: boolean): Promise<string[]> => {
    const out: string[] = [];
    for (const path of paths) {
      // 실제 경로를 풀지 못하면 밖이라고 할 수 없다. 찾은 경로로 두면 읽을 때 읽지 못한 것으로 남는다
      const real = await realpath(path).catch(() => null);
      if (excluding && (excludedBy(excludes, path) || (real !== null && normalizePath(real) !== normalizePath(path) && excludedBy(excludes, real)))) continue;
      if (inside !== null && real !== null && !inside(normalizePath(real))) {
        if (!project!.outside) {
          cut = true;
          continue;
        }
        outer.add(path);
      }
      out.push(path);
    }
    return out;
  };
  return { paths: await kept(found.paths, true), unreadableDirs: await kept(found.unreadableDirs, false), cut, outer };
}

/** Claude Code의 전역 지침 파일: <홈>/CLAUDE.md와 <홈>/rules 아래의 .md(설계 10 「지침 파일의 범위」). excludes는 싣지 않을 지침의 무늬다 */
export async function globalInstructionPaths(claudeHome: string, excludes: readonly string[] = []): Promise<FoundFiles> {
  return inReadingOrder([join(claudeHome, "CLAUDE.md")].filter((path) => !excludedBy(excludes, path)), await ruleFilesUnder(join(claudeHome, "rules"), excludes, null));
}

/**
 * 프로젝트 뿌리의 지침 파일: CLAUDE.md, .claude/CLAUDE.md, CLAUDE.local.md, .claude/rules 아래의 .md.
 * 앞의 셋이 하나도 없으면 Claude Code가 대신 읽는 AGENTS.md와 .claude/AGENTS.md를 넣는다(기본 설정, 설계 10 「지침 파일의 범위」). excludes의 무늬에 맞는 것은 없는 것으로 친다(짝 17차).
 * outside가 거짓이면 실제 경로가 프로젝트 밖인 규칙 파일은 넣지 않고 cut으로 알린다
 */
export async function projectInstructionPaths(root: string, excludes: readonly string[] = [], outside = false): Promise<ProjectFiles> {
  const kept = (...paths: string[]): string[] => paths.filter((path) => !excludedBy(excludes, path));
  const present: string[] = [];
  for (const path of kept(join(root, "CLAUDE.md"), join(root, ".claude", "CLAUDE.md"), join(root, "CLAUDE.local.md"))) if ((await entryInfo(path)).isFile) present.push(path);
  const rules = await ruleFilesUnder(join(root, ".claude", "rules"), excludes, { root, outside });
  return { ...inReadingOrder(present.length > 0 ? present : kept(join(root, "AGENTS.md"), join(root, ".claude", "AGENTS.md")), rules), cut: rules.cut, outer: rules.outer };
}

/** Claude Code의 지침을 읽는 법. 홈을 주면 가져오기를 따르고, excludes의 무늬에 맞는 지침은 읽지 않는다 */
export interface GuideOptions {
  homedir: string;
  excludes?: readonly string[];
  /** 그 프로젝트에서 실제 경로가 프로젝트 밖인 가져오기와 규칙 파일을 승인했는지. 승인을 적는 파일을 읽지 못해 모르면 null이다. 주지 않으면 승인하지 않은 것이다 */
  outside?: boolean | null;
}

/** 전역 지침을 읽는다. 홈을 주면 가져오기를 어디든 따른다(사용자 범위의 가져오기는 승인 없이 실린다). 전역 지침에 목록의 프로젝트가 나온 횟수도 센다. */
export async function readGlobalInstructions(
  claudeHome: string,
  mentionTargets: readonly MentionTarget[],
  options: GuideOptions | null = null,
): Promise<{ set: InstructionSet; mentions: Record<string, number> }> {
  const found = await globalInstructionPaths(claudeHome, options?.excludes);
  return readInstructionSet(found.paths, mentionTargets, new Set(), options === null ? null : { ...options, within: null }, found.unreadableDirs);
}

/**
 * 프로젝트 지침을 읽는다. 홈을 주면 가져오기를 따르고, 프로젝트 밖의 것은 그 프로젝트에서 승인했을 때만 싣는다(짝 18차). 승인했는지 모르는데 뺀 것이 있으면 지침이 더 있을 수 있다(more).
 * 전역 지침과 같은 파일은 표시하고 줄 지문에서만 뺀다
 */
export async function readProjectInstructions(root: string, global: InstructionSet, options: GuideOptions | null = null): Promise<InstructionSet> {
  const approved = options?.outside === true;
  const found = await projectInstructionPaths(root, options?.excludes, approved);
  const { set, cut } = await readInstructionSet(found.paths, [], realPaths(global), options === null ? null : { ...options, within: approved ? null : root, outerRules: found.outer }, found.unreadableDirs);
  if (options?.outside === null && (cut || found.cut)) set.loading = "more";
  return set;
}

/** 정규화한 실제 경로들의 집합(같은 파일인지 견줄 때 쓴다). */
export function realPaths(set: InstructionSet): Set<string> {
  return new Set(set.files.map((file) => file.realPath ?? normalizePath(file.path)));
}
