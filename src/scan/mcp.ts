// MCP 서버 정의의 지문(이 PC의 무작위 값을 섞은 HMAC, 원문은 버린다)과, 한 맥락(전역이나 프로젝트 하나)에서 서버가 막혔는지·승인됐는지, 두 정의가 같은 서버인지를 가른다(순수 함수, 설계 10, 11.3 E6, 19.1)
import { createHmac } from "node:crypto";
import type { ClaudeJsonProject } from "./claude-json.ts";
import { canonicalJson, isObject } from "./json.ts";
import { callForm } from "./names.ts";
import type { McpMatcher, SettingsView } from "./settings.ts";
import type { McpBlocks } from "./types.ts";

type Json = Record<string, unknown>;

/**
 * 서버 정의의 전부(전송 방식, 명령과 인자, 주소 전체, 환경 변수와 머리말의 이름과 값)를 이 PC의 무작위 값을 열쇠로 HMAC-SHA256한다.
 * 정의의 원문은 이 함수 밖으로 나가지 않는다. 지문으로 원문을 되살릴 수 없다.
 * 정의가 너무 깊게 중첩돼 정규화하지 못하면 null이다(정의를 읽지 못한 서버로 다룬다).
 */
export function definitionHash(saltHex: string, definition: Json): string | null {
  const text = canonicalJson(definition);
  return text === null ? null : createHmac("sha256", Buffer.from(saltHex, "hex")).update(text).digest("hex");
}

const wildcard = (pattern: string): RegExp => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);

/** 주소를 견주는 네 토막. 방식과 호스트는 작은 글자로 맞추고 호스트 끝의 점은 뗀다. 포트를 적지 않았으면 빈 글이다 */
interface UrlParts {
  scheme: string;
  host: string;
  port: string;
  path: string;
}

