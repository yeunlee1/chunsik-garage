// Claude Code 세션 파일의 줄을 받아 날짜별 세션 요약으로 바꾼다. 파일을 열지 않는 순수 해석부다(설계 9.3, 9.5, 9.8)
import { hookFingerprint, NO_HOOK_COMMAND } from "../common/hook-fingerprint.ts";
import { nameRecord, sortedRecord } from "../common/canonical.ts";
import { localDateOfIso, type LocalDate } from "../common/dates.ts";
import { fnv1a64 } from "../common/hash.ts";
import { outerTypeOf } from "../common/outer-type.ts";
import { maxVersion } from "../common/version.ts";
import {
  canonicalDay,
  emptyDay,
  emptyHookCounts,
  emptySkillSignalCounts,
  emptyToolCounts,
  type DayCell,
  type HookCounts,
  type SessionKind,
  type SessionSummary,
  type SkillSignalCounts,
  type ToolCounts,
} from "../types.ts";
import { classifyQueued, classifyUser, denialOf, isInterruptMarker, slashCommandOf, type DenialKind } from "./classify.ts";
import { ResponseTable } from "./responses.ts";

/** 해석 버전. 캐시 열쇠에 들어가, 읽기나 해석이 바뀌어 예전 버전이 넣은 캐시가 틀릴 수 있으면 올린다(설계 9.4).
 *  2: 1~4단계의 줄 읽기는 읽는 동안 줄었다 되돌아온 파일을 온전하다고 보아, 앞부분만 읽은 요약을 온전한 파일의 열쇠로 넣을 수 있었다(5단계 1부 계획 리뷰 17차) */
export const CLAUDE_PARSER_VERSION = 8;

/** 숫자를 세는 종류. 그 밖의 종류는 풀리는지와 날짜만 본다(설계 9.4) */
const COUNTED_TYPES: ReadonlySet<string> = new Set(["assistant", "user", "attachment", "system"]);
const FIRST_RESPONSE_IDS = 20;
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["Bash", "PowerShell"]);
export const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task", "Workflow"]);
/** 도구가 돌지 않은 것이 확실한 거절 */
const REFUSALS: ReadonlySet<DenialKind> = new Set(["user", "hook", "permission"]);
export const UNKNOWN_TOOL = "?";

/** 도구 이름을 세는 열쇠로 바꾼다. MCP 도구(mcp__<서버>__<도구>)는 서버로 묶는다. */
export function toolKey(name: string): string {
  if (!name.startsWith("mcp__")) return name;
  const parts = name.split("__");
  return `mcp__${parts[1] !== undefined && parts[1] !== "" ? parts[1] : UNKNOWN_TOOL}`;
}

export const KNOWN_HOOK_ATTACHMENTS: ReadonlySet<string> = new Set([
  "hook_success",
  "hook_non_blocking_error",
  "hook_blocking_error",
  "hook_additional_context",
]);

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/** 훅이 실패해서 동작이 막혔을 때 도구가 오류 글에 붙이는 문구(설계 9.5 「훅」). `timed out` 하나만으로는 표지로 삼지 않는다. */
export const HOOK_FAILURE_MARKERS: readonly string[] = ["blocking because onFailure is", "blocking because Git Bash wasn't found"];

/** 막음 첨부의 오류 글에 실패 표지가 있는지만 본다. 글은 어디에도 남기지 않는다. */
function hasFailureMarker(blockingError: unknown): boolean {
  const text = typeof blockingError === "string" ? blockingError : (str(obj(blockingError)?.blockingError) ?? "");
  return HOOK_FAILURE_MARKERS.some((marker) => text.includes(marker));
}

type Json = Record<string, unknown>;

export interface ParserContext {
  sessionId: string;
  kind: SessionKind;
  parentSessionId: string | null;
  timeZone: string;
}

