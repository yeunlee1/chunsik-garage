// 셋팅 규칙 넷을 잰다. 도구를 합치는 S1, S2, S3과 도구별 규칙 S5(순수 함수, 설계 11.3 「셋팅」, 11.4 「규칙마다의 이유」)
import { compareVersions, maxVersion, parseVersion, type Version } from "../../adapters/common/version.ts";
import type { SessionSummary, ToolId } from "../../adapters/types.ts";
import type { ShellGuard } from "../../scan/hooks.ts";
import type { InstructionFile, InstructionSet, InstructionWord } from "../../scan/instructions.ts";
import type { ClaudeHooksFacts, ClaudeSetupFacts, CodexSetupFacts, GeminiSetupFacts, McpFact, SetupProblem } from "../../scan/types.ts";
import { blank, countGate, scored, unmeasured, type Measurement } from "../measure.ts";
import { sameInstall } from "../installs/same.ts";
import { isOnIn, type ProjectLookup, type ProjectUsage } from "../projects.ts";
import { codexSettingsUnread, enablementUnread, geminiSettingsUnread, globalSettingsUnread, mcpPlacesUnread, projectSettingsUnread, serverUnread } from "../readability.ts";
import type { ToolUsage } from "../totals.ts";

interface ToolSetupCommon extends Omit<ToolUsage, "tool"> {
  /** 읽은 주 세션의 버전 가운데 가장 높은 것(highestMainVersion). 버전을 아는 주 세션이 없으면 null */
  highestVersion: string | null;
}

/** 점수에 넣는 도구 하나의 구간 합계, 관측 범위, 셋팅 사실. 셋팅 사실의 꼴은 도구마다 다르다(설계 「5단계 3부 계획 전 결정」 4번) */
export type ToolSetup = ToolSetupCommon & ({ tool: "claude-code"; setup: ClaudeSetupFacts } | { tool: "codex"; setup: CodexSetupFacts } | { tool: "gemini"; setup: GeminiSetupFacts });
export type ClaudeToolSetup = Extract<ToolSetup, { tool: "claude-code" }>;

/** 내용이 있는 전역 지침 파일들의 크기를 합쳐 이만큼이면 전역 지침이 있는 것이다(설계 11.3 S1) */
export const MIN_GLOBAL_INSTRUCTION_BYTES = 200;

/** 지침이 있는지. present는 확인된 있음, absent는 다 읽고 확인된 없음, unknown은 모자라는데 읽지 못한 파일이나 폴더가 있어 모르는 것이다(규칙 2.0.0) */
export type InstructionPresence = "present" | "absent" | "unknown";

/**
 * 이만큼 이어서 같은 낱말은 옮겨 적은 글로 본다. 사본의 낱말을 드문드문 바꿔도 바꾼 낱말만 새 글로 남고,
 * 따로 쓴 지침끼리 우연히 겹치는 말은 거의 걸리지 않는 길이다
 */
const COPIED_WORDS = 4;

/** 낱말을 모르는 파일은 통째로 한 낱말로 본다. 실제 경로가 같으면 같은 글이다 */
const wordsOf = (file: InstructionFile): readonly InstructionWord[] => file.words ?? [{ hash: file.realPath ?? file.path, bytes: file.contentBytes }];

/** 낱말 자리마다 거기서 이어지는 COPIED_WORDS개의 열쇠. 글이 그보다 짧으면 글 전체가 열쇠 하나다 */
function wordRuns(words: readonly InstructionWord[]): string[] {
  const places = Math.max(1, words.length - COPIED_WORDS + 1);
  return Array.from({ length: places }, (_, start) => words.slice(start, start + COPIED_WORDS).map((word) => word.hash).join(" "));
}

/** 셈의 바탕이 되는 다른 글(전역 지침). runs는 이어진 낱말의 열쇠, words는 낱말의 지문이다 */
interface KnownText {
  runs: ReadonlySet<string>;
  words: ReadonlySet<string>;
}
const NOTHING_KNOWN: KnownText = { runs: new Set(), words: new Set() };

