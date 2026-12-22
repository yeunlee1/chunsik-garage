// 등급표 기준 사용자를 짓는 도구(규칙 2.0.0). 쓰는 양, 지침, 날마다의 셋팅 사용을 따로 정해 평가 입력 묶음을 만든다
import { hookFingerprint } from "../../src/adapters/common/hook-fingerprint.ts";
import { CODEX_SHELL_TOOLS } from "../../src/adapters/codex/parser.ts";
import { GEMINI_COVERAGE } from "../../src/adapters/gemini/observation.ts";
import type { EvaluationInput, ToolInput } from "../../src/core/evaluate.ts";
import type { SelfIdentity } from "../../src/core/installs/candidates.ts";
import { codexReadKey, codexSkillPlace } from "../../src/core/stage.ts";
import { emptyInstructionSet, type InstructionSet } from "../../src/scan/instructions.ts";
import type { GeminiSetupFacts, HookCommandOwner, McpFact, SkillFact } from "../../src/scan/types.ts";
import { claudeTool, codexTool, evaluationInput, webTool } from "./evaluation.ts";
import { codexProject, instructionFile, instructions, mcpServer, project, skill } from "./facts.ts";
import { summary, type DayInput, type SummaryInput } from "./summaries.ts";

export type LadderTool = "claude-code" | "codex" | "gemini";
export type HookOwner = "user" | "self" | "legacy" | "managed" | "unregistered";

export interface LadderUser {
  tool?: LadderTool;
  /** CLI를 쓴 날(2026-11-13부터 거꾸로, 날마다 주 세션 하나) */
  days: number;
  requestsPerDay?: number;
  callsPerRequest?: number;
  projects?: number;
  /** 전역 지침(공백을 뺀 글 300바이트) */
  global?: boolean;
  /** 모든 프로젝트에 프로젝트 지침(공백을 뺀 글 300바이트) */
  project?: boolean;
  /** 전역 지침 파일이 공백뿐이다(크기 300바이트, 내용 0) */
  blankGlobal?: boolean;
  /** Claude Code의 기본 모드를 권한 우회로 둔다(안전장치 없음) */
  bypass?: boolean;
  cache?: number;
  errorShare?: number;
  /** 날마다 셸 밖 도구 결과 수 */
  resultsPerDay?: number;
  /** 설정에 있는 MCP 서버를 부른 날 */
  mcpDays?: number;
  /** 설정에 없는 MCP 서버(호스트가 붙인 것)를 부른 날 */
  hostMcpDays?: number;
  /** 깐 스킬을 쓴 날(Codex는 SKILL.md를 연 날) */
  skillDays?: number;
  /** 스킬을 깔기만 한다(쓴 날은 skillDays) */
  skillInstalled?: boolean;
  /** 이 도구 자신의 스킬을 쓴 날 */
  selfSkillDays?: number;
  /** 훅이 돈 날과 그 훅의 주인 */
  hookDays?: number;
  hook?: HookOwner;
  /** 설정 사용일을 처음 며칠에 몰지 않고 이 날부터 센다 */
  setupFrom?: number;
  /** 웹 채팅(셋팅 없음)을 더한다 */
  web?: { days: number; requestsPerDay: number };
}

export const SELF: SelfIdentity = { skillNames: ["aq"], pluginNames: ["chunsik-garage"], skillRealPaths: [] };
const SELF_PLUGIN = "chunsik-garage@chunsik-garage";
const USER_HOOK = "node ~/.claude/hooks/guard.mjs";
const SELF_HOOK = '"${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.cmd" aq-session-start';
const LEGACY_HOOK = '"${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.cmd" session-start';
const MANAGED_HOOK = "node /etc/managed/hook.mjs";
const UNREGISTERED_HOOK = "node ~/old-hook.mjs";
const HOOK_COMMAND: Record<HookOwner, string> = { user: USER_HOOK, self: SELF_HOOK, legacy: LEGACY_HOOK, managed: MANAGED_HOOK, unregistered: UNREGISTERED_HOOK };
const fp = (command: string): string => hookFingerprint(command)!;

/** 2026-11-13에서 거꾸로 센 날짜 */
export const dateBefore = (daysAgo: number): string => new Date(Date.UTC(2026, 10, 13 - daysAgo)).toISOString().slice(0, 10);
const pad = (n: number): string => String(n).padStart(2, "0");

/** 공백을 뺀 글 300바이트짜리 지침 */
function guide(path: string, blank = false): InstructionSet {
  return instructions({ files: [instructionFile(path, { bytes: 300, contentBytes: blank ? 0 : 300, hasContent: !blank })] });
}