interface LoadedNames {
  skills: Set<string>;
  mcp: Set<string>;
  reloadedSkills: Set<string>;
  reloadedMcp: Set<string>;
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const obj = (value: unknown): Json | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
const bump = (record: Record<string, number>, key: string, by = 1): void => {
  record[key] = (Object.hasOwn(record, key) ? record[key]! : 0) + by;
};

function parseObject(text: string): Json | null {
  try {
    return obj(JSON.parse(text));
  } catch {
    return null;
  }
}

export class ClaudeSessionParser {
  private readonly days = new Map<LocalDate, DayCell>();
  private readonly responses = new ResponseTable();
  private readonly firstIds: string[] = [];
  private lastDate: LocalDate | null = null;
  private firstDate: LocalDate | null = null;
  private version: string | null = null;
  private cwd: string | null = null;
  private lines = 0;
  private brokenLines = 0;
  private tailFragments = 0;
  private tooLongLines = 0;
  private tooLongSkillLines = 0;
  private tooLongMcpLines = 0;
  private readonly unconfirmedTypes = nameRecord<number>();
  private responsesWithoutId = 0;
  private undatedLines = 0;
  private readonly unknownHookKinds = nameRecord<number>();
  private readonly toolNames = new Map<string, string>();
  /** 결과를 기다리는 MCP 호출(tool_use id → 그 날짜와 서버). 거절이 아닌 결과를 받은 것만 부른 것으로 센다(짝 7·8차) */
  private readonly pendingSkills = new Map<string, { date: LocalDate; name: string }>();
  /**
   * 마지막 Skill 도구 호출이 아직 성공하지 않은 스킬(이름 → 그 호출의 tool_use id). 이때의 귀속은 쓴 근거가 아니다.
   * 그 호출의 성공, 그 뒤의 슬래시 입력과 주입이 지운다. 겹쳐 부른 앞 호출의 성공은 지우지 않는다. 날짜가 바뀌어도 이어진다
   */
  private readonly unprovenSkills = new Map<string, string>();
  private readonly pendingMcp = new Map<string, { date: LocalDate; server: string }>();
  /** 하위 에이전트를 부른 호출(tool_use id → 그 날짜). 거절됐다는 결과가 오면 그날의 수에서 뺀다(짝 15차) */
  private readonly delegations = new Map<string, LocalDate>();
  private pendingCommand: { date: LocalDate; mode: string | null } | null = null;
  private readonly slashCommands: Array<{ name: string; date: LocalDate }> = [];
  private lastUserWasUserRejection = false;
  private loadedSkills = new Set<string>();
  private readonly everLoadedSkills = new Set<string>();
  private readonly droppedSkills = new Set<string>();
  private readonly loadedMcp = new Set<string>();
  private readonly droppedMcp = new Set<string>();
  private readonly dayLoaded = new Map<LocalDate, LoadedNames>();
  private loadedMarkDate: LocalDate | null = null;
  private loadedDirty = false;
  private instructionChars: { ascii: number; other: number } | null = null;
  private initialSkills: string[] | null = null;
  private initialMcp: string[] | null = null;

  constructor(private readonly ctx: ParserContext) {}

  /** 줄바꿈으로 끝난 줄 하나를 받는다. 빈 줄(공백만 있는 줄)은 세지 않는다. 모든 줄을 JSON으로 풀어 보고, 숫자는 세는 종류의 줄에서만 센다. */
  line(text: string): void {
    if (text.trim() === "") return;
    this.lines++;
    const parsed = parseObject(text);
    if (parsed === null) this.missing(text, "broken");
    else this.accept(parsed);
  }

  /** 상한을 넘은 줄 하나를 받는다. found는 줄의 바이트에서 찾은 사용 흔적의 표지다(0.3.0). 결과를 기다리는 MCP 호출이 있을 때 도구 결과 줄을 버렸으면 그 호출이 서버에 닿았는지 모른다(짝 8차) */
  tooLong(found?: ReadonlySet<string>): void {
    this.lines++;
    this.tooLongLines++;
    if (found?.has("skill") || (found?.has("result") === true && this.pendingSkills.size > 0)) this.tooLongSkillLines++;
    if (found?.has("mcp") || (found?.has("result") === true && this.pendingMcp.size > 0)) this.tooLongMcpLines++;
  }

