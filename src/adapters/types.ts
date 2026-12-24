// 기록 어댑터가 내는 날짜별 세션 요약의 모양(설계 9.3)과, 캐시에서 꺼낸 값을 그 모양으로 되살리는 검사. 숫자와 스킬·MCP 이름만 담고 본문은 담지 않는다
import { nameRecord, sortedRecord } from "./common/canonical.ts";
import type { LocalDate } from "./common/dates.ts";

/** 웹 채팅 둘(ChatGPT, Claude.ai)은 내보내기 파일로 읽는다(설계 「0.5.0에서 정한 것」) */
export type ToolId = "claude-code" | "codex" | "gemini" | "web-chatgpt" | "web-claude";
export type SessionKind = "main" | "sub";

/** measured는 봄, proxy는 대신 봄(가까운 값), unsupported는 못 봄이다. 못 봄은 0이 아니다(설계 9.7) */
export type Coverage = "measured" | "proxy" | "unsupported";

/** 설계 9.7의 표의 줄. 어댑터가 도구와 형식마다 낸다 */
export type CoverageKey =
  | "responsesAndTokens"
  | "humanRequests"
  | "toolCalls"
  | "toolErrors"
  | "shellExitCodes"
  | "deniedAndLengthStops"
  | "interruptedTurns"
  | "autoCompaction"
  | "effort"
  | "loadedNames"
  | "skillUsage"
  | "mcpCalls"
  | "mcpFailuresAndHooks"
  | "instructionSize"
  | "subagents";

export type ToolCoverage = Record<CoverageKey, Coverage>;

export interface TokenCounts {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  thinking: number;
}

export interface ToolCounts {
  calls: number;
  /** 거절·끊김·모르는 표시가 붙지 않은 결과 */
  results: number;
  /** results 가운데 is_error가 참인 것. 셸 도구는 0이 아닌 종료 코드다 */
  errors: number;
  deniedByUser: number;
  deniedByPermission: number;
  deniedByHook: number;
  interrupted: number;
  unknownDenial: number;
}

export interface SkillSignalCounts {
  tool: number;
  attribution: number;
  slash: number;
  injected: number;
}

export interface HookCounts {
  runs: number;
  failures: number;
  /** 실패 표지가 없는 hook_blocking_error. S4의 실행과 실패 어디에도 넣지 않는다 */
  unclassifiedBlocks: number;
}

export interface DayCell {
  humanRequests: number;
  weakHumanRequests: number;
  nonHumanInputs: Record<string, number>;
  permissionModes: Record<string, number>;
  responses: number;
  tokens: TokenCounts;
  models: Record<string, number>;
  efforts: Record<string, number>;
  unknownEffort: number;
  tools: Record<string, ToolCounts>;
  unknownDenialKinds: Record<string, number>;
  autoCompactions: number;
  unknownCompactions: number;
  lengthStops: number;
  interruptedTurns: number;
  /** 하위 에이전트를 부른 수. F2는 Claude Code에서만 재므로, 거절됐거나 막힌 호출은 그 해석기만 뺀다(짝 15차) */
  subagentCalls: number;
  mcpConnectionFailure: boolean;
  /** 연결에 실패한 MCP 서버의 이름과 그날 실패가 적힌 횟수(0.3.0). 오류 글은 남기지 않는다 */
  mcpFailedServers: Record<string, number>;
  skillSignals: Record<string, SkillSignalCounts>;
  mcpCalls: Record<string, number>;
  /** 설정 사용 점수 전용 성공 건수. 정비가 보는 호출·실패 이력은 별도로 보존한다. */
  mcpSuccesses: Record<string, number>;
  /** Claude Code에서 썼다고 확인된 스킬의 건수. 성공한 Skill 도구 호출과, 그 스킬의 마지막 호출이 실패로 끝나지 않은 응답의 귀속이다 */
  skillSuccesses: Record<string, number>;
  hookSuccesses: Record<string, number>;
  mcpAttributions: Record<string, number>;
  hooks: Record<string, HookCounts>;
  /** 훅 실행을 명령의 지문(hookFingerprint)별로 센 것. 명령이 없는 실행은 NO_HOOK_COMMAND로 센다. 실패도 포함한다. */
  hookCommands: Record<string, number>;
  /** Codex 실행 명령 호출에 나온 skills/<이름>/SKILL.md의 이름의 지문(fnv1a64)과 그것을 연 호출의 수. Codex는 스킬을 쓸 때 그 파일을 연다. 셋팅 단계의 스킬 종류가 쓴다(규칙 2.0.0) */
  skillReads: Record<string, number>;
  loadedSkills: string[];
  loadedMcpServers: string[];
  /** 세션 안에서 실린 목록에서 빠졌다가 이날 다시 실린 이름(설계 9.3, 11.3 ㉱) */
  reloadedSkills: string[];
  reloadedMcpServers: string[];
}