/**
 * 묶음의 파일마다 세는 낱말(files의 차례). known에 있는 글과 앞 파일에 이미 나온 글을 옮겨 적은 곳은 빼고, 전역 지침과 같은 파일은 세지 않는다.
 * 같은 파일을 연결 폴더나 하드 링크로 두 자리에서 읽어도, 복사하거나 조금 고쳐 두어도 되풀이한 곳은 한 번이다(짝 5차, 규칙 3.0.0).
 * 실리는지 모르는 지침은 하나도 세지 않는다(짝 15차). 도구가 실제로 두 번 싣는 크기(지침의 무게, E 규칙)는 따로 보며 여기서 바꾸지 않는다
 */
function countedWords(set: InstructionSet, known: KnownText): InstructionWord[][] {
  const before = new Set<string>();
  return (set.loading === "unknown" ? [] : set.files).map((file) => {
    if (file.sameAsGlobal) return [];
    const words = wordsOf(file);
    const runs = wordRuns(words);
    const copied = new Set<number>();
    for (const [start, run] of runs.entries()) {
      if (known.runs.has(run) || before.has(run)) for (let at = start; at < start + COPIED_WORDS; at++) copied.add(at);
    }
    for (const run of runs) before.add(run);
    return words.filter((_, at) => !copied.has(at));
  });
}

const bytesOf = (words: readonly InstructionWord[]): number => words.reduce((sum, word) => sum + word.bytes, 0);

/** 지침 파일이나 규칙 폴더의 목록, 어느 지침을 싣는지 정하는 설정 가운데 읽지 못한 것이 있다 */
export const instructionsUnread = (set: InstructionSet): boolean => set.unreadable.length > 0 || set.unreadableDirs.length > 0 || set.loading !== "known";

/**
 * 묶음의 글의 바이트. bytes는 읽은 그대로의 셈이고, sure는 읽지 못한 지침이 무엇이든 성립하는 아래쪽 경계다(짝 16·17차).
 * 읽지 못한 것보다 앞선 파일(settled)의 분량은 그대로다. 그 뒤의 글은 읽지 못한 짧은 지침을 한 파일 안에서 되풀이해 옮겨 적은 것일 수 있지만, 옮겨 적은 낱말은
 * 적어도 한 번 그 지침에 있으므로 서로 다른 낱말을 한 번씩만 더한다. known이나 앞선 파일에도 있는 낱말은 읽지 못한 지침에서도 옮겨 적은 곳일 수 있어 더하지 않는다.
 * 설정이 더한 이름의 지침은 어디에 오는지 모른다. knownRead가 거짓이면 known을 다 읽지 못한 것이라 어느 파일의 글이든 그것을 옮겨 적은 것일 수 있다
 */
function countBytes(set: InstructionSet, known: KnownText = NOTHING_KNOWN, knownRead = true): { bytes: number; sure: number } {
  const counted = countedWords(set, known);
  const settled = knownRead && set.loading === "known" ? set.settled : 0;
  const seen = new Set(instructionsUnread(set) ? known.words : []);
  let sure = 0;
  for (const [index, words] of counted.entries()) {
    for (const word of words) {
      if (index >= settled && seen.has(word.hash)) continue;
      seen.add(word.hash);
      sure += word.bytes;
    }
  }
  return { bytes: bytesOf(counted.flat()), sure };
}

/** 전역 지침 가운데 글을 읽지 못한 것이 있을 수 있다. 읽은 것 가운데 어느 것이 실리는지만 모르는 묶음(some, unknown)은 글을 모두 읽은 것이다(짝 17차) */
export const globalTextUnread = (set: InstructionSet): boolean => set.unreadable.length > 0 || set.unreadableDirs.length > 0 || set.loading === "more";