  /** 끝 조각을 정리하고 요약을 낸다. 한 번만 부른다. */
  finish(tail: string | null, inProgress: boolean): SessionSummary {
    if (tail !== null && tail.trim() !== "") {
      this.lines++;
      const parsed = parseObject(tail);
      if (parsed !== null) this.accept(parsed);
      else this.missing(tail, inProgress ? "tail" : "broken");
    }
    const syntheticResponses = this.foldResponses();
    // 결과 줄 없이 끝난 MCP 호출은 서버에 닿았는지 확인되지 않아 세지 않는다. 이어받은 다른 기록에 그 결과가 있으면 그 기록이 센다(짝 8차)
    this.pendingMcp.clear();
    this.pendingSkills.clear();
    for (const command of this.slashCommands) {
      if (this.everLoadedSkills.has(command.name)) this.skillSignal(this.day(command.date), command.name).slash++;
    }
    for (const [date, loaded] of this.dayLoaded) {
      const day = this.day(date);
      day.loadedSkills = [...loaded.skills].sort();
      day.loadedMcpServers = [...loaded.mcp].sort();
      day.reloadedSkills = [...loaded.reloadedSkills].sort();
      day.reloadedMcpServers = [...loaded.reloadedMcp].sort();
    }
    const days: Record<LocalDate, DayCell> = {};
    for (const date of [...this.days.keys()].sort()) days[date] = canonicalDay(this.days.get(date)!);
    return {
      tool: "claude-code",
      sessionId: this.ctx.sessionId,
      kind: this.ctx.kind,
      parentSessionId: this.ctx.parentSessionId,
      cwd: this.cwd,
      version: this.version,
      firstDate: this.firstDate,
      days,
      instructionChars: this.instructionChars,
      initialSkills: this.initialSkills,
      initialMcpServers: this.initialMcp,
      missing: {
        lines: this.lines,
        brokenLines: this.brokenLines,
        tailFragments: this.tailFragments,
        tooLongLines: this.tooLongLines,
        tooLongSkillLines: this.tooLongSkillLines,
        tooLongMcpLines: this.tooLongMcpLines,
        unconfirmedTypes: sortedRecord(this.unconfirmedTypes),
      },
      firstResponseIdHashes: this.firstIds.map(fnv1a64),
      notes: {
        syntheticResponses,
        responsesWithoutId: this.responsesWithoutId,
        undatedLines: this.undatedLines,
        unknownHookKinds: sortedRecord(this.unknownHookKinds),
      },
    };
  }

  /** 응답마다 마지막 사용량을 날짜 칸에 더한다. 합성 응답의 수를 돌려준다. */
  private foldResponses(): number {
    let synthetic = 0;
    for (const response of this.responses.fold()) {
      if (response.synthetic) {
        synthetic++;
        continue;
      }
      if (response.date === null) continue;
      const day = this.day(response.date);
      day.responses++;
      if (response.usage !== null) {
        day.tokens.input += response.usage.input;
        day.tokens.cacheRead += response.usage.cacheRead;
        day.tokens.cacheWrite += response.usage.cacheWrite;
        day.tokens.output += response.usage.output;
        day.tokens.thinking += response.usage.thinking;
      }
      if (response.model !== null) bump(day.models, response.model);
      if (response.effort !== null) bump(day.efforts, response.effort);
      else day.unknownEffort++;
      if (response.lengthStop) day.lengthStops++;
      if (response.skill !== null) {
        this.skillSignal(day, response.skill).attribution++;
        if (response.skillProven) bump(day.skillSuccesses, response.skill);
      }
      if (response.mcpServer !== null) bump(day.mcpAttributions, response.mcpServer);
    }
    return synthetic;
  }

  private missing(text: string, kind: "broken" | "tail"): void {
    if (kind === "broken") this.brokenLines++;
    else this.tailFragments++;
    bump(this.unconfirmedTypes, outerTypeOf(text) ?? "?");
  }

