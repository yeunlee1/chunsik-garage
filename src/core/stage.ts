// 셋팅 단계와 천장을 낸다. 사용자가 맞춘 도구(훅·스킬·MCP)를 실제로 쓴 날, 지침, CLI 사용일, 관문 효율·강도, 안전장치를 확인된 것만으로 센다(순수 함수, 규칙 3.0.0)
import type { LocalDate, Windows } from "../adapters/common/dates.ts";
import type { DayCell, SessionSummary } from "../adapters/types.ts";
import type { InstructionSet } from "../scan/instructions.ts";
import type { FileStatus, HookCommandOwner, McpFact, SkillFact } from "../scan/types.ts";
import type { SelfIdentity } from "./installs/candidates.ts";
import { fingerprint64 } from "./fingerprint.ts";
import { scored, unmeasured, type Measurement } from "./measure.ts";
import { toolProjects } from "./metrics/fit.ts";
import { bytesBeside, globalInstructionPresence, globalPresenceIn, globalSetsOf, globalTextUnread, instructionsUnread, MIN_GLOBAL_INSTRUCTION_BYTES, toolGlobalPresence, type InstructionPresence, type ToolSafeguard, type ToolSetup } from "./metrics/setup.ts";
import { isOnIn, type ProjectLookup, type ProjectUsage } from "./projects.ts";
import { unread } from "./readability.ts";
import type { ToolTotals } from "./totals.ts";
import type { ToolCoverage } from "../adapters/types.ts";
import { cacheParts, MIN_TOOL_RESULTS } from "./metrics/usage.ts";
import { ruleSpec } from "./rules.ts";
import { axisScore } from "./scoreboard.ts";
import { roundHalfUp, ruleScore } from "./score.ts";

/**
 * 이 도구의 0.5.0까지의 세션 시작 훅 명령(`"${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.cmd" session-start`)의 지문. superpowers의 명령과 글자가 같다.
 * 지금 셋팅으로 지난 실행의 주인을 단정할 수 없어 늘 모호로 본다(짝 3차). 시험이 hookFingerprint(그 명령)와 같은지 본다
 */
export const LEGACY_SHARED_HOOK = "12d079e1117bd6db";
/** 명령이 없는 훅 실행의 열쇠(adapters/common/hook-fingerprint.ts의 NO_HOOK_COMMAND와 같다) */
const NO_COMMAND = "-";

/** 단계마다의 천장. 등급 문턱(50, 65, 80, 90) 바로 아래다 */
export const CEILINGS = [49, 64, 79, 89, 100] as const;
export type Stage = 0 | 1 | 2 | 3 | 4;
/** 이만큼의 서로 다른 날 쓰면 꾸준히 쓴 종류다 */
export const STEADY_DAYS = 2;
/** 천장 100점을 위한 CLI 사용일과 셋팅을 쓴 날 */
export const STEADY_CLI_DAYS = 12;
export const SETUP_DAYS_FOR_TOP = 12;
/** 천장 100점을 위한 관문 효율과 관문 강도 */
export const GATE_EFFICIENCY = 70;
export const GATE_INTENSITY = 60;

export type CustomKind = "hooks" | "skills" | "mcp";
export const CUSTOM_KINDS: readonly CustomKind[] = ["hooks", "skills", "mcp"];

