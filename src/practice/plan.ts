// 2교시 로컬 계획: 로컬 파일만 읽어 실행 파일·셸이 보태는 인수·설정·권한 요약과 예상 부담을 만들고 계획 번호를 준다(자식·통신·모델 기동 0건)
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { claudeHome } from "../adapters/claude/locate.ts";
import { codexHome } from "../adapters/codex/locate.ts";
import { isTable, parseCodexConfig, type TomlTable } from "../scan/codex-config.ts";
import { safetyOf } from "../scan/codex-settings.ts";
import { BUDGETS } from "./process.ts";
import { createPlan, type PracticeClock } from "./state.ts";
import { EXAM_RULES_VERSION, SUITE_VERSION, type CostCap, type PlanConditions, type PlanRecord, type PracticeLang, type PracticeTool } from "./types.ts";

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
  hooks: { sources: number; sessionStart: boolean; unreadable: number };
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
  return new Promise((resolve) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", () => resolve(null));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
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
    try { return JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")) as unknown; }
    catch { return null; }
  })();
  const status = typeof bytes === "string" ? bytes : isPlainTable(doc) ? "ok" : "unparsable";
  if (typeof bytes !== "string") hashParts.push(bytes);
  const notes = await Promise.all(["CLAUDE.md", join("rules", "CLAUDE.md")].map(name => safe ? readOptional(join(configDir, name)) : "unreadable"));
  for (const [index, note] of notes.entries()) {
    if (typeof note !== "string") hashParts.push(Buffer.from(String(index)), note);
  }
  const settings = isPlainTable(doc) ? doc : {};
  const fingerprint = hashParts.length === 0 ? null : sha(Buffer.concat(hashParts));
  return {
    os,
    executable: { path, fingerprint: path === null ? null : await hashFile(path) },
    shell: { source: null, verifiedArgs: [], unverifiedArgs: [] },
    config: {
      status: status === "missing" ? "missing" : status === "unreadable" || notes.includes("unreadable") ? "unreadable" : status,
      approval: "acceptEdits", sandbox: null, reviewer: null, windowsSandbox: null,
      model: typeof settings.model === "string" ? settings.model : null,
      effort: typeof settings.effortLevel === "string" ? settings.effortLevel : null,
      mcpServers: 0, rulesFiles: 0, allowRules: 0,
      personalInstructions: notes.some(note => typeof note !== "string"),
      hooks: { sources: isPlainTable(settings.hooks) ? 1 : 0, sessionStart: isPlainTable(settings.hooks) && "SessionStart" in settings.hooks, unreadable: 0 },
      fingerprint,
    },
  };
}

/** 로컬 파일만 읽는다. 자식 실행·통신·앱 서버·모델·훅·MCP 기동은 하지 않는다 */
export async function readLocalFacts(environment: PlanEnvironment, tool: PracticeTool = "codex"): Promise<LocalFacts> {
  if (tool === "claude-code") return readClaudeFacts(environment);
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
    examRulesVersion: EXAM_RULES_VERSION,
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

/** 지원 여부: Windows·codex.exe·설정을 읽을 수 있을 때만 이 시범의 대상이다 */
/** Windows 11의 첫 빌드. 그보다 낮거나 알 수 없으면 시범 범위(Windows 11) 밖이다 */
const WINDOWS_11_BUILD = 22000;

export function unsupportedReason(facts: LocalFacts, platform: NodeJS.Platform, tool: PracticeTool = "codex"): string | null {
  if (platform !== "win32") return "os_not_supported_yet";
  const build = /\b10\.0\.(\d+)\b/.exec(facts.os);
  if (build === null || Number(build[1]) < WINDOWS_11_BUILD) return "windows_version_not_supported";
  if (facts.executable.path === null) return tool === "codex" ? "codex_not_found" : "claude_not_found";
  if (facts.config.status === "unparsable") return "config_unparsable";
  if (facts.config.status === "unreadable") return "config_unreadable";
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