  /** 풀린 줄 하나. 종류와 상관없이 그 줄의 시각을 앞 줄의 날짜와 가장 이른 날짜에 쓰고, 세는 종류면 해석한다. */
  private accept(line: Json): void {
    const own = localDateOfIso(line.timestamp, this.ctx.timeZone);
    if (own !== null) {
      this.lastDate = own;
      if (this.firstDate === null || own < this.firstDate) this.firstDate = own;
    }
    if (typeof line.type === "string" && COUNTED_TYPES.has(line.type)) this.handle(line, this.dateOf(own));
  }

  /** 세는 줄의 날짜. 시각이 없으면 앞 줄(종류와 상관없이)의 날짜를 쓰고, 앞 줄도 없으면 날짜 없는 줄로 센다. */
  private dateOf(own: LocalDate | null): LocalDate | null {
    if (own !== null) return own;
    if (this.lastDate === null) this.undatedLines++;
    return this.lastDate;
  }

  private day(date: LocalDate): DayCell {
    let day = this.days.get(date);
    if (day === undefined) {
      day = emptyDay();
      this.days.set(date, day);
    }
    return day;
  }

  private skillSignal(day: DayCell, name: string): SkillSignalCounts {
    let counts = day.skillSignals[name];
    if (counts === undefined) {
      counts = emptySkillSignalCounts();
      day.skillSignals[name] = counts;
    }
    return counts;
  }

  private handle(line: Json, date: LocalDate | null): void {
    if (this.cwd === null) this.cwd = str(line.cwd);
    if (line.type === "assistant") {
      if (this.initialMcp === null) this.initialMcp = [...this.loadedMcp].sort();
      this.onAssistant(line, date);
    } else if (line.type === "user") this.onUser(line, date);
    else if (line.type === "attachment") this.onAttachment(line, date);
    else if (line.type === "system") this.onSystem(line, date);
    this.markLoaded(date);
  }

  private onAssistant(line: Json, date: LocalDate | null): void {
    this.lastUserWasUserRejection = false;
    const version = str(line.version);
    if (version !== null) this.version = maxVersion([this.version, version]);
    const message = obj(line.message) ?? {};
    const id = str(message.id);
    if (id === null) {
      this.responsesWithoutId++;
    } else {
      const { row, isNew } = this.responses.row(id, date, message.model === "<synthetic>");
      if (isNew && !this.responses.isSynthetic(row)) {
        if (this.firstIds.length < FIRST_RESPONSE_IDS) this.firstIds.push(id);
        this.resolvePending(true);
      }
      this.responses.fillFirst(row, "model", str(message.model));
      this.responses.fillFirst(row, "effort", str(line.effort));
      const usage = obj(message.usage);
      if (usage !== null) {
        this.responses.setUsage(row, {
          input: num(usage.input_tokens),
          cacheRead: num(usage.cache_read_input_tokens),
          cacheWrite: num(usage.cache_creation_input_tokens),
          output: num(usage.output_tokens),
          thinking: num(obj(usage.output_tokens_details)?.thinking_tokens),
        });
      }
      const stop = str(message.stop_reason);
      if (stop !== null) this.responses.setStop(row, stop);
      const skill = str(line.attributionSkill);
      this.responses.setSkill(row, skill, skill !== null && !this.unprovenSkills.has(skill));
      this.responses.setServer(row, str(line.attributionMcpServer));
    }
    if (date === null || !Array.isArray(message.content)) return;
    for (const raw of message.content) {
      const block = obj(raw);
      if (block === null || block.type !== "tool_use") continue;
      const blockId = str(block.id);
      if (blockId === null || this.toolNames.has(blockId)) continue;
      const name = str(block.name) ?? UNKNOWN_TOOL;
      const key = toolKey(name);
      this.toolNames.set(blockId, key);
      const day = this.day(date);
      this.tool(day, key).calls++;
      // MCP 호출은 결과 줄을 보고 센다. 사람·훅·권한 규칙이 거절했거나 끊은 호출은 서버에 닿지 않았다(짝 7차)
      if (key.startsWith("mcp__")) this.pendingMcp.set(blockId, { date, server: key.slice("mcp__".length) });
      if (SUBAGENT_TOOLS.has(name)) {
        day.subagentCalls++;
        this.delegations.set(blockId, date);
      }
      if (name === "Skill") {
        const skill = str(obj(block.input)?.skill);
        if (skill !== null) {
          this.skillSignal(day, skill).tool++;
          this.pendingSkills.set(blockId, { date, name: skill });
          this.unprovenSkills.set(skill, blockId);
        }
      }
    }
  }