/** 주소 꼴(<방식>://<호스트>)이 아니면 null이다. 별표와 환경 변수가 든 항목도 받으려고 URL로 풀지 않는다 */
function urlParts(text: string): UrlParts | null {
  const [, scheme, authority, rest] = /^([^:/?#]+):\/\/([^/?#]*)(.*)$/s.exec(text) ?? [];
  const [, host, port] = /^(?:.*@)?(\[[^\]]*\]|[^:]*)(?::(.*))?$/s.exec(authority ?? "") ?? [];
  if (scheme === undefined || rest === undefined || host === undefined) return null;
  return { scheme: scheme.toLowerCase(), host: host.toLowerCase().replace(/\.$/, ""), port: port ?? "", path: rest === "" || rest.startsWith("/") ? rest : `/${rest}` };
}

const DEFAULT_PORTS: ReadonlyMap<string, string> = new Map([["https", "443"], ["http", "80"], ["wss", "443"], ["ws", "80"]]);

/**
 * 주소 항목이 서버의 주소에 맞는지(공식 문서 managed-mcp 「How serverUrl entries match」). 호스트는 대소문자를 가리지 않고 경로는 가린다.
 * 포트를 적지 않은 항목은 호스트를 다 적었으면 방식의 기본 포트에만, 호스트에 별표가 있으면 모든 포트에 맞는다. 경로를 적지 않은 항목은 모든 경로에 맞는다.
 * 환경 변수(${이름})의 값은 모르므로 글자 그대로 견준다
 */
function urlHits(pattern: string, url: string): boolean {
  const want = urlParts(pattern);
  const has = urlParts(url);
  if (want === null || has === null) return wildcard(pattern).test(url);
  const usual = DEFAULT_PORTS.get(has.scheme) ?? "";
  const port = has.port === "" ? usual : has.port;
  const portHits = want.port === "" ? want.host.includes("*") || port === usual : wildcard(want.port).test(port);
  return portHits && wildcard(want.scheme).test(has.scheme) && wildcard(want.host).test(has.host) && (want.path === "" || wildcard(want.path).test(has.path || "/"));
}

/** 명령과 인자(차례대로) */
const commandOf = ({ command, args }: Json): unknown[] => [command, ...(Array.isArray(args) ? args : [])];

/** 명령 항목은 명령과 인자가 차례까지 모두 같아야 맞는다. 환경 변수는 견주지 않는다(공식 문서 managed-mcp 「How serverCommand entries match」) */
function commandHits(wanted: readonly string[], definition: Json): boolean {
  const command = commandOf(definition);
  return command.length === wanted.length && command.every((part, i) => part === wanted[i]);
}

/** 막는 목록·허용 목록의 한 항목이 서버의 명령이나 주소에 맞는지 */
const definitionHits = (matcher: McpMatcher, definition: Json | null): boolean =>
  definition !== null && ((matcher.serverUrl !== undefined && typeof definition.url === "string" && urlHits(matcher.serverUrl, definition.url)) || (matcher.serverCommand !== undefined && commandHits(matcher.serverCommand, definition)));

/** 주소로 잇는 원격 서버인지. 방식(type)을 적지 않은 정의는 명령으로 띄우는 서버로 읽는다(공식 문서 mcp) */
const isRemote = (definition: Json): boolean => typeof definition.type === "string" && definition.type !== "stdio";

/**
 * 도구가 잇는 정의인지. 주소가 빈 원격 서버는 나중에 채울 자리로 보아 잇지 않고(not configured), 방식 없이 주소만 적은 서버와 앱 안에서만 등록하는 서버(sdk)는 건너뛴다(공식 문서 mcp, 짝 17차).
 * 정의를 읽지 못했으면 잇는 것으로 본다
 */
export function mcpConnects(definition: Json | null): boolean {
  if (definition === null) return true;
  if (isRemote(definition)) return definition.type !== "sdk" && definition.url !== "";
  return typeof definition.command === "string" || typeof definition.url !== "string";
}

/**
 * 서버가 닿는 곳. 직접 적은 서버와 플러그인 서버는 이름이 달라도 이것이 같으면 같은 서버다. 명령으로 띄우는 서버는 명령과 인자, 원격 서버는 주소이고 환경 변수·머리말과 http·sse의 차이는 보지 않는다.
 * 주소는 방식과 호스트의 대소문자, 기본 포트, 경로 끝의 빗금 하나가 달라도 같다(공식 문서 mcp 「Scope hierarchy and precedence」, Claude Code 2.1.356에서 확인, 짝 18차).
 * 환경 변수(${이름})의 값은 모르므로 글자 그대로 견준다. 정의를 읽지 못했거나, 도구가 잇지 않거나, 글자가 아닌 것이 섞인 정의면 null이다
 */
export function mcpEndpoint(definition: Json | null): { kind: "command" | "url"; key: string } | null {
  if (definition === null || !mcpConnects(definition)) return null;
  if (!isRemote(definition)) {
    const command = commandOf(definition);
    return command.every((part) => typeof part === "string") ? { kind: "command", key: JSON.stringify(command) } : null;
  }
  if (typeof definition.url !== "string") return null;
  if (!URL.canParse(definition.url)) return { kind: "url", key: definition.url };
  const url = new URL(definition.url);
  url.pathname = url.pathname.replace(/\/$/, "");
  return { kind: "url", key: url.href };
}

/** 플러그인마다 다르게 풀리는 자리. 플러그인의 폴더와 그 플러그인에 정해 둔 설정값이다(공식 문서 plugins-reference 「Environment variables」, 「User configuration」) */
const PLUGIN_VALUE = /\$\{(?:CLAUDE_PLUGIN_|user_config\.)/;

/**
 * 플러그인의 서버끼리 견주는 열쇠. 원격 서버는 주소만, 명령으로 띄우는 서버는 명령과 인자에 환경 변수까지 같아야 같은 서버다. 직접 적은 서버와 견줄 때(mcpEndpoint)는 환경 변수를 보지 않는다.
 * ownOnly면 플러그인마다 다르게 풀리는 자리가 들어 다른 플러그인의 것과 같을 수 없다(Claude Code 2.1.356에서 확인, 짝 19차 뒤)
 */
export function pluginEndpoint(definition: Json | null): { key: string; ownOnly: boolean } | null {
  const endpoint = mcpEndpoint(definition);
  if (endpoint === null) return null;
  if (endpoint.kind === "url") return { key: endpoint.key, ownOnly: PLUGIN_VALUE.test(String(definition!.url)) };
  const key = `${endpoint.key}${canonicalJson(isObject(definition!.env) ? definition!.env : {})}`;
  return { key, ownOnly: PLUGIN_VALUE.test(key) };
}

/** 한 맥락(전역이나 프로젝트 하나)에서 서버를 막고 승인하는 설정 */
export interface McpContext {
  /** 이 맥락에서 듣는 설정 층(사용자, 프로젝트, 로컬, 관리 정책) */
  layers: readonly SettingsView[];
  /** 층마다의 허용 목록을 합친 것. 아무 층도 정하지 않았으면 null(제한 없음)이다 */
  allowed: readonly McpMatcher[] | null;
  /** 그 프로젝트의 .claude.json 기록 */
  project: ClaudeJsonProject | null;
  /** 설정만으로 시작한 세션이 프로젝트 서버를 쓸지 묻지 않고 싣는다 */
  skipsApproval: boolean;
}

/** 프로젝트·로컬 설정에 적으면 듣지 않는 기본 모드(공식 문서 settings-reference 「permissions.defaultMode」) */
const MODES_NOT_FROM_PROJECT: ReadonlySet<string> = new Set(["auto", "bypassPermissions"]);

/**
 * 기본 모드가 권한 우회이고 우회로 들어가는 확인창도 이미 받아들였는지. 그런 세션은 프로젝트 서버의 확인창도 띄우지 않는다(공식 문서 mcp 「Project scope」, 짝 18차).
 * 기본 모드는 관리 정책, 로컬, 프로젝트, 사용자 차례로 먼저 정한 것이고, 확인창을 받아들인 표시는 사용자 설정과 관리 정책의 것만 듣는다. 어느 층이든 우회를 막으면 다른 모드로 시작한다
 */
function startsInBypass([user, ...inner]: readonly SettingsView[], managed: SettingsView): boolean {
  if (user === undefined) return false;
  const chosen = inner.map((layer) => layer.mode).filter((mode) => mode !== null && !MODES_NOT_FROM_PROJECT.has(mode));
  const mode = managed.mode ?? chosen.at(-1) ?? user.mode;
  return mode === "bypassPermissions" && (user.skipBypassPrompt || managed.skipBypassPrompt) && ![user, ...inner, managed].some((layer) => layer.bypassDisabled);
}

/**
 * 맥락을 만든다. ordered는 관리 정책을 뺀 층(뒤가 앞을 이긴다)이다. 허용 목록은 층마다의 항목을 합치고,
 * 관리 정책이 자기 것만 쓰게 했으면(allowManagedMcpServersOnly) 다른 층의 목록은 치지 않는다(공식 문서 managed-mcp 「How a server is evaluated」, 짝 17차)
 */
export function mcpContext(ordered: readonly SettingsView[], managed: SettingsView, project: ClaudeJsonProject | null): McpContext {
  const layers = [...ordered, managed];
  const lists = (managed.allowManagedMcpServersOnly ? [managed] : layers).flatMap((layer) => (layer.allowedMcpServers === null ? [] : [layer.allowedMcpServers]));
  return { layers, allowed: lists.length === 0 ? null : lists.flat(), project, skipsApproval: startsInBypass(ordered, managed) };
}

/** 허용 목록의 이름 항목에 적을 수 있는 이름. 플러그인 서버의 등록 이름(plugin:<플러그인>:<서버>)과 claude.ai 연결의 이름은 적을 수 없다(공식 문서 managed-mcp 「How serverName entries match」, Claude Code 2.1.325 실측) */
const ALLOWED_NAME = /^[A-Za-z0-9_-]+$/;

/**
 * 합친 허용 목록이 이 서버를 허용하는지. 원격 서버는 주소 항목에, 명령으로 띄우는 서버는 명령 항목에 맞아야 하고,
 * 목록에 그 종류의 항목이 하나도 없을 때만 이름 항목을 쳐 준다(공식 문서 managed-mcp 「How a server is evaluated」, 짝 17차)
 */
function inAllowlist(allowed: readonly McpMatcher[], name: string, definition: Json | null): boolean {
  if (definition !== null) {
    const kind = isRemote(definition) ? "serverUrl" : "serverCommand";
    const entries = allowed.filter((matcher) => matcher[kind] !== undefined);
    if (entries.length > 0) return entries.some((matcher) => definitionHits(matcher, definition));
  }
  return ALLOWED_NAME.test(name) && allowed.some((matcher) => matcher.serverName === name);
}

/**
 * 이 맥락에서 막히지 않았는지. 어느 층의 deniedMcpServers에 걸리거나, 합친 허용 목록에 들지 않거나, 그 프로젝트에서 끈 서버면 막힌 것이다.
 * name은 사용자가 붙인 이름 그대로다(플러그인 서버는 등록 이름). 도구 이름에 적히는 꼴로는 맞지 않는다(짝 17차)
 */
export function mcpAllowed(context: McpContext, name: string, definition: Json | null): boolean {
  if (context.layers.some((layer) => layer.deniedMcpServers.some((matcher) => matcher.serverName === name || definitionHits(matcher, definition)))) return false;
  if (context.allowed !== null && !inAllowlist(context.allowed, name, definition)) return false;
  return !(context.project?.disabledMcpServers.includes(name) ?? false);
}

/**
 * 권한 규칙이 이 서버의 도구를 모두 막는지. form은 도구 이름의 서버 자리에 적히는 꼴(names.ts의 mcpToolForm)이다. 거부 규칙이 서버 자리까지만 적었거나(이름에 __가 들었으면 그 앞까지만 적은 것도),
 * 그 서버의 어느 도구에나 맞는 별표 꼴이면 도구가 모두 빠진다. 도구 하나를 막는 규칙과 괄호가 붙은 규칙은 서버를 막지 않는다(공식 문서 permissions 「MCP」·「Tool name wildcards」).
 * 연결은 그대로 하므로(공식 문서 mcp 「Set rules for a server's skills」) mcpAllowed와 따로 본다
 */
export function mcpToolsDenied(layers: readonly SettingsView[], form: string): boolean {
  // 규칙에 글자 그대로 나올 수 없는 도구 이름이다. 이것까지 맞으면 어느 도구에나 맞는 규칙이다
  const anyTool = `mcp__${form}__\u0000`;
  return layers.some((layer) => layer.deny.some((rule) => rule === `mcp__${form}` || rule === `mcp__${callForm(form)}` || wildcard(rule).test(anyTool)));
}

/** 이 맥락에서 거절한 프로젝트 서버의 이름 */
const rejectedServers = ({ layers, project }: McpContext): string[] => [...new Set([...layers.flatMap((layer) => layer.disabledMcpjsonServers), ...(project?.disabledMcpjsonServers ?? [])])].sort();

/**
 * 이 맥락에서 이름만으로 막힌 것이 확실한 서버(짝 18차). 막는 목록과 거절한 목록은 합쳐서 듣고 풀 수 없으므로, 켜고 끄는 다른 파일을 읽지 못해도 성립한다.
 * 허용 목록은 주소나 명령 항목이 하나라도 있으면 정의를 알아야 해서 이름만으로 말하지 않는다
 */
export function mcpBlocks(context: McpContext): Omit<McpBlocks, "projectRoot"> {
  const denied = [...context.layers.flatMap((layer) => layer.deniedMcpServers.flatMap(({ serverName }) => serverName ?? [])), ...(context.project?.disabledMcpServers ?? [])];
  const byName = context.allowed !== null && context.allowed.every((matcher) => matcher.serverUrl === undefined && matcher.serverCommand === undefined);
  return {
    denied: [...new Set(denied)].sort(),
    rejected: rejectedServers(context),
    connectorsOff: context.layers.some((layer) => layer.disableClaudeAiConnectors),
    allowedNames: byName ? [...new Set(context.allowed!.flatMap(({ serverName }) => (serverName !== undefined && ALLOWED_NAME.test(serverName) ? [serverName] : [])))].sort() : null,
  };
}

/** 프로젝트의 .mcp.json에 든 서버를 쓰기로 했는지. approved는 묻지 않고 싣는다. rejected는 어떻게 시작해도 싣지 않는다. asks는 아직 답하지 않아 대화에서는 묻고, 묻지 못하는 실행(-p, SDK)은 그대로 싣는다 */
export type ProjectServerChoice = "approved" | "asks" | "rejected";

/** 끈 목록에 있으면 거절이고, 모두 켜기나 켠 목록에 있거나 확인창을 건너뛰면 승인이다 */
export function projectServerChoice(context: McpContext, name: string): ProjectServerChoice {
  if (rejectedServers(context).includes(name)) return "rejected";
  // 일괄 승인은 우선순위가 가장 높은 층이 정한 값이다. 층은 낮은 것부터(사용자, 프로젝트, 로컬, 관리 정책) 온다. 신뢰한 폴더의 규칙이고,
  // 스캐너는 신뢰 기록을 읽지 않으므로 목록의 프로젝트(주 세션이 돈 폴더)를 신뢰한 폴더로 본다(공식 문서 settings-reference 「enableAllProjectMcpServers」, 설계 27)
  let approveAll: boolean | null = null;
  for (const layer of context.layers) if (layer.enableAllProjectMcpServers !== null) approveAll = layer.enableAllProjectMcpServers;
  if (approveAll === true || context.skipsApproval) return "approved";
  const enabled = new Set([...context.layers.flatMap((l) => l.enabledMcpjsonServers), ...(context.project?.enabledMcpjsonServers ?? [])]);
  return enabled.has(name) ? "approved" : "asks";
}
