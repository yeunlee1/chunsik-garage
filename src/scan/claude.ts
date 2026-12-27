// Claude Code의 지금 셋팅을 읽어 셋팅 사실로 낸다. 설정 층·지침·스킬·플러그인·MCP 서버·권한과 훅의 겉모양을 프로젝트 목록과 함께 본다. 값과 글은 메모리에서 쓰고 버린다(설계 7.2, 10, 11.3, 19.1)
import { basename, join, relative } from "node:path";
import { claudeHome, claudeJsonPath, normalizePath } from "../adapters/claude/locate.ts";
import { readClaudeJson, type ClaudeJsonProject, type UsageTimes } from "./claude-json.ts";
import { enabledAnywhere, enabledPlacesIn } from "./enabled-places.ts";
import { entryInfo, readJson } from "./fs.ts";
import { hookFingerprint } from "../adapters/common/hook-fingerprint.ts";
import { hookCommandStrings, hookCommandTexts, hookMapValid, preToolUseGuards, type ShellGuard } from "./hooks.ts";
import { mcpInstallKey, skillInstallKey } from "./identity.ts";
import { emptyInstructionSet, readGlobalInstructions, readProjectInstructions, type InstructionSet } from "./instructions.ts";
import { definitionHash, mcpAllowed, mcpBlocks, mcpConnects, mcpContext, mcpEndpoint, mcpToolsDenied, pluginEndpoint, projectServerChoice, type McpContext } from "./mcp.ts";
import { envSecretKeys, secretSpots, sortSecrets } from "./secrets.ts";
import { mcpRecordNames, mcpToolForm, skillRecordNames } from "./names.ts";
import { conflictPairs } from "./permissions.ts";
import { mcpMapOf, readSkillsDirPlugins, scanPlugins, SKILLS_DIR, splitId, type McpDefinitionEntry, type PluginInstall, type SkillsDirPluginRef } from "./plugins.ts";
import { groupProjects } from "./projects.ts";
import { managedSettingsDir, readLayer, readManagedLayer, viewOf, type SettingsLayer, type SettingsView } from "./settings.ts";
import { scanSkillPath, scanSkillRoot, type SkillFolder, type SkillRootScan } from "./skills.ts";
import type { ClaudeSetupFacts, EnabledPlaces, FileStatus, McpFact, PluginFact, ProjectFact, SecretFact, SetupProblem, SkillFact } from "./types.ts";

export interface ScanInput {
  env: Record<string, string | undefined>;
  homedir: string;
  tmpdir: string;
  platform: NodeJS.Platform;
  /** 수집 구간에 응답이 있는 주 세션의 작업 폴더(세션마다 처음 적힌 것, 설계 10 「프로젝트 목록」) */
  cwds: readonly string[];
  /** 세션 기록에 나온 claude.ai 서버의 이름('claude.ai '로 시작하는 것) */
  claudeAiNames: readonly string[];
  /**
   * 작업 폴더마다 세션 기록에 나온 MCP 서버의 이름. 쓸지 아직 답하지 않은 프로젝트 서버가 실제로 실렸는지를 가른다. 묻지 못하는 실행(-p, SDK)과 권한 우회로 띄운 세션은 답이 없어도 싣는다(짝 18차).
   * 주지 않으면 설정만으로 본다
   */
  seenServers?: readonly { cwd: string; names: readonly string[] }[];
  /** 상태 파일의 무작위 값(16진 64자) */
  salt: string;
  /** 관리 정책 폴더. 주지 않으면 OS의 자리다(시험에서 바꾼다) */
  managedDir?: string;
  /** 도구가 세는 집계(skillUsage·pluginUsage)를 판정 전에 바꿔 본다(2교시 시험 몫을 가른다). 파일은 고치지 않는다 */
  usage?: (usage: { skillUsage: UsageTimes; pluginUsage: UsageTimes }) => { skillUsage: UsageTimes; pluginUsage: UsageTimes };
}

/** 설정을 합쳐 볼 맥락 하나. 전역(사용자 설정만)이거나 목록의 프로젝트 하나(사용자, 프로젝트, 로컬)다. 관리 정책은 늘 맨 위다. */
interface Context {
  /** 전역이면 null, 프로젝트면 그 정규화한 뿌리 */
  projectRoot: string | null;
  /** 관리 정책을 뺀 층(뒤가 앞을 이긴다) */
  ordered: SettingsView[];
  managed: SettingsView;
  mcp: McpContext;
}