  /**
   * user 줄. 사람 요청은 판별표로 가르고(하위 세션은 세지 않는다), 도구 결과·거절·끊은 표지·슬래시 명령은
   * 판별표와 따로 본다. 하위 세션의 도구 결과, 끊은 표지, 슬래시 명령도 센다(설계 9.2, 9.5).
   */
  private onUser(line: Json, date: LocalDate | null): void {
    const verdict = classifyUser(line, this.ctx.kind === "sub");
    const denial = denialOf(line);
    const afterUserRejection = this.lastUserWasUserRejection;
    this.lastUserWasUserRejection = denial !== null && denial.kind === "user";
    if (date === null) return;
    const day = this.day(date);
    this.toolResults(line, day, denial);
    if (isInterruptMarker(line) && !afterUserRejection) day.interruptedTurns++;
    const slash = slashCommandOf(line);
    if (slash !== null) {
      this.slashCommands.push({ name: slash, date });
      this.unprovenSkills.delete(slash);
    }
    switch (verdict.kind) {
      case "human":
        this.resolvePending(false);
        day.humanRequests++;
        if (verdict.weak) day.weakHumanRequests++;
        this.countMode(day, line);
        break;
      case "command":
        this.resolvePending(false);
        this.pendingCommand = { date, mode: str(line.permissionMode) };
        break;
      case "skip":
        bump(day.nonHumanInputs, verdict.reason);
        break;
      case "tool-result":
        break;
    }
  }

  /** 도구 결과를 센다. 거절 표시가 붙은 줄은 한 건으로, 첫 결과의 도구에 종류별로 적는다. 결과도 거절 표시도 없으면 아무것도 세지 않는다. */
  private toolResults(line: Json, day: DayCell, denial: { kind: DenialKind; raw: string | null } | null): void {
    const message = obj(line.message) ?? {};
    const results: Json[] = [];
    if (Array.isArray(message.content)) {
      for (const raw of message.content) {
        const block = obj(raw);
        if (block !== null && block.type === "tool_result") results.push(block);
      }
    }
    // 결과를 받은 MCP 호출. 거절 표시가 붙은 줄은 첫 결과가 거절된 호출이다
    const settle = (block: Json | undefined, ran: boolean): void => {
      const id = block === undefined ? null : str(block.tool_use_id);
      if (id === null) return;
      const success = ran && block?.is_error !== true;
      const skill = this.pendingSkills.get(id);
      this.pendingSkills.delete(id);
      if (skill && success) {
        bump(this.day(skill.date).skillSuccesses, skill.name);
        if (this.unprovenSkills.get(skill.name) === id) this.unprovenSkills.delete(skill.name);
      }
      // context: fork인 스킬은 하위 에이전트가 맡는다. 그렇게 돌았는지는 부를 때가 아니라 결과에 적힌다
      if (skill && ran && obj(line.toolUseResult)?.status === "forked") this.day(skill.date).subagentCalls++;
      const pending = this.pendingMcp.get(id);
      this.pendingMcp.delete(id);
      if (!pending || !ran) return;
      const called = this.day(pending.date);
      bump(called.mcpCalls, pending.server);
      if (success) bump(called.mcpSuccesses, pending.server);
    };
    if (denial !== null) {
      settle(results[0], false);
      for (const block of results.slice(1)) settle(block, true);
      const first = results[0];
      // 사람이나 훅이나 권한 규칙이 거절한 하위 에이전트는 일을 맡지 않았다. 끊긴 것은 맡긴 뒤에 멈춘 것이고, 모르는 표시는 거절로 보지 않는다(짝 15차)
      const asked = first === undefined ? null : str(first.tool_use_id);
      const delegated = asked === null || !REFUSALS.has(denial.kind) ? undefined : this.delegations.get(asked);
      if (asked !== null && delegated !== undefined) {
        this.day(delegated).subagentCalls--;
        this.delegations.delete(asked);
      }
      const counts = this.tool(day, first === undefined ? UNKNOWN_TOOL : this.toolNameOf(first));
      if (denial.kind === "user") counts.deniedByUser++;
      else if (denial.kind === "hook") counts.deniedByHook++;
      else if (denial.kind === "permission") counts.deniedByPermission++;
      else if (denial.kind === "interrupted") counts.interrupted++;
      else {
        counts.unknownDenial++;
        bump(day.unknownDenialKinds, denial.raw ?? UNKNOWN_TOOL);
      }
      return;
    }
    for (const block of results) {
      settle(block, true);
      const counts = this.tool(day, this.toolNameOf(block));
      counts.results++;
      if (block.is_error === true) counts.errors++;
    }
  }