function hookOwners(): HookCommandOwner[] {
  return [
    { fingerprint: fp(USER_HOOK), inUserSettings: true, projectRoots: [], inManaged: false, plugins: [], projectPlugins: [], pluginOffRoots: [] },
    { fingerprint: fp(SELF_HOOK), inUserSettings: false, projectRoots: [], inManaged: false, plugins: [SELF_PLUGIN], projectPlugins: [], pluginOffRoots: [] },
    { fingerprint: fp(LEGACY_HOOK), inUserSettings: false, projectRoots: [], inManaged: false, plugins: ["superpowers@superpowers-marketplace", SELF_PLUGIN], projectPlugins: [], pluginOffRoots: [] },
    { fingerprint: fp(MANAGED_HOOK), inUserSettings: false, projectRoots: [], inManaged: true, plugins: [], projectPlugins: [], pluginOffRoots: [] },
  ].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1));
}

/** 그날의 칸. 쓰는 양과 셋팅 사용 */
function dayCell(user: LadderUser, tool: LadderTool, index: number): DayInput {
  const requests = user.requestsPerDay ?? 20;
  const calls = requests * (user.callsPerRequest ?? 6);
  const cache = user.cache ?? 0.95;
  const results = user.resultsPerDay ?? 10;
  const errors = Math.round(results * (user.errorShare ?? 0.01));
  const from = user.setupFrom ?? 0;
  const within = (days: number | undefined): boolean => days !== undefined && index >= from && index < from + days;
  const nonShell = tool === "claude-code" ? "Read" : tool === "codex" ? "apply_patch" : "read_file";
  const shell = tool === "claude-code" ? "Bash" : tool === "codex" ? CODEX_SHELL_TOOLS[0]! : "run_shell_command";
  const cell: DayInput = {
    responses: requests,
    humanRequests: requests,
    // Claude Code는 입력 칸에 캐시가 들지 않고, Codex와 제미나이는 입력 칸에 캐시가 든다
    tokens: tool === "claude-code" ? { input: Math.round(1000 * (1 - cache)), cacheRead: Math.round(1000 * cache), cacheWrite: 0, output: 100 } : { input: 1000, cacheRead: Math.round(1000 * cache), cacheWrite: 0, output: 100 },
    tools: { [nonShell]: { calls: Math.max(results, 1), results, errors }, [shell]: { calls: Math.max(calls - results, 0), results: 0, errors: 0 } },
    efforts: { medium: requests },
    skillSignals: {},
    mcpCalls: {},
    hookCommands: {},
  };
  if (within(user.mcpDays)) cell.mcpCalls = { ...cell.mcpCalls, ctx: 1 };
  if (within(user.hostMcpDays)) cell.mcpCalls = { ...cell.mcpCalls, ide: 1 };
  // Codex는 설치 자리의 SKILL.md를 읽고 출력에 머리말이 나온 명령(자리와 이름의 지문), Gemini CLI는 activate_skill 성공이다(짝 5~7차)
  if (within(user.skillDays)) {
    if (tool === "codex") cell.skillReads = { [codexReadKey(codexSkillPlace(`${CODEX_SKILLS}/helper`)!, "helper")]: 1 };
    else cell.skillSignals = { ...cell.skillSignals, helper: { tool: 1 } };
  }
  if (within(user.selfSkillDays)) {
    if (tool === "codex") cell.skillReads = { ...cell.skillReads, [codexReadKey(codexSkillPlace(SELF_SKILL_PATH)!, "aq")]: 1 };
    else cell.skillSignals = { ...cell.skillSignals, [tool === "claude-code" ? "chunsik-garage:aq" : "aq"]: { tool: 1 } };
  }
  if (within(user.hookDays)) cell.hookCommands = { [fp(HOOK_COMMAND[user.hook ?? "user"])]: 1 };
  // 이 도우미의 호출은 모두 성공한 기록이다.
  cell.mcpSuccesses = { ...cell.mcpCalls };
  cell.hookSuccesses = { ...cell.hookCommands };
  cell.skillSuccesses = Object.fromEntries(Object.keys(cell.skillSignals ?? {}).map((name) => [name, 1]));
  return cell;
}

function sessionsOf(user: LadderUser, tool: LadderTool, roots: readonly string[], offset = 0, step = 1): SummaryInput[] {
  return Array.from({ length: user.days }, (_, i) => ({
    tool,
    sessionId: `${tool}-${pad(i)}`,
    cwd: roots[i % roots.length]!,
    version: tool === "claude-code" ? "2.1.300" : tool === "codex" ? "0.166.0" : "0.68.0",
    days: { [dateBefore(offset + i * step)]: dayCell(user, tool, i) },
  }));
}

