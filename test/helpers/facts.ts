// 시험에서 셋팅 사실을 손으로 짓는 도구. 적지 않은 것은 "다 읽었고 아무것도 없다"의 값이다
import { emptyInstructionSet, instructionWords, type InstructionFile, type InstructionSet } from "../../src/scan/instructions.ts";
import type { CodexSafetyFact } from "../../src/scan/codex-settings.ts";
import type { ClaudeSetupFacts, CodexPluginFact, CodexProjectFact, CodexSetupFacts, EnabledPlaces, GeminiProjectFact, GeminiSetupFacts, HookCommandOwner, McpBlocks, McpFact, PluginFact, ProjectFact, SkillFact } from "../../src/scan/types.ts";
import { hookFingerprint } from "../../src/adapters/common/hook-fingerprint.ts";
import { skillNameForm, type HeaderMarks } from "../../src/scan/skills.ts";

export const HOME = "/home/u/.claude";

/** 이름이 있는 머리말의 표지 둘. 설명 글의 지문 자리에는 0을 둔다 */
export const marksOf = (name: string): HeaderMarks => ({ name, whole: `${name}|0` });

/** 내용이 있는 지침 파일 하나 */
export function instructionFile(path: string, input: Partial<InstructionFile> = {}): InstructionFile {
  const bytes = input.bytes ?? 500;
  return { path, realPath: path, bytes, contentBytes: input.contentBytes ?? (input.hasContent === false ? 0 : bytes), words: null, hasContent: true, sameAsGlobal: false, ...input };
}

/** 이 글이 든 지침 파일 하나. 실제로 읽었을 때와 같은 낱말을 싣는다 */
export function instructionText(path: string, text: string): InstructionFile {
  const words = instructionWords(text);
  return instructionFile(path, { bytes: Buffer.byteLength(text), contentBytes: words.reduce((sum, word) => sum + word.bytes, 0), words, hasContent: words.length > 0 });
}

/** 공백을 빼고 133바이트인 지침 한 줄. 한 번으로는 기준(200바이트)에 못 미치고 되풀이하면 넘는다 */
export const SHORT_GUIDE = "수정한 뒤에는 관련 단위 테스트와 통합 테스트를 모두 실행하고 변경한 파일과 검증 결과를 함께 보고하세요.";

/** 공백을 빼고 204바이트인 지침. 되풀이한 낱말이 있어 서로 다른 낱말만 세면 174바이트다 */
export const NEAR_GUIDE = "주문 변경 전에는 테스트 코드를 먼저 작성합니다. 환불 전에는 결제 내역을 먼저 확인합니다. 작업 후에는 변경 파일과 테스트 결과를 간단히 보고하고 문서도 고칩니다.";

/** 지침 묶음. bytes를 적지 않으면 파일 크기의 합이다. 읽지 못한 것이 있는데 settled를 적지 않으면 그것이 모든 파일의 앞에 온다 */
export function instructions(input: Partial<InstructionSet> = {}): InstructionSet {
  const files = input.files ?? [];
  return { ...emptyInstructionSet(), bytes: files.reduce((sum, file) => sum + file.bytes, 0), ...input };
}

/** 깃 저장소 뿌리인 프로젝트 하나. 설정 파일도 지침도 없다 */
export function project(root: string, input: Partial<ProjectFact> = {}): ProjectFact {
  return {
    root,
    name: root.split(/[\/]/).filter(Boolean).pop() ?? root,
    normRoot: root,
    kind: "git",
    exists: true,
    excluded: false,
    cwds: [root],
    rootUnread: null,
    settingsStatus: "missing",
    localSettingsStatus: "missing",
    mcpJsonStatus: "missing",
    hasSettings: false,
    hasLocalSettings: false,
    instructions: emptyInstructionSet(),
    globalInstructions: null,
    bypassInProject: false,
    bypassInLocal: false,
    permissionConflicts: 0,
    ...input,
  };
}

/** 적지 않은 켜진 곳. 프로젝트에 매인 것은 그 프로젝트에서만, 나머지는 어디서나 enabled와 같다 */
const placesFor = ({ enabled = true, projectRoot = null }: Partial<SkillFact | McpFact>): EnabledPlaces => (projectRoot === null ? { outside: enabled, except: [] } : { outside: false, except: enabled ? [projectRoot] : [] });