/**
 * 전역 지침의 상태. 파일마다 공백을 뺀 내용의 바이트를 더해(여러 파일에 되풀이한 글은 한 번) 200 이상이면 있다. 공백만 있는 파일, 공백으로 채운 파일은 지침이 아니다(규칙 2.0.0, 짝 1~3·5차).
 * 그 파일들이 실리는지 모르면 모름이다. 글을 모두 읽었고 다 실려도 모자라면 없는 것이 확실하다(짝 17차)
 */
export function globalInstructionPresence(set: InstructionSet): InstructionPresence {
  const unread = instructionsUnread(set);
  const { bytes, sure } = countBytes(set);
  if ((unread ? sure : bytes) >= MIN_GLOBAL_INSTRUCTION_BYTES) return "present";
  if (set.loading === "unknown" && !globalTextUnread(set)) return globalInstructionPresence({ ...set, loading: "known" }) === "absent" ? "absent" : "unknown";
  return unread ? "unknown" : "absent";
}

/**
 * 도구가 싣는 전역 지침의 묶음들. 첫째는 프로젝트 밖의 것이다. 제미나이는 프로젝트 설정이 정한 이름으로 전역 지침도 읽어, 묶음이 다른 프로젝트의 것이 더 있다(짝 16차).
 * Claude Code의 프로젝트마다의 묶음은 늘 프로젝트 밖의 것 가운데 일부라 더할 글이 없다(짝 17차)
 */
export const globalSetsOf = (setup: ToolSetup["setup"]): InstructionSet[] => [setup.globalInstructions, ...(setup.tool === "gemini" ? setup.projects.flatMap((project) => project.globalInstructions ?? []) : [])];

/** 한 곳에서 실리는 전역 지침의 상태. outside는 프로젝트 밖의 것이다. 어느 것이 실리는지만 모르고 프로젝트 밖의 것이 모자라면, 무엇이 실리든 없다(짝 17차) */
export function globalPresenceIn(set: InstructionSet, outside: InstructionPresence): InstructionPresence {
  const state = globalInstructionPresence(set);
  return state === "unknown" && set.loading === "some" && outside === "absent" ? "absent" : state;
}

/**
 * 도구의 전역 지침의 상태. 제미나이는 프로젝트 설정이 정한 이름으로 전역 지침을 찾아, 그 프로젝트에서만 실리거나 그 프로젝트에서만 실리지 않는 것이 있다. Claude Code의 프로젝트 설정은 전역 지침을 뺄 수 있다(claudeMdExcludes).
 * 그 도구로 일한 곳 가운데 프로젝트 밖의 것이 그대로 실리는 곳이 있으면 프로젝트 밖의 상태다. 하나도 없으면 프로젝트 밖의 것은 쓰이지 않으므로(짝 17차), 일한 곳마다 실릴 때만 전역 지침이 있다(짝 16차)
 */
export function toolGlobalPresence({ tool, setup, totals }: ToolSetup, usage: ProjectUsage): InstructionPresence {
  const outside = globalInstructionPresence(setup.globalInstructions);
  if (setup.tool === "codex") return outside;
  const worked = new Set(usage.projects.filter((use) => tool in use.sessions).map((use) => use.project.normRoot));
  const read = setup.tool === "gemini" ? setup.projects.filter((project) => project.scanned) : setup.projects.filter((project) => project.exists && !project.excluded);
  const places = read.filter((project) => worked.has(project.normRoot)).map((project) => project.globalInstructions);
  if (setup.tool === "gemini" && totals.mainSessions.some((session) => session.cwdUnread)) places.push(setup.globalsAnywhere);
  const own = places.filter((set) => set !== null);
  if (own.length === 0 || own.length < places.length) return outside;
  const states = own.map((set) => globalPresenceIn(set, outside));
  // 다 알 수 없는 곳에서는 프로젝트 밖의 것이 그대로 실릴 수도 있다. 그것이 모자란 것이 확실할 때만 다른 한 곳에 없는 것으로 없다고 한다
  if (states.includes("absent") && (outside === "absent" || !states.includes("unknown"))) return "absent";
  return states.includes("unknown") ? "unknown" : "present";
}

