// 2교시 로컬 계획: 로컬 파일만 읽어 실행 파일·셸이 보태는 인수·설정·권한 요약과 예상 부담을 만들고 계획 번호를 준다(자식·통신·모델 기동 0건)
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { claudeHome, claudeJsonPath } from "../adapters/claude/locate.ts";
import { codexHome } from "../adapters/codex/locate.ts";
import { isTable, parseCodexConfig, type TomlTable } from "../scan/codex-config.ts";
import { safetyOf } from "../scan/codex-settings.ts";
import { HELD_WAIT_MS, lstat, readdir, readFile, realpath, stat, waitingUpTo, whenFree } from "../state/held.ts";
import { BUDGETS } from "./process.ts";
import { createPlan, type PracticeClock } from "./state.ts";
import { EXAM_RULES_VERSION, LEGACY_EXAM_RULES_VERSION, SUITE_VERSION, type CostCap, type PlanConditions, type PlanRecord, type PracticeLang, type PracticeTool } from "./types.ts";

/** 이 버전에서 확인한, 셸이 보태도 그대로 넘겨도 되는 인수 */
export const VERIFIED_SHELL_ARGS: readonly string[] = ["--no-daemon"];

export interface PlanEnvironment {
  env: Record<string, string | undefined>;
  homedir: string;
  platform: NodeJS.Platform;
  /** 운영체제 버전(os.release()) */
  osRelease: string;
  /** 응시·정책 조회 폴더가 생기는 임시 폴더. 주지 않으면 os.tmpdir()이다(설정 지문에서 이 경로에 걸린 신뢰 항목을 남긴다) */
  tmpRoot?: string;
}

export interface ShellFacts {
  /** 인수를 보태는 셸 정의를 찾은 파일의 종류 */
  source: "powershell-profile" | "posix-rc" | null;
  verifiedArgs: string[];
  /** 확인하지 않은 인수(넘기지 않고 계획에 보인다) */
  unverifiedArgs: string[];
}

export interface ConfigFacts {
  /** unreadable: 파일은 있는데 읽지 못했다(구성이 없다는 뜻이 아니다) */
  status: "ok" | "missing" | "unparsable" | "unreadable";
  approval: string | null;
  sandbox: string | null;
  reviewer: string | null;
  windowsSandbox: string | null;
  /** 설정의 모델과 추론 강도(표시용, 설정 지문이 이미 덮는다) */
  model: string | null;
  effort: string | null;
  mcpServers: number;
  /** 사용자 명령 규칙 파일 수와 그 안의 허용(allow) 규칙 수 */
  rulesFiles: number;
  allowRules: number;
  personalInstructions: boolean;
  /** 훅: 사용자·시스템 hooks.json과 config.toml의 [hooks]. 동작은 확인하지 못한다(이름·내용 원문은 두지 않는다) */
  hooks: { sources: number; sessionStart: boolean; unreadable: number; permissionRequest?: boolean };
  /** Claude만: 접속 경로를 바꾸는 설정이 있는지(custom이면 미지원)와 평소 추가 폴더 수(시험 세션도 그 안을 승인 없이 고칠 수 있다) */
  endpoint?: "default" | "custom";
  extraFolders?: number;
  /** 설정·규칙·지침·훅 파일 바이트의 지문. 원문은 두지 않는다 */
  fingerprint: string | null;
}

export interface LocalFacts {
  os: string;
  executable: { path: string | null; fingerprint: string | null };
  shell: ShellFacts;
  config: ConfigFacts;
}

const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