export interface MissingCounts {
  /** 빈 줄을 뺀 줄의 수. 너무 긴 줄과 끝 조각을 넣는다(설계 20.1 「절반 넘게 풀리지 않으면」의 분모) */
  lines: number;
  brokenLines: number;
  tailFragments: number;
  tooLongLines: number;
  /**
   * 너무 긴 줄 가운데 스킬 사용과 MCP 호출의 표지가 든 줄의 수(0.3.0, 다른 PC 피드백 7번). 이 칸이 없는 옛 요약은
   * 긴 줄마다 표지가 있다고 본다(판정을 막는 쪽으로만 틀린다)
   */
  tooLongSkillLines?: number;
  tooLongMcpLines?: number;
  unconfirmedTypes: Record<string, number>;
}

/** Codex 요약에서 세션 ID를 기록 파일의 식별자로 대신 쓴 까닭. 첫 줄을 읽지 못함(깨짐, 너무 김), 첫 줄이 session_meta가 아님, session_meta에 id가 없음, 줄이 하나도 없음(「5단계 계획 전 결정」 7번) */
export type CodexIdFallback = "first-line-unreadable" | "first-line-not-meta" | "meta-without-id" | "no-lines";

export interface SessionSummary {
  tool: ToolId;
  sessionId: string;
  kind: SessionKind;
  parentSessionId: string | null;
  cwd: string | null;
  /** Gemini CLI만. 작업 폴더는 기록 파일 밖(.project_root)에 있는데 그것을 지금 읽지 못해 cwd가 null이다. 캐시에는 남기지 않는다 */
  cwdUnread?: true;
  /** 세션 기록에 적힌 버전 가운데 가장 높은 것. 읽을 수 있는 것이 없으면 null(버전 모름) */
  version: string | null;
  /** 종류와 상관없이 맨 바깥 timestamp가 읽히는 줄 가운데 가장 이른 현지 날짜. 달력의 볼 수 있는 범위에만 쓴다(설계 9.8) */
  firstDate: LocalDate | null;
  days: Record<LocalDate, DayCell>;
  /** 세션에서 처음 실린 지침의 글자 수. ASCII와 그 밖의 글자를 나눈다 */
  instructionChars: { ascii: number; other: number } | null;
  /** 세션의 처음 목록. 스킬은 첫 isInitial 목록, MCP 서버는 첫 응답 줄 바로 앞에 실려 있던 이름이다. 없으면 null(설계 9.3, 11.3 ㉱) */
  initialSkills: string[] | null;
  initialMcpServers: string[] | null;
  missing: MissingCounts;
  firstResponseIdHashes: string[];
  /** 전체를 읽었고 응답 식별자가 있는 Claude 기록의 사본 대조용 지문 */
  recordDigest?: string;
  /** 알림에 쓰는 수. 모르는 종류의 훅 첨부는 세지 않고 종류별 수만 낸다(설계 9.5 「훅」) */
  notes: { syntheticResponses: number; responsesWithoutId: number; undatedLines: number; unknownHookKinds: Record<string, number> };
  /** Codex만. 기록 파일의 식별자, 정체 모름인 thread_source의 값(열쇠가 없으면 "(없음)"), 세션 ID를 기록 파일의 식별자로 대신 쓴 까닭(대신 쓰지 않았으면 null)(설계 「5단계 계획 전 결정」 1·7번) */
  codex?: { recordId: string; unknownThreadSource: string | null; idFallback: CodexIdFallback | null; unknownItemTypes: Record<string, number>; inheritedSkipped: { items: number; totals: number; responses: number }; baselineMissing: boolean };
}

export function emptyToolCounts(): ToolCounts {
  return { calls: 0, results: 0, errors: 0, deniedByUser: 0, deniedByPermission: 0, deniedByHook: 0, interrupted: 0, unknownDenial: 0 };
}

export function emptySkillSignalCounts(): SkillSignalCounts {
  return { tool: 0, attribution: 0, slash: 0, injected: 0 };
}