const CODEX_SKILLS = "/home/u/.codex/skills";
const SELF_SKILL_PATH = "/home/u/plugins/chunsik-garage/skills/aq";

function skillsOf(user: LadderUser, tool: LadderTool): SkillFact[] {
  const out: SkillFact[] = [];
  const home = tool === "codex" ? CODEX_SKILLS : "/home/u/.claude/skills";
  if (user.skillInstalled || user.skillDays !== undefined) out.push(skill("helper", { path: `${home}/helper`, realPath: `${home}/helper` }));
  if (user.selfSkillDays !== undefined) out.push(skill("aq", { scope: "plugin", pluginId: SELF_PLUGIN, recordNames: tool === "claude-code" ? ["chunsik-garage:aq"] : ["aq"], path: SELF_SKILL_PATH, realPath: SELF_SKILL_PATH }));
  return out;
}
const serversOf = (user: LadderUser): McpFact[] => (user.mcpDays !== undefined ? [mcpServer("ctx")] : []);

/** 기준 사용자 하나의 CLI 도구 입력. roots는 프로젝트 뿌리들이다 */
export function cliTool(user: LadderUser, roots: readonly string[], offset = 0, step = 1): ToolInput {
  const tool = user.tool ?? "claude-code";
  const sessions = sessionsOf(user, tool, roots, offset, step);
  const global = user.global || user.blankGlobal ? guide(tool === "codex" ? "/home/u/.codex/AGENTS.md" : tool === "gemini" ? "/home/u/.gemini/GEMINI.md" : "/home/u/.claude/CLAUDE.md", user.blankGlobal) : emptyInstructionSet();
  if (tool === "codex") {
    return codexTool({
      sessions,
      setup: { globalInstructions: global, skills: skillsOf(user, tool), mcpServers: serversOf(user), projects: roots.map((root) => codexProject(root, { instructions: user.project ? guide(`${root}/AGENTS.md`) : emptyInstructionSet() })) },
    });
  }
  if (tool === "gemini") {
    const setup: GeminiSetupFacts = {
      tool: "gemini",
      home: "/home/u/.gemini",
      settings: "ok",
      managedParts: [],
      folderTrust: false,
      trustedFolders: "missing",
      globalInstructions: global,
      globalMentions: {},
      safety: { approvalMode: "default", sandbox: false, shellAutoApproved: false },
      skills: [],
      mcpServers: serversOf(user),
      projects: roots.map((root) => ({ normRoot: root, scanned: true, trusted: true, settingsStatus: "missing" as const, instructions: user.project ? guide(`${root}/GEMINI.md`) : emptyInstructionSet(), safety: { approvalMode: "default", sandbox: false, shellAutoApproved: false } })),
      problems: [],
      secrets: [],
      unreadableDirs: [],
      unreadableSkillPlaces: { user: false, projects: [], plugins: [] },
    };
    return { tool: "gemini", summaries: sessions.map((session) => summary(session)), coverage: GEMINI_COVERAGE, shellTools: ["run_shell_command"], complete: { skills: false, mcp: true }, setup };
  }
  return claudeTool({
    sessions,
    setup: {
      globalInstructions: global,
      settings: { user: "ok", managedParts: [], defaultMode: { user: user.bypass ? "bypass" : null, managed: null } },
      hooks: { guards: [], userDisableAll: false, managedDisableAll: false, managedAllowManagedOnly: false, unreadablePlugins: [], unreadableSettings: [], commandOwners: hookOwners() },
      skills: skillsOf(user, tool),
      mcpServers: serversOf(user),
      projects: roots.map((root) => project(root, { instructions: user.project ? guide(`${root}/CLAUDE.md`) : emptyInstructionSet() })),
    },
  });
}

export const rootsOf = (count: number): string[] => Array.from({ length: count }, (_, i) => `/work/p${pad(i + 1)}`);

/** 기준 사용자 하나의 입력 묶음. 웹 채팅이 있으면 더한다 */
export function ladderInput(user: LadderUser, extra: ToolInput[] = []): EvaluationInput {
  const roots = rootsOf(user.projects ?? 2);
  const tools: ToolInput[] = [cliTool(user, roots), ...extra];
  if (user.web !== undefined) {
    const web = user.web;
    tools.push(webTool("web-chatgpt", Array.from({ length: web.days }, (_, i) => ({ sessionId: `w-${pad(i)}`, days: { [dateBefore(i)]: { responses: web.requestsPerDay, humanRequests: web.requestsPerDay, tokens: { input: 100, output: 50 } } } }))));
  }
  const projects = roots.map((root) => project(root));
  return evaluationInput(tools, { projects, normalizedCwds: Object.fromEntries(roots.map((root) => [root, root])), self: SELF });
}