/** 프로젝트 설정과 로컬 설정에 적은 권한 우회는 이 버전부터 듣지 않는다(설계 11.3 「㉡을 보는 곳」) */
export const PROJECT_BYPASS_IGNORED_FROM: Version = [2, 1, 257];

/**
 * 읽은 주 세션의 버전 가운데 숫자로 견주어 가장 높은 것. 세 숫자 꼴로 읽히지 않는 버전과 하위 세션은 뺀다.
 * 세션마다의 버전만으로 정해지므로 파일을 읽는 차례나 캐시와 상관없이 같다(설계 9.3, 11.3).
 */
export function highestMainVersion(summaries: readonly SessionSummary[]): string | null {
  return maxVersion(summaries.filter((summary) => summary.kind === "main").map((summary) => summary.version));
}

/** 도구 하나의 안전장치. 설정을 읽지 못해 정하지 못했으면 둘 다 null이다. 훅의 명령과 권한 규칙의 글은 싣지 않는다(설계 12.2) */
export interface ToolSafeguard {
  tool: ToolId;
  /** ㉠ 셸 명령을 덮는 도구 실행 전 확인 훅이 있고 꺼져 있지 않다. Codex는 훅을 안전장치로 치지 않아 늘 거짓이다(설계 11.3) */
  guardHook: boolean | null;
  /** ㉡ 기본 모드가 권한 우회가 아니다(도구의 권한 확인이 돈다). Codex는 승인 없음과 전면 해제를 함께 쓰는 맥락이 없다는 것이다 */
  permissionChecks: boolean | null;
}

/** 안전장치가 없다고 확인된 도구(도구 식별자 차례). 설정을 읽지 못해 모르는 도구는 넣지 않는다 */
export const unguardedTools = (safeguards: readonly ToolSafeguard[]): ToolId[] =>
  [...new Set(safeguards.filter((safeguard) => safeguard.guardHook === false && safeguard.permissionChecks === false).map((safeguard) => safeguard.tool))].sort();

/** 훅을 제한하는 설정에 막히지 않는지(설계 11.3의 제한 표). 제한이 둘 이상이면 하나라도 막는 훅은 돌지 않는다 */
function guardRuns(guard: ShellGuard, hooks: ClaudeHooksFacts): boolean {
  if (hooks.managedDisableAll) return false;
  const fromManaged = guard.source === "managed" || guard.source === "managed-plugin";
  return fromManaged || !(hooks.userDisableAll || hooks.managedAllowManagedOnly);
}

function seesProjectBypass(highestVersion: string | null): boolean {
  const version = parseVersion(highestVersion);
  return version === null || compareVersions(version, PROJECT_BYPASS_IGNORED_FROM) < 0;
}

/**
 * Codex의 안전장치. 맥락(전역, 신뢰한 프로젝트마다) 가운데 승인 없음과 전면 해제를 함께 쓰는 것이 하나도 없으면 안전장치가 있다.
 * 신뢰한 프로젝트의 맥락은 그 설정을 읽은 것만 승인과 샌드박스가 있다(설계 「5단계 2부 계획 전 결정」 4번, 「5단계 3부 계획 전 결정」 5번)
 */
function codexSafeguard(setup: CodexSetupFacts): ToolSafeguard {
  if (codexSettingsUnread(setup)) return { tool: "codex", guardHook: null, permissionChecks: null };
  const contexts = [setup.safety, ...setup.projects.flatMap((project) => (project.trust === "trusted" && project.safety !== null ? [project.safety] : []))];
  const unsafe = contexts.some((context) => context.approval === "never" && context.fullAccess);
  return { tool: "codex", guardHook: false, permissionChecks: !unsafe };
}