const SKILL_SCOPE_ORDER = { user: 0, project: 1, plugin: 2 } as const;
const MCP_SCOPE_ORDER = { user: 0, local: 1, project: 2, plugin: 3, "claude-ai": 4 } as const;
const OWNER_ORDER = { user: 0, managed: 1, plugin: 2, tool: 3 } as const;
const cmp = (a: string | null, b: string | null): number => ((a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0);
const layerStatus = (layer: SettingsLayer): FileStatus => layer.parts[0]?.status ?? "missing";

function mergeClaudeJsonEntries(entries: readonly ClaudeJsonProject[]): ClaudeJsonProject | null {
  if (entries.length === 0) return null;
  const union = (pick: (e: ClaudeJsonProject) => string[]): string[] => [...new Set(entries.flatMap(pick))].sort();
  return {
    key: entries[0]!.key,
    normKey: entries[0]!.normKey,
    mcpServers: entries.flatMap((e) => e.mcpServers),
    enabledMcpjsonServers: union((e) => e.enabledMcpjsonServers),
    disabledMcpjsonServers: union((e) => e.disabledMcpjsonServers),
    disabledMcpServers: union((e) => e.disabledMcpServers),
    outsideGuidesApproved: entries.some((e) => e.outsideGuidesApproved),
  };
}

/** 플러그인이 이 맥락에서 켜져 있는지. 관리 정책이 정하면 그 값, 아니면 층의 마지막 값, 아무 데도 없으면 기본값(PluginInstall의 defaultEnabled)이다. */
function pluginEnabledIn(context: Context, id: string, defaultEnabled: boolean): boolean {
  if (Object.hasOwn(context.managed.enabledPlugins, id)) return context.managed.enabledPlugins[id]!;
  let value: boolean | undefined;
  for (const layer of context.ordered) if (Object.hasOwn(layer.enabledPlugins, id)) value = layer.enabledPlugins[id];
  return value ?? defaultEnabled;
}

/** 이 맥락에서 그 이름들의 skillOverrides 값. 관리 정책이 먼저이고, 아니면 층의 마지막 값이다. 없으면 null이다(플러그인 스킬에는 듣지 않는다). */
function overrideIn(context: Context, names: readonly string[]): string | null {
  for (const name of names) if (Object.hasOwn(context.managed.skillOverrides, name)) return context.managed.skillOverrides[name]!;
  let value: string | null = null;
  for (const layer of context.ordered) for (const name of names) if (Object.hasOwn(layer.skillOverrides, name)) value = layer.skillOverrides[name]!;
  return value;
}

/** 관리 정책이 그 서버를 막거나 허용 목록으로 정하는지(사용자가 바꿀 수 없다). */
const managedHits = (managed: SettingsView, name: string, definition: Record<string, unknown> | null): boolean => managed.allowedMcpServers !== null || !mcpAllowed(mcpContext([], managed, null), name, definition);

/** 켜짐을 정할 서버 하나 */
interface ServerAt {
  /** 설정이 그 서버를 가리키는 이름. 사용자가 붙인 이름 그대로이고, 플러그인 서버는 등록 이름(plugin:<플러그인>:<서버>)이다 */
  name: string;
  /** 도구 이름의 서버 자리에 적히는 꼴(names.ts의 mcpToolForm) */
  form: string;
  definition: Record<string, unknown> | null;
}

/** 싣기만 하면 이 맥락에서 연결하는 서버인지. 막히지 않았고 도구가 잇는 정의다. 잇지 않는 정의는 어디서도 켜져 있지 않다(짝 17차) */
const linksIn = (context: Context, { name, definition }: ServerAt): boolean => mcpConnects(definition) && mcpAllowed(context.mcp, name, definition);

/** 사용자가 직접 적은 서버 하나 */
interface DirectServer extends ServerAt {
  scope: "user" | "local" | "project";
  recordNames: string[];
  projectRoot: string | null;
  /** 이 서버를 싣는 맥락. 쓰기로 하지 않은 프로젝트 서버는 비어 있다 */
  contexts: readonly Context[];
}

const DIRECT_ORDER = { local: 0, project: 1, user: 2 } as const;

/** 플러그인의 차례를 정하는 것 */
type PluginPlace = Pick<PluginInstall, "id" | "marketplace" | "scopes" | "installPath">;

/** 지금 열지 못해, 이 맥락에서 앞서 싣는 서버를 다 알 수 없게 하는 곳(짝 19차) */
interface Unseen {
  /** ~/.claude.json. 사용자·로컬 범위의 서버와, 그 프로젝트에서 끈 서버가 적힌다 */
  claudeJson: boolean;
  /** 그 프로젝트의 .mcp.json */
  mcpJson: boolean;
  /** 서버를 다 보지 못한 켜진 플러그인 */
  plugins: readonly PluginPlace[];
}

/** 이 맥락에서 싣는 서버. sure는 열지 못한 곳에 무엇이 적혔든 싣는 것이고, may는 거기에 적힌 것에 따라 실릴 수 있는 것까지다. 다 읽었으면 둘이 같다 */
interface Loaded<T> {
  sure: ReadonlySet<T>;
  may: ReadonlySet<T>;
}

/**
 * 이 맥락에서 싣는 직접 적은 서버. 이름이 같은 서버를 여러 범위에 적었으면 로컬, 프로젝트, 사용자 차례로 앞선 하나만 싣는다. 앞선 것이 막혔거나 주소가 비었어도 뒤의 것이 대신하지 않는다
 * (공식 문서 mcp 「Scope hierarchy and precedence」, Claude Code 2.1.356에서 확인, 짝 18차)
 */
function directServersIn(context: Context, servers: readonly DirectServer[], unseen: Unseen): Loaded<DirectServer> {
  const here = servers.filter((server) => server.contexts.includes(context));
  const first = new Map<string, number>();
  for (const { name, scope } of here) first.set(name, Math.min(first.get(name) ?? DIRECT_ORDER.user, DIRECT_ORDER[scope]));
  const may = here.filter(({ name, scope }) => DIRECT_ORDER[scope] === first.get(name));
  // 열지 못한 .mcp.json에 이름이 같은 서버가 있으면, 쓰기로 해 둔 이름은 사용자 범위의 것이 아니라 그것이 실린다
  const maybeReplaced = ({ name, scope }: DirectServer): boolean => unseen.mcpJson && scope === "user" && projectServerChoice(context.mcp, name) === "approved";
  return { sure: new Set(may.filter((server) => !maybeReplaced(server))), may: new Set(may) };
}

/** 플러그인 서버 하나 */
interface PluginServer extends ServerAt {
  plugin: PluginInstall;
  /** 플러그인 안의 이름 */
  shortName: string;
  recordNames: string[];
  /** 그 플러그인이 켜진 맥락 */
  contexts: readonly Context[];
}

/**
 * 이 맥락에서 싣는 플러그인 서버. 직접 적은 서버와 같은 곳을 가리키면 직접 적은 것만 싣고, 플러그인끼리 같은 서버면(pluginEndpoint) 먼저 켠 플러그인의 것 하나만 싣는다.
 * 꺼졌거나 막힌 서버는 자리를 차지하지 않는다. 플러그인의 차례는 설정 층(사용자, 프로젝트, 로컬, 관리 정책)을 합친 enabledPlugins의 열쇠 차례이고, 한 플러그인 안에서는 파일에 적은 차례다(짝 19차).
 * 스킬 폴더에 둔 플러그인은 설정에 적은 자리와 상관없이 그 뒤에 사용자 폴더, 프로젝트 폴더, 폴더 이름의 차례로 온다(Claude Code 2.1.356에서 확인, 짝 18차)
 */
function pluginServersIn(context: Context, direct: Loaded<DirectServer>, servers: readonly PluginServer[], unseen: Unseen): Loaded<PluginServer> {
  const order = [...new Set([...context.ordered, context.managed].flatMap((layer) => Object.keys(layer.enabledPlugins)))];
  const placeOf = ({ id, marketplace, scopes }: PluginPlace): number => (marketplace !== SKILLS_DIR ? order.indexOf(id) : scopes.includes("user") ? order.length : order.length + 1);
  const inOrder = (a: PluginPlace, b: PluginPlace): number => placeOf(a) - placeOf(b) || cmp(a.installPath, b.installPath);
  const here = servers.filter((server) => server.contexts.includes(context) && linksIn(context, server)).sort((a, b) => inOrder(a.plugin, b.plugin));
  const partly = new Set(unseen.plugins);
  /** 앞선 것과 겹치지 않는 서버. 다 보지 못한 플러그인의 서버는 열지 못한 파일이 다르게 정할 수 있어 뒤의 것을 가리지 않는다. 그 뒤의 것이 확실하지 않다는 것은 maybeHidden이 본다 */
  const loadedAfter = (ahead: ReadonlySet<DirectServer>): PluginServer[] => {
    const taken = new Set([...ahead].filter((server) => linksIn(context, server)).map(({ definition }) => mcpEndpoint(definition)?.key));
    const earlier = new Set<string>();
    return here.filter(({ plugin, definition }) => {
      const endpoint = mcpEndpoint(definition);
      if (endpoint === null) return true;
      const { key, ownOnly } = pluginEndpoint(definition)!;
      const mark = ownOnly ? `${plugin.id}\u0000${key}` : key;
      if (taken.has(endpoint.key) || earlier.has(mark)) return false;
      if (!partly.has(plugin)) earlier.add(mark);
      return true;
    });
  };
  // 열지 못한 .mcp.json에는 어느 서버든, 다 보지 못한 플러그인이 앞서거나 그 플러그인 자신이면 거기에 같은 서버가 더 있을 수 있다
  const maybeHidden = ({ plugin, definition }: PluginServer): boolean =>
    unseen.mcpJson || unseen.plugins.some((other) => other === plugin || (inOrder(other, plugin) < 0 && pluginEndpoint(definition)?.ownOnly === false));
  // 그 프로젝트에서 끈 서버를 모르면 앞선 서버가 꺼져 있을 수 있다
  return { sure: new Set(loadedAfter(direct.may).filter((server) => !maybeHidden(server))), may: new Set(unseen.claudeJson ? here : loadedAfter(direct.sure)) };
}

/**
 * 맥락마다 켜졌는지를 보아 서버의 켜짐과, 도구를 쓸 수 있는 곳과 연결하는 곳을 낸다. may와 sure는 그 맥락에서 싣는 서버인지(플러그인이 켜졌는지, .mcp.json의 것이 승인됐는지, 같은 서버가 앞서 있지 않은지)다.
 * 열지 못한 곳 때문에 앞선 서버를 다 알지 못하면, 쓸 수 있는 곳은 확실한 곳(sure)만이고 연결하는 곳은 그럴 수 있는 곳(may)까지다. 쓴 날로는 단계를 열고 실패로는 고칠 것을 말하기 때문이다(짝 19차).
 * 권한 규칙이 그 서버의 도구를 모두 막은 맥락은 켜져 있어도(연결은 그대로 한다) 쓸 수 있는 곳이 아니다
 */
function serverStateIn(contexts: readonly Context[], server: ServerAt, may: (context: Context) => boolean, sure = may): Pick<McpFact, "enabled" | "enabledPlaces" | "connectPlaces"> {
  const connects = (context: Context): boolean => may(context) && linksIn(context, server);
  const usable = (context: Context): boolean => connects(context) && sure(context) && !mcpToolsDenied(context.mcp.layers, server.form);
  const connect = enabledPlacesIn(contexts, connects);
  const enabled = contexts.some(connects);
  if (contexts.every((context) => usable(context) || !connects(context))) return { enabled, enabledPlaces: connect };
  return { enabled, enabledPlaces: enabledPlacesIn(contexts, usable), connectPlaces: connect };
}

const normalizedCommand = (text: string): string => text.replace(/\\/g, "/").toLowerCase();

/**
 * 이름들의 집계를 합친다. 시각이 읽힌 것 가운데 가장 늦은 것과, 항목은 있는데 시각을 읽을 수 없는 것(null)이 하나라도 있었는지를 낸다.
 * 집계에 없는 이름(undefined)은 어느 쪽에도 들지 않는다(설계 11.3 「30일의 경계」).
 */
function usageOf(times: readonly (number | null | undefined)[]): { usageLastUsedMs: number | null; usageUndated: boolean } {
  let usageLastUsedMs: number | null = null;
  let usageUndated = false;
  for (const at of times) {
    if (at === undefined) continue;
    if (at === null) usageUndated = true;
    else if (usageLastUsedMs === null || at > usageLastUsedMs) usageLastUsedMs = at;
  }
  return { usageLastUsedMs, usageUndated };
}

/** 사용자 범위 설정 문제의 위치가 시작하는 앞머리. 설정 폴더를 옮기지 않았으면 ~(~/.claude/…, ~/.codex/…), 옮겼으면 환경 변수의 이름이다. Codex 스캐너도 같은 이름 함수를 쓴다 */
const USER_PLACE_HEADS = ["~", "$CLAUDE_CONFIG_DIR", "$CODEX_HOME"];

/**
 * 프로젝트마다 결과 화면에 보일 폴더 이름(정규화하기 전 뿌리 경로의 마지막 이름). 읽는 프로젝트(있고 프로젝트로 보지 않는 폴더가 아닌 것)는 이름이 서로 다르게 정한다.
 * 읽는 프로젝트의 원래 이름을 모두 먼저 잡아 두고 정규화한 뿌리 차례로 보며, 원래 이름을 아직 아무도 받지 않았으면 그 이름이고, 이미 받았으면
 * " (2)", " (3)"… 가운데 잡아 둔 원래 이름과도 이미 정한 이름과도 겹치지 않는 가장 작은 번호를 붙인다. 겹치는지는 대소문자를 가리지 않는다.
 * 사용자 범위 위치의 앞머리(USER_PLACE_HEADS)는 처음부터 받은 것으로 본다. 이름이 ~인 프로젝트의 S3 위치가 사용자 설정과 같은 글이 되지 않게 하려는 것이다.
 * 위 폴더 이름을 보이지 않고도 두 프로젝트를 가른다(설계 「3단계 계획 전 결정」의 10번)
 */
export function projectNamesOf(refs: readonly { root: string; normRoot: string; exists: boolean; excluded: boolean }[]): Map<string, string> {
  const sorted = [...refs].sort((x, y) => (x.normRoot < y.normRoot ? -1 : x.normRoot > y.normRoot ? 1 : 0));
  const original = (ref: { root: string }): string => basename(ref.root) || ref.root;
  const reading = (ref: { exists: boolean; excluded: boolean }): boolean => ref.exists && !ref.excluded;
  const reserved = new Set(sorted.filter(reading).map((ref) => original(ref).toLowerCase()));
  const taken = new Set<string>(USER_PLACE_HEADS.map((head) => head.toLowerCase()));
  const names = new Map<string, string>();
  for (const ref of sorted) {
    const name = original(ref);
    if (!reading(ref)) {
      names.set(ref.normRoot, name);
      continue;
    }
    let label = name;
    for (let n = 2; taken.has(label.toLowerCase()) || (label !== name && reserved.has(label.toLowerCase())); n++) label = `${name} (${n})`;
    taken.add(label.toLowerCase());
    names.set(ref.normRoot, label);
  }
  return names;
}
/** 실제 경로를 붙이기 전의 문제. 주인에 따라 위치가 있거나 없다 */
type ProblemDraft = SetupProblem extends infer P ? (P extends SetupProblem ? Omit<P, "realPath"> : never) : never;
/** 경로의 나눔표를 /로 바꾼다 */
const slashed = (path: string): string => path.replace(/\\/g, "/");

/**
 * 설정 폴더를 옮겨 쓰면(CLAUDE_CONFIG_DIR) 기본 위치(~/.claude.json, ~/.claude/settings.json)의 사본에도 같은 키가 남아 있을 수 있다.
 * 그 사본은 점수에 넣지 않고 비밀값의 자리만 본다. 값은 여기서 버린다(0.3.0, 설계 「0.3.0에서 정한 것」)
 */
async function defaultCopySecrets(input: ScanInput): Promise<SecretFact[]> {
  const defaultHome = join(input.homedir, ".claude");
  if (!input.env.CLAUDE_CONFIG_DIR?.trim() || normalizePath(claudeHome(input.env, input.homedir)) === normalizePath(defaultHome)) return [];
  const found: SecretFact[] = [];
  const settings = await readJson(join(defaultHome, "settings.json"));
  if (settings.status === "ok" && typeof settings.value === "object" && settings.value !== null) {
    for (const key of envSecretKeys((settings.value as Record<string, unknown>).env)) found.push({ scope: "settings", server: null, projectRoot: null, field: "env", key });
  }
  const claudeJson = await readClaudeJson(join(input.homedir, ".claude.json"));
  for (const entry of claudeJson.userMcpServers) for (const spot of secretSpots(entry.definition)) found.push({ scope: "user", server: entry.name, projectRoot: null, ...spot });
  for (const project of claudeJson.projects) for (const entry of project.mcpServers) for (const spot of secretSpots(entry.definition)) found.push({ scope: "local", server: entry.name, projectRoot: project.normKey, ...spot });
  return sortSecrets(found).map((secret) => ({ ...secret, copy: "default" as const }));
}

export async function scanClaudeSetup(input: ScanInput): Promise<ClaudeSetupFacts> {
  const home = claudeHome(input.env, input.homedir);
  const claudeJsonFile = claudeJsonPath(input.env, input.homedir);
  const read = await readClaudeJson(claudeJsonFile);
  const claudeJson = read.status === "ok" && input.usage !== undefined ? { ...read, ...input.usage({ skillUsage: read.skillUsage, pluginUsage: read.pluginUsage }) } : read;
  const userLayer = await readLayer(join(home, "settings.json"));
  const managedLayer = await readManagedLayer(input.managedDir ?? managedSettingsDir(input.platform));
  const userView = viewOf(userLayer.value);
  const managedView = viewOf(managedLayer.value);
  // 실제 경로는 마지막에 한 번에 붙인다
  const problems: ProblemDraft[] = [];
  /** 사용자 범위의 셋팅이 있는 곳(도구의 설정 폴더)부터의 위치. 설정 폴더를 환경 변수로 옮겼으면 그 이름으로 적는다 */
  const configPlace = (path: string): string => `${input.env.CLAUDE_CONFIG_DIR?.trim() ? "$CLAUDE_CONFIG_DIR" : "~/.claude"}/${slashed(relative(home, path))}`;
  const unparsable = (layer: SettingsLayer, owner: Exclude<SetupProblem["owner"], "user">): void => {
    for (const part of layer.parts) if (part.status === "unparsable") problems.push({ kind: "unparsable", owner, path: part.path, place: null });
  };
  const unparsableUser = (layer: SettingsLayer, placeOf: (path: string) => string): void => {
    for (const part of layer.parts) if (part.status === "unparsable") problems.push({ kind: "unparsable", owner: "user", path: part.path, place: placeOf(part.path) });
  };
  unparsableUser(userLayer, configPlace);
  unparsable(managedLayer, "managed");
  // .claude.json은 도구가 수시로 다시 쓰는 상태 파일이다. 주인을 tool로 적어 사용자의 셋팅과 가른다
  if (claudeJson.status === "unparsable") problems.push({ kind: "unparsable", owner: "tool", path: claudeJsonFile, place: null });

  // 프로젝트와 맥락
  const refs = await groupProjects(input.cwds, { homedir: input.homedir, tmpdir: input.tmpdir, platform: input.platform });
  const global: Context = { projectRoot: null, ordered: [userView], managed: managedView, mcp: mcpContext([userView], managedView, null) };
  const projectLayers = new Map<string, { project: SettingsLayer; local: SettingsLayer }>();
  const contexts = new Map<string, Context>();
  const active = refs.filter((ref) => ref.exists && !ref.excluded);
  const projectNames = projectNamesOf(refs);
  /** 프로젝트 폴더 이름(차례 번호가 붙은 것)부터의 위치. 결과 화면이 절대 경로 대신 보인다(설계 19.1) */
  const projectPlace = (ref: { root: string; normRoot: string }, path: string): string => `${projectNames.get(ref.normRoot)!}/${slashed(relative(ref.root, path))}`;
  for (const ref of active) {
    const project = await readLayer(join(ref.root, ".claude", "settings.json"));
    const local = await readLayer(join(ref.root, ".claude", "settings.local.json"));
    unparsableUser(project, (path) => projectPlace(ref, path));
    unparsableUser(local, (path) => projectPlace(ref, path));
    projectLayers.set(ref.normRoot, { project, local });
    const projectView = viewOf(project.value);
    const localView = viewOf(local.value);
    // 프로젝트마다의 값은 본 저장소 뿌리의 열쇠로만 찾는다. 같은 뿌리를 다르게 적은 열쇠는 합치고, 하위 폴더와 워크트리의 열쇠는 보지 않는다(설계 10 「프로젝트를 세는 단위와 셋팅을 읽는 곳은 같다」)
    const entry = mergeClaudeJsonEntries(claudeJson.projects.filter((p) => p.normKey === ref.normRoot));
    const ordered = [userView, projectView, localView];
    contexts.set(ref.normRoot, { projectRoot: ref.normRoot, ordered, managed: managedView, mcp: mcpContext(ordered, managedView, entry) });
  }
  const everyContext = [global, ...contexts.values()];
  /** 프로젝트마다 세션 기록에 나온 서버의 이름 */
  const seenServers = new Map(active.map((ref) => {
    const cwds = new Set(ref.cwds);
    return [ref.normRoot, new Set((input.seenServers ?? []).flatMap(({ cwd, names }) => (cwds.has(normalizePath(cwd, input.platform)) ? names : [])))] as const;
  }));

  // 전역 지침과 프로젝트가 나온 횟수. 싣지 않을 지침의 무늬(claudeMdExcludes)는 층마다의 것을 합쳐 듣는다(공식 문서 memory 「Exclude specific CLAUDE.md files」, 짝 17차).
  // 관리 정책은 권한이 없어 열지 못하면 도구가 그것 없이 돌므로 뺀 것이 없다. 다른 까닭으로 열지 못하거나 풀리지 않으면 도구가 시작하지 않으므로(공식 문서 managed-settings 「Find entries Claude Code dropped」),
  // 지난 기록은 그 정책이 온전할 때의 것이고 무엇을 뺐는지 모른다
  const excludesOf = (...views: SettingsView[]): string[] => views.flatMap((view) => view.claudeMdExcludes);
  const outerExcludes = excludesOf(userView, managedView);
  const globalRead = await readGlobalInstructions(home, active, { homedir: input.homedir, excludes: outerExcludes });
  const hasText = (set: InstructionSet): boolean => set.files.some((file) => file.hasContent);
  /** 설정을 열지 못해 무엇을 뺐는지 모르면 실리는지 모르는 묶음으로 둔다. 글이 없는 지침은 뺐든 아니든 없는 것이 확실하다 */
  const maybeExcluded = (set: InstructionSet, unread: boolean): InstructionSet => (unread && hasText(set) ? { ...set, loading: "unknown" } : set);
  const outerUnread = layerStatus(userLayer) === "unreadable" || managedLayer.parts.some((part) => part.status !== "ok" && !part.denied);
  /** 프로젝트 밖의 지침을 승인했는지 적는 파일을 읽지 못했다. 없으면 승인한 적이 없는 것이다 */
  const approvalsUnread = claudeJson.status === "unreadable" || claudeJson.status === "unparsable";
  /** 프로젝트 하나에서 실리는 지침(ProjectFact의 두 칸). inner는 프로젝트 설정·로컬 설정의 무늬, innerUnread는 그 설정 가운데 열지 못한 것이 있는지다 */
  const guidesIn = async (ref: { root: string; normRoot: string }, inner: readonly string[], innerUnread: boolean): Promise<Pick<ProjectFact, "instructions" | "globalInstructions">> => {
    const options = { homedir: input.homedir, excludes: [...outerExcludes, ...inner] };
    const own = inner.length === 0 ? globalRead.set : (await readGlobalInstructions(home, [], options)).set;
    const outside = approvalsUnread ? null : (contexts.get(ref.normRoot)!.mcp.project?.outsideGuidesApproved ?? false);
    const instructions = maybeExcluded(await readProjectInstructions(ref.root, own, { ...options, outside }), outerUnread || innerUnread);
    if (innerUnread && hasText(own)) return { instructions, globalInstructions: { ...emptyInstructionSet(), loading: "some" } };
    // 무늬는 빼기만 하므로 수가 같으면 프로젝트 밖과 같은 묶음이다
    const filesOf = (set: InstructionSet): number => set.files.length + set.unreadable.length;
    return { instructions, globalInstructions: filesOf(own) === filesOf(globalRead.set) ? null : maybeExcluded(own, outerUnread) };
  };

  // 사용자·프로젝트 스킬 폴더를 먼저 훑는다. 그 안에 둔 플러그인(@skills-dir)의 훅 명령까지 모은 뒤에 스킬마다 훅을 견주기 위해서다
  const userSkillScan = await scanSkillRoot(join(home, "skills"), { pluginDirs: true });
  const projectSkillScans = new Map<string, SkillRootScan>();
  for (const ref of active) projectSkillScans.set(ref.normRoot, await scanSkillRoot(join(ref.root, ".claude", "skills"), { pluginDirs: true }));
  const skillsDirRefs: SkillsDirPluginRef[] = [
    ...userSkillScan.pluginDirs.map((path) => ({ path, scope: "user" as const, projectRoot: null })),
    ...active.flatMap((ref) => projectSkillScans.get(ref.normRoot)!.pluginDirs.map((path) => ({ path, scope: "project" as const, projectRoot: ref.normRoot }))),
  ];

  // 플러그인. 설치 기록은 사용자 범위(또는 범위를 모르는 것)면 모든 맥락에, 프로젝트·로컬 범위면 그 프로젝트의 맥락에 맞는다. 로컬 마켓의 것은 기록과 상관없이 모든 맥락을,
  // 기록 없이 받아 둔 것은 사용자가 스스로 켠 맥락(사용자 설정, 깃 저장소의 로컬 설정, 관리 정책)만 본다(plugins.ts의 PluginReach, 짝 19차).
  // 스킬 폴더에 둔 플러그인은 설치 기록에 없어도 구성을 아는 플러그인이다(설계 10 「스킬 폴더에 둔 플러그인」)
  const switchedOn = [...new Set(everyContext.flatMap((context) => [...context.ordered, context.managed].flatMap((layer) => Object.keys(layer.enabledPlugins))))]
    .filter((id) => everyContext.some((context) => pluginEnabledIn(context, id, false)))
    .sort();
  const pluginsScan = await scanPlugins(home, switchedOn);
  const allPlugins = [...pluginsScan.plugins, ...(await readSkillsDirPlugins(skillsDirRefs))].sort(
    (a, b) => cmp(a.id, b.id) || cmp(normalizePath(a.installPath), normalizePath(b.installPath)),
  );
  const contextsOfPaths = (paths: readonly string[]): Context[] => {
    const out: Context[] = [];
    for (const ref of active) if (paths.some((path) => ref.normRoot === path || ref.cwds.includes(path))) out.push(contexts.get(ref.normRoot)!);
    return out;
  };
  const anywhere = (scope: string): boolean => scope !== "project" && scope !== "local";
  const userScoped = (plugin: PluginInstall): boolean => plugin.scopes.some(anywhere);
  const gitRoots = new Set(active.filter((ref) => ref.kind === "git").map((ref) => ref.normRoot));
  const ownSwitchOn = ({ projectRoot, ordered: [user, , local] }: Context, id: string): boolean =>
    [managedView, user, projectRoot !== null && gitRoots.has(projectRoot) ? local : undefined].some((layer) => layer?.enabledPlugins[id] === true);
  /** 플러그인마다, 맞는 설치 기록이 있는 맥락과 그 가운데 가장 앞선 기록의 차례 */
  const recordsIn = new Map(
    allPlugins.map((plugin) => {
      const first = new Map<Context, number>();
      for (const { order, scope, projectPath } of [...plugin.records].sort((a, b) => b.order - a.order)) for (const context of anywhere(scope) ? everyContext : contextsOfPaths(projectPath === null ? [] : [projectPath])) first.set(context, order);
      return [plugin, first] as const;
    }),
  );
  /**
   * 그 맥락에서 이 설치가 실리는지. 같은 플러그인을 여러 범위에 깔아 설치가 여럿이면, 맞는 기록 가운데 놓인 곳이 있고 기록 파일에 먼저 적힌 것 하나만 실린다. 범위가 좁은 것이 먼저가 아니다
   * (Claude Code 2.1.356에서 확인, 짝 20차)
   */
  const recordedIn = (plugin: PluginInstall, context: Context): boolean => {
    const rank = (one: PluginInstall): number => (recordsIn.get(one)!.get(context) ?? Infinity) + (one.exists ? 0 : 1e9);
    return recordsIn.get(plugin)!.has(context) && allPlugins.every((other) => other.id !== plugin.id || rank(other) >= rank(plugin));
  };
  const loadPlaces = new Map(
    allPlugins.map((plugin) => [plugin, everyContext.filter((context) => plugin.reach === "everywhere" || (plugin.reach === "fetched" ? ownSwitchOn(context, plugin.id) : recordedIn(plugin, context)))]),
  );
  const pluginContexts = (plugin: PluginInstall): Context[] => loadPlaces.get(plugin)!;

  // 훅 명령의 글(메모리에서만 쓴다): 스킬 경로가 나오는지 보는 데 쓴다
  // 관리 정책의 훅 명령은 파일마다 모은다. 합친 값에서는 뒤 파일의 틀린 hooks가 앞 파일의 명령을 덮는다. ㉠과 달리 검사에 걸린 파일의 명령도 넣는다.
  // 도구가 그 파일의 나머지 훅을 돌릴 수 있고, 넓게 보아야 "안 쓴 것이 확인됨"을 잘못 내지 않는다(설계 11.3 E5 ⑤)
  const commandTexts: string[] = [
    ...hookCommandTexts(userView.hooks),
    ...managedLayer.hookSources.flatMap(({ hooks }) => hookCommandTexts(hooks)),
    ...[...contexts.values()].flatMap((c) => c.ordered.slice(1).flatMap((view) => hookCommandTexts(view.hooks))),
    ...allPlugins.flatMap((p) => p.hookEvents.flatMap(hookCommandTexts)),
  ].map(normalizedCommand);
  // 사용자·프로젝트·플러그인의 훅이 도는 맥락. 한꺼번에 끄는 값은 층의 우선순위로 고르므로 프로젝트의 거짓이 사용자 설정의 참을 덮는다(공식 문서 hooks 「Disable or remove hooks」)
  const hooksRunIn = ({ ordered }: Context): boolean =>
    !managedView.allowManagedHooksOnly && [...ordered, managedView].reduce<boolean | null>((value, view) => view.disableAllHooks ?? value, null) !== true;
  const hookContexts = everyContext.filter(hooksRunIn);
  // 훅 명령의 주인(규칙 2.0.0). 글은 메모리에서 지문으로만 바꾸고 버린다. 모으는 곳은 위의 명령 글과 같다
  type Owner = { settings: Set<Context>; inManaged: boolean; plugins: Map<string, Set<Context>> };
  const owners = new Map<string, Owner>();
  const own = (events: unknown, mark: (owner: Owner) => void): void => {
    for (const command of hookCommandStrings(events)) {
      const fingerprint = hookFingerprint(command);
      if (fingerprint === null) continue;
      let owner = owners.get(fingerprint);
      if (owner === undefined) owners.set(fingerprint, (owner = { settings: new Set(), inManaged: false, plugins: new Map() }));
      mark(owner);
    }
  };
  if (hookContexts.length > 0) own(userView.hooks, (owner) => hookContexts.forEach((context) => owner.settings.add(context)));
  // 프로젝트·로컬 설정의 명령은 그 프로젝트의 것이다. 다른 프로젝트에서 돈 같은 명령의 주인으로 쓰지 않는다(짝 5차)
  for (const context of hookContexts) for (const view of context.ordered.slice(1)) own(view.hooks, (owner) => owner.settings.add(context));
  for (const { hooks } of managedLayer.hookSources) own(hooks, (owner) => (owner.inManaged = true));
  // 플러그인의 명령은 그 플러그인이 켜져 있고 훅이 도는 맥락에서만 그 플러그인의 것이다(짝 6·7차). 관리 정책이 강제로 켠 것은 사용자가 맞춘 것이 아니라 관리 쪽이다(짝 4차)
  for (const plugin of allPlugins) {
    const forced = managedView.enabledPlugins[plugin.id] === true;
    const runsIn = forced ? [] : pluginContexts(plugin).filter((context) => hookContexts.includes(context) && pluginEnabledIn(context, plugin.id, plugin.defaultEnabled));
    if (!forced && runsIn.length === 0) continue;
    for (const events of plugin.hookEvents) {
      own(events, (owner) => {
        if (forced) owner.inManaged = true;
        else owner.plugins.set(plugin.id, new Set([...(owner.plugins.get(plugin.id) ?? []), ...runsIn]));
      });
    }
  }
  const placesOf = (set: ReadonlySet<Context>): EnabledPlaces => enabledPlacesIn(everyContext, (context) => set.has(context));
  const commandOwners = [...owners.entries()]
    .sort(([a], [b]) => cmp(a, b))
    .map(([fingerprint, owner]) => ({
      fingerprint,
      settings: placesOf(owner.settings),
      inManaged: owner.inManaged,
      plugins: [...owner.plugins.entries()].sort(([a], [b]) => cmp(a, b)).map(([id, set]) => ({ id, places: placesOf(set) })),
    }));
  const mentionedByHook = (skill: SkillFolder): boolean => {
    const fragments = [normalizePath(skill.path), skill.realPath ?? "", `/skills/${skill.dirName}`].filter((f) => f !== "").map((f) => f.toLowerCase());
    return commandTexts.some((text) => fragments.some((fragment) => text.includes(fragment)));
  };
  // 스킬
  // 정체 열쇠는 사실을 다 만든 뒤 마지막에 붙인다
  const skills: Omit<SkillFact, "installKey">[] = [];
  // 사용자 설정은 층의 맨 아래라, 거기에 적은 끄는 값이 듣는 곳이 있는지는 프로젝트 밖(전역 맥락)에서 정해진다
  const onElsewhere: ClaudeSetupFacts["onElsewhere"] = { skills: [], plugins: [] };
  const userOffWorks = (dirName: string, recordNames: readonly string[]): boolean =>
    overrideIn(global, recordNames) !== "off" && overrideIn({ ...global, ordered: [{ ...userView, skillOverrides: { ...userView.skillOverrides, [dirName]: "off" } }] }, recordNames) === "off";
  const unreadableDirs: string[] = [];
  const unreadableSkillPlaces: ClaudeSetupFacts["unreadableSkillPlaces"] = { user: false, projects: [], plugins: [] };
  const addSkill = (folder: SkillFolder, fields: Pick<SkillFact, "scope" | "name" | "recordNames" | "projectRoot" | "pluginId" | "enabledPlaces" | "listed" | "managedFixed" | "hookProvided">): void => {
    skills.push({
      ...fields,
      enabled: enabledAnywhere(fields.enabledPlaces),
      path: folder.path,
      realPath: folder.realPath,
      isLink: folder.isLink,
      contentHash: folder.contentHash,
      createdMs: folder.createdMs,
      targetCreatedMs: folder.targetCreatedMs,
      readable: folder.readable,
      nameUnreadable: folder.nameUnreadable,
      headerMarks: folder.headerMarks,
      ...usageOf(fields.recordNames.map((name) => claudeJson.skillUsage[name])),
    });
  };
  const addOwnSkills = (scan: SkillRootScan, scope: "user" | "project", projectRoot: string | null, scopeContexts: readonly Context[], placeOf: (path: string) => string): void => {
    for (const path of scan.danglingLinks) problems.push({ kind: "danglingLink", owner: "user", path, place: placeOf(path) });
    unreadableDirs.push(...scan.unreadableDirs);
    if (scan.unreadableDirs.length > 0) {
      if (projectRoot === null) unreadableSkillPlaces.user = true;
      else unreadableSkillPlaces.projects.push(projectRoot);
    }
    for (const folder of scan.skills) {
      const recordNames = skillRecordNames(folder.dirName, folder.declaredName, null);
      const enabledPlaces = enabledPlacesIn(scopeContexts, (context) => overrideIn(context, recordNames) !== "off");
      if (enabledAnywhere(enabledPlaces) && scope === "user" && !userOffWorks(folder.dirName, recordNames)) onElsewhere.skills.push(folder.dirName);
      if (folder.readable && !folder.hasFrontmatter) problems.push({ kind: "noFrontmatter", owner: "user", path: folder.path, place: placeOf(folder.path) });
      addSkill(folder, {
        scope,
        name: folder.dirName,
        recordNames,
        projectRoot,
        pluginId: null,
        enabledPlaces,
        listed: !folder.disableModelInvocation && scopeContexts.some((context) => !["off", "user-invocable-only"].includes(overrideIn(context, recordNames) ?? "")),
        managedFixed: recordNames.some((name) => Object.hasOwn(managedView.skillOverrides, name)),
        hookProvided: mentionedByHook(folder),
      });
    }
  };
  addOwnSkills(userSkillScan, "user", null, everyContext, configPlace);
  for (const ref of active) addOwnSkills(projectSkillScans.get(ref.normRoot)!, "project", ref.normRoot, [contexts.get(ref.normRoot)!], (path) => projectPlace(ref, path));

  const plugins: PluginFact[] = [];
  const pluginServers: PluginServer[] = [];
  for (const plugin of allPlugins) {
    if (plugin.manifest === "unparsable") problems.push({ kind: "unparsable", owner: "plugin", path: join(plugin.installPath, ".claude-plugin", "plugin.json"), place: null });
    const enabledIn = pluginContexts(plugin).filter((context) => pluginEnabledIn(context, plugin.id, plugin.defaultEnabled));
    const enabledPlaces = enabledPlacesIn(everyContext, (context) => enabledIn.includes(context));
    if (userScoped(plugin) && enabledIn.length > 0 && !enabledIn.includes(global)) onElsewhere.plugins.push(plugin.id);
    // 훅이 든 플러그인: 구성에 훅이 있다. 돌지 않는 꼴(경로로 적은 마켓 항목의 훅)도 든다(설계 10 「마켓 항목」, 11.3 E5 ⑤)
    const hasHooks = plugin.components.includes("hooks");
    // 기록에 남는 꼴은 구성 요소의 이름으로 만들고, 마켓 항목의 이름이 다르면 그 꼴도 넣는다(설계 10 「설치와 기록의 이름을 잇는 법」)
    const pluginNames = [...new Set([plugin.name, plugin.entryName])];
    // 구성을 모르는 플러그인의 스킬은 설치로 세지 않는다(설계 10 「플러그인의 구성」). 경로 자체가 스킬 폴더일 수 있다
    const skillNames: string[] = [];
    // 같은 위치(경로)를 두 번 찾으면 한 번만 센다(매니페스트가 기본 skills/ 안의 스킬을 다시 가리킨 경우).
    // 다른 이름의 링크처럼 위치가 다르면 실제 경로가 같아도 위치마다 사실을 낸다. 스킬 묶음으로 세는 일은 2부가 한다(설계 10 「위치와 스킬 묶음」·「스킬을 찾는 폴더」)
    const seenPaths = new Set<string>();
    if (plugin.compositionKnown) {
      for (const root of plugin.skillRoots) {
        const scan = await scanSkillPath(root, plugin.opens);
        for (const path of scan.danglingLinks) problems.push({ kind: "danglingLink", owner: "plugin", path, place: null });
        unreadableDirs.push(...scan.unreadableDirs);
        if (scan.unreadableDirs.length > 0) unreadableSkillPlaces.plugins.push(plugin.id);
        for (const folder of scan.skills) {
          const at = normalizePath(folder.path);
          if (seenPaths.has(at)) continue;
          seenPaths.add(at);
          const recordNames = [...new Set(pluginNames.flatMap((pluginName) => skillRecordNames(folder.dirName, folder.declaredName, pluginName)))].sort();
          const name = `${plugin.name}:${folder.dirName}`;
          skillNames.push(name);
          if (folder.readable && !folder.hasFrontmatter) problems.push({ kind: "noFrontmatter", owner: "plugin", path: folder.path, place: null });
          addSkill(folder, {
            scope: "plugin",
            name,
            recordNames,
            projectRoot: null,
            pluginId: plugin.id,
            enabledPlaces,
            listed: enabledIn.length > 0 && !folder.disableModelInvocation,
            managedFixed: Object.hasOwn(managedView.enabledPlugins, plugin.id),
            hookProvided: hasHooks || mentionedByHook(folder),
          });
        }
      }
    }
    // 막는 목록과 허용 목록은 플러그인 서버를 등록 이름(plugin:<플러그인>:<서버>)으로만 견준다. 플러그인 안의 서버 이름과 도구 이름 꼴로는 막히지 않는다(Claude Code 2.1.325 실측, 「6단계 1부 계획 전 결정」 2번).
    // 지금 붙는 이름은 구성 요소의 이름 하나다(공식 문서 plugins-manifest-reference 「Metadata precedence」). 마켓 항목의 이름은 지난 기록을 찾는 데만 쓴다(짝 17차)
    for (const { name, definition } of plugin.mcpServers) {
      pluginServers.push({
        name: `plugin:${plugin.name}:${name}`,
        form: mcpToolForm(name, plugin.name),
        definition,
        plugin,
        shortName: name,
        recordNames: [...new Set(pluginNames.flatMap((pluginName) => mcpRecordNames(name, pluginName)))].sort(),
        contexts: enabledIn,
      });
    }
    plugins.push({
      id: plugin.id,
      entryName: plugin.entryName,
      name: plugin.name,
      scopes: plugin.scopes,
      projectRoots: plugin.projectPaths,
      installPath: plugin.installPath,
      installRealPath: plugin.installRealPath,
      exists: plugin.exists,
      manifest: plugin.manifest,
      marketplaceEntry: plugin.marketplaceEntry,
      compositionKnown: plugin.compositionKnown,
      enabled: enabledIn.length > 0,
      managedFixed: Object.hasOwn(managedView.enabledPlugins, plugin.id),
      managedForced: managedView.enabledPlugins[plugin.id] === true,
      components: plugin.components,
      unknownEntries: plugin.unknownEntries,
      dependencies: plugin.dependencies,
      hasHooks,
      hooksUnreadable: plugin.hooksUnreadable,
      mcpUnreadable: plugin.mcpUnreadable,
      skills: skillNames.sort(),
      // 집계의 열쇠가 어느 이름인지 확인하지 못해 두 이름으로 모두 찾는다(설계 10 「~/.claude.json」)
      ...usageOf(pluginNames.map((pluginName) => claudeJson.pluginUsage[`${pluginName}@${plugin.marketplace}`])),
    });
  }

  // 켜져 있는데 어디에 깔렸는지 찾지 못한 플러그인. 구성을 모르는 플러그인이다(설계 10, 16.2 A2). 도구에 든 플러그인(@builtin)은 플러그인으로 세지 않는다(설계 10 「도구에 든 플러그인」)
  const installedIds = new Set(allPlugins.map((p) => p.id));
  const pluginsWithoutInstall = switchedOn.filter((id) => !installedIds.has(id) && !id.endsWith("@builtin"));

  // 사용자 설정의 env에 그대로 적힌 비밀값의 자리(0.2.0). 값은 여기서 버린다
  const userSettings: unknown = userLayer.value;
  const secrets: SecretFact[] = envSecretKeys(typeof userSettings === "object" && userSettings !== null ? (userSettings as Record<string, unknown>).env : undefined).map((key) => ({ scope: "settings", server: null, projectRoot: null, field: "env", key }));

  // MCP 서버. 직접 적은 것을 먼저 모은다. 이름이 같은 것과 플러그인의 같은 서버를 가르려면 모두 알아야 한다
  const direct: DirectServer[] = [];
  const addServer = (scope: DirectServer["scope"], { name, definition }: McpDefinitionEntry, projectRoot: string | null, loadedIn: readonly Context[]): void => {
    // 정의에 그대로 적힌 비밀값은 자리만 남긴다(0.2.0). 같은 프로젝트의 열쇠 여럿에 든 같은 서버는 위에서 한 번만 들어온다
    for (const spot of secretSpots(definition)) secrets.push({ scope, server: name, projectRoot, ...spot });
    direct.push({ scope, name, form: mcpToolForm(name, null), definition, recordNames: mcpRecordNames(name, null), projectRoot, contexts: loadedIn });
  };
  /**
   * 프로젝트 서버를 이 맥락에서 싣는지. 아직 답하지 않은 서버는 그 프로젝트의 세션 기록에 이름이 나왔으면 실린 것이다(짝 18차).
   * 이미 싣고 있는 다른 서버(사용자·로컬)의 이름일 수 있으면 그 기록으로는 말하지 않는다
   */
  const loadsProjectServer = (context: Context, root: string, name: string): boolean => {
    const choice = projectServerChoice(context.mcp, name);
    if (choice !== "asks") return choice === "approved";
    const others = new Set(direct.filter((server) => server.contexts.includes(context) && linksIn(context, server)).flatMap((server) => server.recordNames));
    return mcpRecordNames(name, null).some((record) => seenServers.get(root)!.has(record) && !others.has(record));
  };
  for (const entry of claudeJson.userMcpServers) addServer("user", entry, null, everyContext);
  const mcpJsonStatus = new Map<string, FileStatus>();
  for (const ref of active) {
    const context = contexts.get(ref.normRoot)!;
    // 같은 프로젝트로 묶인 열쇠 여럿에 같은 서버가 있으면(정의가 같으면 열쇠의 차례와 상관없이) 하나로 센다
    const seen = new Set<string>();
    for (const entry of context.mcp.project?.mcpServers ?? []) {
      const identity = `${entry.name}\u0000${entry.definition === null ? "" : (definitionHash(input.salt, entry.definition) ?? "deep")}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      addServer("local", entry, ref.normRoot, [context]);
    }
    const file = join(ref.root, ".mcp.json");
    // 도구는 글이 없는 .mcp.json도 서버가 없는 것으로 읽는다(2.1.356에서 확인)
    const read = await readJson(file, {});
    const entries = read.status === "ok" ? mcpMapOf(read.value) : null;
    const status: FileStatus = read.status !== "ok" ? read.status : entries === null ? "unparsable" : "ok";
    mcpJsonStatus.set(ref.normRoot, status);
    if (status === "unparsable") problems.push({ kind: "unparsable", owner: "user", path: file, place: projectPlace(ref, file) });
    for (const entry of entries ?? []) addServer("project", entry, ref.normRoot, loadsProjectServer(context, ref.normRoot, entry.name) ? [context] : []);
  }
  const lockedPlugins: { plugin: PluginPlace; on: (context: Context) => boolean }[] = [
    ...allPlugins.flatMap((plugin) => (plugin.serversLocked ? [{ plugin, on: (context: Context) => pluginContexts(plugin).includes(context) && pluginEnabledIn(context, plugin.id, plugin.defaultEnabled) }] : [])),
    ...pluginsScan.locked.map((id) => ({ plugin: { id, marketplace: splitId(id).marketplace, scopes: [], installPath: "" }, on: (context: Context) => pluginEnabledIn(context, id, false) })),
    // 사용자 스킬 폴더의 목록을 열지 못했으면 거기에 둔 플러그인을 모른다
    ...(unreadableSkillPlaces.user ? [{ plugin: { id: "", marketplace: SKILLS_DIR, scopes: ["user"], installPath: "" }, on: () => true }] : []),
  ];
  const loadedIn = new Map(everyContext.map((context) => {
    const unseen: Unseen = {
      claudeJson: claudeJson.status === "unreadable" || claudeJson.status === "unparsable",
      mcpJson: context.projectRoot !== null && mcpJsonStatus.get(context.projectRoot) === "unreadable",
      plugins: lockedPlugins.filter(({ on }) => on(context)).map(({ plugin }) => plugin),
    };
    const directLoaded = directServersIn(context, direct, unseen);
    return [context, { direct: directLoaded, linked: [...directLoaded.may].filter((server) => linksIn(context, server)), plugins: pluginServersIn(context, directLoaded, pluginServers, unseen) }] as const;
  }));
  const endpoints = new Map<ServerAt | undefined, string | undefined>([...direct, ...pluginServers].map((server) => [server, mcpEndpoint(server.definition)?.key]));
  /**
   * 사용자 범위의 서버를 이름으로 막으면 대신 이어지는 플러그인 서버의 이름. 직접 적은 것이 막히면 같은 곳을 가리키는 플러그인의 것이 이어진다(Claude Code 2.1.356에서 확인, 짝 19차).
   * 같은 곳을 가리키는 것이 여럿이면 앞의 것까지 막았을 때 이어질 것도 함께 낸다. 이름을 막으면 이름이 같은 로컬·프로젝트 서버도 함께 막힌다
   */
  const standInsOf = ({ name, scope }: DirectServer): string[] => {
    if (scope !== "user") return [];
    const names = [...loadedIn].flatMap(([context, { linked }]) => {
      const same = endpoints.get(linked.find((server) => server.name === name));
      if (same === undefined || linked.some((server) => server.name !== name && endpoints.get(server) === same)) return [];
      return pluginServers.filter((server) => endpoints.get(server) === same && server.contexts.includes(context) && linksIn(context, server)).map((server) => server.name);
    });
    return [...new Set(names)].sort();
  };
  const mcpServers: Omit<McpFact, "installKey">[] = [
    ...direct.map((server) => ({ server, standIns: standInsOf(server) })).map(({ server, standIns }) => ({
      scope: server.scope,
      name: server.name,
      recordNames: server.recordNames,
      ...(standIns.length > 0 ? { standIns } : {}),
      projectRoot: server.projectRoot,
      pluginId: null,
      definitionHash: server.definition === null ? null : definitionHash(input.salt, server.definition),
      ...serverStateIn(server.scope === "user" ? everyContext : [contexts.get(server.projectRoot!)!], server, (context) => loadedIn.get(context)!.direct.may.has(server), (context) => loadedIn.get(context)!.direct.sure.has(server)),
      managedFixed: managedHits(managedView, server.name, server.definition),
    })),
    ...pluginServers.map((server) => ({
      scope: "plugin" as const,
      name: server.shortName,
      recordNames: server.recordNames,
      registeredName: server.name,
      projectRoot: null,
      pluginId: server.plugin.id,
      definitionHash: server.definition === null ? null : definitionHash(input.salt, server.definition),
      ...serverStateIn(everyContext, server, (context) => loadedIn.get(context)!.plugins.may.has(server), (context) => loadedIn.get(context)!.plugins.sure.has(server)),
      managedFixed: managedHits(managedView, server.name, server.definition),
    })),
  ];
  const claudeAiNames = [...new Set([...claudeJson.claudeAiEverConnected, ...input.claudeAiNames.filter((n) => n.startsWith("claude.ai "))])].sort();
  for (const name of claudeAiNames) {
    // /mcp에서 끄면 그 프로젝트에서만 꺼지고, disableClaudeAiConnectors는 참인 층이 듣는 곳에서 모두 끈다(공식 문서 mcp 「Disable claude.ai connectors」, 짝 17차)
    const state = serverStateIn(everyContext, { name, form: mcpToolForm(name, null), definition: null }, (context) => !context.mcp.layers.some((layer) => layer.disableClaudeAiConnectors));
    mcpServers.push({ scope: "claude-ai", name, recordNames: mcpRecordNames(name, null), projectRoot: null, pluginId: null, definitionHash: null, ...state, managedFixed: managedView.disableClaudeAiConnectors || managedHits(managedView, name, null) });
  }

  // 프로젝트
  const projects: ProjectFact[] = [];
  for (const ref of refs) {
    const layers = projectLayers.get(ref.normRoot);
    const projectView = viewOf(layers?.project.value ?? null);
    const localView = viewOf(layers?.local.value ?? null);
    const settingsStatus = layers === undefined ? null : layerStatus(layers.project);
    const localSettingsStatus = layers === undefined ? null : layerStatus(layers.local);
    const hasSettings = settingsStatus !== null && settingsStatus !== "missing";
    const hasLocalSettings = localSettingsStatus !== null && localSettingsStatus !== "missing";
    projects.push({
      root: ref.root,
      name: projectNames.get(ref.normRoot)!,
      normRoot: ref.normRoot,
      kind: ref.kind,
      exists: ref.exists,
      excluded: ref.excluded,
      cwds: ref.cwds,
      rootUnread: ref.rootUnread,
      settingsStatus,
      localSettingsStatus,
      mcpJsonStatus: mcpJsonStatus.get(ref.normRoot) ?? null,
      hasSettings,
      hasLocalSettings,
      ...(layers === undefined ? { instructions: emptyInstructionSet(), globalInstructions: null } : await guidesIn(ref, excludesOf(projectView, localView), [settingsStatus, localSettingsStatus].includes("unreadable"))),
      bypassInProject: projectView.bypass,
      bypassInLocal: localView.bypass,
      permissionConflicts: layers === undefined ? 0 : conflictPairs(userView, settingsStatus === "ok" ? projectView : null, localSettingsStatus === "ok" ? localView : null),
    });
  }

  // 훅의 겉모양(㉠의 네 출처): 관리 정책, 관리 정책이 강제로 켠 플러그인, 사용자 설정, 사용자 설정에서 켠 플러그인(설계 11.3 「㉠의 훅을 찾는 곳」).
  // 사용자 설정에서 켠 것은 사용자 설정의 enabledPlugins에 참으로 적힌 사용자 범위 플러그인이다. 기본 켜짐으로 켜진 것은 넣지 않는다(엄한 쪽)
  const managedPluginGuards: ShellGuard[] = [];
  const userPluginGuards: ShellGuard[] = [];
  for (const plugin of allPlugins) {
    // ㉠은 어느 프로젝트에서든 도는 훅만 본다. 관리 정책이 강제로 켰어도 프로젝트 범위로 깔았거나 프로젝트의 스킬 폴더에 둔 것은 그 프로젝트에서만 돈다
    if (!pluginContexts(plugin).includes(global)) continue;
    const forced = managedView.enabledPlugins[plugin.id] === true;
    const userEnabled = !forced && userView.enabledPlugins[plugin.id] === true && pluginEnabledIn(global, plugin.id, plugin.defaultEnabled);
    if (!forced && !userEnabled) continue;
    // 구성을 모르거나 훅을 읽지 못한 플러그인의 훅은 없는 것으로 본다(설계 20.1)
    for (const events of plugin.hookEvents) (forced ? managedPluginGuards : userPluginGuards).push(...preToolUseGuards(events, forced ? "managed-plugin" : "user-plugin", plugin.id));
  }
  // 설정 파일의 훅은 파일(출처)마다 본다. 한 파일의 hooks가 뼈대나 처리기 검사에 걸리면, 도구가 그 항목만 버리는지(관리 정책의 개별 항목, 사용자 설정의 Settings Warning)
  // 그 파일의 훅을 통째로 버리는지(관리 정책의 hooks 필드 무시, 사용자 설정의 Settings Error) 가릴 수 없다. 그 파일의 확인 훅은 세지 않고 훅을 읽지 못한 설정 파일로 낸다
  // (공식 문서 errors 「Managed settings contain invalid entries」·settings 「Fix a broken settings file」, 설계 11.3 ㉠의 「등록돼 있다」)
  const unreadableSettings: string[] = [];
  const settingsGuards = (layer: SettingsLayer, source: "managed" | "user"): ShellGuard[] =>
    layer.hookSources.flatMap(({ path, hooks }) => {
      if (hookMapValid(hooks)) return preToolUseGuards(hooks, source, null);
      unreadableSettings.push(path);
      return [];
    });
  const guards: ShellGuard[] = [...settingsGuards(managedLayer, "managed"), ...managedPluginGuards, ...settingsGuards(userLayer, "user"), ...userPluginGuards];
  // 프로젝트·로컬 설정의 훅은 ㉠이 보지 않지만 훅을 쓴 날(S6)의 주인이다. 뼈대가 맞지 않으면 그 파일의 훅을 다 알지 못한다(13차)
  for (const { project, local } of projectLayers.values()) for (const { path, hooks } of [...project.hookSources, ...local.hookSources]) if (!hookMapValid(hooks)) unreadableSettings.push(path);

  skills.sort((a, b) => cmp(a.name, b.name) || SKILL_SCOPE_ORDER[a.scope] - SKILL_SCOPE_ORDER[b.scope] || cmp(normalizePath(a.path), normalizePath(b.path)) || cmp(a.pluginId, b.pluginId));
  mcpServers.sort((a, b) => cmp(a.name, b.name) || MCP_SCOPE_ORDER[a.scope] - MCP_SCOPE_ORDER[b.scope] || cmp(a.projectRoot, b.projectRoot) || cmp(a.pluginId, b.pluginId) || cmp(a.definitionHash, b.definitionHash));
  const uniqueProblems: SetupProblem[] = [];
  for (const problem of new Map(problems.map((p) => [`${p.kind}\u0000${p.owner}\u0000${p.path}`, p])).values()) {
    uniqueProblems.push({ ...problem, realPath: (await entryInfo(problem.path)).realPath });
  }
  uniqueProblems.sort((a, b) => cmp(a.path, b.path) || cmp(a.kind, b.kind) || OWNER_ORDER[a.owner] - OWNER_ORDER[b.owner]);
  return {
    tool: "claude-code",
    home,
    claudeJson: claudeJson.status,
    globalInstructions: maybeExcluded(globalRead.set, outerUnread),
    globalMentions: globalRead.mentions,
    settings: {
      user: layerStatus(userLayer),
      managedParts: managedLayer.parts.map((part) => ({ path: part.path, status: part.status })),
      defaultMode: { user: userView.defaultMode, managed: managedView.defaultMode },
      bypassDisabled: userView.bypassDisabled || managedView.bypassDisabled,
    },
    hooks: {
      guards,
      // 관리 정책이 거짓으로 정했으면 사용자 설정의 참은 듣지 않는다
      userDisableAll: managedView.disableAllHooks === null && userView.disableAllHooks === true,
      managedDisableAll: managedView.disableAllHooks === true,
      managedAllowManagedOnly: managedView.allowManagedHooksOnly,
      unreadableSettings,
      commandOwners,
    },
    pluginsFile: pluginsScan.file,
    plugins,
    pluginsWithoutInstall,
    onElsewhere,
    skills: skills.map((skill) => ({ ...skill, installKey: skillInstallKey(skill) })),
    mcpServers: mcpServers.map((server) => ({ ...server, installKey: mcpInstallKey(server) })),
    mcpBlocks: everyContext.map((context) => ({ projectRoot: context.projectRoot, ...mcpBlocks(context.mcp) })),
    projects,
    problems: uniqueProblems,
    secrets: [...sortSecrets(secrets), ...(await defaultCopySecrets(input))],
    unreadableDirs: [...new Set(unreadableDirs)].sort(),
    unreadableSkillPlaces: { user: unreadableSkillPlaces.user, projects: [...new Set(unreadableSkillPlaces.projects)].sort(), plugins: [...new Set(unreadableSkillPlaces.plugins)].sort() },
  };
}