export function emptyHookCounts(): HookCounts {
  return { runs: 0, failures: 0, unclassifiedBlocks: 0 };
}

export function emptyDay(): DayCell {
  return {
    humanRequests: 0,
    weakHumanRequests: 0,
    nonHumanInputs: nameRecord(),
    permissionModes: nameRecord(),
    responses: 0,
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 },
    models: nameRecord(),
    efforts: nameRecord(),
    unknownEffort: 0,
    tools: nameRecord(),
    unknownDenialKinds: nameRecord(),
    autoCompactions: 0,
    unknownCompactions: 0,
    lengthStops: 0,
    interruptedTurns: 0,
    subagentCalls: 0,
    mcpConnectionFailure: false,
    mcpFailedServers: nameRecord(),
    skillSignals: nameRecord(),
    mcpCalls: nameRecord(),
    mcpSuccesses: nameRecord(),
    skillSuccesses: nameRecord(),
    hookSuccesses: nameRecord(),
    mcpAttributions: nameRecord(),
    hooks: nameRecord(),
    hookCommands: nameRecord(),
    skillReads: nameRecord(),
    loadedSkills: [],
    loadedMcpServers: [],
    reloadedSkills: [],
    reloadedMcpServers: [],
  };
}

/** 칸 안의 모든 기록을 열쇠 차례로 세운다. 같은 내용이면 늘 같은 JSON이다. */
export function canonicalDay(day: DayCell): DayCell {
  return {
    ...day,
    nonHumanInputs: sortedRecord(day.nonHumanInputs),
    permissionModes: sortedRecord(day.permissionModes),
    models: sortedRecord(day.models),
    efforts: sortedRecord(day.efforts),
    tools: sortedRecord(day.tools),
    unknownDenialKinds: sortedRecord(day.unknownDenialKinds),
    mcpFailedServers: sortedRecord(day.mcpFailedServers),
    skillSignals: sortedRecord(day.skillSignals),
    mcpCalls: sortedRecord(day.mcpCalls),
    mcpSuccesses: sortedRecord(day.mcpSuccesses),
    skillSuccesses: sortedRecord(day.skillSuccesses),
    hookSuccesses: sortedRecord(day.hookSuccesses),
    mcpAttributions: sortedRecord(day.mcpAttributions),
    hooks: sortedRecord(day.hooks),
    hookCommands: sortedRecord(day.hookCommands),
    skillReads: sortedRecord(day.skillReads),
  };
}

// ── 캐시에서 꺼낸 값 되살리기(설계 9.4: 캐시가 있을 때와 없을 때 결과가 같다) ──

type Json = Record<string, unknown>;
type Shape = "number" | "boolean" | "names" | "numbers" | "tokens" | "tools" | "skills" | "hooks";

/** 날짜 칸의 열쇠마다 값의 모양. DayCell에 열쇠를 더하면 여기도 더해야 타입 검사를 통과한다. */
const DAY_SHAPE: Record<keyof DayCell, Shape> = {
  humanRequests: "number",
  weakHumanRequests: "number",
  nonHumanInputs: "numbers",
  permissionModes: "numbers",
  responses: "number",
  tokens: "tokens",
  models: "numbers",
  efforts: "numbers",
  unknownEffort: "number",
  tools: "tools",
  unknownDenialKinds: "numbers",
  autoCompactions: "number",
  unknownCompactions: "number",
  lengthStops: "number",
  interruptedTurns: "number",
  subagentCalls: "number",
  mcpConnectionFailure: "boolean",
  mcpFailedServers: "numbers",
  skillSignals: "skills",
  mcpCalls: "numbers",
  mcpSuccesses: "numbers",
  skillSuccesses: "numbers",
  hookSuccesses: "numbers",
  mcpAttributions: "numbers",
  hooks: "hooks",
  hookCommands: "numbers",
  skillReads: "numbers",
  loadedSkills: "names",
  loadedMcpServers: "names",
  reloadedSkills: "names",
  reloadedMcpServers: "names",
};
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