/**
 * 제미나이의 안전장치. 맥락(전역, 읽은 프로젝트마다) 가운데 셸 도구를 확인 없이 허용(tools.allowed)하면서 샌드박스가 없는 것이 하나도 없으면 안전장치가 있다.
 * 기본 승인 방식(default, auto_edit, plan)은 셸 명령마다 묻는다. 모두 자동 승인(YOLO)은 실행할 때만 켜져 설정으로는 보지 못한다(설계 「0.4.0에서 정한 것」)
 */
function geminiSafeguard(setup: GeminiSetupFacts): ToolSafeguard {
  if (geminiSettingsUnread(setup) || setup.safety.shellAutoApproved === null) return { tool: "gemini", guardHook: null, permissionChecks: null };
  // 신뢰하지 않는 폴더는 프로젝트 층을 쓰지 않아 전역 맥락과 같다
  const contexts = [setup.safety, ...setup.projects.flatMap((project) => (project.scanned && project.trusted && project.safety !== null ? [project.safety] : []))];
  // 셸을 묻지 않고 실행하게 둔 맥락 가운데 샌드박스가 꺼진 곳이 있으면 안전장치가 없다. 꺼진 곳은 없고 샌드박스 값을 모르는 곳(제미나이가 시작하지 못하는 값)이 있으면 모름이다
  const open = contexts.filter((context) => context.shellAutoApproved === true);
  if (open.some((context) => context.sandbox === false)) return { tool: "gemini", guardHook: false, permissionChecks: false };
  if (open.some((context) => context.sandbox === null)) return { tool: "gemini", guardHook: null, permissionChecks: null };
  return { tool: "gemini", guardHook: false, permissionChecks: true };
}

function safeguardOf(tool: ToolSetup): ToolSafeguard {
  if (tool.tool === "codex") return codexSafeguard(tool.setup);
  if (tool.tool === "gemini") return geminiSafeguard(tool.setup);
  const { setup } = tool;
  const old = seesProjectBypass(tool.highestVersion);
  if (globalSettingsUnread(setup) || (old && projectSettingsUnread(setup))) return { tool: tool.tool, guardHook: null, permissionChecks: null };
  const guardHook = setup.hooks.guards.some((guard) => guard.coversShell && guard.canBlock && guardRuns(guard, setup.hooks));
  // 사용자 설정과 관리 정책이 둘 다 정했으면 관리 정책의 값이다. 옛 버전에서는 프로젝트 쪽 한 곳에라도 권한 우회가 있으면 권한 우회로 본다. 우회를 못 쓰게 막아 두었으면 어디에 적었든 다른 모드로 시작한다(짝 18차)
  const mode = setup.settings.defaultMode.managed ?? setup.settings.defaultMode.user;
  const bypass = !setup.settings.bypassDisabled && (mode === "bypass" || (old && setup.projects.some((project) => project.bypassInProject || project.bypassInLocal)));
  return { tool: tool.tool, guardHook, permissionChecks: !bypass };
}

/** 도구마다 전역 지침을 다 읽었는가. 읽지 못한 것이 있으면 프로젝트의 글이 그것을 옮겨 적은 것인지 가릴 수 없다(짝 14차) */
export const globalsRead = (tools: readonly ToolSetup[]): boolean => !tools.some((tool) => globalSetsOf(tool.setup).some(globalTextUnread));

/**
 * 프로젝트의 지침 가운데 전역 지침(globals)을 옮겨 적은 곳을 뺀 바이트.
 * 전역 지침이나 그 프로젝트의 지침을 다 읽지 못했으면 bytes는 옮겨 적은 글이 섞였을 수 있는 위쪽 경계이고, 확실한 것은 sure까지다(짝 16차)
 */
export function bytesBeside(globals: readonly InstructionSet[]): (set: InstructionSet) => { bytes: number; sure: number } {
  const files = globals.flatMap((set) => set.files.map(wordsOf));
  const known = { runs: new Set(files.flatMap(wordRuns)), words: new Set(files.flat().map((word) => word.hash)) };
  const read = !globals.some(globalTextUnread);
  return (set) => countBytes(set, known, read);
}

