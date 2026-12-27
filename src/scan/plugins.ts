// 설치된 플러그인(installed_plugins.json)마다 설치 위치, 매니페스트와 마켓 항목을 합친 유효 구성(알아보지 못한 것 포함), 유효 이름, 기대는 플러그인, 훅·MCP 서버 정의·스킬 경로를 읽는다(설계 10 「플러그인의 구성」, 16.2 A2)
import { createHash } from "node:crypto";
import { lstat, readlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { normalizePath } from "../adapters/claude/locate.ts";
import { entryInfo, listDir, readJson, readText, type JsonRead } from "./fs.ts";
import { hookFileEvents, inlineHookEvents } from "./hooks.ts";
import { reachesNetwork, type LinkOps } from "./instructions.ts";
import { isObject } from "./json.ts";

export type ComponentKind =
  | "skills"
  | "commands"
  | "agents"
  | "workflows"
  | "outputStyles"
  | "themes"
  | "monitors"
  | "hooks"
  | "bin"
  | "settings"
  | "mcpServers"
  | "lspServers"
  | "userConfig"
  | "channels";

/** 플러그인 뿌리의 기본 자리(공식 문서 plugins-reference). 뿌리에 바로 놓인 SKILL.md는 여기에 없어서 알아보지 못한 것이 된다(설계 10) */
const DEFAULT_ENTRIES: Readonly<Record<string, ComponentKind>> = {
  skills: "skills",
  commands: "commands",
  agents: "agents",
  workflows: "workflows",
  "output-styles": "outputStyles",
  themes: "themes",
  monitors: "monitors",
  hooks: "hooks",
  bin: "bin",
  "settings.json": "settings",
  ".mcp.json": "mcpServers",
  ".lsp.json": "lspServers",
};

/** 구성 요소를 정하는 매니페스트 열쇠. */
const MANIFEST_COMPONENTS: readonly [string, ComponentKind][] = [
  ["skills", "skills"],
  ["commands", "commands"],
  ["agents", "agents"],
  ["workflows", "workflows"],
  ["outputStyles", "outputStyles"],
  ["hooks", "hooks"],
  ["mcpServers", "mcpServers"],
  ["lspServers", "lspServers"],
  ["userConfig", "userConfig"],
  ["channels", "channels"],
];
const COMPONENT_KEYS = new Set(MANIFEST_COMPONENTS.map(([key]) => key));

/** plugin.json이 있을 때 마켓 항목에서 더해지는 구성 요소(strict가 참일 때. 공식 문서 manifest-reference 「How entry fields combine with plugin.json」) */
const ENTRY_APPENDED = new Set(["commands", "agents", "skills", "hooks", "outputStyles", "themes"]);

/** 소개 파일. 이름이 README·LICENSE·CHANGELOG로 시작하는 파일과 package.json이다. 점으로 시작하는 것은 따로 뺀다(설계 10 「플러그인의 구성」). */
const INTRO_FILES = /^(readme|license|changelog)|^package\.json$/i;

/** 뿌리의 보조 폴더. 도구가 스스로 싣지 않는 폴더다(설계 10 「플러그인의 구성」, 공식 문서 manifest-reference 「Standard layout」). 이름은 대소문자를 가리지 않고 견준다 */
const HELPER_DIRS = new Set(["docs", "tests", "test", "examples", "assets", "images", "scripts"]);

/** 마켓의 뿌리를 뜻하는 source(설계 10). */
const MARKET_ROOT_SOURCES = new Set([".", "./"]);

/** 주소로 적은 MCP 묶음. 도구는 내려받아 읽지만 스캐너는 내려받지 않으므로 정의를 읽지 못한 것으로 둔다. 다른 주소는 도구의 검증에 걸린다 */
const PACKED_URL = /^https?:\/\/.*\.(?:mcpb|dxt)$/;

/** ./로 시작하고 .. 부분이 없는 경로. 마켓 항목의 source와 MCP 파일은 이 꼴만 받는다. .. 부분이 있으면 안쪽을 가리켜도 읽지 않는다(공식 문서 errors 「Server file path not read」) */
const wellFormedPath = (path: string): boolean => path.startsWith("./") && !path.split(/[\\/]/).includes("..");

/** 구성 요소의 선언을 차례대로 편다. 글자는 경로, 묶음은 인라인이고 목록은 둘을 섞을 수 있다(공식 문서 plugins-reference 「Hooks」, 「MCP servers」) */
const declarationsOf = (value: unknown): unknown[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/** 구성 요소의 자리를 적는 열쇠 */
const PLACE_KEYS = ["skills", "commands", "agents", "workflows", "outputStyles", "hooks", "mcpServers", "lspServers"];

/**
 * 매니페스트나 마켓 항목이 도구의 검증을 통과하는 꼴인지. 구성 요소는 ./로 시작하는 경로(스킬은 .도 된다)나 묶음으로 적고, 서버는 MCP 묶음의 주소로도 적는다. 버전은 글자다.
 * 하나라도 틀리면 도구는 그 구성 요소만 빼는 것이 아니라 플러그인을 통째로 싣지 않는다(공식 문서 plugins-reference 「Path rules」, Claude Code 2.1.356에서 확인, 짝 20차 뒤)
 */
function passesCheck(source: Json): boolean {
  const { themes, monitors } = isObject(source.experimental) ? source.experimental : ({} as Json);
  const fits = (key: string, item: unknown): boolean =>
    isObject(item) || (typeof item === "string" && (item.startsWith("./") || (key === "skills" && item === ".") || (key === "mcpServers" && PACKED_URL.test(item))));
  const places: Json = { ...Object.fromEntries(PLACE_KEYS.map((key) => [key, source[key]])), themes, monitors };
  return (source.version === undefined || typeof source.version === "string") && Object.entries(places).every(([key, value]) => declarationsOf(value).every((item) => fits(key, item)));
}

/** 스킬 폴더에 둔 플러그인의 ID에서 마켓 자리에 오는 이름(공식 문서 marketplace-reference 「Reserved names」). */
export const SKILLS_DIR = "skills-dir";

/** ID의 @ 앞(마켓 항목의 이름)과 뒤(마켓의 이름) */
export function splitId(id: string): { entryName: string; marketplace: string } {
  const at = id.lastIndexOf("@");
  return at === -1 ? { entryName: id, marketplace: "" } : { entryName: id.slice(0, at), marketplace: id.slice(at + 1) };
}

/**
 * 뿌리 항목 하나가 소개 쪽인지. 소개 파일, SKILL.md가 아닌 .md 파일(문서), 보조 폴더다. 링크는 대상의 꼴로 본다.
 * .md는 대소문자를 가리지 않고 보고, 뿌리의 SKILL.md(대소문자 상관없이)는 알아보지 못한 것으로 남긴다(엄한 쪽).
 */
async function isIntroEntry(root: string, name: string): Promise<boolean> {
  const lower = name.toLowerCase();
  const info = await entryInfo(join(root, name));
  if (info.isFile) return INTRO_FILES.test(name) || (lower.endsWith(".md") && lower !== "skill.md");
  if (info.isDir) return HELPER_DIRS.has(lower);
  return false;
}

/** 매니페스트의 소개 열쇠와 dependencies. 이 밖의 열쇠 가운데 구성 요소가 아닌 것은 알아보지 못한 것이다. */
const INTRO_KEYS = new Set(["$schema", "name", "displayName", "version", "description", "author", "homepage", "repository", "license", "keywords", "metadata", "defaultEnabled", "dependencies"]);

/** 마켓 항목의 열쇠 가운데 구성 요소가 아닌 것(공식 문서 marketplace-reference 「Plugin entries」). 마켓 항목이 매니페스트 노릇을 할 때 이 밖의 열쇠는 알아보지 못한 것이다. */
const ENTRY_INTRO_KEYS = new Set([...INTRO_KEYS, "source", "category", "tags", "strict", "relevance", "headers", "headersHelper"]);

type Json = Record<string, unknown>;

export interface McpDefinitionEntry {
  name: string;
  /** 서버 정의(메모리에서만 쓴다) */
  definition: Json | null;
}

/**
 * 플러그인이 어디에서 실리는지. recorded는 설치 기록의 범위에서만, everywhere는 설정에서 켠 곳마다(로컬 마켓의 것), fetched는 기록이 없어 사용자가 스스로 켠 곳에서만이다
 * (공식 문서 plugins loading 「Enabled in project settings but not installed」, Claude Code 2.1.356에서 확인, 짝 19차)
 */
export type PluginReach = "recorded" | "everywhere" | "fetched";

/** 설치 기록 하나 */
export interface InstallRecord {
  /** 기록 파일에 적힌 차례. 같은 플러그인의 기록이 여럿이면 한 곳에서는 거기에 맞는 것 가운데 앞선 것 하나만 실린다 */
  order: number;
  scope: string;
  /** 프로젝트·로컬 범위의 프로젝트(정규화). 적지 않았으면 null이다 */
  projectPath: string | null;
}

export interface PluginInstall {
  /** '<마켓 항목 이름>@<마켓>'. enabledPlugins·pluginUsage·설치 기록의 열쇠다 */
  id: string;
  /** 마켓 항목의 이름(id의 @ 앞). 다른 플러그인의 dependencies가 가리키는 이름이다 */
  entryName: string;
  marketplace: string;
  /** 구성 요소의 이름 접두로 쓰는 유효 이름. plugin.json의 name, 없으면 마켓 항목의 이름이다(공식 문서 plugins-reference 「Required fields」) */
  name: string;
  /** 이 설치 위치를 쓰는 설치 기록 */
  records: readonly InstallRecord[];
  /** 그 기록의 범위(중복 없이 차례대로) */
  scopes: string[];
  /** 프로젝트·로컬 범위 기록의 프로젝트(정규화, 차례대로) */
  projectPaths: string[];
  reach: PluginReach;
  installPath: string;
  /** 놓인 곳의 링크를 푼 실제 경로(정규화). 놓인 곳이 없거나 풀지 못하면 null이다. 플러그인 스킬을 그 플러그인에 이을 때 쓴다(설계 18.1 「읽지 못한 곳」) */
  installRealPath: string | null;
  exists: boolean;
  manifest: "ok" | "missing" | "unparsable" | "unreadable";
  /** 마켓 항목. missing은 마켓의 목록 파일이나 그 이름의 항목이 없는 것이다. none은 마켓에서 오지 않은 플러그인(스킬 폴더에 둔 것)이라 항목이 없는 것이 정상이다 */
  marketplaceEntry: "ok" | "missing" | "unreadable" | "none";
  /**
   * 어느 설정에도 켜고 끈 값이 없을 때 켜지는지. 마켓에서 설치한 플러그인은 꺼짐이다. 도구는 설치할 때 defaultEnabled를 보고 그 값을 설정에 적고, 그 뒤에는 설정만 본다
   * (공식 문서 settings-reference 「enabledPlugins」, Claude Code 2.1.356에서 확인, 짝 18차 뒤). 스킬 폴더에 둔 플러그인은 매니페스트의 defaultEnabled, 없으면 켜짐이다
   */
  defaultEnabled: boolean;
  components: ComponentKind[];
  /** 알아보지 못한 뿌리 항목과 열쇠(매니페스트 열쇠는 "manifest:", 매니페스트 노릇을 하는 마켓 항목의 열쇠는 "entry:" 접두, 이름 차례) */
  unknownEntries: string[];
  /** plugin.json과 마켓 항목의 dependencies를 합친 플러그인 이름(마켓과 버전 조건은 뗀다). 구성을 모르면 null(기대는지 알 수 없음) */
  dependencies: string[] | null;
  /** 구성을 아는지. 놓인 곳이나 그 목록을 읽지 못함, 매니페스트가 있는데 풀리지 않음, 마켓 항목을 읽지 못함, 뜨지 않는 조합(strict가 거짓인데 마켓 항목에도 구성 요소)이면 거짓이다(설계 10) */
  compositionKnown: boolean;
  /** 사건마다 합친 훅 묶음 하나(메모리에서만 쓴다) */
  hookEvents: unknown[];
  hooksUnreadable: boolean;
  /** 파일에 적은 차례다. 한 플러그인이 같은 주소를 두 번 적으면 도구는 앞의 것만 싣는다(짝 19차) */
  mcpServers: McpDefinitionEntry[];
  mcpUnreadable: boolean;
  /** 지금 열지 못한 파일이 있어 서버를 다 보지 못했다. 풀리지 않는 파일의 서버는 도구도 싣지 않으므로 여기에 들지 않는다 */
  serversLocked: boolean;
  /** 스킬 경로(기본 skills와 매니페스트·마켓 항목의 skills). 경로 자체가 스킬 폴더일 수도 있다. 구성을 모르면 비어 있다 */
  skillRoots: string[];
  /** 이 플러그인 안의 자리를 도구가 여는지(InstallGroup의 linksWithin). 거짓인 자리는 조회하지 않는다 */
  opens: (path: string) => Promise<boolean>;
}

export interface PluginsScan {
  file: "ok" | "missing" | "unparsable" | "unreadable";
  plugins: PluginInstall[];
  /** 설정에서 켰는데, 지금 열지 못한 파일(설치 기록, 마켓의 목록)이 있어 찾지 못한 ID */
  locked: string[];
}

const pathsOf = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const firstSegment = (path: string): string => path.replace(/\\/g, "/").replace(/^\.\//, "").split("/")[0] ?? "";
const bareName = (name: string): string => (name.includes("@") ? name.slice(0, name.indexOf("@")) : name);
/** 정규화한 경로가 base이거나 그 안인지 */
const within = (path: string, base: string): boolean => path === base || path.startsWith(base.endsWith("/") ? base : `${base}/`);
const realPathOf = async (path: string): Promise<string | null> => (await entryInfo(path)).realPath;
/** 연결을 푼 자리가 base의 실제 자리 안인지. 없는 자리는 밖이 아니다 */
const staysIn = (base: string | null, real: string | null): boolean => base === null || real === null || within(real, base);
/** 한 번 본 자리의 답을 기억한다. 한 플러그인의 스킬이 많아도 그 위의 폴더를 되풀이해 조회하지 않는다 */
function rememberedLinks(): LinkOps {
  const seen = new Map<string, ReturnType<LinkOps["lstat"]>>();
  return { readlink, lstat: (path) => seen.get(path) ?? seen.set(path, lstat(path)).get(path)! };
}

/** MCP 정의 묶음({ mcpServers: { 이름: 정의 } } 또는 { 이름: 정의 })을 적은 차례대로 펼친다. mcpServers 열쇠가 있는데 객체가 아니거나 모양이 다르면 null이다. */
export function mcpMapOf(value: unknown): McpDefinitionEntry[] | null {
  if (!isObject(value)) return null;
  let map: Json = value;
  if (Object.hasOwn(value, "mcpServers")) {
    if (!isObject(value.mcpServers)) return null;
    map = value.mcpServers;
  }
  return Object.keys(map).map((name) => ({ name, definition: isObject(map[name]) ? (map[name] as Json) : null }));
}

type ReadStatus = "ok" | "missing" | "unparsable" | "unreadable";

/** 더해 둔 마켓 하나 */
export interface Market {
  /** 목록 파일(marketplace.json)의 상태. ok가 아니면 항목을 모른다 */
  status: ReadStatus;
  /** 이름 → 항목 */
  entries: Map<string, Json>;
  /** 이 PC의 폴더나 파일로 더했다. 받아 온 마켓과 달리 그 안의 플러그인을 복사하지 않고 그 자리에서 싣는다 */
  local: boolean;
  /** 마켓의 뿌리 폴더. 주소로 더해 목록 파일 하나만 받은 마켓이면 null이고, 그 마켓 안의 자리를 적은 플러그인은 싣지 않는다 */
  root: string | null;
  /** 이름만 적은 source가 시작하는 폴더(metadata.pluginRoot). 없거나 도구가 받지 않는 글이면 null이다 */
  pluginRoot: string | null;
}

export interface MarketplaceEntries {
  /** known_marketplaces.json의 상태. ok가 아니면 마켓을 하나도 모른다 */
  file: ReadStatus;
  markets: Map<string, Market>;
}

const LOCAL_SOURCES: ReadonlySet<unknown> = new Set(["directory", "file"]);

/** <홈>/plugins/known_marketplaces.json의 installLocation 아래 .claude-plugin/marketplace.json에서 마켓 항목을 읽는다. */
export async function readMarketplaceEntries(claudeHome: string): Promise<MarketplaceEntries> {
  const markets = new Map<string, Market>();
  const known = await readJson(join(claudeHome, "plugins", "known_marketplaces.json"));
  if (known.status !== "ok") return { file: known.status, markets };
  if (!isObject(known.value)) return { file: "unparsable", markets };
  for (const [name, info] of Object.entries(known.value)) {
    const market: Market = { status: "unparsable", entries: new Map(), local: false, root: null, pluginRoot: null };
    markets.set(name, market);
    if (!isObject(info) || typeof info.installLocation !== "string") continue;
    // installLocation이 폴더이면 그 아래의 .claude-plugin/marketplace.json, 파일이면 그 파일이다(설계 10 「마켓 항목」. 주소로 더한 마켓은 파일 하나일 수 있다)
    const location = info.installLocation;
    const single = (await entryInfo(location)).isFile;
    if (!single) market.root = location;
    market.local = isObject(info.source) && LOCAL_SOURCES.has(info.source.source);
    const list = single ? location : join(location, ".claude-plugin", "marketplace.json");
    const read: JsonRead = (await leadsAway(location, list)) ? { status: "unreadable" } : await readJson(list);
    if (read.status !== "ok") {
      market.status = read.status;
      continue;
    }
    if (!isObject(read.value) || !Array.isArray(read.value.plugins)) continue;
    market.status = "ok";
    // 검증에 걸린 항목은 그 항목만 버린다
    for (const entry of read.value.plugins) if (isObject(entry) && typeof entry.name === "string" && !market.entries.has(entry.name) && passesCheck(entry)) market.entries.set(entry.name, entry);
    if (isObject(read.value.metadata) && typeof read.value.metadata.pluginRoot === "string" && plainFolder(read.value.metadata.pluginRoot)) market.pluginRoot = read.value.metadata.pluginRoot;
  }
  return { file: "ok", markets };
}

/** 경로 한 칸의 이름으로 쓸 수 있는 글 */
const plainName = (part: string): boolean => !/^\.{0,2}$|[\\/:]/.test(part);
/** 도구가 metadata.pluginRoot로 받는 글. 마켓 안의 상대 경로만이다. 절대 경로와 네트워크 경로, ..나 빈 칸이 든 것은 받지 않는다 */
const plainFolder = (path: string): boolean => path === "." || path === "./" || path.replace(/^\.\//, "").replace(/\/$/, "").split("/").every(plainName);

/**
 * 이 PC에 있는 base 안의 자리가 연결을 따라 네트워크로 이어지는지. 마켓과 플러그인은 남이 쓴 것이라 그런 자리는 조회도 하지 않는다.
 * base가 스스로 네트워크에 있으면 사용자가 거기에 둔 것이고 도구도 늘 여는 곳이라 그대로 읽는다
 */
const leadsAway = async (base: string, path: string): Promise<boolean> => !(await reachesNetwork(base)) && (await reachesNetwork(path));

/**
 * 마켓 항목의 source가 가리키는 마켓 안의 폴더. 바깥에서 받아 오는 것(객체)과 도구가 받지 않는 꼴이면 null이다.
 * ./로 시작하는 경로와 "."은 마켓의 뿌리에서, 이름만 적은 것은 metadata.pluginRoot에서 시작한다(공식 문서 marketplace-reference 「Relative path plugin source」, Claude Code 2.1.356에서 확인, 짝 19차)
 */
async function dirInMarket({ root, pluginRoot }: Market, source: unknown): Promise<string | null> {
  if (root === null || typeof source !== "string") return null;
  const dir = source === "." || wellFormedPath(source) ? resolve(root, source) : pluginRoot !== null && plainName(source) ? resolve(root, pluginRoot, source) : null;
  return dir === null || (await leadsAway(root, manifestIn(dir))) ? null : dir;
}

const manifestIn = (dir: string): string => join(dir, ".claude-plugin", "plugin.json");
/** 적은 버전. 빈 글은 적지 않은 것이다 */
const versionOf = (source: unknown): string | null => (isObject(source) && typeof source.version === "string" && source.version !== "" ? source.version : null);
const shortHash = (hash: unknown): string | null => (typeof hash === "string" && hash !== "" ? hash.slice(0, 12) : null);

/** 지금 열지 못한 파일이 있어 알 수 없다 */
const LOCKED = Symbol("locked");

/** 마켓을 받은 커밋. 마켓 폴더의 깃 HEAD가 먼저이고, 없으면 .gcs-sha에 적힌 것이다. 어느 것도 없으면 null이다 */
async function marketCommit(root: string): Promise<string | null | typeof LOCKED> {
  let locked = false;
  const textOf = async (...parts: string[]): Promise<string> => {
    const path = join(root, ...parts);
    if (await leadsAway(root, path)) return "";
    const read = await readText(path);
    if (read.status === "unreadable") locked = true;
    return read.status === "ok" ? read.text.trim() : "";
  };
  const head = await textOf(".git", "HEAD");
  const ref = /^ref: (\S+)$/.exec(head)?.[1];
  const packed = async (): Promise<string> => (await textOf(".git", "packed-refs")).split("\n").find((line) => line.trim().endsWith(` ${ref}`))?.split(" ")[0] ?? "";
  const commits = [ref === undefined ? head : (await textOf(".git", ref)) || (await packed()), await textOf(".gcs-sha")];
  return locked ? LOCKED : (commits.find((commit) => /^[0-9a-f]{40,}$/i.test(commit)) ?? null);
}

/** 사본 폴더의 이름. exact는 그 이름의 것만이고, ending은 이름을 정할 수 없어 하나 남은 사본의 이름이 그렇게 끝날 때만이다. null이면 도구가 싣는 사본이 없다 */
type CopyName = { exact: string } | { ending: string } | null;

/** 마켓 안에 든 플러그인. 버전은 원본의 매니페스트, 항목, 마켓의 커밋 차례로 정하고 아무것도 없으면 unknown이다 */
async function insideCopyName(market: Market, entry: Json): Promise<CopyName | typeof LOCKED> {
  const original = await dirInMarket(market, entry.source);
  // 자리가 없거나(로컬 마켓이면 제자리에서 싣는 것이 아니다) 연결을 푼 원본이 마켓 밖이면 싣지 않는다. 원본의 폴더가 없으면 항목부터 본다
  if (original === null || !staysIn(await realPathOf(market.root!), await realPathOf(original))) return null;
  const manifest = await readJson(manifestIn(original));
  if (manifest.status === "unreadable") return LOCKED;
  const version = versionOf(manifest.status === "ok" ? manifest.value : null) ?? versionOf(entry);
  if (version !== null) return { exact: version };
  const commit = await marketCommit(market.root!);
  return commit === LOCKED ? LOCKED : { exact: shortHash(commit) ?? "unknown" };
}

/** 바깥에서 받는 플러그인. 버전은 항목, 고정해 둔 커밋이나 지문의 차례로 정한다. 저장소의 하위 폴더를 받는 것(git-subdir)은 그 경로의 지문을 덧붙인다 */
function outsideCopyName(source: Json, entry: Json): CopyName {
  const version = versionOf(entry);
  if (version !== null) return { exact: version };
  const path = source.source === "git-subdir" && typeof source.path === "string" ? source.path.replace(/^\.\//, "").replace(/\/+$/, "") : null;
  const ending = path === null ? "" : `-${createHash("sha256").update(path).digest("hex").slice(0, 8)}`;
  const pinned = shortHash(source.source === "archive" ? source.sha256 : source.sha);
  if (pinned !== null) return { exact: `${pinned}${ending}` };
  if (source.source === "npm" && source.version !== undefined) return { exact: "unknown" };
  return source.source === "archive" || source.source === "command" ? null : { ending };
}

/**
 * 설치 기록이 없는 플러그인을 받아 둔 사본의 폴더. 설정만 옮긴 PC에서는 도구가 켜 둔 플러그인을 받아 두고 기록은 남기지 않는다.
 * 사본은 마켓, 플러그인, 버전 폴더 아래에 있고 폴더 이름에 쓰지 않는 글자는 -로 바뀐다. 버전이 맞지 않는 사본이 하나 남아 있어도 싣지 않는다
 * (공식 문서 plugins loading 「How Claude Code computes the version」, Claude Code 2.1.356에서 확인, 짝 19·20차)
 */
async function fetchedCopy(claudeHome: string, { markets }: MarketplaceEntries, id: string): Promise<string | null | typeof LOCKED> {
  const { entryName, marketplace } = splitId(id);
  const market = markets.get(marketplace);
  const entry = market?.entries.get(entryName);
  if (market === undefined || entry === undefined) return null;
  const outside = isObject(entry.source) ? entry.source : null;
  const name = outside === null ? await insideCopyName(market, entry) : outsideCopyName(outside, entry);
  if (name === null || name === LOCKED) return name;
  const place = join(claudeHome, "plugins", "cache", ...[marketplace, entryName].map((one) => one.replace(/[^\w-]/g, "-")));
  /** 그 이름의 사본이 있는지. 빈 폴더는 없는 것이다. kept면 연결이거나 버리려고 표시한(.orphaned_at) 것도 뺀다 */
  const has = async (folder: string, kept: boolean): Promise<boolean> => {
    const info = await entryInfo(join(place, folder));
    if (!info.isDir || (kept && info.isLink)) return false;
    const listing = await listDir(join(place, folder));
    return listing.status !== "ok" || (listing.names.length > 0 && !(kept && listing.names.includes(".orphaned_at")));
  };
  if ("exact" in name) {
    const folder = name.exact.replace(/[^\w.-]/g, "-");
    return (await has(folder, outside === null)) ? join(place, folder) : null;
  }
  if (await has("unknown", false)) return join(place, "unknown");
  const listing = await listDir(place);
  if (listing.status === "unreadable") return LOCKED;
  const copies: string[] = [];
  for (const folder of listing.status === "ok" ? listing.names : []) if (await has(folder, true)) copies.push(folder);
  return copies.length === 1 && copies[0]!.endsWith(name.ending) ? join(place, copies[0]!) : null;
}

/** 훅 묶음들을 사건마다 합친다. replace에 든 사건은 앞의 것을 대신한다(마켓 항목의 훅). */
function mergeEvents(base: readonly unknown[], replace: unknown): Json {
  const merged: Json = Object.create(null) as Json;
  for (const events of base) {
    if (!isObject(events)) continue;
    for (const [event, groups] of Object.entries(events)) if (Array.isArray(groups)) merged[event] = [...((merged[event] as unknown[] | undefined) ?? []), ...groups];
  }
  if (isObject(replace)) for (const [event, groups] of Object.entries(replace)) if (Array.isArray(groups)) merged[event] = [...groups];
  return merged;
}

export interface InstallGroup {
  id: string;
  installPath: string;
  records: InstallRecord[];
  /** 없으면 recorded다 */
  reach?: PluginReach;
  /**
   * 플러그인 폴더와 그 안의 연결이 가리켜도 되는 폴더. 도구는 연결을 푼 자리가 그 밖인 것을 싣지 않는다. 로컬 마켓의 원본은 그 마켓, 프로젝트의 스킬 폴더에 둔 것은 그 프로젝트이고,
   * 적지 않으면 플러그인 폴더 자신이다. 사용자의 스킬 폴더에 둔 것(null)은 어디를 가리켜도 싣는다(Claude Code 2.1.356에서 확인, 짝 19·20차)
   */
  linksWithin?: string | null;
}

export async function readPluginInstall(group: InstallGroup, markets: MarketplaceEntries): Promise<PluginInstall> {
  const { id, installPath, records, linksWithin = installPath } = group;
  const { entryName, marketplace } = splitId(id);
  const links = rememberedLinks();
  const networked = await reachesNetwork(linksWithin ?? installPath, links);
  const boundary = linksWithin === null ? null : await realPathOf(linksWithin);
  const opens = async (path: string, inside = boundary): Promise<boolean> => (networked || !(await reachesNetwork(path, links))) && staysIn(inside, await realPathOf(path));
  const plugin: PluginInstall = {
    id,
    entryName,
    marketplace,
    name: entryName,
    records,
    scopes: [...new Set(records.map(({ scope }) => scope))].sort(),
    projectPaths: [...new Set(records.flatMap(({ projectPath }) => projectPath ?? []))].sort(),
    reach: group.reach ?? "recorded",
    installPath,
    installRealPath: null,
    exists: false,
    manifest: "missing",
    marketplaceEntry: "missing",
    defaultEnabled: false,
    components: [],
    unknownEntries: [],
    dependencies: null,
    compositionKnown: false,
    hookEvents: [],
    hooksUnreadable: false,
    mcpServers: [],
    mcpUnreadable: false,
    serversLocked: false,
    skillRoots: [],
    opens,
  };
  // 구성을 모르는 플러그인은 구성과 스킬을 보지 않는다. 훅과 MCP 정의도 읽지 못한 것으로 적는다(설계 10, 20.1)
  const unknown = (): PluginInstall => {
    plugin.hooksUnreadable = true;
    plugin.mcpUnreadable = true;
    return plugin;
  };

  // 스킬 폴더에 둔 플러그인은 마켓에서 오지 않는다. 마켓 항목 없이(빈 항목으로) 매니페스트와 폴더로 구성을 안다(설계 10 「스킬 폴더에 둔 플러그인」)
  const market = markets.markets.get(marketplace);
  const fromSkillsDir = marketplace === SKILLS_DIR;
  const entry: Json | undefined = fromSkillsDir ? {} : market?.entries.get(entryName);
  // 마켓 목록 파일(known_marketplaces.json)이 풀리지 않거나 읽지 못했으면 그 마켓이 없는 것이 아니라 읽지 못한 것이다
  const marketStatus = market?.status ?? markets.file;
  plugin.marketplaceEntry = fromSkillsDir ? "none" : entry !== undefined ? "ok" : marketStatus === "unparsable" || marketStatus === "unreadable" ? "unreadable" : "missing";
  plugin.serversLocked = entry === undefined && marketStatus === "unreadable";

  if (!(await opens(installPath))) return unknown();
  const installInfo = await entryInfo(installPath);
  const listing = await listDir(installPath);
  // 사본의 폴더가 비었으면 도구는 없는 것으로 본다. 제자리에서 싣는 원본은 비었어도 마켓 항목만으로 실린다
  const empty = listing.status === "ok" && listing.names.length === 0;
  plugin.exists = installInfo.isDir && (plugin.reach === "everywhere" || !empty);
  if (!plugin.exists) return unknown();
  plugin.installRealPath = installInfo.realPath;
  // 매니페스트를 여는 자리가 아니면 도구는 그 플러그인을 싣지 않는다
  if (!(await opens(manifestIn(installPath)))) return unknown();
  const manifestRead = await readJson(manifestIn(installPath));
  let manifest: Json | null = null;
  // 매니페스트가 있으면 name이 유일한 필수 열쇠다. 없거나 글자가 아니거나 비었거나 검증에 걸리면 도구가 싣지 않으므로 풀리지 않는 매니페스트로 본다(공식 문서 plugins-reference 「Required fields」, 설계 10)
  if (manifestRead.status === "ok" && isObject(manifestRead.value) && typeof manifestRead.value.name === "string" && manifestRead.value.name !== "" && passesCheck(manifestRead.value)) {
    plugin.manifest = "ok";
    manifest = manifestRead.value;
    plugin.name = manifestRead.value.name;
    // 스킬 폴더에 둔 플러그인은 매니페스트의 이름이 설치 ID가 된다
    if (fromSkillsDir) Object.assign(plugin, { entryName: plugin.name, id: `${plugin.name}@${SKILLS_DIR}` });
  } else {
    plugin.manifest = manifestRead.status === "ok" ? "unparsable" : manifestRead.status;
  }
  if (fromSkillsDir) plugin.defaultEnabled = manifest?.defaultEnabled !== false;
  if (listing.status === "unreadable" || manifestRead.status === "unreadable") plugin.serversLocked = true;

  if (listing.status !== "ok") return unknown();
  if (plugin.manifest === "unparsable" || plugin.manifest === "unreadable") return unknown();
  if (entry === undefined) return unknown();
  if (manifest !== null && entry.strict === false && Object.keys(entry).some((key) => ENTRY_APPENDED.has(key))) return unknown();

  // 유효 구성: plugin.json이 있으면 그것에 마켓 항목의 여섯 구성 요소를 더하고, 없으면 마켓 항목이 곧 매니페스트다
  const base: Json = manifest ?? entry;
  const appended: Json = manifest !== null ? Object.fromEntries(Object.entries(entry).filter(([key]) => ENTRY_APPENDED.has(key))) : {};
  plugin.compositionKnown = true;

  const deps = [...(Array.isArray(base.dependencies) ? base.dependencies : []), ...(manifest !== null && Array.isArray(entry.dependencies) ? entry.dependencies : [])];
  plugin.dependencies = [...new Set(deps.flatMap((d) => (typeof d === "string" ? [bareName(d)] : isObject(d) && typeof d.name === "string" ? [bareName(d.name)] : [])))].sort();

  const kinds = new Set<ComponentKind>();
  const referenced = new Set<string>();
  const addComponents = (source: Json): void => {
    for (const [key, kind] of MANIFEST_COMPONENTS) {
      if (source[key] === undefined) continue;
      kinds.add(kind);
      for (const path of pathsOf(source[key])) referenced.add(firstSegment(path));
    }
    const experimental = isObject(source.experimental) ? source.experimental : {};
    for (const [key, kind] of [["themes", "themes"], ["monitors", "monitors"]] as const) {
      if (experimental[key] === undefined) continue;
      kinds.add(kind);
      for (const path of pathsOf(experimental[key])) referenced.add(firstSegment(path));
    }
    if (source.themes !== undefined) {
      kinds.add("themes");
      for (const path of pathsOf(source.themes)) referenced.add(firstSegment(path));
    }
  };
  addComponents(base);
  addComponents(appended);

  // 알아보지 못한 열쇠. 매니페스트가 있어도 마켓 항목의 열쇠를 본다(설계 10 표의 셋째 줄). 항목의 mcpServers 같은 구성 요소 열쇠는 듣지 않을 뿐 모르는 것이 아니다
  const prefix = manifest !== null ? "manifest" : "entry";
  const unknownKeys = (source: Json, from: string, known: ReadonlySet<string>): void => {
    for (const key of Object.keys(source)) {
      if (key === "experimental") {
        const experimental = isObject(source.experimental) ? source.experimental : {};
        for (const inner of Object.keys(experimental)) if (inner !== "themes" && inner !== "monitors") plugin.unknownEntries.push(`${from}:experimental.${inner}`);
        continue;
      }
      if (!known.has(key) && !COMPONENT_KEYS.has(key) && key !== "themes") plugin.unknownEntries.push(`${from}:${key}`);
    }
  };
  if (manifest !== null) unknownKeys(manifest, "manifest", INTRO_KEYS);
  unknownKeys(entry, "entry", ENTRY_INTRO_KEYS);
  for (const name of listing.names) {
    const kind = Object.hasOwn(DEFAULT_ENTRIES, name) ? DEFAULT_ENTRIES[name] : undefined;
    if (kind !== undefined) {
      kinds.add(kind);
      continue;
    }
    if (name.startsWith(".") || referenced.has(name) || ((await opens(join(installPath, name))) && (await isIntroEntry(installPath, name)))) continue;
    plugin.unknownEntries.push(name);
  }
  plugin.components = [...kinds].sort();

  // 훅: 기본 hooks/hooks.json을 먼저 읽고 plugin.json의 hooks 선언(경로, 인라인 묶음, 둘을 섞은 목록)을 차례대로 더한다(공식 문서 plugins-reference 「Hooks」).
  // 구성 요소의 자리가 도구가 여는 자리(opens)가 아니면 도구는 그것만 버리고 나머지를 싣는다. 선언한 경로뿐 아니라 기본 자리도 같다
  // (공식 문서 plugins loading 「Paths that escape the plugin directory」, errors 「Path escapes plugin directory」). 선언한 경로는 적은 글로 풀어도 플러그인 뿌리 안이어야 한다
  const root = normalizePath(installPath);
  /** 도구가 받는 선언 경로면 푼 경로, 아니면 null */
  const declaredPath = async (declared: string, inside = boundary): Promise<string | null> => {
    const path = resolve(installPath, declared);
    return within(normalizePath(path), root) && (await opens(path, inside)) ? path : null;
  };

  // 훅 파일은 맨 위 hooks 감싸개 안에 사건 묶음을 두고, 인라인은 사건 묶음 그대로다. 감싸개가 없거나 뼈대가 형식에 맞지 않는 파일·인라인은 도구가 싣지 않으므로 넣지 않고 읽지 못한 것으로 둔다.
  // 같은 경로(정규화한 표기)의 훅 파일을 두 번 적으면 한 번만 읽고 그 결과를 다시 쓴다. 선언한 파일이 없으면 읽지 못한 것이고, 기본 파일이 없는 것은 정상이다.
  // 마켓 항목의 hooks(인라인만)는 plugin.json이 있으면 사건마다 앞의 것을 대신한다
  const hookSources: Json[] = [];
  const hookFileStatus = new Map<string, "ok" | "missing" | "bad">();
  const addHookFile = async (path: string, declared: boolean): Promise<void> => {
    const key = normalizePath(path);
    let status = hookFileStatus.get(key);
    if (status === undefined) {
      const read = await readJson(path);
      const events = read.status === "ok" ? hookFileEvents(read.value) : null;
      status = read.status === "missing" ? "missing" : events !== null ? "ok" : "bad";
      hookFileStatus.set(key, status);
      if (events !== null) hookSources.push(events);
    }
    if (status === "missing" ? declared : status === "bad") plugin.hooksUnreadable = true;
  };
  const addInlineHooks = (inline: unknown): void => {
    const events = inlineHookEvents(inline);
    if (events === null) plugin.hooksUnreadable = true;
    else hookSources.push(events);
  };
  const defaultHooks = join(installPath, "hooks", "hooks.json");
  if (await opens(defaultHooks)) await addHookFile(defaultHooks, false);
  else plugin.hooksUnreadable = true;
  if (manifest !== null) {
    for (const declaration of declarationsOf(manifest.hooks)) {
      if (typeof declaration === "string") {
        const path = await declaredPath(declaration);
        if (path !== null) await addHookFile(path, true);
        else plugin.hooksUnreadable = true;
      } else addInlineHooks(declaration);
    }
  }
  // 마켓 항목의 훅은 사건마다 매처를 적은 묶음일 때만 돈다. 경로나 목록으로 적은 것은 돌지 않으므로 훅 묶음에 넣지 않는다.
  // 읽지 못한 것은 아니다. 구성 요소(hooks)로는 위에서 셌다. 인라인 묶음도 뼈대가 형식에 맞지 않으면 읽지 못한 것이고 사건을 대신하지 않는다(공식 문서 marketplace-reference 「Hooks in an entry」, 설계 10)
  const entryHooks = isObject(entry.hooks) ? inlineHookEvents(entry.hooks) : undefined;
  if (entryHooks === null) plugin.hooksUnreadable = true;
  plugin.hookEvents = [manifest !== null ? mergeEvents(hookSources, entryHooks) : mergeEvents([...hookSources, entryHooks], undefined)];

  // MCP 서버: 기본 .mcp.json을 먼저 읽고 매니페스트(없으면 마켓 항목)의 mcpServers 선언(경로, 인라인 묶음, 둘을 섞은 목록)을 차례대로 읽는다.
  // 같은 이름은 나중에 선언된 것이 통째로 대신한다(공식 문서 plugins-reference 「MCP servers」). 그래서 같은 파일을 두 번 선언하면 나중 자리에서 다시 읽는다.
  // 주소나 MCP 묶음으로 적은 것은 정의를 읽지 못한 것이다. 선언한 파일이 없어도 읽지 못한 것이고, 기본 파일이 없는 것은 정상이다. plugin.json이 있으면 마켓 항목의 것은 듣지 않는다
  const servers = new Map<string, McpDefinitionEntry>();
  const addMap = (entries: McpDefinitionEntry[] | null): void => {
    if (entries === null) {
      plugin.mcpUnreadable = true;
      return;
    }
    for (const e of entries) servers.set(e.name, e);
  };
  const addMcpFile = async (path: string, declared: boolean): Promise<void> => {
    const read = await readJson(path);
    if (read.status === "missing") {
      if (declared) plugin.mcpUnreadable = true;
      return;
    }
    if (read.status === "unreadable") plugin.serversLocked = true;
    addMap(read.status === "ok" ? mcpMapOf(read.value) : null);
  };
  const defaultMcp = join(installPath, ".mcp.json");
  if (await opens(defaultMcp)) await addMcpFile(defaultMcp, false);
  else plugin.mcpUnreadable = true;
  for (const declaration of declarationsOf(base.mcpServers)) {
    if (typeof declaration === "string") {
      const path = wellFormedPath(declaration) ? await declaredPath(declaration) : null;
      if (path !== null) await addMcpFile(path, true);
      else plugin.mcpUnreadable = true;
    } else addMap(mcpMapOf({ mcpServers: declaration }));
  }
  plugin.mcpServers = [...servers.values()];

  // 스킬 경로: 기본 skills/에 매니페스트와 마켓 항목의 skills를 더한다. 플러그인 뿌리 자신을 가리키면 스킬 경로로 보지 않고 알아보지 못한 것으로 둔다.
  // 마켓 항목이 skills를 적었고 그 source가 마켓의 뿌리이면 적힌 폴더만 찾는다(공식 문서 plugins-reference 「Path behavior rules」, 설계 10)
  // 뿌리 자신인지는 표기와 링크를 푼 실제 경로로 본다. 풀지 못한 경로는 표기로만 견준다. 도구가 여는 자리가 아닌 경로는 훑지 않고 알아보지 못한 것(skills=..)으로 둔다
  const skillRoots: string[] = [];
  const addSkills = async (path: string | null, from: string): Promise<void> => {
    if (path === null) plugin.unknownEntries.push(`${from}skills=..`);
    else if (normalizePath(path) === root || (plugin.installRealPath !== null && (await entryInfo(path)).realPath === plugin.installRealPath)) plugin.unknownEntries.push(`${from}skills=.`);
    else skillRoots.push(path);
  };
  const entrySkillsOnly = entry.skills !== undefined && typeof entry.source === "string" && MARKET_ROOT_SOURCES.has(entry.source);
  const defaultSkills = join(installPath, "skills");
  if (!entrySkillsOnly) await addSkills((await opens(defaultSkills)) ? defaultSkills : null, "");
  // 선언한 스킬 폴더의 연결은 사용자의 스킬 폴더에 둔 플러그인에서도 플러그인 안을 가리켜야 실린다
  for (const [from, paths] of [[prefix, pathsOf(base.skills)], ["entry", pathsOf(appended.skills)]] as const) for (const path of paths) await addSkills(await declaredPath(path, boundary ?? plugin.installRealPath), `${from}:`);
  plugin.skillRoots = [...new Set(skillRoots)];
  plugin.unknownEntries = [...new Set(plugin.unknownEntries)].sort();
  return plugin;
}

/** 스킬 폴더에 둔 플러그인 하나의 자리. 사용자 스킬 폴더의 것이면 사용자 범위, 프로젝트의 것이면 그 프로젝트(정규화한 뿌리)다 */
export interface SkillsDirPluginRef {
  path: string;
  scope: "user" | "project";
  projectRoot: string | null;
}

/**
 * 스킬 폴더에 둔 플러그인(<name>@skills-dir)을 읽는다(설계 10 「스킬 폴더에 둔 플러그인」).
 * 설치 기록에 없어도 구성을 아는 플러그인이다. 이름은 매니페스트의 name이고, 매니페스트가 풀리지 않거나 name이 없으면 폴더 이름이다(그때는 구성을 모른다).
 * 이름이 같은 것이 여럿이면 한 곳에서는 앞선 것 하나만 실린다. 사용자 폴더가 프로젝트보다, 이름이 앞선 폴더가 먼저다(refs의 차례, Claude Code 2.1.356에서 확인)
 */
export async function readSkillsDirPlugins(refs: readonly SkillsDirPluginRef[]): Promise<PluginInstall[]> {
  const out: PluginInstall[] = [];
  for (const [order, { path, scope, projectRoot }] of refs.entries()) {
    const group: InstallGroup = { id: `${basename(path)}@${SKILLS_DIR}`, installPath: path, records: [{ order, scope, projectPath: projectRoot }], linksWithin: projectRoot };
    out.push(await readPluginInstall(group, { file: "ok", markets: new Map() }));
  }
  return out;
}

/** 플러그인의 설치 기록 파일 */
export const installedPluginsPath = (claudeHome: string): string => join(claudeHome, "plugins", "installed_plugins.json");

/** 설치 기록의 항목 모두. id마다 여럿일 수 있다 */
async function readInstalls(claudeHome: string): Promise<{ file: PluginsScan["file"]; entries: { id: string; entry: Record<string, unknown> }[] }> {
  const read = await readJson(installedPluginsPath(claudeHome));
  if (read.status !== "ok") return { file: read.status, entries: [] };
  if (!isObject(read.value) || !isObject(read.value.plugins)) return { file: "unparsable", entries: [] };
  return { file: "ok", entries: Object.entries(read.value.plugins).flatMap(([id, list]) => (Array.isArray(list) ? list.filter(isObject).map((entry) => ({ id, entry })) : [])) };
}

/** 플러그인을 프로젝트나 로컬 범위로 깐 프로젝트의 경로. 적힌 그대로다 */
export async function readPluginProjects(claudeHome: string): Promise<{ file: PluginsScan["file"]; paths: string[] }> {
  const { file, entries } = await readInstalls(claudeHome);
  return { file, paths: entries.flatMap(({ entry }) => (typeof entry.projectPath === "string" ? [entry.projectPath] : [])) };
}

/**
 * 마켓에서 온 플러그인을 (id, 놓인 곳)마다 하나로 묶어 읽는다. id와 정규화한 놓인 곳의 차례다. enabledIds는 설정에서 켠 ID이고, 그 가운데 설치 기록이 없어도 실리는 것을 함께 찾는다.
 * 로컬 마켓 안의 플러그인은 설치 기록에 사본의 경로가 적혀 있어도 마켓 폴더의 원본을 읽는다. 도구가 그것을 싣는다(공식 문서 plugins loading 「In-place and copied plugins」, 짝 19차)
 */
export async function scanPlugins(claudeHome: string, enabledIds: Iterable<string> = []): Promise<PluginsScan> {
  const { file, entries } = await readInstalls(claudeHome);
  const markets = await readMarketplaceEntries(claudeHome);
  const groups = new Map<string, InstallGroup>();
  const groupOf = (id: string, installPath: string, reach: PluginReach, linksWithin?: string): InstallGroup => {
    const key = `${id}\u0000${normalizePath(installPath)}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = { id, installPath, records: [], reach, linksWithin };
      groups.set(key, group);
    }
    // 같은 곳을 다른 표기로 적었으면 글자 차례로 가장 앞선 표기를 쓴다
    if (installPath < group.installPath) group.installPath = installPath;
    return group;
  };
  const inLocalMarket = async (id: string): Promise<{ dir: string; root: string } | null> => {
    const { entryName, marketplace } = splitId(id);
    const market = markets.markets.get(marketplace);
    const dir = market?.local ? await dirInMarket(market, market.entries.get(entryName)?.source) : null;
    return dir === null ? null : { dir, root: market!.root! };
  };
  /** 마켓의 목록을 지금 열지 못해 로컬 마켓 안의 것인지 모른다. 기록의 범위 밖에서도 실릴 수 있다 */
  const mayBeInPlace = (id: string): boolean => {
    const market = markets.markets.get(splitId(id).marketplace);
    return market === undefined ? markets.file === "unreadable" : market.local && market.status === "unreadable";
  };
  // 도구에 든 플러그인(@builtin)은 플러그인으로 세지 않는다(설계 10 「도구에 든 플러그인」)
  const recorded = entries.filter(({ id, entry }) => !id.endsWith("@builtin") && typeof entry.installPath === "string");
  for (const [order, { id, entry }] of recorded.entries()) {
    const original = await inLocalMarket(id);
    const group = groupOf(id, original?.dir ?? (entry.installPath as string), original !== null || mayBeInPlace(id) ? "everywhere" : "recorded", original?.root);
    group.records.push({ order, scope: typeof entry.scope === "string" ? entry.scope : "unknown", projectPath: typeof entry.projectPath === "string" ? normalizePath(entry.projectPath) : null });
  }
  const known = new Set(recorded.map(({ id }) => id));
  const locked: string[] = [];
  for (const id of enabledIds) {
    if (known.has(id) || id.endsWith("@builtin")) continue;
    const original = await inLocalMarket(id);
    // 설치 기록을 읽지 못했으면 기록이 없다고 할 수 없다. 다른 프로젝트에만 깐 것일 수 있다
    const copy = original === null && (file === "ok" || file === "missing") ? await fetchedCopy(claudeHome, markets, id) : null;
    if (original !== null) groupOf(id, original.dir, "everywhere", original.root);
    else if (copy === LOCKED || file === "unreadable" || (markets.markets.get(splitId(id).marketplace)?.status ?? markets.file) === "unreadable") locked.push(id);
    else if (copy !== null) groupOf(id, copy, "fetched");
  }
  const plugins: PluginInstall[] = [];
  for (const key of [...groups.keys()].sort()) plugins.push(await readPluginInstall(groups.get(key)!, markets));
  return { file, plugins, locked };
}