  private toolNameOf(block: Json): string {
    const id = str(block.tool_use_id);
    return (id === null ? undefined : this.toolNames.get(id)) ?? UNKNOWN_TOOL;
  }

  private tool(day: DayCell, name: string): ToolCounts {
    let counts = day.tools[name];
    if (counts === undefined) {
      counts = emptyToolCounts();
      day.tools[name] = counts;
    }
    return counts;
  }

  private countMode(day: DayCell, line: Json): void {
    const mode = str(line.permissionMode);
    if (mode !== null) bump(day.permissionModes, mode);
  }

  /** 기다리는 명령을 정리한다. 응답이 뒤따랐으면 명령의 날짜에 사람 요청으로 센다. */
  private resolvePending(responded: boolean): void {
    if (this.pendingCommand === null) return;
    if (responded) {
      const day = this.day(this.pendingCommand.date);
      day.humanRequests++;
      if (this.pendingCommand.mode !== null) bump(day.permissionModes, this.pendingCommand.mode);
    }
    this.pendingCommand = null;
  }

  private onAttachment(line: Json, date: LocalDate | null): void {
    const body = obj(line.attachment);
    const type = body === null ? null : str(body.type);
    if (body === null || type === null) return;
    if (type === "queued_command") {
      if (date === null) return;
      // 도는 차례에 끼어든 글이라 그 앞의 명령은 아직 응답을 기다린다(resolvePending을 부르지 않는다)
      const verdict = classifyQueued(line, body, this.ctx.kind === "sub"), day = this.day(date);
      if (verdict.kind === "human") {
        day.humanRequests++;
        if (verdict.weak) day.weakHumanRequests++;
      } else if (verdict.kind === "skip") bump(day.nonHumanInputs, verdict.reason);
      return;
    }
    if (type === "skill_listing") {
      const names = strings(body.names);
      if (body.isInitial === true) {
        const next = new Set(names);
        if (this.initialSkills === null) this.initialSkills = [...next].sort();
        for (const name of this.loadedSkills) if (!next.has(name)) this.droppedSkills.add(name);
        this.loadedSkills = next;
      } else {
        for (const name of names) this.loadedSkills.add(name);
      }
      for (const name of names) {
        this.everLoadedSkills.add(name);
        if (this.droppedSkills.delete(name) && date !== null) this.loadedOn(date).reloadedSkills.add(name);
      }
      this.loadedDirty = true;
      return;
    }
    if (type === "mcp_instructions_delta") {
      for (const name of strings(body.removedNames)) {
        this.loadedMcp.delete(name);
        this.droppedMcp.add(name);
      }
      for (const name of strings(body.addedNames)) {
        this.loadedMcp.add(name);
        if (this.droppedMcp.delete(name) && date !== null) this.loadedOn(date).reloadedMcp.add(name);
      }
      this.loadedDirty = true;
      return;
    }
    if (type === "instructions") {
      if (this.instructionChars !== null || !Array.isArray(body.files)) return;
      let ascii = 0;
      let other = 0;
      for (const file of body.files) {
        const content = obj(file)?.content;
        if (typeof content !== "string") continue;
        for (const ch of content) {
          if (ch.codePointAt(0)! < 0x80) ascii++;
          else other++;
        }
      }
      this.instructionChars = { ascii, other };
      return;
    }
    if (date === null) return;
    const day = this.day(date);
    if (type === "invoked_skills") {
      for (const skill of Array.isArray(body.skills) ? body.skills : []) {
        const name = str(obj(skill)?.name);
        if (name === null) continue;
        this.skillSignal(day, name).injected++;
        this.unprovenSkills.delete(name);
      }
      return;
    }
    if (type === "deferred_tools_delta") {
      if (Array.isArray(body.failedMcpServers) && body.failedMcpServers.length > 0) {
        day.mcpConnectionFailure = true;
        // 항목은 {name, error} 꼴이다(옛 기록은 이름 문자열). 이름만 세고 오류 글은 버린다(0.3.0)
        for (const item of body.failedMcpServers) {
          const name = typeof item === "string" ? item : str(obj(item)?.name);
          if (name !== null && name !== "") bump(day.mcpFailedServers, name);
        }
      }
      return;
    }
    if (type === "hook_success" || type === "hook_non_blocking_error") {
      const counts = this.hook(day, str(body.hookEvent) ?? UNKNOWN_TOOL);
      counts.runs++;
      if (type === "hook_non_blocking_error") counts.failures++;
      const command = hookFingerprint(body.command) ?? NO_HOOK_COMMAND;
      bump(day.hookCommands, command);
      if (type === "hook_success") bump(day.hookSuccesses, command);
      return;
    }
    if (type === "hook_blocking_error") {
      const counts = this.hook(day, str(body.hookEvent) ?? UNKNOWN_TOOL);
      if (hasFailureMarker(body.blockingError)) {
        counts.runs++;
        counts.failures++;
        bump(day.hookCommands, hookFingerprint(body.command ?? obj(body.blockingError)?.command) ?? NO_HOOK_COMMAND);
      } else {
        counts.unclassifiedBlocks++;
      }
      return;
    }
    if (type.startsWith("hook_") && !KNOWN_HOOK_ATTACHMENTS.has(type)) bump(this.unknownHookKinds, type);
  }