/** 프로젝트에만 쓴 지침의 바이트. 어느 도구의 것이든, 그 프로젝트에서 실리지 않는 것이라도 전역 지침을 옮겨 적은 곳은 뺀다 */
export const projectBytesOf = (tools: readonly ToolSetup[]): ReturnType<typeof bytesBeside> => bytesBeside(tools.flatMap((tool) => globalSetsOf(tool.setup)));

/** 점검할 수 있는 도구의 응답 수로 가중한다. 설정만 따로 재는 경우 도구별 한 표다. */
function responseShare(tools: readonly ToolSetup[], states: readonly (boolean | null)[]): number {
  let total = 0;
  let covered = 0;
  for (const [i, tool] of tools.entries()) {
    if (states[i] === null) continue;
    const weight = Math.max(1, tool.totals.responses);
    total += weight;
    if (states[i]) covered += weight;
  }
  return covered / total;
}

function s1(tools: readonly ToolSetup[], usage: ProjectUsage): Measurement {
  // 모르는 도구(지침이 모자라는데 읽지 못한 것이 있음)는 분자와 분모에서 빼고 남은 도구로 잰다. 남은 도구가 없으면 못 잰다(S2와 같은 꼴)
  const presence = tools.map((tool) => toolGlobalPresence(tool, usage));
  const known = presence.filter((state) => state !== "unknown").length;
  const withInstructions = presence.filter((state) => state === "present").length;
  const evidence = { tools: known, withInstructions, unreadTools: tools.length - known };
  if (known === 0 && tools.length > 0) return unmeasured("unreadable", evidence);
  return countGate(true, known, 1, evidence) ?? scored(responseShare(tools, presence.map((state) => state === "unknown" ? null : state === "present")), evidence);
}

/** 전역 지침이 없다고 확인된 도구(도구의 차례). 지침을 읽지 못해 모르는 도구는 넣지 않는다 */
const withoutGlobalInstructions = (tools: readonly ToolSetup[], usage: ProjectUsage): ToolId[] => tools.filter((tool) => toolGlobalPresence(tool, usage) === "absent").map((tool) => tool.tool);

function s2(tools: readonly ToolSetup[], safeguards: readonly ToolSafeguard[]): Measurement {
  // 안전장치를 정하는 설정을 읽지 못한 도구만 분자와 분모에서 빼고 남은 도구로 잰다. 남은 도구가 없으면 못 잰다(설계 「5단계 계획 전 결정」 4번)
  const readable = safeguards.filter((safeguard) => safeguard.permissionChecks !== null);
  const unreadTools = safeguards.length - readable.length;
  if (readable.length === 0 && unreadTools > 0) return unmeasured("unreadable", { guarded: null, tools: 0, unreadTools });
  const guarded = readable.filter((safeguard) => safeguard.guardHook === true || safeguard.permissionChecks === true).length;
  const evidence = { guarded, tools: readable.length, unreadTools };
  return countGate(true, readable.length, 1, evidence) ?? scored(responseShare(tools, safeguards.map((s) => s.permissionChecks === null ? null : s.guardHook === true || s.permissionChecks)), evidence);
}

const PROBLEM_COUNTERS = { danglingLink: "danglingLinks", noFrontmatter: "noFrontmatter", unparsable: "unparsable" } as const satisfies Record<SetupProblem["kind"], string>;

/** S3가 센 문제 하나. 결과 화면이 그 위치를 보인다(설계 「3단계 계획 전 결정」의 4번) */
export interface CountedProblem {
  tool: ToolId;
  kind: SetupProblem["kind"];
  /** 도구의 설정 폴더나 프로젝트 폴더 이름부터의 위치(SetupProblem.place). 절대 경로가 아니다 */
  place: string;
}

/**
 * S3가 세는 문제. 사용자가 직접 고치는 셋팅만 세고(플러그인 안의 것, 관리 정책 파일, 도구가 쓰는 상태 파일은 세지 않는다), 같은 실제 파일은 처음 본 것 하나다.
 * 차례는 도구의 차례, 그 안에서는 스캐너의 차례(경로, 종류, 주인)이고 위치로 다시 정렬하지 않는다
 */
