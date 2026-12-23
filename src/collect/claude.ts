// Claude Code 기록을 모아 세션 요약 목록과 읽은 양을 낸다. 바뀐 파일만 다시 읽고, 결과는 정규화한 경로 차례다(설계 8, 9.2~9.4, 9.8, 20.1)
import { basename, dirname, join } from "node:path";
import { open, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { originEntryKey, workspaceOf, type OriginEntry, type OriginIndex } from "../practice/origin.ts";
import { makeWindows, type LocalDate } from "../adapters/common/dates.ts";
import { readLines } from "../adapters/common/lines.ts";
import { claudeHome, listClaudeFiles, type FileList, type LogFile } from "../adapters/claude/locate.ts";
import { mostlyBroken, CLAUDE_USAGE_MARKERS } from "../adapters/claude/observation.ts";
import { CLAUDE_PARSER_VERSION, ClaudeSessionParser } from "../adapters/claude/parser.ts";
import type { SessionSummary } from "../adapters/types.ts";
import { cacheKeyFor, keyStillMatches, loadCached, storeCached, type CacheKey } from "../state/cache.ts";

export interface EvalClock {
  nowMs: number;
  timeZone: string;
}

export interface CollectOptions {
  env: Record<string, string | undefined>;
  homedir: string;
  clock: EvalClock;
  /** 캐시 폴더. null이면 캐시를 읽지도 쓰지도 않는다(--no-save). */
  cacheDir: string | null;
  /** 캐시와 수정 시각 거르기를 믿지 않고 모두 다시 읽는다(--rescan). 읽은 결과는 캐시에 다시 쓴다. */
  rescan: boolean;
}

/** 읽은 양(설계 9.8). 읽지 못한 것은 파일과 폴더로 나눈다. 파일 수 기준 비율은 unreadableFiles ÷ files, 바이트 기준은 unreadableFileBytes ÷ listedBytes이고 1을 넘지 않는다. unreadableDirs나 unknownSizeFiles가 있으면 그 비율은 아래 경계다. */
export interface ClaudeReadStats {
  /** 목록에 있는 세션 파일의 수. 크기를 보지 못한 파일도 넣는다 */
  files: number;
  /** 크기를 아는 파일의 바이트를 더한 것 */
  listedBytes: number;
  bytes: number;
  fromCache: number;
  inProgress: number;
  olderThanWindow: number;
  /** 크기를 보지 못했거나, 열거나 읽지 못했거나, 절반 넘게 깨졌거나, 읽는 동안 줄어 연 크기까지 읽지 못한 파일(그때까지 읽은 숫자는 쓴다). 경로 차례다 */
  unreadableFiles: string[];
  /** unreadableFiles 가운데 크기를 아는 것의 바이트 */
  unreadableFileBytes: number;
  /** 크기를 보지 못한 파일의 수(unreadableFiles에도 들어 있다) */
  unknownSizeFiles: number;
  /** 목록을 읽지 못해 안을 모르는 폴더. 경로 차례다 */
  unreadableDirs: string[];
}

export interface ClaudeCollectResult {
  tool: "claude-code";
  home: string;
  detected: boolean;
  summaries: SessionSummary[];
  read: ClaudeReadStats;
  visibleFrom: LocalDate | null;
  overlappingSessions: number;
  /** 기록에서 안 작업 폴더 모두. 응답이 없는 세션과 하위 세션의 것도 든다(정비의 확인이 본다, 설계 16.7) */
  folders: string[];
  /** 읽지 못해 작업 폴더를 모르는 주 세션의 기록 파일과, 목록을 읽지 못해 그런 기록이 있을 수 있는 폴더. 그 프로젝트의 설정은 보지 못했다 */
  unplaced: string[];
  /** 2교시 시험 기록을 가른 결과. examSkills는 문항(originEntryKey)마다 그 시험 세션에서 사용 신호가 있었던 스킬 이름이다(전역 집계의 바뀐 시각을 그 문항의 몫으로 가를 근거) */
  practice?: { excluded: number; uncertain: boolean; examSkills?: Record<string, string[]> };
}

export const CLAUDE_PARSER_ID = `claude-code@${CLAUDE_PARSER_VERSION}`;

/** 관측(설계 9.8)에 넘기는 읽지 못한 것의 수. 파일과 폴더를 더한다. */
export function unreadableCount(read: ClaudeReadStats): number {
  return read.unreadableFiles.length + read.unreadableDirs.length;
}

/** 다 읽지 못한(partial) 기록이나 풀지 못한 줄이 있는 기록에서 작업 폴더가 나오지 않았다. 읽지 못한 곳에 적혀 있었을 수 있다. 하위 세션의 작업 폴더는 사람이 고른 것이 아니라 보지 않는다 */
export const hidesFolder = ({ kind, cwd, missing }: SessionSummary, partial: boolean): boolean =>
  kind === "main" && cwd === null && (partial || missing.brokenLines + missing.tooLongLines + missing.tailFragments > 0);

const foldersOf = (summaries: readonly SessionSummary[]): string[] => summaries.flatMap(({ cwd }) => (cwd === null ? [] : [cwd]));
const inSubagents = (path: string): boolean => basename(path) === "subagents" || basename(dirname(path)) === "subagents";

/** 끝난 시험 기록이 이만큼보다 늦게 바뀌었으면 끝난 뒤 이어 쓴 것으로 본다(Codex 수집과 같다) */
const MIXED_MARGIN_MS = 10_000;
/** 문항 폴더를 등록하기 이만큼 전보다 앞서 바뀐 기록은 같은 폴더여도 시험이 아니다 */
const REGISTER_MARGIN_MS = 60_000;
/** 첫 안내 표식을 찾으려고 기록 앞에서부터 읽는 크기 한도 */
const MARKER_SCAN_LIMIT = 8 * 1024 * 1024;

/** 첫 사람 입력 셋에서 찾은 표식. complete가 거짓이면 셋을 다 보기 전에 한도에 닿은 것이라 뒤쪽 입력에 다른 표식이 있는지 모른다 */
interface MarkerScan {
  markers: string[];
  complete: boolean;
}

/**
 * 기록 앞쪽의 사람 입력(세 개까지)에 든 첫 안내 표식을 모두 낸다. 도구 결과나 어시스턴트 출력에 인용된 것은 보지 않는다.
 * 앞에서부터 한도만큼만 읽는다. 시험의 첫 안내는 그 세션의 첫 사람 입력이라, 하나라도 보았는데 표식이 없으면 시험 기록이 아니다
 * (하위 세션처럼 사람 입력이 셋보다 적은 긴 대화가 흔하다). 하나도 보지 못한 채 한도에 닿았거나 읽지 못하면 가를 수 없어 unknown이다
 */
async function findMarkers(path: string, size: number, markers: readonly string[]): Promise<MarkerScan | "unknown"> {
  if (markers.length === 0) return { markers: [], complete: true };
  let text: string;
  let whole: boolean;
  try {
    const handle = await open(path, "r");
    try {
      // 목록을 만든 뒤 늘어났는지도 알도록 한 바이트 더 읽어 본다
      const length = Math.min(size + 1, MARKER_SCAN_LIMIT);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, 0);
      whole = bytesRead < length;
      text = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return "unknown";
  }
  const lines = text.split("\n");
  // 끝까지 읽지 못했으면 마지막 줄은 잘렸을 수 있다
  if (!whole) lines.pop();
  let seen = 0;
  // 첫 사람 입력 셋에 든 표식을 모두 모은다. 서로 다른 문항의 표식이 섞였으면 어느 문항의 기록인지 하나로 정할 수 없다
  const found = new Set<string>();
  for (const raw of lines) {
    let line: unknown;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    if (typeof line !== "object" || line === null || (line as { type?: unknown }).type !== "user") continue;
    const message = (line as { message?: { role?: unknown; content?: unknown } }).message;
    if (message?.role !== "user") continue;
    const content = message.content;
    const texts = typeof content === "string"
      ? [content]
      : Array.isArray(content)
        ? content.flatMap((block: unknown) => (typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string" ? [(block as { text: string }).text] : []))
        : [];
    // 도구 결과만 든 줄은 사람 입력이 아니다
    if (texts.length === 0) continue;
    for (const marker of markers) if (texts.some((value) => value.includes(marker))) found.add(marker);
    if (++seen >= 3) break;
  }
  if (!whole && seen === 0) return "unknown";
  return { markers: [...found], complete: whole || seen >= 3 };
}

/** 요약에서 사용 신호(스킬 도구 호출·귀속·사람이 친 슬래시 명령·주입)가 있었던 스킬 이름. core의 usedSkillNames와 같은 신호다 */
function signaledSkills(summary: SessionSummary): string[] {
  return Object.values(summary.days).flatMap((day) =>
    Object.keys(day.skillSignals).filter((name) => {
      const counts = day.skillSignals[name]!;
      return counts.tool + counts.attribution + counts.slash + counts.injected > 0;
    }),
  );
}

/** 이름으로 가른 시험 기록을 읽어 쓴 스킬 이름만 낸다(요약은 세지 않는다). 읽지 못하면 근거가 없는 것이다 */
async function examSkillNames(file: LogFile, options: CollectOptions): Promise<string[]> {
  try {
    const parser = new ClaudeSessionParser({ sessionId: file.sessionId, kind: file.kind, parentSessionId: file.parentSessionId, timeZone: options.clock.timeZone });
    const outcome = await readLines(file.path, options.clock.nowMs, { line: (text) => parser.line(text), tooLong: (found) => parser.tooLong(found) }, { markers: CLAUDE_USAGE_MARKERS });
    return signaledSkills(parser.finish(outcome.tail, outcome.inProgress));
  } catch {
    return [];
  }
}

/** 읽지 못한 파일의 경로에서 시험 세션을 찾는다(하위 세션은 부모 폴더 이름으로) */
function examOfPath(path: string, byId: ReadonlyMap<string, OriginEntry>): OriginEntry | undefined {
  const dir = dirname(path);
  return basename(dir) === "subagents" ? byId.get(basename(dirname(dir))) : byId.get(basename(path, ".jsonl"));
}

/**
 * 2교시 Claude 시험 기록을 세기 전에 가른다. 이름(사전에 정한 세션 ID, 하위 세션은 부모 폴더)이 등록된 것은 요약에 넣지 않고 빼고(쓴 스킬 이름만 읽어 그 문항의 근거로 남긴다),
 * 이름이 달라도 읽어 보니 첫 cwd가 등록 뒤의 문항 폴더이거나, cwd가 없고 첫 안내 표식이 있으면 뺀다(Codex 수집과 같은 근거).
 * 진행 중이거나 끝을 적지 못한 시험은 빼기만 한다. 끝난 시험 기록이 끝난 뒤 바뀌었으면(종료 바이트·지문, 없으면 끝난 시각으로 본다) 일반 사용과 섞인 것이라 uncertain이다
 */
export async function collectClaude(options: CollectOptions & { practice?: OriginIndex }): Promise<ClaudeCollectResult> {
  const home = claudeHome(options.env, options.homedir);
  const windows = makeWindows(options.clock.nowMs, options.clock.timeZone);
  const keyOf = new Map<OriginEntry, string>();
  for (const record of (options.practice?.records ?? []).filter((record) => record.tool === "claude-code")) for (const entry of record.entries) keyOf.set(entry, originEntryKey(record.examId, entry));
  const entries = [...keyOf.keys()];
  /** 등록 문항을 그 값(세션 ID·문항 폴더·표식)으로 묶는다. 한 값에 문항이 여럿일 수 있다 */
  const entriesBy = (pick: (entry: OriginEntry) => string | null): Map<string, OriginEntry[]> => {
    const found = new Map<string, OriginEntry[]>();
    for (const entry of entries) {
      const value = pick(entry);
      if (value !== null && value !== "") found.set(value, [...(found.get(value) ?? []), entry]);
    }
    return found;
  };
  const byId = new Map(entries.filter((entry) => entry.threadId !== null).map((entry) => [entry.threadId!, entry]));
  const withId = entriesBy((entry) => entry.threadId);
  const list = await listClaudeFiles(home, options.rescan ? null : windows.collectStartLowerBoundMs, byId.size === 0 ? undefined : (id) => byId.has(id));
  if (entries.length === 0) return collectFromList(home, list, options);

  const changedAfterEnd = async (file: LogFile, entry: OriginEntry): Promise<boolean> => {
    const ended = entry.endedAt === null ? Number.NaN : Date.parse(entry.endedAt);
    if (!Number.isFinite(ended)) return false;
    if (file.kind === "main" && typeof entry.endBytes === "number" && typeof entry.endDigest === "string") {
      if (file.size !== entry.endBytes) return true;
      const bytes = await readFile(file.path).catch(() => null);
      return bytes === null || createHash("sha256").update(bytes).digest("hex") !== entry.endDigest;
    }
    // 종료 지문이 없는 본 기록과 하위 세션 기록은 끝난 시각 뒤에 바뀌었는지로 본다
    return file.mtimeMs > ended + MIXED_MARGIN_MS;
  };
  let uncertain = false;
  let byName = 0;
  const ordinary: LogFile[] = [];
  // 문항마다 그 시험 세션에서 쓴 스킬 이름. 다른 문항(다른 시험)의 사용은 그 문항 구간에 바뀐 집계 시각의 근거가 아니다
  const examSkills = new Map<string, Set<string>>();
  // 기록이 가리키는 문항이 하나일 때만 그 문항의 근거로 남긴다. 이름·폴더·표식이 여러 문항에 겹치거나 폴더와 표식이 서로 다른 문항을 가리키면
  // 어느 문항의 사용인지 정할 수 없다(기록은 그래도 시험 것이라 뺀다)
  const noteSkills = (candidates: readonly OriginEntry[], names: readonly string[]): void => {
    const keys = new Set(candidates.map((entry) => keyOf.get(entry)));
    const [key] = keys;
    if (keys.size !== 1 || key === undefined || names.length === 0) return;
    const found = examSkills.get(key) ?? new Set<string>();
    for (const name of names) found.add(name);
    examSkills.set(key, found);
  };
  for (const file of list.files) {
    const entry = byId.get(file.parentSessionId ?? file.sessionId);
    if (entry === undefined) {
      ordinary.push(file);
      continue;
    }
    byName++;
    if (await changedAfterEnd(file, entry)) uncertain = true;
    noteSkills(withId.get(file.parentSessionId ?? file.sessionId) ?? [], await examSkillNames(file, options));
  }
  // 크기도 보지 못한 시험 기록은 빼되, 끝난 문항이면 끝난 뒤 바뀌었는지 알 수 없다
  const unreadableFiles: string[] = [];
  for (const path of list.unreadableFiles) {
    const entry = examOfPath(path, byId);
    if (entry === undefined) {
      unreadableFiles.push(path);
      continue;
    }
    byName++;
    if (entry.endedAt !== null) uncertain = true;
  }

  const workspaces = entries.map((entry) => entry.workspace);
  const since = new Map<string, number>();
  for (const entry of entries) {
    const at = Date.parse(entry.registeredAt);
    if (Number.isFinite(at)) since.set(entry.workspace, at);
  }
  const withWorkspace = entriesBy((entry) => entry.workspace);
  const withMarker = entriesBy((entry) => entry.marker);
  const markers = [...withMarker.keys()];
  const markedEntries = (found: readonly string[]): OriginEntry[] => found.flatMap((marker) => withMarker.get(marker) ?? []);
  const earliest = Math.min(...since.values());
  let copied = 0;
  // 시험 등록 뒤에 바뀌었는데 첫 안내를 볼 수 없던 기록(앞부분에 사람 입력이 하나도 없거나 읽지 못함). 평소 사용으로 세되 귀속 불명이다
  let undecided = 0;
  const recent = (file: LogFile): boolean => file.mtimeMs >= earliest - REGISTER_MARGIN_MS;
  const byContent = async (summary: SessionSummary, file: LogFile): Promise<boolean> => {
    const root = workspaceOf(summary.cwd, workspaces);
    if (root !== null) {
      const at = since.get(root);
      const exam = at === undefined || file.mtimeMs >= at - REGISTER_MARGIN_MS;
      const names = exam ? signaledSkills(summary) : [];
      if (names.length > 0) {
        // 폴더로 가른 사본도 첫 안내의 표식이 다른 문항을 가리키면(다른 시험 기록을 이 폴더에서 이어 쓴 것 같은) 어느 문항의 사용인지 정할 수 없다.
        // 표식을 다 확인하지 못했으면 근거로 쓰지 않는다
        const found = await findMarkers(file.path, file.size, markers);
        if (found !== "unknown" && found.complete) noteSkills([...(withWorkspace.get(root) ?? []), ...markedEntries(found.markers)], names);
      }
      return exam;
    }
    if (summary.cwd !== null && !recent(file)) return false;
    const found = await findMarkers(file.path, file.size, markers);
    if (found === "unknown") {
      if (recent(file)) undecided++;
      return false;
    }
    if (found.markers.length === 0) return false;
    // 다른 폴더가 적혀 있어도 시험 등록 뒤에 바뀐 기록에 첫 안내 표식이 남았으면 시험 기록의 사본이거나 재개한 것이다. 빼되, 일반 사용과 섞였을 수 있어 귀속 불명이다
    if (summary.cwd !== null) copied++;
    if (found.complete) noteSkills(markedEntries(found.markers), signaledSkills(summary));
    return true;
  };
  const result = await collectFromList(home, { ...list, files: ordinary, unreadableFiles }, options, byContent);
  const skills = Object.fromEntries([...examSkills.keys()].sort().map((key) => [key, [...examSkills.get(key)!].sort()]));
  return { ...result, practice: { excluded: byName + (result.practice?.excluded ?? 0), uncertain: uncertain || copied > 0 || undecided > 0, examSkills: skills } };
}

/** 파일 목록을 받아 모은다. 목록의 차례와 상관없이 정규화한 경로 차례로 읽고 낸다. */
/** 파일마다 요약을 얻은 뒤 exam이 참이면 2교시 시험 기록이라 요약·읽은 양에 넣지 않고 practice.excluded로만 센다 */
export async function collectFromList(home: string, list: FileList, options: CollectOptions, exam?: (summary: SessionSummary, file: LogFile) => Promise<boolean>): Promise<ClaudeCollectResult> {
  const windows = makeWindows(options.clock.nowMs, options.clock.timeZone);
  const cacheDir = options.cacheDir === null ? null : join(options.cacheDir, "claude-code");
  const files = [...list.files].sort((a, b) => (a.normPath < b.normPath ? -1 : a.normPath > b.normPath ? 1 : 0));
  const summaries: SessionSummary[] = [];
  const seen = new Set<string>();
  const include = (summary: SessionSummary): void => {
    if (summary.recordDigest) {
      const key = summary.kind + ":" + summary.recordDigest;
      if (seen.has(key)) return;
      seen.add(key);
    }
    summaries.push(summary);
  };
  const unreadableFiles = [...list.unreadableFiles];
  const unplaced = [...list.unreadableDirs, ...list.unreadableFiles].filter((path) => !inSubagents(path));
  let unreadableFileBytes = 0;
  let bytes = 0;
  let fromCache = 0;
  let inProgress = 0;
  let examFiles = 0;
  let examBytes = 0;
  const markUnreadable = (path: string, size: number): void => {
    unreadableFiles.push(path);
    unreadableFileBytes += size;
  };
  const isExam = async (summary: SessionSummary, file: LogFile): Promise<boolean> => {
    if (exam === undefined || !(await exam(summary, file))) return false;
    examFiles++;
    examBytes += file.size;
    return true;
  };

  for (const file of files) {
    let key: CacheKey | null = null;
    try {
      if (cacheDir !== null) {
        key = await cacheKeyFor(file, CLAUDE_PARSER_ID, options.clock.timeZone);
        if (!options.rescan && key !== null) {
          const hit = await loadCached(cacheDir, key);
          if (hit !== null) {
            if (await isExam(hit.summary, file)) continue;
            include(hit.summary);
            bytes += hit.bytesRead;
            fromCache++;
            if (mostlyBroken(hit.summary)) markUnreadable(file.path, file.size);
            if (hidesFolder(hit.summary, false)) unplaced.push(file.path);
            continue;
          }
        }
      }
      const digest = createHash("sha256");
      const parser = new ClaudeSessionParser({
        sessionId: file.sessionId,
        kind: file.kind,
        parentSessionId: file.parentSessionId,
        timeZone: options.clock.timeZone,
      });
      // 너무 긴 줄은 풀지 않지만 사용 흔적의 표지가 있는지만 훑는다(0.3.0, 다른 PC 피드백 7번)
      const outcome = await readLines(
        file.path,
        options.clock.nowMs,
        {
          line: (text) => parser.line(text),
          tooLong: (found) => parser.tooLong(found),
        },
        { markers: CLAUDE_USAGE_MARKERS, onChunk: (chunk) => { digest.update(chunk); } },
      );
      const summary = parser.finish(outcome.tail, outcome.inProgress);
      if (!outcome.endedEarly && summary.firstResponseIdHashes.length > 0) summary.recordDigest = digest.digest("hex");
      const examRecord = await isExam(summary, file);
      if (!examRecord) {
        include(summary);
        bytes += outcome.bytesRead;
        // 읽는 동안 줄어 연 크기까지 읽지 못했으면 앞부분만 읽은 것이라 읽지 못한 파일로도 센다(관측이 빠짐없다고 하지 않게)
        if (mostlyBroken(summary) || outcome.endedEarly) markUnreadable(file.path, file.size);
        if (hidesFolder(summary, outcome.endedEarly)) unplaced.push(file.path);
      }
      if (outcome.inProgress) {
        if (!examRecord) inProgress++;
        continue;
      }
      if (key !== null && cacheDir !== null && outcome.sizeAtOpen === file.size && outcome.mtimeMsAtOpen === file.mtimeMs) {
        try {
          // 해석하는 동안 바뀌었으면(크기와 수정 시각을 되돌렸어도 앞뒤 지문이 다르면) 그 요약을 이 열쇠로 넣지 않는다
          if (await keyStillMatches(file.path, key)) await storeCached(cacheDir, { key, summary, bytesRead: outcome.bytesRead });
        } catch {
          // 캐시를 쓰지 못해도 점검은 이어 간다. 다음 점검이 다시 읽는다.
        }
      }
    } catch {
      markUnreadable(file.path, file.size);
      if (file.kind === "main") unplaced.push(file.path);
    }
  }

  unreadableFiles.sort();
  return {
    tool: "claude-code",
    home,
    detected: list.projectsFound,
    summaries,
    read: {
      files: files.length - examFiles + list.unreadableFiles.length,
      listedBytes: files.reduce((sum, file) => sum + file.size, 0) - examBytes,
      bytes,
      fromCache,
      inProgress,
      olderThanWindow: list.olderThanWindow,
      unreadableFiles,
      unreadableFileBytes,
      unknownSizeFiles: list.unreadableFiles.length,
      unreadableDirs: [...list.unreadableDirs].sort(),
    },
    visibleFrom: visibleFrom(summaries, list.olderThanWindow, windows.collectDates[0]!),
    overlappingSessions: overlappingSessions(summaries),
    folders: foldersOf(summaries),
    unplaced,
    ...(exam === undefined ? {} : { practice: { excluded: examFiles, uncertain: false } }),
  };
}

/** 볼 수 있는 날짜 범위의 시작(설계 9.8). 수집 구간보다 오래된 파일이 있으면 구간 첫날, 없으면 세션마다 가장 이른 기록 날짜 가운데 가장 이른 것이다. 요약의 차례와 상관없다. */
export function visibleFrom(summaries: readonly SessionSummary[], olderThanWindow: number, collectStart: LocalDate): LocalDate | null {
  if (olderThanWindow > 0) return collectStart;
  let earliest: LocalDate | null = null;
  for (const summary of summaries) {
    if (summary.firstDate !== null && (earliest === null || summary.firstDate < earliest)) earliest = summary.firstDate;
  }
  if (earliest === null) return null;
  return earliest < collectStart ? collectStart : earliest;
}

/** 처음 응답 ID의 지문이 다른 세션과 겹치는 세션의 수(설계 9.5). 요약의 차례와 상관없다. */
export function overlappingSessions(summaries: readonly SessionSummary[]): number {
  const owners = new Map<string, Set<number>>();
  summaries.forEach((summary, index) => {
    for (const hash of summary.firstResponseIdHashes) {
      let set = owners.get(hash);
      if (set === undefined) {
        set = new Set();
        owners.set(hash, set);
      }
      set.add(index);
    }
  });
  const overlapping = new Set<number>();
  for (const set of owners.values()) {
    if (set.size > 1) for (const index of set) overlapping.add(index);
  }
  return overlapping.size;
}