/** 어느 프로젝트에서나 켜져 있다 */
export const EVERYWHERE: EnabledPlaces = { outside: true, except: [] };

/** 이 프로젝트들에서만 켜져 있다 */
export const onlyAt = (...roots: string[]): EnabledPlaces => ({ outside: false, except: roots });

/** 훅 명령 하나의 주인. 적지 않으면 어디에도 없다 */
export const hookOwner = (command: string, input: Partial<HookCommandOwner> = {}): HookCommandOwner => ({ fingerprint: hookFingerprint(command)!, settings: onlyAt(), inManaged: false, plugins: [], ...input });

/** 사용자 범위의 켜져 있는 스킬 하나. 만든 지 오래됐고 집계에는 없다 */
export function skill(name: string, input: Partial<SkillFact> = {}): SkillFact {
  const path = input.path ?? `${HOME}/skills/${name}`;
  const fact: Omit<SkillFact, "installKey"> = {
    scope: "user",
    name,
    recordNames: [name],
    path,
    realPath: path,
    isLink: false,
    contentHash: `hash-${name}`,
    createdMs: 0,
    targetCreatedMs: null,
    projectRoot: null,
    pluginId: null,
    enabled: true,
    enabledPlaces: placesFor(input),
    listed: true,
    readable: true,
    nameUnreadable: false,
    // 머리말에 이름을 적은 스킬이다. 읽지 못했거나 이름을 모르면 표지가 없다
    headerMarks: input.readable === false || input.nameUnreadable === true ? null : marksOf(skillNameForm(name.slice(name.lastIndexOf(":") + 1))),
    managedFixed: false,
    hookProvided: false,
    usageLastUsedMs: null,
    usageUndated: false,
    ...input,
  };
  // 정체는 (범위, 프로젝트, 이름, 실제 경로)다. 스캐너의 열쇠와 글자는 다르지만 같은 것끼리 같고 다른 것끼리 다르다
  return { ...fact, installKey: input.installKey ?? JSON.stringify(["skill", fact.scope, fact.projectRoot ?? "", fact.name, fact.realPath ?? fact.path]) };
}

/** 사용자 범위의 켜져 있는 MCP 서버 하나. 정의의 지문이 없으면 정체도 없다 */
export function mcpServer(name: string, input: Partial<McpFact> = {}): McpFact {
  const fact: Omit<McpFact, "installKey"> = { scope: "user", name, recordNames: [name], projectRoot: null, pluginId: null, definitionHash: `def-${name}`, enabled: true, enabledPlaces: placesFor(input), managedFixed: false, ...input };
  const key = fact.definitionHash === null ? null : JSON.stringify(["mcp", fact.scope, fact.projectRoot ?? "", fact.pluginId ?? "", fact.name, fact.definitionHash]);
  return { ...fact, installKey: input.installKey === undefined ? key : input.installKey };
}

/** 사용자 범위로 설치해 켜 둔 플러그인 하나. 구성을 알고 스킬만 든다 */
export function plugin(id: string, input: Partial<PluginFact> = {}): PluginFact {
  const entryName = id.split("@")[0]!;
  const installPath = `${HOME}/plugins/cache/${id}`;
  return {
    id,
    entryName,
    name: entryName,
    scopes: ["user"],
    projectRoots: [],
    installPath,
    installRealPath: installPath,
    exists: true,
    manifest: "ok",
    marketplaceEntry: "ok",
    compositionKnown: true,
    enabled: true,
    managedFixed: false,
    managedForced: false,
    components: ["skills"],
    unknownEntries: [],
    dependencies: [],
    hasHooks: false,
    hooksUnreadable: false,
    mcpUnreadable: false,
    skills: [],
    usageLastUsedMs: null,
    usageUndated: false,
    ...input,
  };
}

/** 이름으로 막은 서버가 없는 맥락. projectRoot를 주지 않으면 프로젝트 밖이다 */
export const mcpBlocks = (input: Partial<McpBlocks> = {}): McpBlocks => ({ projectRoot: null, denied: [], rejected: [], connectorsOff: false, allowedNames: null, ...input });