export function countedProblems(tools: readonly ToolSetup[]): CountedProblem[] {
  const counted: CountedProblem[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    for (const problem of tool.setup.problems) {
      if (problem.owner !== "user") continue;
      const at = problem.realPath ?? problem.path;
      if (seen.has(at)) continue;
      seen.add(at);
      counted.push({ tool: tool.tool, kind: problem.kind, place: problem.place });
    }
  }
  return counted;
}

function s3(problems: readonly CountedProblem[]): Measurement {
  const counts = { danglingLinks: 0, noFrontmatter: 0, unparsable: 0 };
  for (const problem of problems) counts[PROBLEM_COUNTERS[problem.kind]]++;
  return scored(problems.length, { danglingLinks: counts.danglingLinks, noFrontmatter: counts.noFrontmatter, problems: problems.length, unparsable: counts.unparsable });
}

/** 도구가 지금 서버를 등록하는 이름. 연결 실패의 기록에 이 이름이 남는다 */
const registeredName = (server: McpFact): string => server.registeredName ?? server.name;
/** 지난 기록에 남았을 수 있는 등록 이름. 플러그인 서버는 플러그인의 두 이름(마켓 항목, 매니페스트)마다 하나다 */
const pastNames = (server: McpFact): string[] => (server.registeredName === undefined ? [server.name] : server.recordNames.filter((name) => name.includes(":")));

/** 점수 구간의 주 세션에 남은 MCP 연결 실패(failedConnections) */
export interface FailedConnections {
  /** 지금 켜 둔 서버의 연결 실패가 있었던 주 세션의 수 */
  sessions: number;
  /** 연결 실패가 있었지만 모두 그 프로젝트에서 지금 꺼 두었거나 설정에 없는 서버의 것이라 세지 않은 주 세션의 수 */
  leftOut: number;
  /** 센 서버와 그 서버의 실패가 있었던 주 세션의 수(이름 차례) */
  servers: { name: string; sessions: number }[];
}

/**
 * 지난 연결 실패 가운데 지금 켜 둔 서버의 것만 센다. 실패하던 서버를 지우거나 끄면 더 고칠 것이 없는데, 지난 기록이 점수 구간을 지날 때까지 값을 깎고 그 서버를 고치라고 하게 되기 때문이다(짝 17차).
 * 어느 서버인지 남지 않은 실패와, 서버를 찾거나 켜는 곳을 읽지 못해 지웠는지 가릴 수 없는 실패는 센다. 플러그인의 이름이 바뀐 서버의 실패는 지금 등록하는 이름으로 모은다. 옛 이름으로는 찾을 수도 막을 수도 없다(짝 18차).
 * lookup은 세션의 작업 폴더를 프로젝트에 잇는다
 */