async function hashFile(path: string): Promise<string | null> {
  const read = (): Promise<string> =>
    new Promise((resolve, reject) => {
      const hash = createHash("sha256");
      const stream = createReadStream(path);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", reject);
      stream.on("end", () => resolve(hash.digest("hex")));
    });
  return whenFree(read).catch(() => null);
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** PATH에서 실제 codex 실행 파일을 찾는다(Windows는 codex.exe). 셸 함수·별칭은 따로 본다 */
export async function findCodexExecutable(environment: PlanEnvironment): Promise<string | null> {
  return findPracticeExecutable(environment, "codex");
}

export async function findPracticeExecutable(environment: PlanEnvironment, tool: PracticeTool): Promise<string | null> {
  const base = tool === "claude-code" ? "claude" : "codex";
  const name = environment.platform === "win32" ? base + ".exe" : base;
  const path = environment.env.PATH ?? environment.env.Path ?? "";
  for (const raw of path.split(environment.platform === "win32" ? ";" : delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    // 상대 경로와 네트워크 공유(UNC)는 보지 않는다(작업 폴더가 바뀌면 다른 파일을 가리키고, 원격 파일 접근이 될 수 있다)
    if (dir === "" || !isAbsolute(dir) || dir.startsWith("\\\\") || dir.startsWith("//")) continue;
    const candidate = resolve(dir, name);
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

/** 네트워크 공유(UNC) 경로인지 */
const isRemotePath = (path: string): boolean => path.startsWith("\\\\") || path.startsWith("//");

/** 따옴표 밖의 줄바꿈과 세미콜론으로 문을 나눈다 */
function statements(body: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const char of body) {
    if (quote !== null) {
      if (char === quote) quote = null;
      current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "\n" || char === ";") {
      out.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  out.push(current);
  return out.map((line) => line.replace(/\r$/, ""));
}

/** 따옴표를 지키며 낱말로 나눈다 */
function words(statement: string): string[] {
  return [...statement.matchAll(/"[^"]*"|'[^']*'|\S+/g)].map((match) => match[0]);
}

const unquote = (word: string): string => word.replace(/^["'](.*)["']$/, "$1");
const ARGS_FORWARD = new Set(["@args", "$args", '"$@"', "$@", "${@}", '"${@}"']);

/** 정의 본문의 문(줄·세미콜론)마다, 주석을 뺀 codex 실행 파일 호출을 찾아 그 뒤의 --인수를 모은다 */
function invocations(body: string): { flags: string[]; forwards: boolean }[] {
  const found: { flags: string[]; forwards: boolean }[] = [];
  for (const raw of statements(body)) {
    const statement = raw.trim();
    if (statement === "" || statement.startsWith("#")) continue;
    const list = words(statement);
    let index = 0;
    while (index < list.length && (list[index] === "&" || list[index] === "command" || list[index] === "exec")) index++;
    const program = list[index];
    if (program === undefined) continue;
    const base = unquote(program).replace(/\\/g, "/").split("/").pop() ?? "";
    if (!/^codex(\.exe)?$/i.test(base)) continue;
    const flags: string[] = [];
    let forwards = false;
    for (const word of list.slice(index + 1)) {
      if (ARGS_FORWARD.has(word)) {
        forwards = true;
        break;
      }
      if (/^--[a-z][a-z0-9-]*$/.test(word)) flags.push(word);
      else break;
    }
    found.push({ flags, forwards });
  }
  return found;
}

/** 중괄호 짝을 맞춰 정의 본문을 꺼낸다 */
function bodyFrom(text: string, open: number): string | null {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === "{") depth++;
    else if (text[index] === "}") {
      depth--;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  return null;
}

/**
 * 셸 정의(PowerShell의 function codex, POSIX의 codex() 함수·alias)에서 codex에 보태는 인수를 찾는다. 주석 줄은 보지 않고, 같은 이름의 정의가 여럿이면 마지막 것을 쓴다.
 * 마지막 정의 안에 codex 실행 파일을 부르면서 받은 인수를 그대로 넘기는 호출이 정확히 하나일 때만 그 호출의 --인수를 확인한 것으로 보고, 아니면 모두 미확인이다.
 */
export function shellDefinition(text: string): { found: boolean; flags: string[]; certain: boolean } {
  // PowerShell 블록 주석(<# ... #>)과 줄 주석은 보지 않는다
  const lines = text.replace(/<#[\s\S]*?#>/g, "").split(/\r?\n/).filter((line) => !line.trim().startsWith("#")).join("\n");
  const bodies: string[] = [];
  const pattern = /(?:function\s+(?:global:)?codex\s*(?:\(\s*\))?\s*\{|(?:^|\n)\s*codex\s*\(\s*\)\s*\{|alias\s+codex=(['"])(.*?)\1)/gi;
  for (const match of lines.matchAll(pattern)) {
    if (match[2] !== undefined) {
      bodies.push(`${match[2]} "$@"`);
      continue;
    }
    const body = bodyFrom(lines, match.index! + match[0].length - 1);
    if (body !== null) bodies.push(body);
  }
  const last = bodies.at(-1);
  if (last === undefined) return { found: false, flags: [], certain: false };
  const calls = invocations(last);
  if (calls.length !== 1 || !calls[0]!.forwards) return { found: true, flags: calls.flatMap((call) => call.flags), certain: false };
  return { found: true, flags: calls[0]!.flags, certain: true };
}

/** 셸 정의에서 codex에 보태는 --인수(확인 여부와 상관없이 모두) */
export function shellArgsFrom(text: string): string[] {
  return shellDefinition(text).flags;
}

async function readShellFacts(environment: PlanEnvironment): Promise<ShellFacts> {
  const files =
    environment.platform === "win32"
      ? [
          join(environment.homedir, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1"),
          join(environment.homedir, "Documents", "PowerShell", "profile.ps1"),
          join(environment.homedir, "Documents", "WindowsPowerShell", "Microsoft.PowerShell_profile.ps1"),
        ]
      : [".zshrc", ".bashrc", ".bash_profile", ".profile"].map((name) => join(environment.homedir, name));
  for (const file of files) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    const definition = shellDefinition(text);
    if (!definition.found) continue;
    const verified = definition.certain ? definition.flags.filter((arg) => VERIFIED_SHELL_ARGS.includes(arg)) : [];
    return {
      source: environment.platform === "win32" ? "powershell-profile" : "posix-rc",
      verifiedArgs: verified,
      unverifiedArgs: definition.flags.filter((arg) => !verified.includes(arg)),
    };
  }
  return { source: null, verifiedArgs: [], unverifiedArgs: [] };
}

/** 파일을 읽는다. 없으면 missing, 있는데 못 읽으면 unreadable이다 */
async function readOptional(path: string): Promise<Buffer | "missing" | "unreadable"> {
  try {
    return await readFile(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
}

/**
 * 설정 지문에서 빼는 것: Codex·데스크톱 앱·작업자 도구가 평소에 스스로 다시 쓰는 칸 가운데, 종류와 범위가 Codex가 받아들이는 꼴로 맞는 것만 뺀다(14단계 실기기에서 계획 뒤 다른 프로젝트 작업자가 신뢰 항목을 더해 확인 단계가 멈췄다).
 * - 신뢰 목록(projects): 신뢰 수준만 적힌 항목 가운데, 응시·정책 조회 폴더가 생기는 임시 폴더(원래 경로와 실제 경로)와 같거나 그 위·아래가 아닌 것. 키는 원본 그대로 둔다
 * - 데스크톱 앱 화면 설정(desktop 표): 응시(codex exec, --worktree 없이)에서 쓰지 않는다
 * - 대화형 TUI 안내: tui.model_availability_nux(부호 없는 32비트 정수 표), tui.screen_reader_detection_done(참거짓)
 * - 대화형 안내 숨김: notice.hide_*(참거짓), notice.model_migrations(문자열 표)
 * 그 밖의 칸과, 종류·범위가 맞지 않는 같은 이름의 칸은 지문에 남긴다
 */
type Toml = Record<string, unknown>;
const isPlainTable = (value: unknown): value is Toml => value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
const U32_MAX = 4294967295n;
const isU32 = (value: unknown): boolean => typeof value === "bigint" && value >= 0n && value <= U32_MAX;

/** 경로를 견줄 꼴: 구분자를 /로, 끝의 /를 빼고, Windows는 ASCII 대소문자만 맞춘다(Codex의 Windows 신뢰 비교와 같은 범위). 넓게 맞춰 남기는 쪽으로만 쓴다 */
const comparable = (path: string, platform: NodeJS.Platform): string => {
  const slashed = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return platform === "win32" ? slashed.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : slashed;
};

/** 이 신뢰 항목 경로가 임시 폴더(들)와 같거나 그 위·아래인지 */
function nearRoots(path: string, roots: readonly string[], platform: NodeJS.Platform): boolean {
  const key = comparable(path, platform);
  return roots.some((root) => {
    const base = comparable(root, platform);
    return key === base || base.startsWith(`${key}/`) || key.startsWith(`${base}/`);
  });
}

/** 지문에 넣을 설정: 자동으로 다시 쓰이는 칸 가운데 꼴이 맞는 것만 뺀다 */
function withoutVolatile(doc: Toml, roots: readonly string[], platform: NodeJS.Platform): Toml {
  const out: Toml = {};
  for (const [key, value] of Object.entries(doc)) {
    if (key === "projects" && isPlainTable(value)) {
      const kept: Toml = {};
      for (const [path, entry] of Object.entries(value)) {
        const trustOnly = isPlainTable(entry) && Object.keys(entry).every((field) => field === "trust_level") && (entry.trust_level === "trusted" || entry.trust_level === "untrusted");
        if (!trustOnly || nearRoots(path, roots, platform)) kept[path] = entry;
      }
      if (Object.keys(kept).length > 0) out[key] = kept;
    } else if (key === "desktop" && isPlainTable(value)) {
      continue;
    } else if (key === "tui" && isPlainTable(value)) {
      const kept: Toml = {};
      for (const [field, inner] of Object.entries(value)) {
        const auto = (field === "model_availability_nux" && isPlainTable(inner) && Object.values(inner).every(isU32)) || (field === "screen_reader_detection_done" && typeof inner === "boolean");
        if (!auto) kept[field] = inner;
      }
      if (Object.keys(kept).length > 0) out[key] = kept;
    } else if (key === "notice" && isPlainTable(value)) {
      const kept: Toml = {};
      for (const [field, inner] of Object.entries(value)) {
        const auto = (field.startsWith("hide_") && typeof inner === "boolean") || (field === "model_migrations" && isPlainTable(inner) && Object.values(inner).every((name) => typeof name === "string"));
        if (!auto) kept[field] = inner;
      }
      if (Object.keys(kept).length > 0) out[key] = kept;
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * 값의 TOML 종류를 지키는 정규화(키는 정렬). 정수(BigInt)·실수·문자열·참거짓·배열·표를 서로 다르게 적는다.
 * 날짜·시각은 해석하며 정밀도가 줄 수 있어 null을 돌려준다(부른 쪽이 원문 바이트로 대신 센다)
 */
function typed(value: unknown): string | null {
  if (typeof value === "bigint") return `i:${value}`;
  if (typeof value === "number") return `f:${Object.is(value, -0) ? "-0" : String(value)}`;
  if (typeof value === "string") return `s:${JSON.stringify(value)}`;
  if (typeof value === "boolean") return `b:${value}`;
  if (Array.isArray(value)) {
    const items = value.map(typed);
    return items.includes(null) ? null : `[${items.join(",")}]`;
  }
  if (isPlainTable(value)) {
    const fields: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const inner = typed(value[key]);
      if (inner === null) return null;
      fields.push(`${JSON.stringify(key)}:${inner}`);
    }
    return `{${fields.join(",")}}`;
  }
  return null;
}

/**
 * 설정 파일의 지문 재료. 해석한 결과(정수를 모두 BigInt로 다시 풀어 종류를 지킴)에서 자동으로 다시 쓰이는 칸을 뺀 정규화를 「해석」 표식과 함께 쓴다.
 * UTF-8로 온전히 읽히지 않거나, 풀리지 않거나, 날짜처럼 종류를 다 지키지 못하는 값이 있으면 원문 바이트를 「원문」 표식과 함께 쓴다
 */
function configPart(bytes: Buffer, roots: readonly string[], platform: NodeJS.Platform): Buffer {
  const raw = Buffer.concat([Buffer.from("raw\0"), bytes]);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) return raw;
  let doc: Toml;
  try {
    doc = parseToml(text.replace(/^﻿/, ""), { integersAsBigInt: true }) as Toml;
  } catch {
    return raw;
  }
  const encoded = typed(withoutVolatile(doc, roots, platform));
  return encoded === null ? raw : Buffer.from(`parsed\0${encoded}`);
}

/** 응시·정책 조회 폴더가 생기는 임시 폴더의 원래 경로와 실제 경로(정션·링크를 따라간 것) */
async function tempRoots(environment: PlanEnvironment): Promise<string[]> {
  const root = environment.tmpRoot ?? tmpdir();
  try {
    const real = await realpath(root);
    return real === root ? [root] : [root, real];
  } catch {
    return [root];
  }
}

async function readConfigFacts(environment: PlanEnvironment): Promise<ConfigFacts> {
  const home = codexHome(environment.env, environment.homedir);
  const parts: Buffer[] = [];
  let doc: TomlTable | null = null;
  let status: ConfigFacts["status"] = "missing";
  const configBytes = await readOptional(join(home, "config.toml"));
  if (configBytes === "unreadable") status = "unreadable";
  else if (configBytes !== "missing") {
    doc = parseCodexConfig(configBytes.toString("utf8").replace(/^\uFEFF/, ""));
    status = doc === null ? "unparsable" : "ok";
    parts.push(Buffer.from("config.toml\0"), configPart(configBytes, await tempRoots(environment), environment.platform));
  }
  let rulesFiles = 0;
  let allowRules = 0;
  try {
    for (const name of (await readdir(join(home, "rules"))).sort()) {
      if (!name.endsWith(".rules")) continue;
      const bytes = await readFile(join(home, "rules", name));
      rulesFiles++;
      allowRules += (bytes.toString("utf8").match(/decision\s*=\s*["']allow["']/g) ?? []).length;
      parts.push(Buffer.from(`rules/${name}\0`), bytes);
    }
  } catch {
    // 규칙 폴더가 없다
  }
  let personalInstructions = false;
  for (const name of ["AGENTS.md", "AGENTS.override.md"]) {
    const bytes = await readOptional(join(home, name));
    if (bytes === "missing") continue;
    personalInstructions = true;
    parts.push(Buffer.from(`${name}\0`), bytes === "unreadable" ? Buffer.from("unreadable") : bytes);
  }
  const hooks = { sources: 0, sessionStart: false, unreadable: 0 };
  const hookFiles = [join(home, "hooks.json"), ...(environment.platform === "win32" && environment.env.ProgramData ? [join(environment.env.ProgramData, "OpenAI", "Codex", "hooks.json")] : environment.platform !== "win32" ? ["/etc/codex/hooks.json"] : [])];
  for (const [index, file] of hookFiles.entries()) {
    const bytes = await readOptional(file);
    if (bytes === "missing") continue;
    hooks.sources++;
    if (bytes === "unreadable") {
      // 읽지 못한 훅은 없는 훅과 다른 지문이 되게 표시를 넣는다
      hooks.unreadable++;
      parts.push(Buffer.from(`hooks-${index}\0unreadable`));
      continue;
    }
    if (bytes.toString("utf8").includes("SessionStart")) hooks.sessionStart = true;
    parts.push(Buffer.from(`hooks-${index}\0`), bytes);
  }
  if (doc !== null && isTable(doc.hooks)) {
    hooks.sources++;
    if (Object.keys(doc.hooks).some((key) => /sessionstart/i.test(key)) || JSON.stringify(Object.keys(doc.hooks)).includes("SessionStart")) hooks.sessionStart = true;
  }
  const safety = doc === null ? null : safetyOf([doc]);
  const windows = doc !== null && isTable(doc.windows) ? doc.windows : null;
  return {
    status,
    approval: safety?.approval ?? null,
    sandbox: safety?.fullAccess ? "danger-full-access" : (safety?.sandbox ?? null),
    reviewer: doc !== null && typeof doc.approvals_reviewer === "string" ? doc.approvals_reviewer : null,
    windowsSandbox: windows !== null && typeof windows.sandbox === "string" ? windows.sandbox : null,
    model: doc !== null && typeof doc.model === "string" ? doc.model.slice(0, 64) : null,
    effort: doc !== null && typeof doc.model_reasoning_effort === "string" ? doc.model_reasoning_effort.slice(0, 16) : null,
    mcpServers: doc !== null && isTable(doc.mcp_servers) ? Object.keys(doc.mcp_servers).length : 0,
    rulesFiles,
    allowRules,
    personalInstructions,
    hooks,
    fingerprint: parts.length === 0 ? (status === "unreadable" ? sha("unreadable") : null) : sha(Buffer.concat(parts)),
  };
}

/** 키 순서와 관계없는 JSON(객체 키를 정렬한다). 같은 정의를 다시 써서 순서만 바뀐 것을 조건 변경으로 보지 않는다 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const table = value as Record<string, unknown>;
    return "{" + Object.keys(table).sort().map(key => JSON.stringify(key) + ":" + canonicalJson(table[key])).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

/** .claude.json을 다른 Claude 세션이 쓰는 도중에 읽었을 수 있어(깨진 내용·잠긴 파일) 잠깐 쉬었다 다시 읽는 횟수와 간격 */
const CLAUDE_JSON_RETRIES = 4;
const CLAUDE_JSON_RETRY_MS = 100;

/** .claude.json의 사용자 MCP 정의. 기록 집계·계정 정보는 읽지 않고, 정의 칸만 지문에 쓴다. 읽지 못하거나 깨졌으면 정해진 횟수만큼 다시 읽는다 */
async function readClaudeMcp(path: string | null): Promise<{ status: "ok" | "missing" | "unparsable" | "unreadable"; names: string[]; body: string }> {
  if (path === null) return { status: "unreadable", names: [], body: "" };
  for (let tries = 0; ; tries++) {
    const last = tries >= CLAUDE_JSON_RETRIES;
    const bytes = await readOptional(path);
    if (bytes === "missing" || (bytes === "unreadable" && last)) return { status: bytes, names: [], body: "" };
    let doc: unknown = undefined;
    if (typeof bytes !== "string") {
      try {
        doc = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
      } catch {
        doc = undefined;
      }
    }
    if (!isPlainTable(doc)) {
      if (last) return { status: bytes === "unreadable" ? "unreadable" : "unparsable", names: [], body: "" };
      await new Promise(done => setTimeout(done, CLAUDE_JSON_RETRY_MS));
      continue;
    }
    const servers = isPlainTable(doc.mcpServers) ? doc.mcpServers : {};
    return { status: "ok", names: Object.keys(servers), body: canonicalJson(servers) };
  }
}

export type Presence = "present" | "missing" | "unreadable";

/** Windows의 Claude Code 관리 정책 폴더. CLAUDE_CODE_MANAGED_SETTINGS_PATH가 있으면 Claude Code처럼 그 폴더를 본다 */
const CLAUDE_POLICY_DIR = "C:\\Program Files\\ClaudeCode";

async function presence(path: string): Promise<Presence> {
  try {
    await lstat(path);
    return "present";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  }
}

/**
 * Claude Code가 읽는 관리 정책 파일·폴더가 있는지(내용은 읽지 않는다). 조건 지문에도 넣어, 정책 확인 뒤에 생기면 조건이 바뀐 것으로 본다.
 * 폴더가 네트워크 경로면 읽지 않고 unreadable로 둔다(계획은 아무 곳에도 접속하지 않는다)
 */
export async function claudeManagedFiles(env: NodeJS.ProcessEnv): Promise<{ settingsFile: Presence; settingsFolder: Presence; mcpFile: Presence }> {
  const folder = env.CLAUDE_CODE_MANAGED_SETTINGS_PATH?.trim() || CLAUDE_POLICY_DIR;
  if (isRemotePath(folder)) return { settingsFile: "unreadable", settingsFolder: "unreadable", mcpFile: "unreadable" };
  return {
    settingsFile: await presence(join(folder, "managed-settings.json")),
    settingsFolder: await presence(join(folder, "managed-settings.d")),
    mcpFile: await presence(join(folder, "managed-mcp.json")),
  };
}

/**
 * 다른 제공자·게이트웨이로 바꾸는 Claude Code 변수(실행 파일 2.1.335의 제공자 목록과 게이트웨이 변수).
 * Claude Code는 1·true·yes·on을 켜짐으로 보는 곳과 값이 있기만 하면 켜짐으로 보는 곳이 함께 있어, 0·false·no·off가 아닌 값은 켜진 것으로 본다
 */
const PROVIDER_SWITCHES = [
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_GATEWAY",
];
/** 모델 호출 주소를 바꾸는 Claude Code 변수 */
const BASE_URL_KEYS = ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_API_BASE_URL"];
/**
 * 값이 있기만 하면(공백뿐이어도) Claude Code가 접속 경로를 바꾸는 변수. 사용자 지정 OAuth 주소는 로그인과 모델 요청을 다른 배포로 보내고
 * (승인되지 않은 값이면 실행을 거부한다), 소켓 변수는 요청을 소켓으로 보낸다
 */
const PRESENCE_KEYS = ["CLAUDE_CODE_CUSTOM_OAUTH_URL", "ANTHROPIC_UNIX_SOCKET"];

/** Claude Code가 직접 연결로 보는 주소인지: https이고 호스트(끝 점 무시, 기본이 아닌 포트 포함)가 api.anthropic.com이다 */
function officialApi(value: string): boolean {
  try {
    const url = new URL(value);
    url.hostname = url.hostname.replace(/\.$/, "");
    return url.protocol === "https:" && url.host === "api.anthropic.com";
  } catch {
    return false;
  }
}

/**
 * Claude Code의 접속 경로를 바꾸는 설정이 있는지(값 원문은 두지 않는다). 프로세스 환경과 사용자 설정의 env를 함께 보고, 이름의 대소문자는 가리지 않는다.
 * 직접 연결이 아닌 주소 변수, 다른 배포로 바꾸는 OAuth 주소, 소켓 경유(ANTHROPIC_UNIX_SOCKET), 다른 제공자·게이트웨이 전환이 있으면 custom이다.
 * 목적지를 바꾸지 않는 전송 프록시(HTTPS_PROXY 등)는 Claude Code도 직접 연결로 보므로 판정하지 않는다
 */
export function claudeEndpoint(sources: readonly Record<string, unknown>[]): "default" | "custom" {
  for (const source of sources) {
    for (const [key, raw] of Object.entries(source)) {
      if (typeof raw !== "string" || raw === "") continue;
      const name = key.toUpperCase();
      if (PRESENCE_KEYS.includes(name)) return "custom";
      const value = raw.trim();
      if (value === "") continue;
      if (BASE_URL_KEYS.includes(name) && !officialApi(value)) return "custom";
      if (PROVIDER_SWITCHES.includes(name) && !["0", "false", "no", "off"].includes(value.toLowerCase())) return "custom";
    }
  }
  return "default";
}

/** Claude의 기록 집계와 인증 원문을 제외하고 배치 응시에 필요한 로컬 설정만 지문화한다 */
async function readClaudeFacts(environment: PlanEnvironment): Promise<LocalFacts> {
  const configDir = claudeHome(environment.env, environment.homedir);
  const os = environment.platform + " " + environment.osRelease;
  const safe = !isRemotePath(environment.homedir) && !isRemotePath(configDir);
  const path = safe ? await findPracticeExecutable(environment, "claude-code") : null;
  const bytes = safe ? await readOptional(join(configDir, "settings.json")) : "unreadable";
  const hashParts = [];
  const doc = (() => {
    if (typeof bytes === "string") return null;
    const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
    // Claude Code는 글이 없는 설정 파일을 빈 설정으로 읽는다
    if (text.trim() === "") return {};
    try { return JSON.parse(text) as unknown; }
    catch { return null; }
  })();
  const status = typeof bytes === "string" ? bytes : isPlainTable(doc) ? "ok" : "unparsable";
  if (typeof bytes !== "string") hashParts.push(bytes);
  const notes = await Promise.all(["CLAUDE.md", join("rules", "CLAUDE.md")].map(name => safe ? readOptional(join(configDir, name)) : "unreadable"));
  for (const [index, note] of notes.entries()) {
    if (typeof note !== "string") hashParts.push(Buffer.from(String(index)), note);
  }
  const settings = isPlainTable(doc) ? doc : {};
  const mcpPath = claudeJsonPath(environment.env, environment.homedir);
  const mcp = await readClaudeMcp(safe && !isRemotePath(mcpPath) ? mcpPath : null);
  // MCP 정의가 없는 것(파일 없음·정의 칸 없음)은 같은 조건이다. 읽지 못함·깨짐은 상태로 넣는다(없던 파일이 깨진 파일로 바뀌면 조건이 바뀐 것이다)
  hashParts.push(Buffer.from("mcp:" + (mcp.status === "ok" ? mcp.body : mcp.status === "missing" ? canonicalJson({}) : mcp.status)));
  // 접속 경로(프로세스 환경은 설정 파일 지문에 들지 않는다)와 관리 정책 파일은 정책 확인 뒤에 바뀌어도 알 수 있게 지문에 넣는다
  const endpoint = claudeEndpoint([environment.env as Record<string, unknown>, isPlainTable(settings.env) ? settings.env : {}]);
  hashParts.push(Buffer.from("endpoint:" + endpoint), Buffer.from("managed:" + JSON.stringify(await claudeManagedFiles(environment.env))));
  // 설정에서 끈 서버(deniedMcpServers의 serverName)는 뜨지 않으므로 세지 않는다
  const denied = new Set((Array.isArray(settings.deniedMcpServers) ? settings.deniedMcpServers : []).map(entry => (isPlainTable(entry) && typeof entry.serverName === "string" ? entry.serverName : null)).filter((name): name is string => name !== null));
  const fingerprint = hashParts.length === 0 ? null : sha(Buffer.concat(hashParts));
  const hooksTable = isPlainTable(settings.hooks) ? settings.hooks : null;
  // 이벤트 이름만 있고 훅이 비어 있으면 없는 것으로 본다
  const hasHooks = (event: string): boolean => hooksTable !== null && Array.isArray(hooksTable[event]) && (hooksTable[event] as unknown[]).length > 0;
  const permissions = isPlainTable(settings.permissions) ? settings.permissions : {};
  const count = (value: unknown): number => (Array.isArray(value) ? value.length : 0);
  return {
    os,
    executable: { path, fingerprint: path === null ? null : await hashFile(path) },
    shell: { source: null, verifiedArgs: [], unverifiedArgs: [] },
    config: {
      status: mcp.status === "unreadable" ? "unreadable" : mcp.status === "unparsable" ? "unparsable" : status === "missing" ? "missing" : status === "unreadable" || notes.includes("unreadable") ? "unreadable" : status,
      approval: "acceptEdits", sandbox: null, reviewer: null, windowsSandbox: null,
      model: typeof settings.model === "string" ? settings.model : null,
      effort: typeof settings.effortLevel === "string" ? settings.effortLevel : null,
      mcpServers: mcp.names.filter(name => !denied.has(name)).length, rulesFiles: 0, allowRules: count(permissions.allow),
      personalInstructions: notes.some(note => typeof note !== "string"),
      hooks: { sources: hooksTable === null ? 0 : 1, sessionStart: hasHooks("SessionStart"), unreadable: 0, permissionRequest: hasHooks("PermissionRequest") },
      endpoint,
      extraFolders: count(permissions.additionalDirectories),
      fingerprint,
    },
  };
}

/** 로컬 파일만 읽는다. 자식 실행·통신·앱 서버·모델·훅·MCP 기동은 하지 않는다 */
export function readLocalFacts(environment: PlanEnvironment, tool: PracticeTool = "codex"): Promise<LocalFacts> {
  // 사용자의 설정에는 늘 읽지 못하는 파일이 있을 수 있다. 뒤에서 도는 감독자도 문항마다 오래 멈추지 않게 짧게만 기다린다
  return waitingUpTo(HELD_WAIT_MS, () => (tool === "claude-code" ? readClaudeFacts(environment) : readCodexFacts(environment)));
}

async function readCodexFacts(environment: PlanEnvironment): Promise<LocalFacts> {
  // 홈이나 Codex 홈이 네트워크 공유면 읽지 않는다(원격 파일 접근이 된다)
  if (isRemotePath(environment.homedir) || isRemotePath(codexHome(environment.env, environment.homedir))) {
    return {
      os: `${environment.platform} ${environment.osRelease}`,
      executable: { path: null, fingerprint: null },
      shell: { source: null, verifiedArgs: [], unverifiedArgs: [] },
      config: { status: "unreadable", approval: null, sandbox: null, reviewer: null, windowsSandbox: null, model: null, effort: null, mcpServers: 0, rulesFiles: 0, allowRules: 0, personalInstructions: false, hooks: { sources: 0, sessionStart: false, unreadable: 0 }, fingerprint: sha("remote-home") },
    };
  }
  const path = await findCodexExecutable(environment);
  return {
    os: `${environment.platform} ${environment.osRelease}`,
    executable: { path, fingerprint: path === null ? null : await hashFile(path) },
    shell: await readShellFacts(environment),
    config: await readConfigFacts(environment),
  };
}

/** --max-cost <통화:금액>. 없으면 null, 꼴이 틀리면 invalid다 */
export function parseCostCap(value: string | null): CostCap | null | "invalid" {
  if (value === null) return null;
  const match = /^([A-Za-z]{3}):(\d{1,9}(?:\.\d{1,2})?)$/.exec(value.trim());
  if (match === null) return "invalid";
  const amount = Number(match[2]);
  return Number.isFinite(amount) && amount <= 1_000_000_000 ? { currency: match[1]!.toUpperCase(), amount } : "invalid";
}

/**
 * 요구한 비용 상한을 제공자가 집행할 수 있는지. Codex CLI는 한 회차의 사용 금액 상한을 받는 수단이 없어(0.172.0) 집행 불가다.
 * 집행 불가·불명이면 응시를 승인해도 시작하지 않는다(설계 2절). 횟수·시간 제한으로 대신하지 않는다.
 */
export function costCapEnforcement(tool: string, cap: CostCap | null): "not_requested" | "enforced" | "unenforceable" | "unknown" {
  if (cap === null) return "not_requested";
  return tool === "codex" || tool === "claude-code" ? "unenforceable" : "unknown";
}

export interface PlanOptions {
  legacyRetest?: boolean;
  tool?: PracticeTool;
  groupId?: string;
  lang: PracticeLang;
  runs: number;
  costCap: CostCap | null;
  retestOf: string | null;
}

/** 로컬 사실로 계획 조건을 만든다. 원격 정책은 늘 확인 대기다 */
export function conditionsFrom(facts: LocalFacts, options: PlanOptions): PlanConditions {
  const permissions = sha(JSON.stringify([facts.config.approval, facts.config.sandbox, facts.config.reviewer, facts.config.windowsSandbox, facts.config.allowRules]));
  return {
    os: facts.os,
    tool: options.tool ?? "codex",
    ...(options.groupId === undefined ? {} : { groupId: options.groupId }),
    executable: { path: facts.executable.path ?? "", version: null, fingerprint: facts.executable.fingerprint, shellArgs: facts.shell.verifiedArgs },
    configFingerprint: facts.config.fingerprint,
    permissions,
    costCap: options.costCap,
    suiteVersion: SUITE_VERSION,
    examRulesVersion: options.retestOf !== null && options.legacyRetest ? LEGACY_EXAM_RULES_VERSION : EXAM_RULES_VERSION,
    runs: options.runs,
    lang: options.lang,
    retestOf: options.retestOf,
    policy: { status: "pending", fingerprint: null },
  };
}

/** 예상 부담. 회차마다 3세션, 풀이 16분, 준비·정리·채점 포함 21분 15초. 토큰·금액은 첫 실행에 미측정이다 */
export function expectedLoad(runs: number): { sessions: number; solveMs: number; totalMs: number; usage: "unmeasured" } {
  return { sessions: 3 * runs, solveMs: BUDGETS.toolSolveMs * runs, totalMs: BUDGETS.toolTotalMs * runs, usage: "unmeasured" };
}

/** Windows 11의 첫 빌드. 그보다 낮거나 알 수 없으면 시범 범위(Windows 11) 밖이다 */
const WINDOWS_11_BUILD = 22000;

/** 이 PC의 파일만 보고 정하는 미지원 사유. 설정을 되돌리면 풀린다(정책 조회가 내는 사유와 겹치지 않는다) */
export const LOCAL_REASONS = ["os_not_supported_yet", "windows_version_not_supported", "codex_not_found", "claude_not_found", "config_unparsable", "config_unreadable", "custom_endpoint"] as const;
export type LocalReason = (typeof LOCAL_REASONS)[number];

/** 지원 여부: Windows·codex.exe·설정을 읽을 수 있을 때만 이 시범의 대상이다 */
export function unsupportedReason(facts: LocalFacts, platform: NodeJS.Platform, tool: PracticeTool = "codex"): LocalReason | null {
  if (platform !== "win32") return "os_not_supported_yet";
  const build = /\b10\.0\.(\d+)\b/.exec(facts.os);
  if (build === null || Number(build[1]) < WINDOWS_11_BUILD) return "windows_version_not_supported";
  if (facts.executable.path === null) return tool === "codex" ? "codex_not_found" : "claude_not_found";
  if (facts.config.status === "unparsable") return "config_unparsable";
  if (facts.config.status === "unreadable") return "config_unreadable";
  // 첫 시범은 Anthropic에 직접 연결하는 Claude Code만 연다(로그인 상태의 제공자 칸만으로는 대체 주소를 알 수 없다)
  if (tool === "claude-code" && facts.config.endpoint === "custom") return "custom_endpoint";
  return null;
}

export interface LocalPlan {
  plan: PlanRecord;
  facts: LocalFacts;
  load: ReturnType<typeof expectedLoad>;
  costCap: ReturnType<typeof costCapEnforcement>;
  unsupported: string | null;
}

/** 로컬 계획을 만들어 저장하고 번호를 준다 */
export async function makeLocalPlan(stateDir: string, environment: PlanEnvironment, options: PlanOptions, clock: PracticeClock): Promise<LocalPlan> {
  const facts = await readLocalFacts(environment, options.tool);
  const plan = await createPlan(stateDir, conditionsFrom(facts, options), clock);
  return { plan, facts, load: expectedLoad(options.runs), costCap: costCapEnforcement(options.tool ?? "codex", options.costCap), unsupported: unsupportedReason(facts, environment.platform, options.tool) };
}