  private onSystem(line: Json, date: LocalDate | null): void {
    if (line.subtype !== "compact_boundary" || date === null) return;
    const trigger = obj(line.compactMetadata)?.trigger;
    if (trigger === "auto") this.day(date).autoCompactions++;
    else if (trigger !== "manual") this.day(date).unknownCompactions++;
  }

  private loadedOn(date: LocalDate): LoadedNames {
    let loaded = this.dayLoaded.get(date);
    if (loaded === undefined) {
      loaded = { skills: new Set(), mcp: new Set(), reloadedSkills: new Set(), reloadedMcp: new Set() };
      this.dayLoaded.set(date, loaded);
    }
    return loaded;
  }

  /** 그 날짜 칸에 지금 실려 있는 스킬과 MCP 서버의 이름을 더한다. 날짜나 실린 것이 바뀔 때만 계산한다. */
  private markLoaded(date: LocalDate | null): void {
    if (date === null || (date === this.loadedMarkDate && !this.loadedDirty)) return;
    const loaded = this.loadedOn(date);
    for (const name of this.loadedSkills) loaded.skills.add(name);
    for (const name of this.loadedMcp) loaded.mcp.add(name);
    this.loadedMarkDate = date;
    this.loadedDirty = false;
  }

  private hook(day: DayCell, event: string): HookCounts {
    let counts = day.hooks[event];
    if (counts === undefined) {
      counts = emptyHookCounts();
      day.hooks[event] = counts;
    }
    return counts;
  }
}