export function failedConnections(tool: ToolSetup, lookup: ProjectLookup): FailedConnections {
  const { setup } = tool;
  const servers = new Map<string, number>();
  let [sessions, leftOut] = [0, 0];
  for (const session of tool.totals.mainSessions) {
    if (!session.mcpConnectionFailure) continue;
    const project = lookup(session.cwd);
    const connected = setup.mcpServers.filter((server) => isOnIn(server.connectPlaces ?? server.enabledPlaces, project?.normRoot ?? null));
    /** 지금 켜 둔 서버의 이름. 지금 이름이 맞는 서버를 먼저 찾는다 */
    const currentName = (name: string): string | null => {
      const server = connected.find((one) => registeredName(one) === name) ?? connected.find((one) => pastNames(one).includes(name));
      return server === undefined ? null : registeredName(server);
    };
    const counted = new Set(session.mcpFailedServers.flatMap((name) => currentName(name) ?? (tool.tool === "claude-code" && serverUnread(tool.setup, name, project) ? name : [])));
    if (counted.size === 0 && session.mcpFailedServers.length > 0) {
      leftOut++;
      continue;
    }
    sessions++;
    for (const name of counted) servers.set(name, (servers.get(name) ?? 0) + 1);
  }
  return { sessions, leftOut, servers: [...servers].map(([name, count]) => ({ name, sessions: count })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
}

function s5(tool: ToolSetup, failures: FailedConnections): Measurement {
  const { totals } = tool;
  // 정체가 같은 서버 사실은 설치 하나로 센다(E6과 같다)
  const enabledServers = sameInstall(tool.setup.mcpServers.filter((server) => server.enabled), (server) => server.installKey).length;
  const evidence = { enabledServers, failedSessions: failures.sessions, leftOutSessions: failures.leftOut, mainSessions: totals.mainSessions.length };
  if (tool.coverage.mcpFailuresAndHooks === "unsupported") return unmeasured("unsupported", blank(evidence));
  // Codex는 켜짐과 서버를 정하는 설정이 같은 파일들이다(설계 「5단계 2부 계획 전 결정」 7번)
  const enablementUnknown = tool.tool === "codex" ? codexSettingsUnread(tool.setup) : tool.tool === "gemini" ? geminiSettingsUnread(tool.setup) : enablementUnread(tool.setup);
  const placesUnknown = tool.tool === "codex" ? codexSettingsUnread(tool.setup) : tool.tool === "gemini" ? geminiSettingsUnread(tool.setup) : mcpPlacesUnread(tool.setup);
  // 켜짐을 정하는 설정을 읽지 못한 점검에서는 막아 둔 서버가 켜져 있는 것으로 보인다. 보이는 켜진 서버를 믿을 수 없다
  if (enablementUnknown) return unmeasured("unreadable", { ...evidence, enabledServers: null });
  // 재는지는 지금의 셋팅으로 정한다. 켜져 있는 서버가 없으면 지난 연결 실패가 있어도 재지 않는다. 없다는 것은 다 읽었을 때만 말한다
  if (enabledServers === 0) return placesUnknown ? unmeasured("unreadable", { ...evidence, enabledServers: null }) : unmeasured("not_applicable", evidence);
  return countGate(true, totals.mainSessions.length, 1, evidence) ?? scored(failures.sessions / totals.mainSessions.length, evidence);
}

/** 도구를 합쳐서 재는 셋팅 규칙. tools는 점수에 넣는 도구이고 usage는 같은 도구들로 만든 것이다. missingGlobal은 S1에서 전역 지침이 없는 도구, safeguards는 S2의 근거이고 도구의 차례 그대로다. setupProblems는 S3가 센 문제다 */
export function mergedSetupRules(
  tools: readonly ToolSetup[],
  usage: ProjectUsage = { projects: [], unlinkedSessions: 0 },
): Record<"S1" | "S2" | "S3", Measurement> & { missingGlobal: ToolId[]; safeguards: ToolSafeguard[]; setupProblems: CountedProblem[] } {
  const safeguards = tools.map(safeguardOf);
  const setupProblems = countedProblems(tools);
  // 셋팅을 읽은 도구가 없으면(웹 채팅만 있으면) 문제가 없다고 말할 수 없다. 0개를 만점으로 세지 않는다(설계 「0.5.0에서 정한 것」)
  const S3 = tools.length === 0 ? unmeasured("no_data", { danglingLinks: 0, noFrontmatter: 0, problems: 0, unparsable: 0 }) : s3(setupProblems);
  return { S1: s1(tools, usage), S2: s2(tools, safeguards), S3, missingGlobal: withoutGlobalInstructions(tools, usage), safeguards, setupProblems };
}

/** 도구 하나에서 재는 셋팅 규칙. failures는 같은 도구의 failedConnections다 */
export function setupToolRules(tool: ToolSetup, failures: FailedConnections): Record<"S5", Measurement> {
  return { S5: s5(tool, failures) };
}