/** 사용자가 맞춘 도구를 실제로 쓴 날. 확인된 것만 센다 */
export interface CustomUse {
  /** 종류마다 확인된 사용일(오래된 날부터) */
  days: Record<CustomKind, LocalDate[]>;
  /** 쓰임을 볼 수 있는 도구가 하나라도 있는 종류 */
  observable: Record<CustomKind, boolean>;
  /** 주인이 모호해 세지 않은 훅 실행(자기와 남이 같은 명령을 가짐, 옛 공통 명령, 관리 정책) */
  ambiguousHookRuns: number;
  /** 주인을 모르는 훅 실행(명령이 없음, 지금 셋팅 어디에도 없는 명령) */
  unknownHookRuns: number;
  /** 이름이 자기 설치와 남의 설치에 함께 맞아 세지 않은 스킬 사용이 있었던 날 */
  ambiguousSkillDays: number;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const lastSegment = (path: string): string => {
  const parts = path.split(/[\\/]+/).filter((part) => part !== "");
  return parts[parts.length - 1] ?? "";
};
const positiveNames = (record: Record<string, number>): string[] => Object.keys(record).filter((name) => record[name]! > 0);

/** 이 도구 자신의 플러그인인가. '<이름>@<마켓>'의 이름, 또는 Claude Code 플러그인 사실의 마켓 항목 이름·유효 이름으로 본다 */
function selfPluginIds(tool: ToolSetup, self: SelfIdentity): Set<string> {
  const ids = new Set<string>();
  if (tool.tool === "claude-code") for (const plugin of tool.setup.plugins) if (self.pluginNames.includes(plugin.entryName) || self.pluginNames.includes(plugin.name)) ids.add(plugin.id);
  if (tool.tool === "codex") for (const plugin of tool.setup.plugins) if (self.pluginNames.includes(plugin.id.split("@")[0]!)) ids.add(plugin.id);
  return ids;
}
const isSelfPlugin = (id: string, ids: ReadonlySet<string>, self: SelfIdentity): boolean => ids.has(id) || self.pluginNames.includes(id.split("@")[0]!);

function isSelfSkill(skill: SkillFact, ids: ReadonlySet<string>, self: SelfIdentity): boolean {
  return (skill.realPath !== null && self.skillRealPaths.includes(skill.realPath)) || skill.recordNames.some((name) => self.skillNames.includes(name)) || (skill.pluginId !== null && isSelfPlugin(skill.pluginId, ids, self));
}

/**
 * Gemini CLI 0.68.0에 딸려 오는 내장 스킬의 이름(묶음의 builtin 폴더). 사용자가 맞춘 것이 아니라 세지 않는다.
 * 같은 이름의 사용자 스킬이 내장을 덮을 수 있지만 기록으로는 가를 수 없어 늘 뺀다(짝 5차)
 */
export const GEMINI_BUILTIN_SKILLS: readonly string[] = ["antigravity-support", "skill-creator"];

/**
 * 그날 쓴 스킬의 이름. Claude Code는 스킬 사용 신호, Codex는 설치 자리의 SKILL.md를 읽는 명령(자리의 지문), Gemini CLI는 activate_skill 성공(내장 스킬을 뺀 이름)이다.
 * Gemini CLI의 activate_skill은 찾아서 켠 스킬만 부를 수 있어 성공 기록이 설치의 근거가 된다(공개 소스 skills/skillManager.ts, 짝 5차)
 */
function usedSkillNamesOf(tool: ToolSetup, cell: DayCell): string[] {
  if (tool.tool === "claude-code") {
    // 주입됐거나, 호출이 성공했거나, 실패한 호출 뒤가 아닌 응답의 귀속이 있어야 쓴 것이다(adapters/claude/parser.ts). 슬래시 입력만으로는 실제로 돌았는지 모른다
    return Object.keys(cell.skillSignals).filter((name) => cell.skillSignals[name]!.injected > 0 || (cell.skillSuccesses[name] ?? 0) > 0);
  }
  if (tool.tool === "codex") return positiveNames(cell.skillReads);
  return Object.keys(cell.skillSignals).filter((name) => cell.skillSignals[name]!.tool > 0 && !GEMINI_BUILTIN_SKILLS.includes(name));
}

/**
 * Codex 스킬 설치 자리. 스킬 폴더 경로의 끝 셋을 작은 글자로 이은 것이다('.codex/skills/<이름>', 묶음 폴더 안이면 'skills/<묶음>/<이름>').
 * 해석기가 SKILL.md를 읽는 명령에서 같은 꼴로 만든다(adapters/codex/parser.ts의 skillFiles). 위쪽에 skills 폴더가 없으면 null이다. 명령마다 적는 법이 다른 따옴표 글자는 양쪽에서 뗀다(짝 13차).
 * 이름만 같은 다른 자리(설치하지 않은 복사본)를 설치의 사용으로 세지 않는다(짝 5·6차)
 */
export function codexSkillPlace(path: string): string | null {
  const parts = path.split(/[\\/]+/).filter((part) => part !== "");
  if (parts.length < 3 || !parts.slice(0, -1).some((part) => part.toLowerCase() === "skills")) return null;
  return parts.slice(-3).join("/").replace(/["'`]/g, "").normalize("NFC").toLowerCase();
}

/** Codex 스킬 읽기 하나의 열쇠. 자리와 출력에 나온 머리말의 표지(scan/skills.ts의 headerMarks)의 짝의 지문이다(adapters/codex/parser.ts의 skillReadKeyText와 같은 글) */
export const codexReadKey = (place: string, mark: string): string => fingerprint64(`${place}|${mark}`);

/**
 * 깐 Codex 스킬 하나가 남길 수 있는 읽기 열쇠. 설치 자리(또는 연결을 푼 실제 자리)와 그 SKILL.md 머리말의 표지의 짝이다. 표지는 머리말 이름이고, 이름이 없는 스킬은 설명 글의 지문이다.
 * 한 명령에 적힌 스킬 파일의 머리말이 다 나오지 않은 기록은 이름과 설명을 이은 표지로 남는다(adapters/codex/parser.ts의 skillReadTexts, 짝 14차).
 * 폴더 이름은 열쇠가 아니다. 머리말이 폴더 이름인 다른 파일이나, 이름 없이 설명만 적은 다른 문서를 읽은 것을 그 스킬로 세지 않는다(짝 8·13차).
 * 표지를 모르는 스킬(이름을 읽지 못함)은 열쇠가 없다. 폴더 이름을 대면 이름을 바꾸기 전의 사용이나 다른 스킬의 사용이 맞는다(짝 12차).
 * 한 호출에 여러 스킬의 경로가 있어도, 출력에 머리말이 나온 그 스킬의 표지와 자리가 함께 맞아야 그 스킬을 쓴 것이다(짝 7차)
 */
export function codexReadKeys(skill: SkillFact): string[] {
  const { headerMarks: marks } = skill;
  if (marks === null) return [];
  const places = [skill.path, skill.realPath].flatMap((path) => (path === null ? [] : [codexSkillPlace(path)])).filter((place): place is string => place !== null);
  return [...new Set(places.flatMap((place) => [codexReadKey(place, marks.name), codexReadKey(place, marks.whole)]))];
}

/** 설치가 기록의 이름과 맞는가. Codex는 설치 자리와 머리말 표지의 짝, 그 밖은 이름 꼴이나 폴더 이름이다 */
const skillMatches = (tool: ToolSetup["tool"], skill: SkillFact, name: string): boolean =>
  tool === "codex" ? codexReadKeys(skill).includes(name) : skill.recordNames.includes(name) || lastSegment(skill.path) === name;

type HookVerdict = "other" | "self" | "ambiguous" | "unknown";

/**
 * 훅 명령 지문 하나의 주인. 자기 것이 아닌 설정·플러그인에만 있고 관리 정책에 없을 때만 남의 것이다(설계 3안 2절).
 * 그 세션의 프로젝트에서 지금 도는 것만 본다. 다른 프로젝트에만 두거나 켠 명령, 훅을 한꺼번에 끈 곳의 명령은 그 세션에서 누가 둔 것인지 모른다(짝 5~7차, 13차)
 */
function hookVerdict(fingerprint: string, owners: ReadonlyMap<string, HookCommandOwner>, ids: ReadonlySet<string>, self: SelfIdentity, root: string | null): HookVerdict {
  if (fingerprint === NO_COMMAND) return "unknown";
  if (fingerprint === LEGACY_SHARED_HOOK) return "ambiguous";
  const owner = owners.get(fingerprint);
  if (owner === undefined) return "unknown";
  const plugins = owner.plugins.filter(({ places }) => isOnIn(places, root)).map(({ id }) => id);
  const selfOwned = plugins.some((id) => isSelfPlugin(id, ids, self));
  const otherOwned = isOnIn(owner.settings, root) || plugins.some((id) => !isSelfPlugin(id, ids, self));
  if (owner.inManaged || (selfOwned && otherOwned)) return "ambiguous";
  if (otherOwned) return "other";
  return selfOwned ? "self" : "unknown";
}

/** 그 세션에서 쓸 수 있는 MCP 서버인가. 프로젝트·로컬 범위는 그 프로젝트의 세션에서만이다. claude.ai 연결은 스캐너가 기록의 이름에서 만들어 내는 것이라 보지 않는다(짝 4·5차) */
const serverInScope = (server: McpFact, root: string | null): boolean => server.scope !== "claude-ai" && isOnIn(server.enabledPlaces, root);

/**
 * 그 세션에서 쓸 수 있는 스킬인가. Claude Code는 더해 연 폴더(--add-dir)의 스킬과 그 폴더가 켠 플러그인도 싣는데, 어느 폴더를 더했는지는 기록에서 보지 않는다.
 * 그래서 사용자 범위가 아닌 스킬이 다른 프로젝트에만 켜져 있다고 빼지는 않고, 그 세션의 프로젝트가 끈 것만 뺀다(짝 12차)
 */
const skillInScope = (tool: ToolSetup["tool"], skill: SkillFact, root: string | null): boolean =>
  isOnIn(skill.enabledPlaces, root) || (tool === "claude-code" && skill.scope !== "user" && !skill.enabledPlaces.outside);

/** 이름을 모르는 스킬인가. SKILL.md를 읽지 못했거나 머리말의 이름을 읽지 못했다. 스캐너는 폴더 이름을 대신 적는다(installs/verdict.ts의 E5와 같은 뜻) */
const nameUnknown = (skill: SkillFact): boolean => !skill.readable || skill.nameUnreadable;

/**
 * 이 이름의 서버가 답한 성공의 수. Gemini CLI의 도구 이름(mcp_<서버>_<도구>)은 서버 이름이 어디서 끝나는지 알려 주지 않아, 기록에는 서버 이름이 될 수 있는 앞부분마다 수가 있다(adapters/gemini/parser.ts).
 * 설정에 있는 더 긴 이름과도 맞는 성공은 그 서버의 것으로 보고 뺀다. 꺼 둔 서버도 전에 켜 두고 썼을 수 있어 names에 넣는다. 설정에서 지운 서버의 이름은 알 수 없어 가르지 못한다
 */
function ownSuccesses(name: string, successes: Readonly<Record<string, number>>, names: readonly string[]): number {
  const longer = names.filter((other) => other.startsWith(`${name}_`));
  // 한 성공에 맞는 긴 이름이 여럿이면 그 가운데 가장 짧은 이름의 수에 모두 들어 있다. 한 번만 뺀다
  const next = longer.filter((other) => !longer.some((middle) => other.startsWith(`${middle}_`)));
  return (successes[name] ?? 0) - next.reduce((sum, other) => sum + (successes[other] ?? 0), 0);
}

/**
 * 세션마다 어느 작업 폴더의 셋팅으로 돌았는지(모르면 null)를 내는 함수를 만든다. 하위 세션은 띄운 세션의 설정과 MCP 연결을
 * 물려받으므로(공식 문서 sub-agents) 맨 위 부모의 작업 폴더로 본다. 자기 작업 폴더는 하위 폴더나 따로 뗀 작업 폴더일 수 있고 프로젝트 목록에도 들지 않는다(설계 9.2절).
 * 부모의 기록이 없을 때만 자기 작업 폴더로 본다(짝 13차)
 */
export function sessionFolders(summaries: readonly SessionSummary[]): (summary: SessionSummary) => string | null {
  const byId = new Map(summaries.map((summary) => [summary.sessionId, summary] as const));
  return (summary) => {
    let top = summary;
    const seen = new Set<string>();
    for (let next: SessionSummary | undefined = summary; next !== undefined && !seen.has(next.sessionId); next = next.parentSessionId === null ? undefined : byId.get(next.parentSessionId)) {
      seen.add(next.sessionId);
      top = next;
    }
    return top.cwd ?? summary.cwd;
  };
}

/**
 * 점수에 넣는 셋팅 도구들의 기록에서 사용자가 맞춘 도구를 실제로 쓴 날을 모은다. 주 세션과 하위 세션을 합친다.
 * lookup은 세션의 작업 폴더를 프로젝트에 잇는다. 프로젝트 범위의 훅·MCP 서버를 그 프로젝트의 세션에서만 세는 데 쓴다(짝 5차).
 * lost를 주면 확실한 날만 센다. 그 도구나 그 세션의 프로젝트에서 셋팅을 켜고 끄는 파일 가운데 lost인 것이 있으면, 그 파일이 정하는 종류의 날은 꺼 둔 것을 쓴 날일 수 있어 뺀다(짝 13·17차).
 * 작업 폴더를 읽지 못한 세션도 뺀다. 프로젝트 밖의 셋팅으로 보는데, 실은 그것을 꺼 둔 프로젝트의 세션일 수 있다(짝 16차)
 */
export function customUse(
  tools: readonly { setup: ToolSetup; summaries: readonly SessionSummary[] }[],
  windows: Windows,
  self: SelfIdentity,
  lookup: ProjectLookup = () => null,
  lost: ((status: FileStatus | null) => boolean) | null = null,
): CustomUse {
  const score = new Set(windows.scoreDates);
  const days: Record<CustomKind, Set<LocalDate>> = { hooks: new Set(), skills: new Set(), mcp: new Set() };
  const ambiguousSkill = new Set<LocalDate>();
  let ambiguousHookRuns = 0;
  let unknownHookRuns = 0;
  const observable: Record<CustomKind, boolean> = { hooks: false, skills: false, mcp: false };
  for (const { setup: tool, summaries } of tools) {
    const ids = selfPluginIds(tool, self);
    const owners = new Map<string, HookCommandOwner>(tool.tool === "claude-code" ? tool.setup.hooks.commandOwners.map((owner) => [owner.fingerprint, owner]) : []);
    const installed = tool.setup.skills.filter((skill) => skill.enabled);
    const selfSkills = installed.filter((skill) => isSelfSkill(skill, ids, self));
    const otherSkills = installed.filter((skill) => !isSelfSkill(skill, ids, self));
    if (tool.tool === "claude-code") observable.hooks = true;
    observable.skills = true;
    observable.mcp = true;
    const lostKinds = (files: readonly SwitchFile[]): CustomKind[] => (lost === null ? [] : files.filter((file) => lost(file.status)).flatMap((file) => file.kinds));
    const switches = switchFiles(tool);
    const lostOutside = lostKinds(switches.outside);
    const lostInside = new Map(switches.projects.map((project) => [project.normRoot, lostKinds(project.files)]));
    const folderOf = sessionFolders(summaries);
    for (const summary of summaries) {
      const folder = folderOf(summary);
      const root = lookup(folder)?.normRoot ?? null;
      // Claude Code와 Codex는 기록에 늘 작업 폴더를 적어, 없으면 읽지 못한 것이다. Gemini CLI의 옛 기록 폴더는 아예 적지 않아 다 읽어도 모르므로 늘 프로젝트 밖으로 본다
      const placeUnread = folder === null && (tool.tool !== "gemini" || summary.cwdUnread === true);
      const unsure = new Set(lost !== null && placeUnread ? CUSTOM_KINDS : [...lostOutside, ...(root === null ? [] : (lostInside.get(root) ?? []))]);
      const servers = unsure.has("mcp") ? [] : tool.setup.mcpServers.filter((server) => serverInScope(server, root));
      // 이 세션에서 켤 수 있었던 서버의 이름. 어느 프로젝트의 세션인지 모르면 모두 본다
      const serverNames = tool.tool !== "gemini" ? [] : [...new Set(tool.setup.mcpServers.filter((server) => server.projectRoot === null || root === null || server.projectRoot === root).flatMap((server) => server.recordNames))];
      // Gemini CLI에서 꺼 둔 스킬. 끄기 전에 쓴 날은 지금 셋팅의 날이 아니다(짝 16차)
      const skillsOff = tool.tool !== "gemini" ? null : (tool.setup.projects.find((project) => project.normRoot === root)?.skillsOff ?? tool.setup.skillsOff);
      for (const [date, cell] of Object.entries(summary.days)) {
        if (!score.has(date)) continue;
        if (tool.tool === "claude-code" && !unsure.has("hooks")) {
          for (const [fingerprint, runs] of Object.entries(cell.hookSuccesses)) {
            if (runs <= 0) continue;
            const verdict = hookVerdict(fingerprint, owners, ids, self, root);
            if (verdict === "other") days.hooks.add(date);
            else if (verdict === "ambiguous") ambiguousHookRuns += runs;
            else if (verdict === "unknown") unknownHookRuns += runs;
          }
        }
        let clean = false;
        let mixed = false;
        for (const name of unsure.has("skills") ? [] : usedSkillNamesOf(tool, cell)) {
          if (skillsOff !== null) {
            if (skillsOff.all || skillsOff.names.includes(name.toLowerCase())) continue;
            // 설치 목록이 없어 이 도구의 스킬 이름과 같으면 누구의 것인지 가를 수 없다
            if (self.skillNames.includes(name)) mixed = true;
            else clean = true;
            continue;
          }
          if (!otherSkills.some((skill) => skillMatches(tool.tool, skill, name) && skillInScope(tool.tool, skill, root))) continue;
          if (selfSkills.some((skill) => skillMatches(tool.tool, skill, name))) mixed = true;
          else clean = true;
        }
        if (clean) days.skills.add(date);
        else if (mixed) ambiguousSkill.add(date);
        if (servers.some((server) => server.recordNames.some((name) => ownSuccesses(name, cell.mcpSuccesses, serverNames) > 0))) days.mcp.add(date);
      }
    }
  }
  const sorted = (set: Set<LocalDate>): LocalDate[] => [...set].sort(byText);
  return {
    days: { hooks: sorted(days.hooks), skills: sorted(days.skills), mcp: sorted(days.mcp) },
    observable,
    ambiguousHookRuns,
    unknownHookRuns,
    ambiguousSkillDays: [...ambiguousSkill].filter((date) => !days.skills.has(date)).length,
  };
}

/** 셋팅을 켜고 끄는 파일 하나의 상태와 그 파일이 정하는 종류 */
interface SwitchFile {
  status: FileStatus | null;
  kinds: readonly CustomKind[];
}

interface SwitchFiles {
  /** 어느 세션에나 걸리는 파일(사용자·관리 층) */
  outside: SwitchFile[];
  /** 그 프로젝트의 세션에만 걸리는 파일 */
  projects: { normRoot: string; files: SwitchFile[] }[];
}

/**
 * 도구 하나에서 셋팅을 켜고 끄는 파일의 상태. 읽지 못한 것이 있으면 놓친 날이 있을 뿐 아니라, 센 날 가운데 꺼 둔 것의 날이 섞였을 수 있다(짝 13차).
 * 플러그인 목록과 .mcp.json은 무엇이 있는지만 적으므로, 읽지 못하면 놓치기만 한다. 거기에 적힌 서버가 대신했을 수 있는 다른 서버는 스캐너가 쓸 수 있는 곳(enabledPlaces)에서 이미 뺐다(짝 19차).
 * 설정 파일은 모든 종류를 정하고, Claude Code의 .claude.json과 Gemini CLI의 mcp-server-enablement.json은 서버만 정한다. 이 둘을 읽지 못해도 훅과 스킬이 켜졌는지는 안다(짝 17차)
 */
function switchFiles(tool: ToolSetup): SwitchFiles {
  const every = (...statuses: (FileStatus | null)[]): SwitchFile[] => statuses.map((status) => ({ status, kinds: CUSTOM_KINDS }));
  const servers = (status: FileStatus | null): SwitchFile => ({ status, kinds: ["mcp"] });
  if (tool.tool === "codex") return { outside: every(tool.setup.config), projects: tool.setup.projects.map(({ normRoot, configStatus }) => ({ normRoot, files: every(configStatus) })) };
  const managed = (tool.tool === "gemini" ? tool.setup : tool.setup.settings).managedParts.map((part) => part.status);
  // Gemini CLI는 작업 폴더 신뢰가 켜져 있으면 신뢰 규칙 파일로 프로젝트 설정을 읽을지 정한다(짝 7차). 시스템 설정은 서버를 거르고(mcp) 작업 폴더 신뢰를 켜고 끈다(짝 13차). 명령으로 끈 서버는 따로 적힌다(짝 16차)
  if (tool.tool === "gemini") {
    const { settings, folderTrust, trustedFolders, mcpEnablement, projects } = tool.setup;
    return { outside: [...every(settings, folderTrust ? trustedFolders : null, ...managed), servers(mcpEnablement)], projects: projects.map(({ normRoot, settingsStatus }) => ({ normRoot, files: every(settingsStatus) })) };
  }
  return {
    outside: [...every(tool.setup.settings.user, ...managed), servers(tool.setup.claudeJson)],
    projects: tool.setup.projects.map(({ normRoot, settingsStatus, localSettingsStatus }) => ({ normRoot, files: every(settingsStatus, localSettingsStatus) })),
  };
}

/** 도구 하나에서 셋팅을 켜고 끄는 파일을 다 읽고 풀었는가 */
function switchesRead(tool: ToolSetup): boolean {
  const { outside, projects } = switchFiles(tool);
  return ![...outside, ...projects.flatMap((project) => project.files)].some((file) => unread(file.status));
}

/**
 * 도구 하나에서 사용자가 맞춘 도구를 쓴 날을 빠짐없이 볼 수 있었는가. 기록 관측이 끝까지 됐고, 쓴 것을 주인에게 잇는 설정(훅 설정, 켜진 플러그인, 스킬 자리)을 다 읽었어야 한다.
 * 읽지 못한 것마다 알림(result/notices.ts)이 까닭을 말한다. 꺼 둔 플러그인은 쓴 날을 세지 않으므로 읽지 못해도 놓친 것이 없다(13차).
 * MCP 관측(읽지 못한 기록 파일을 포함)은 세 도구에 다 있다. 스킬 관측은 Claude Code만 따로 있다(Codex·Gemini CLI는 늘 not-recorded라 보지 않는다).
 * Gemini CLI는 스킬을 설치 목록이 아니라 activate_skill 성공 기록으로 세므로 스킬 자리 대신 너무 길어 버린 스킬 줄을 본다(짝 5차).
 * 서버·훅을 적는 설정 파일을 읽지 못했거나 풀지 못했으면 호출의 주인을 가를 수 없어 볼 수 없었던 것이다(짝 6차).
 * 켜진 스킬 가운데 이름을 모르는 것이 있으면 그 이름으로 쓴 날을 놓쳤을 수 있다(짝 12차)
 */
export function useObservationComplete(tool: ToolSetup, input: { complete: { skills: boolean; mcp: boolean }; summaries: readonly SessionSummary[] }): boolean {
  if (!input.complete.mcp || !switchesRead(tool)) return false;
  const skillLinesRead = input.summaries.every((summary) => (summary.missing.tooLongSkillLines ?? 0) === 0);
  if (tool.tool === "gemini") return skillLinesRead;
  const places = tool.setup.unreadableSkillPlaces;
  if (places.user || places.projects.length > 0) return false;
  if (tool.setup.skills.some((skill) => skill.enabled && nameUnknown(skill))) return false;
  if (tool.tool === "codex") {
    if (tool.setup.plugins.some((plugin) => (plugin.configured && !plugin.compositionKnown) || (plugin.enabled && (plugin.mcpUnreadable || places.plugins.includes(plugin.id))))) return false;
    // Codex는 스킬 읽기를 출력의 머리말로 확인하므로, 읽기의 출력 줄을 상한 때문에 버렸으면 그 읽기를 확인하지 못한 것이다(짝 7차)
    return skillLinesRead;
  }
  const setup = tool.setup;
  if (!input.complete.skills || setup.hooks.unreadableSettings.length > 0) return false;
  if (setup.plugins.some((plugin) => plugin.enabled && (!plugin.compositionKnown || plugin.hooksUnreadable || plugin.mcpUnreadable || places.plugins.includes(plugin.id)))) return false;
  return ![setup.pluginsFile, ...setup.projects.map((project) => project.mcpJsonStatus)].some(unread);
}

/** 꾸준히 쓴 종류의 수(사용일 2일 이상)와 셋팅을 쓴 날(종류를 합친 사용일) */
export function steadiness(use: CustomUse): { steadyKinds: number; setupDays: number } {
  const steadyKinds = CUSTOM_KINDS.filter((kind) => use.days[kind].length >= STEADY_DAYS).length;
  const setupDays = new Set(CUSTOM_KINDS.flatMap((kind) => use.days[kind])).size;
  return { steadyKinds, setupDays };
}

/** S6의 만점 */
const S6_FULL = 2;

/** S6의 값. 꾸준히 쓴 종류 수에, 셋팅을 쓴 날 2일부터 12일까지 0~1을 더한 것(2에서 자름)이다. 한 종류를 거의 매일 쓰는 사람도 만점이 된다(MCP 하나만 볼 수 있는 도구를 위한 대체 근거) */
function s6Value({ steadyKinds, setupDays }: ReturnType<typeof steadiness>): number {
  return steadyKinds === 0 ? 0 : Math.min(S6_FULL, steadyKinds + (setupDays - STEADY_DAYS) / (SETUP_DAYS_FOR_TOP - STEADY_DAYS));
}

/**
 * S6 손에 맞춘 도구를 꾸준히 쓴다. 셋팅 도구가 없으면 no_data다.
 * 기록이나 셋팅을 다 읽지 못했으면(complete가 거짓) 놓친 날이 있을 수 있어 확실한 날(sure)만으로 만점일 때만 값을 낸다(짝 4차 5번).
 * 켜고 끄는 파일을 읽지 못한 도구나 프로젝트의 날(짝 13차)과 어느 프로젝트의 것인지 모르는 세션의 날(짝 16차)은 꺼 둔 것의 날일 수 있어 확실한 날이 아니다
 */
export function s6(tools: number, use: CustomUse, complete = true, sure: CustomUse = use): Measurement {
  const { steadyKinds, setupDays } = steadiness(use);
  const evidence = { hookDays: use.days.hooks.length, skillDays: use.days.skills.length, mcpDays: use.days.mcp.length, setupDays, steadyKinds, ambiguousHookRuns: use.ambiguousHookRuns, unknownHookRuns: use.unknownHookRuns };
  if (tools === 0) return unmeasured("no_data", evidence);
  if (!complete && s6Value(steadiness(sure)) < S6_FULL) return unmeasured("incomplete", evidence);
  return scored(s6Value({ steadyKinds, setupDays }), evidence);
}

/** 여럿을 합친 지침의 상태. 하나라도 있으면 있음, 없는데 모르는 것이 있으면 모름이다 */
const mergePresence = (states: readonly InstructionPresence[]): InstructionPresence => (states.includes("present") ? "present" : states.includes("unknown") ? "unknown" : "absent");

export interface InstructionFacts {
  /** 쓰는 도구 가운데 하나라도 전역 지침이 있으면 있음(toolGlobalPresence) */
  global: InstructionPresence;
  /** 점수 구간에 CLI 주 세션이 있었던 프로젝트 가운데 하나라도 그 프로젝트에서 일한 도구의 프로젝트 지침이 있으면 있음. 전역 지침을 다 읽지 못했으면 그 글이 전역 지침을 옮겨 적은 것인지 몰라 모름이다(짝 14차) */
  project: InstructionPresence;
  /**
   * 전역이든 프로젝트든 일한 곳에서 실리는 지침이 있는지. 프로젝트의 글은 거기서 함께 실리는 전역 지침과만 견준다. 다른 도구의 것이나 그 프로젝트에서 뺀 전역 지침을
   * 옮겨 적은 글은 그곳에 실리는 새 글이다(짝 17차). 함께 실리는 전역 지침을 읽지 못했으면 옮겨 적은 글이라도 넉넉할 때는 그 전역 지침이 있는 것이라 있음이고,
   * 둘을 더하거나 한 파일 안에 되풀이해야 기준을 넘는 글이면 어느 쪽도 지침이 아닐 수 있어 모름이다(짝 15·16차)
   */
  any: InstructionPresence;
}

/**
 * 프로젝트의 지침이 있는지. globals의 글을 옮겨 적은 곳은 빼고 센다. floor는 globals를 다 읽지 못했을 때 있다고 볼 바이트이고, 기준은 넘지만 거기에 못 미치면 모른다
 */
function presenceBeside(globals: readonly InstructionSet[], floor: number): (set: InstructionSet) => InstructionPresence {
  const bytesOf = bytesBeside(globals);
  const globalUnread = globals.some(globalTextUnread);
  return (set) => {
    const { bytes, sure } = bytesOf(set);
    const unread = instructionsUnread(set);
    if ((unread || globalUnread ? sure : bytes) >= (globalUnread ? floor : MIN_GLOBAL_INSTRUCTION_BYTES)) return "present";
    return bytes >= MIN_GLOBAL_INSTRUCTION_BYTES || unread ? "unknown" : "absent";
  };
}

export function instructionFacts(tools: readonly ToolSetup[], usage: ProjectUsage): InstructionFacts {
  const global = mergePresence(tools.map((tool) => toolGlobalPresence(tool, usage)));
  // 전역 지침을 다 읽지 못한 도구가 있으면 프로젝트의 글 가운데 얼마가 그것을 옮겨 적은 것인지 몰라, 전용 지침이 있는지는 늘 모른다
  const ownPresence = presenceBeside(tools.flatMap((tool) => globalSetsOf(tool.setup)), Infinity);
  const own: InstructionPresence[] = [];
  /** 일한 프로젝트마다 거기서 함께 실리는 전역 지침과 프로젝트 지침의 상태 */
  const places: InstructionPresence[] = [];
  for (const tool of tools) {
    const outside = globalInstructionPresence(tool.setup.globalInstructions);
    const projects = new Map(toolProjects(tool).map((project) => [project.normRoot, project]));
    // 대부분의 프로젝트에서 같은 전역 지침이 실린다. 묶음마다 한 번만 센다
    const presences = new Map<InstructionSet, ReturnType<typeof presenceBeside>>();
    for (const use of usage.projects) {
      if (!(tool.tool in use.sessions)) continue;
      const project = projects.get(use.project.normRoot);
      if (project === undefined) continue;
      own.push(ownPresence(project.instructions));
      // 함께 실리는 전역 지침을 읽지 못했어도, 프로젝트의 글을 그것을 옮겨 적은 것과 새 글로 어떻게 나눠도 하나는 기준을 넘을 만큼 많으면 어느 쪽이든 지침은 있다(짝 15차)
      const presence = presences.get(project.global) ?? presenceBeside(project.global.loading === "some" ? [project.global, tool.setup.globalInstructions] : [project.global], 2 * MIN_GLOBAL_INSTRUCTION_BYTES);
      presences.set(project.global, presence);
      places.push(globalPresenceIn(project.global, outside), presence(project.instructions));
    }
  }
  return { global, project: mergePresence(own), any: mergePresence([global, ...places]) };
}

export type StageConditionId =
  | "instructions_or_tool"
  | "instructions"
  | "steady_tool"
  | "efficiency"
  | "cli_days"
  | "cli_requests"
  | "results"
  | "intensity"
  | "global_instructions"
  | "project_instructions"
  | "setup_days"
  | "safeguards"
  | "all_axes";

/** 단계 조건 하나. current와 need는 숫자로 견주는 조건에만 있다. 모르는 것은 met이 거짓이고 unknown이 참이다 */
export interface StageCondition {
  id: StageConditionId;
  met: boolean;
  unknown: boolean;
  current: number | null;
  need: number | null;
  /** 기록이나 설정을 다 읽지 못해 찾은 만큼만 셌다(current는 아래 경계). 이때만 있다(짝 5차) */
  partial?: true;
  /** 관문 효율을 내지 못한 까닭. 토큰 기록이 없는지(cache), 셸 밖 결과가 없는지(results)다. 관문 효율을 모를 때만 있다(짝 5차) */
  missing?: ("cache" | "results")[];
}

export interface StageFacts {
  instructions: InstructionFacts;
  steadyKinds: number;
  setupDays: number;
  cliDays: number;
  cliRequests: number;
  gateResults: number;
  /** 사용자가 맞춘 도구를 쓴 날을 빠짐없이 볼 수 있었다. 거짓이면 셋팅을 쓴 날은 찾은 만큼만이고(짝 5차), 켜고 끄는 파일을 지금 열지 못한 곳의 날은 들지 않는다(짝 16차) */
  useComplete: boolean;
  /** 관문 효율(CLI 도구의 E1·E2만, 0에서 100). 둘 가운데 하나라도 못 쟀으면 null */
  gateEfficiency: number | null;
  /** 관문 효율을 내지 못한 까닭(gateEfficiency가 null일 때만 차 있다) */
  gateEfficiencyMissing: ("cache" | "results")[];
  /** 관문 강도(CLI 도구만 다시 잰 강도 기준, 0에서 100). 못 쟀으면 null */
  gateIntensity: number | null;
  /** 점수에 넣는 셋팅 도구마다 안전장치가 확인됐다. 모르는 도구가 하나라도 있으면 거짓 */
  safeguardsConfirmed: boolean;
  safeguardsUnknown: boolean;
  allAxesMeasured: boolean;
}

export interface StageResult {
  stage: Stage;
  ceiling: number;
  facts: StageFacts;
  /** 단계 1~4마다 그 단계에 드는 조건(그 단계까지 가려면 앞 단계 조건도 모두 필요하다) */
  conditions: Record<1 | 2 | 3 | 4, StageCondition[]>;
}

const atLeast = (id: StageConditionId, current: number | null, need: number): StageCondition => ({ id, met: current !== null && current >= need, unknown: current === null, current, need });
const flag = (id: StageConditionId, met: boolean, unknown = false): StageCondition => ({ id, met, unknown: !met && unknown, current: null, need: null });

/** 쓴 날을 다 보지 못했으면 못 채운 조건은 모름이고, 센 값은 찾은 만큼(아래 경계)이다. 확인된 미사용과 가른다(짝 5차) */
const partialIf = (condition: StageCondition, incomplete: boolean): StageCondition => (incomplete && !condition.met ? { ...condition, unknown: true, partial: true } : condition);

// 각 항목의 시작점에서는 79점, 목표에서는 100점이다. 캐시와 오류 중 한쪽이
// 0점이면 다른 쪽만으로 관문 효율이 50점을 넘을 수 없으므로 A에 닿지 않는다.
const range = 100 - CEILINGS[2];
const setupRange = 100 - CEILINGS[1];
const gateValues = (facts: StageFacts) => [
  ["efficiency", facts.gateEfficiency, 50, GATE_EFFICIENCY],
  ["cli_days", facts.cliDays, STEADY_CLI_DAYS / 2, STEADY_CLI_DAYS],
  ["intensity", facts.gateIntensity, GATE_INTENSITY / 2, GATE_INTENSITY],
  ["cli_requests", facts.cliRequests, 50, 100],
  ["results", facts.gateResults, MIN_TOOL_RESULTS / 2, MIN_TOOL_RESULTS],
] as const;
const needFor = (target: number, start: number, full: number) => start + Math.ceil((full - start) * (target - CEILINGS[2]) / range);
const daysFor = (target: number) => 1 + Math.ceil((target - CEILINGS[1]) * (SETUP_DAYS_FOR_TOP - 1) / setupRange);

/** 해당 단계의 최소 조건까지 부족분만 채웠을 때의 천장. 현재 단계라면 그대로 산출된다. */
export function ceilingAt(stage: Stage, facts: StageFacts): number {
  if (stage < 2) return CEILINGS[stage];
  const target = CEILINGS[stage - 1]! + 1;
  const days = Math.max(facts.setupDays, daysFor(target));
  const bySetup = CEILINGS[1] + Math.floor(setupRange * (days - 1) / (SETUP_DAYS_FOR_TOP - 1));
  const byGates = gateValues(facts).map(([, value, start, full]) => {
    const projected = Math.max(value ?? 0, stage >= 3 ? needFor(target, start, full) : start);
    return CEILINGS[2] + Math.floor(range * (projected - start) / (full - start));
  });
  return Math.min(CEILINGS[stage], bySetup, ...byGates);
}

export function stageOf(facts: StageFacts): StageResult {
  const instructed = facts.instructions.any === "present";
  const instructionsUnknown = facts.instructions.any === "unknown";
  const useIncomplete = !facts.useComplete;
  // 64~100점은 설정 사용일, 79~100점은 관측량과 관문 점수에 따라 선형으로 올린다.
  // 각 단계 진입 조건도 똑같은 식을 거꾸로 풀어 구한다.
  const gateNeeds = (target: number) => gateValues(facts).map(([id, value, start, full]) => {
    const condition = atLeast(id, value, needFor(target, start, full));
    return id === "efficiency" && condition.unknown ? { ...condition, missing: facts.gateEfficiencyMissing } : condition;
  });
  const setupNeed = (target: number) => partialIf(atLeast("setup_days", facts.setupDays, daysFor(target)), useIncomplete);
  const conditions: StageResult["conditions"] = {
    // 지침을 읽지 못한 것이 까닭이면 그 문장을 쓴다. 지침이 확인되게 없고 쓴 날만 다 보지 못했으면 찾은 만큼만 센 것이다
    1: [instructionsUnknown ? flag("instructions_or_tool", instructed || facts.steadyKinds >= 1, true) : partialIf(flag("instructions_or_tool", instructed || facts.steadyKinds >= 1), useIncomplete)],
    2: [flag("instructions", instructed, instructionsUnknown), partialIf(atLeast("steady_tool", facts.steadyKinds, 1), useIncomplete)],
    3: [...gateNeeds(80), setupNeed(80)],
    4: [
      flag("global_instructions", facts.instructions.global === "present", facts.instructions.global === "unknown"),
      flag("project_instructions", facts.instructions.project === "present", facts.instructions.project === "unknown"),
      setupNeed(90),
      ...gateNeeds(90),
      flag("safeguards", facts.safeguardsConfirmed, facts.safeguardsUnknown),
      flag("all_axes", facts.allAxesMeasured),
    ],
  };
  let stage: Stage = 0;
  for (const next of [1, 2, 3, 4] as const) {
    if (!conditions[next].every((condition) => condition.met)) break;
    stage = next;
  }
  return { stage, ceiling: ceilingAt(stage, facts), facts, conditions };
}

/** 안전장치가 도구마다 확인됐는지. 정하지 못한 도구(null)가 있으면 모름이다 */
export function safeguardFacts(safeguards: readonly ToolSafeguard[]): { confirmed: boolean; unknown: boolean } {
  const unknown = safeguards.some((safeguard) => safeguard.permissionChecks === null && safeguard.guardHook !== true);
  const confirmed = safeguards.length > 0 && safeguards.every((safeguard) => safeguard.guardHook === true || safeguard.permissionChecks === true);
  return { confirmed, unknown };
}

/**
 * 관문 효율. CLI 도구들의 캐시 읽기와 입력(E1의 식), 셸 밖 도구 결과와 오류(E2의 식)를 도구를 합쳐 더한 뒤 E1·E2와 같은 기준으로 점수를 내고,
 * 둘을 같은 무게로 평균해 100을 곱한다. 도구를 나눠 써도 표본이 사라지지 않는다(짝 4차). 입력이 0이거나 셸 밖 결과가 없으면 null(근거 부족)이다
 */
export function gateEfficiency(tools: readonly { tool: ToolSetup["tool"]; totals: ToolTotals; coverage: ToolCoverage }[]): {
  value: number | null;
  cacheShare: number | null;
  errorShare: number | null;
  results: number;
  /** 내지 못한 쪽. 토큰 기록이 없으면 cache, 셸 밖 결과가 모자라면 results다 */
  missing: ("cache" | "results")[];
} {
  let cacheRead = 0;
  let all = 0;
  let results = 0;
  let errors = 0;
  for (const tool of tools) {
    if (tool.coverage.responsesAndTokens !== "unsupported") {
      const parts = cacheParts(tool.totals, tool.tool);
      cacheRead += parts.cacheRead;
      all += parts.all;
    }
    if (tool.coverage.toolErrors !== "unsupported") {
      results += tool.totals.nonShellResults;
      errors += tool.totals.nonShellErrors;
    }
  }
  const cacheShare = all > 0 ? cacheRead / all : null;
  const errorShare = results > 0 ? errors / results : null;
  const missing: ("cache" | "results")[] = [...(cacheShare === null ? (["cache"] as const) : []), ...(errorShare === null ? (["results"] as const) : [])];
  if (cacheShare === null || errorShare === null) return { value: null, cacheShare, errorShare, results, missing };
  const e1 = ruleSpec("E1");
  const e2 = ruleSpec("E2");
  const value = roundHalfUp(((ruleScore(cacheShare, e1.zeroAt, e1.fullAt) + ruleScore(errorShare, e2.zeroAt, e2.fullAt)) / 2) * 100);
  return { value, cacheShare, errorShare, results, missing };
}

/** CLI 사용일. 셋팅 도구의 주 세션에 응답이 있었던 날이다(하위 세션만 있던 날은 넣지 않는다. 짝 4차) */
export function cliDays(tools: readonly { totals: ToolTotals }[]): number {
  return new Set(tools.flatMap((tool) => tool.totals.mainSessions.flatMap((session) => session.activeDates))).size;
}

/** 관문 강도. CLI 도구만으로 잰 강도 규칙 넷을 강도 기준과 같은 식(무게 평균)으로 낸다 */
export function gateIntensity(rules: Record<"I1" | "I2" | "I3" | "I4", Measurement>): number | null {
  return axisScore(
    (["I1", "I2", "I3", "I4"] as const).map((id) => {
      const spec = ruleSpec(id);
      const m = rules[id];
      return { weight: spec.weight, score: m.status === "scored" ? ruleScore(m.value, spec.zeroAt, spec.fullAt) : null, role: spec.role };
    }),
  );
}