/** 날짜 칸 from의 수를 into에 더한다. 수는 더하고, 참거짓은 하나라도 참이면 참이며, 이름 목록은 합쳐 사전순으로 세운다. 안쪽 묶음은 새로 만들어 from과 나누지 않는다(같은 세션의 기록 파일을 합칠 때 쓴다) */
export function addDayInto(into: DayCell, from: DayCell): void {
  const target = into as unknown as Record<string, unknown>;
  const source = from as unknown as Record<string, unknown>;
  const addNumbers = (a: Record<string, number>, b: Record<string, number>): void => {
    for (const [key, value] of Object.entries(b)) a[key] = (Object.hasOwn(a, key) ? a[key]! : 0) + value;
  };
  for (const key of Object.keys(DAY_SHAPE) as (keyof DayCell)[]) {
    const a = target[key];
    const b = source[key];
    switch (DAY_SHAPE[key]) {
      case "number":
        target[key] = (a as number) + (b as number);
        break;
      case "boolean":
        target[key] = (a as boolean) || (b as boolean);
        break;
      case "names":
        target[key] = [...new Set([...(a as string[]), ...(b as string[])])].sort();
        break;
      case "numbers":
      case "tokens":
        addNumbers(a as Record<string, number>, b as Record<string, number>);
        break;
      case "tools":
      case "skills":
      case "hooks": {
        const outer = a as Record<string, Record<string, number>>;
        for (const [name, counts] of Object.entries(b as Record<string, Record<string, number>>)) {
          if (Object.hasOwn(outer, name)) addNumbers(outer[name]!, counts);
          else outer[name] = { ...counts };
        }
        break;
      }
    }
  }
}

const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
/** 요약의 숫자 칸은 모두 개수다. 음수, 소수, 안전한 정수 밖의 수는 손으로 고쳤거나 깨진 캐시라 되살리지 않는다 */
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isNullableString = (v: unknown): v is string | null => v === null || typeof v === "string";

/** 정해진 열쇠만 가진 숫자 묶음을 그 차례로 만든다. 하나라도 숫자가 아니면 null이다. */
function fixed(v: unknown, fields: readonly string[]): Record<string, number> | null {
  if (!isObject(v)) return null;
  const out: Record<string, number> = {};
  for (const field of fields) {
    const x = v[field];
    if (!isNumber(x)) return null;
    out[field] = x;
  }
  return out;
}

/** 이름을 열쇠로 쓰는 기록을 원형 없는 객체로, 열쇠 차례로 만든다. 값 하나라도 모양이 다르면 null이다. */
function named<T>(v: unknown, each: (x: unknown) => T | null): Record<string, T> | null {
  if (!isObject(v)) return null;
  const out = nameRecord<T>();
  for (const key of Object.keys(v).sort()) {
    const x = each(v[key]);
    if (x === null) return null;
    out[key] = x;
  }
  return out;
}

function names(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? [...v] : null;
}

function reviveValue(v: unknown, shape: Shape): unknown {
  switch (shape) {
    case "number":
      return isNumber(v) ? v : null;
    case "boolean":
      return typeof v === "boolean" ? v : null;
    case "names":
      return names(v);
    case "numbers":
      return named(v, (x) => (isNumber(x) ? x : null));
    case "tokens":
      return fixed(v, Object.keys(emptyDay().tokens));
    case "tools":
      return named(v, (x) => fixed(x, Object.keys(emptyToolCounts())));
    case "skills":
      return named(v, (x) => fixed(x, Object.keys(emptySkillSignalCounts())));
    case "hooks":
      return named(v, (x) => fixed(x, Object.keys(emptyHookCounts())));
  }
}

function reviveDay(v: unknown): DayCell | null {
  if (!isObject(v)) return null;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(emptyDay()) as (keyof DayCell)[]) {
    const value = reviveValue(v[key], DAY_SHAPE[key]);
    if (value === null) return null;
    out[key] = value;
  }
  return out as unknown as DayCell;
}

const TOOL_IDS: ReadonlySet<string> = new Set<ToolId>(["claude-code", "codex", "gemini", "web-chatgpt", "web-claude"]);
const ID_FALLBACKS: ReadonlySet<string> = new Set(["first-line-unreadable", "first-line-not-meta", "meta-without-id", "no-lines"]);

/** Codex 요약의 codex 칸을 같은 모양으로 되살린다. 모양이 다르면 null이다 */
function reviveCodex(v: unknown): NonNullable<SessionSummary["codex"]> | null {
  if (!isObject(v) || typeof v.recordId !== "string" || !isNullableString(v.unknownThreadSource) || typeof v.baselineMissing !== "boolean") return null;
  if (v.idFallback !== null && !ID_FALLBACKS.has(v.idFallback as string)) return null;
  const unknownItemTypes = named(v.unknownItemTypes, (x) => (isNumber(x) ? x : null));
  const skipped = fixed(v.inheritedSkipped, ["items", "totals", "responses"]);
  if (unknownItemTypes === null || skipped === null) return null;
  return {
    recordId: v.recordId,
    unknownThreadSource: v.unknownThreadSource,
    idFallback: v.idFallback as CodexIdFallback | null,
    unknownItemTypes,
    inheritedSkipped: { items: skipped.items!, totals: skipped.totals!, responses: skipped.responses! },
    baselineMissing: v.baselineMissing,
  };
}