/** Claude Code의 셋팅 사실. 모든 파일을 읽었고 설치, 프로젝트, 지침, 훅이 하나도 없다 */
export function facts(input: Partial<ClaudeSetupFacts> = {}): ClaudeSetupFacts {
  return {
    tool: "claude-code",
    home: HOME,
    claudeJson: "ok",
    globalInstructions: emptyInstructionSet(),
    globalMentions: {},
    settings: { user: "ok", managedParts: [], defaultMode: { user: null, managed: null }, bypassDisabled: false },
    hooks: { guards: [], userDisableAll: false, managedDisableAll: false, managedAllowManagedOnly: false, unreadableSettings: [], commandOwners: [] },
    pluginsFile: "ok",
    plugins: [],
    pluginsWithoutInstall: [],
    onElsewhere: { skills: [], plugins: [] },
    skills: [],
    mcpServers: [],
    mcpBlocks: [mcpBlocks()],
    projects: [],
    problems: [],
    secrets: [],
    unreadableDirs: [],
    unreadableSkillPlaces: { user: false, projects: [], plugins: [] },
    ...input,
  };
}

export const CODEX_HOME = "/home/u/.codex";

/** 승인과 샌드박스를 적지 않은 맥락(Codex의 기본, 묻는 승인과 샌드박스) */
export function codexSafety(input: Partial<CodexSafetyFact> = {}): CodexSafetyFact {
  return { approval: null, sandbox: null, permissions: null, fullAccess: false, ...input };
}

/** 신뢰한 Codex 프로젝트. 설정 파일이 없고 지침이 없으며 그 맥락의 승인과 샌드박스는 기본이다 */
export function codexProject(normRoot: string, input: Partial<CodexProjectFact> = {}): CodexProjectFact {
  return { normRoot, scanned: true, trust: "trusted", configStatus: "missing", instructions: emptyInstructionSet(), safety: codexSafety(), ...input };
}

/** 설정에서 켜 두었고 Codex가 싣는 플러그인. 구성을 알고 MCP 정의를 읽었다 */
export function codexPlugin(id: string, input: Partial<CodexPluginFact> = {}): CodexPluginFact {
  return { id, configured: true, enabled: true, idValid: true, install: "ok", manifest: "ok", namespace: id.split("@")[0] ?? id, compositionKnown: true, mcpUnreadable: false, skills: [], ...input };
}

/** Codex의 셋팅 사실. 모든 파일을 읽었고 설치, 프로젝트, 지침이 하나도 없으며 전역 맥락은 기본이다 */
export function codexFacts(input: Partial<CodexSetupFacts> = {}): CodexSetupFacts {
  return {
    tool: "codex",
    home: CODEX_HOME,
    config: "ok",
    globalInstructions: emptyInstructionSet(),
    globalMentions: {},
    safety: codexSafety(),
    skills: [],
    mcpServers: [],
    plugins: [],
    projects: [],
    problems: [],
    secrets: [],
    unreadableDirs: [],
    unreadableSkillPlaces: { user: false, projects: [], plugins: [] },
    ...input,
  };
}

/** 신뢰한 제미나이 CLI 프로젝트. 설정 파일이 없고 지침이 없으며, 전역 지침과 꺼 둔 스킬은 프로젝트 밖과 같다 */
export function geminiProject(normRoot: string, input: Partial<GeminiProjectFact> = {}): GeminiProjectFact {
  return { normRoot, scanned: true, trusted: true, settingsStatus: "missing", instructions: emptyInstructionSet(), globalInstructions: null, skillsOff: null, safety: { approvalMode: "default", sandbox: false, shellAutoApproved: false }, ...input };
}

/** 제미나이 CLI의 셋팅 사실. 작업 폴더 신뢰를 껐고 모든 파일을 읽었으며 설치, 프로젝트, 지침이 하나도 없다 */
export function geminiFacts(input: Partial<GeminiSetupFacts> = {}): GeminiSetupFacts {
  return {
    tool: "gemini",
    home: "/home/u/.gemini",
    settings: "ok",
    managedParts: [],
    folderTrust: false,
    trustedFolders: "missing",
    mcpEnablement: "missing",
    skillsOff: { all: false, names: [] },
    globalInstructions: emptyInstructionSet(),
    globalsAnywhere: null,
    globalMentions: {},
    safety: { approvalMode: "default", sandbox: false, shellAutoApproved: false },
    skills: [],
    mcpServers: [],
    projects: [],
    problems: [],
    secrets: [],
    unreadableDirs: [],
    unreadableSkillPlaces: { user: false, projects: [], plugins: [] },
    ...input,
  };
}