/** 캐시에서 꺼낸 값이 세션 요약의 모양이면 같은 모양(열쇠 차례와 원형 없는 기록까지)으로 되살린다. Codex 요약은 codex 칸이 있어야 하고 다른 도구의 요약에는 없어야 한다. 모양이 다르면 null이다. */
export function reviveSummary(value: unknown): SessionSummary | null {
  if (!isObject(value)) return null;
  const v = value;
  if (!TOOL_IDS.has(v.tool as string) || typeof v.sessionId !== "string" || (v.kind !== "main" && v.kind !== "sub")) return null;
  if (!isNullableString(v.parentSessionId) || !isNullableString(v.cwd) || !isNullableString(v.version)) return null;
  if (!isNullableString(v.firstDate) || (v.firstDate !== null && !DATE_KEY.test(v.firstDate))) return null;
  if (!isObject(v.days)) return null;
  const days: Record<LocalDate, DayCell> = {};
  for (const date of Object.keys(v.days).sort()) {
    const day = DATE_KEY.test(date) ? reviveDay(v.days[date]) : null;
    if (day === null) return null;
    days[date] = day;
  }
  const instructionChars = v.instructionChars === null ? null : fixed(v.instructionChars, ["ascii", "other"]);
  if (v.instructionChars !== null && instructionChars === null) return null;
  const missing = fixed(v.missing, ["lines", "brokenLines", "tailFragments", "tooLongLines"]);
  const unconfirmedTypes = isObject(v.missing) ? named(v.missing.unconfirmedTypes, (x) => (isNumber(x) ? x : null)) : null;
  const notes = fixed(v.notes, ["syntheticResponses", "responsesWithoutId", "undatedLines"]);
  const unknownHookKinds = isObject(v.notes) ? named(v.notes.unknownHookKinds, (x) => (isNumber(x) ? x : null)) : null;
  const hashes = names(v.firstResponseIdHashes);
  const initialSkills = v.initialSkills === null ? null : names(v.initialSkills);
  const initialMcpServers = v.initialMcpServers === null ? null : names(v.initialMcpServers);
  if (missing === null || unconfirmedTypes === null || notes === null || unknownHookKinds === null || hashes === null) return null;
  if ((v.initialSkills !== null && initialSkills === null) || (v.initialMcpServers !== null && initialMcpServers === null)) return null;
  const codex = v.tool === "codex" ? reviveCodex(v.codex) : undefined;
  if (codex === null || (v.tool !== "codex" && v.codex !== undefined)) return null;
  return {
    tool: v.tool as ToolId,
    sessionId: v.sessionId,
    kind: v.kind,
    parentSessionId: v.parentSessionId,
    cwd: v.cwd,
    version: v.version,
    firstDate: v.firstDate,
    days,
    instructionChars: instructionChars === null ? null : { ascii: instructionChars.ascii!, other: instructionChars.other! },
    initialSkills,
    initialMcpServers,
    missing: {
      lines: missing.lines!,
      brokenLines: missing.brokenLines!,
      tailFragments: missing.tailFragments!,
      tooLongLines: missing.tooLongLines!,
      ...(isObject(v.missing) && isNumber(v.missing.tooLongSkillLines) ? { tooLongSkillLines: v.missing.tooLongSkillLines } : {}),
      ...(isObject(v.missing) && isNumber(v.missing.tooLongMcpLines) ? { tooLongMcpLines: v.missing.tooLongMcpLines } : {}),
      unconfirmedTypes,
    },
    firstResponseIdHashes: hashes,
    notes: {
      syntheticResponses: notes.syntheticResponses!,
      responsesWithoutId: notes.responsesWithoutId!,
      undatedLines: notes.undatedLines!,
      unknownHookKinds,
    },
    ...(v.tool === "claude-code" && typeof v.recordDigest === "string" && /^[a-f0-9]{64}$/.test(v.recordDigest) ? { recordDigest: v.recordDigest } : {}),
    ...(codex === undefined ? {} : { codex }),
  };
}
