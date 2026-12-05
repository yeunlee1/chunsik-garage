// 2교시 시험 기록의 출처 등록부(practice/origins): 응시 CLI를 띄우기 전에 시험·문항·전용 폴더·시각을 적고 첫 스레드 ID와 끝을 보강해, 1교시가 세기 전에 시험 기록을 가를 근거로 쓴다
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizePath } from "../adapters/claude/locate.ts";
import { isDateMs } from "../scan/claude-json.ts";
import { writeDurable } from "../tune/work.ts";
import { isItemKey, type PracticeItemKey } from "./item-keys.ts";
import { isPracticeTool, type PracticeTool } from "./types.ts";
import { isPracticeId, practiceDir } from "./state.ts";

export interface OriginEntry {
  item: PracticeItemKey;
  /** 회차. 없으면 1회차다 */
  round?: number;
  /** 문항 폴더의 실제 경로(정규화). 이 경로와 그 아래에서 시작한 세션이 시험 기록이다 */
  workspace: string;
  /** 첫 안내에 넣은 표식(복구용) */
  marker: string;
  registeredAt: string;
  /** 첫 thread.started의 실제 ID. 그 전에 끊겼으면 null이다 */
  threadId: string | null;
  /** 문항이 끝난(제출을 고정한) 시각. 그 뒤에 같은 스레드가 쓰였으면 일반 사용과 섞인 것이다 */
  endedAt: string | null;
  /** 문항이 끝났을 때 그 스레드 기록 파일의 바이트(종료 지문). 나중에 이보다 커졌으면 같은 스레드를 이어 쓴 것이다 */
  endBytes: number | null;
  /** 끝났을 때 기록 앞부분(endBytes까지)의 SHA-256. 이것이 맞을 때만 뒤를 일반 재개로 나눈다 */
  endDigest?: string | null;
  /** Claude 문항을 띄우기 직전 전역 집계의 모습. 없으면(Codex 문항, 이 칸 전의 기록) 시험 구간에 바뀐 집계 시각을 가르지 못한다 */
  usageBefore?: UsageSnapshot;
}

/** Claude Code 전역 집계(~/.claude.json의 skillUsage·pluginUsage)의 모습. 열쇠는 집계 이름의 지문(SHA-256)이고 값은 마지막 사용 시각(시각을 읽을 수 없으면 null)이다 */
export interface UsageSnapshot {
  /** 집계 파일을 읽은 상태. ok와 missing(파일 없음)일 때만 아래 열쇠가 그때의 전부다 */
  status: "ok" | "missing" | "unparsable" | "unreadable";
  skills: Record<string, number | null>;
  plugins: Record<string, number | null>;
}

export interface OriginRecord {
  examId: string;
  tool: PracticeTool;
  entries: OriginEntry[];
}

const originsDir = (stateDir: string): string => join(practiceDir(stateDir), "origins");
const originPath = (stateDir: string, examId: string): string => join(originsDir(stateDir), `${examId}.json`);

const SNAPSHOT_STATUS: ReadonlySet<string> = new Set(["ok", "missing", "unparsable", "unreadable"]);
const isTimes = (value: unknown): value is Record<string, number | null> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.entries(value).every(([key, at]) => /^[0-9a-f]{64}$/.test(key) && (at === null || isDateMs(at)));
const isSnapshot = (value: unknown): value is UsageSnapshot => {
  const snapshot = value as UsageSnapshot | null;
  return typeof snapshot === "object" && snapshot !== null && SNAPSHOT_STATUS.has(snapshot.status) && isTimes(snapshot.skills) && isTimes(snapshot.plugins);
};

const isEntry = (value: unknown): value is OriginEntry => {
  const entry = value as OriginEntry | null;
  return (
    typeof entry === "object" && entry !== null && isItemKey(entry.item) && typeof entry.workspace === "string" && typeof entry.marker === "string" && typeof entry.registeredAt === "string" &&
    (entry.threadId === null || typeof entry.threadId === "string") && (entry.endedAt === null || typeof entry.endedAt === "string") &&
    (entry.endBytes === undefined || entry.endBytes === null || (Number.isInteger(entry.endBytes) && entry.endBytes >= 0)) &&
    (entry.endDigest === undefined || entry.endDigest === null || (typeof entry.endDigest === "string" && /^[0-9a-f]{64}$/.test(entry.endDigest))) &&
    (entry.usageBefore === undefined || isSnapshot(entry.usageBefore))
  );
};

async function readRecord(stateDir: string, examId: string): Promise<OriginRecord | "missing" | "broken"> {
  let text: string;
  try {
    text = await readFile(originPath(stateDir, examId), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "broken";
  }
  try {
    const value = JSON.parse(text) as OriginRecord;
    return value?.examId === examId && isPracticeTool(value.tool) && Array.isArray(value.entries) && value.entries.every(isEntry) ? value : "broken";
  } catch {
    return "broken";
  }
}

async function update(stateDir: string, examId: string, change: (record: OriginRecord) => OriginRecord, tool?: PracticeTool): Promise<void> {
  if (!isPracticeId(examId)) throw new Error("invalid exam id");
  const current = await readRecord(stateDir, examId);
  if (current === "broken") throw new Error("origin record broken");
  if (current === "missing" && tool === undefined) throw new Error("origin record missing");
  if (current !== "missing" && tool !== undefined && current.tool !== tool) throw new Error("origin tool mismatch");
  const next = change(current === "missing" ? { examId, tool: tool!, entries: [] } : current);
  await mkdir(originsDir(stateDir), { recursive: true });
  await writeDurable(originPath(stateDir, examId), `${JSON.stringify(next, null, 2)}\n`);
}

/** 등록부 문항 하나를 가리키는 열쇠(시험 번호·문항·회차). 시험 기록에서 찾은 사용 근거를 그 문항에 잇는다 */
export const originEntryKey = (examId: string, entry: Pick<OriginEntry, "item" | "round">): string => `${examId}/${entry.item}/${entry.round ?? 1}`;

/** 응시 CLI를 띄우기 전에 문항을 등록한다(같은 문항은 다시 등록해도 하나다) */
const sameSlot =(entry: OriginEntry, item: PracticeItemKey, round: number): boolean => entry.item === item && (entry.round ?? 1) === round;

export async function registerOrigin(stateDir: string, examId: string, entry: Omit<OriginEntry, "threadId" | "endedAt" | "endBytes" | "workspace"> & { workspace: string }, tool: PracticeTool = "codex", threadId: string | null = null): Promise<void> {
  const round = entry.round ?? 1;
  await update(stateDir, examId, (record) => ({
    ...record,
    entries: [...record.entries.filter((old) => !sameSlot(old, entry.item, round)), { ...entry, round, workspace: normalizePath(entry.workspace), threadId, endedAt: null, endBytes: null }],
  }), tool);
}

/** 첫 thread.started의 실제 ID를 보강한다 */
export async function attachThread(stateDir: string, examId: string, item: PracticeItemKey, threadId: string, round = 1): Promise<void> {
  await update(stateDir, examId, (record) => ({ ...record, entries: record.entries.map((entry) => (sameSlot(entry, item, round) && entry.threadId === null ? { ...entry, threadId } : entry)) }));
}

/** 문항이 끝난 시각과 그때 스레드 기록 파일의 바이트(알면)를 적는다 */
export async function finishOrigin(stateDir: string, examId: string, item: PracticeItemKey, endedAt: string, end: { bytes: number; digest: string } | null = null, round = 1): Promise<void> {
  const endBytes = end?.bytes ?? null;
  const endDigest = end?.digest ?? null;
  await update(stateDir, examId, (record) => ({ ...record, entries: record.entries.map((entry) => (sameSlot(entry, item, round) ? { ...entry, endedAt, endBytes, endDigest } : entry)) }));
}

export interface OriginIndex {
  records: OriginRecord[];
  /** 읽지 못하거나 모양이 틀린 등록부(시험 번호). 하나라도 있으면 귀속이 불명이다 */
  broken: string[];
}

/** 등록부를 읽기만 한다. 폴더가 없으면 빈 것이고 아무것도 만들지 않는다 */
export async function readOrigins(stateDir: string): Promise<OriginIndex> {
  let names: string[];
  try {
    names = await readdir(originsDir(stateDir));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { records: [], broken: [] } : { records: [], broken: ["list"] };
  }
  const records: OriginRecord[] = [];
  const broken: string[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const examId = name.slice(0, -5);
    if (!isPracticeId(examId)) continue;
    const record = await readRecord(stateDir, examId);
    if (typeof record === "string") broken.push(examId);
    else records.push(record);
  }
  return { records, broken };
}

/** Codex 수집기에 넘기는 시험 기록 가르기 */
export interface CodexExclusion {
  /** 시험 세션의 스레드 ID(기록 파일 이름의 식별자) */
  threadIds: ReadonlySet<string>;
  /** 시험 문항 폴더(정규화). 스레드 ID를 등록하기 전에 끊긴 세션은 읽은 cwd로 가른다 */
  workspaces: readonly string[];
  /** 스레드마다 문항이 끝난 시각(ms). 없으면 아직 진행 중이다 */
  endedAtMs: ReadonlyMap<string, number>;
  /** 스레드마다 문항이 끝났을 때 기록 파일의 바이트. 있으면 시각 대신 이것으로 이어 쓰기를 판단한다 */
  endBytes?: ReadonlyMap<string, number>;
  /** 스레드마다 끝났을 때 앞부분의 SHA-256. 지금 앞부분이 이와 다르면 경계를 믿지 않고 귀속 불명이다 */
  endDigest?: ReadonlyMap<string, string>;
  /** 문항 폴더마다 등록한 시각(ms). 그보다 먼저 시작한 세션은 같은 폴더여도 시험이 아니다 */
  workspaceSince?: ReadonlyMap<string, number>;
  /** 첫 안내에 넣은 표식. cwd가 없는 기록은 이것으로 가른다 */
  markers?: readonly string[];
}

export function codexExclusion(index: OriginIndex): CodexExclusion {
  const threadIds = new Set<string>();
  const workspaces: string[] = [];
  const endedAtMs = new Map<string, number>();
  const endBytes = new Map<string, number>();
  const endDigest = new Map<string, string>();
  const workspaceSince = new Map<string, number>();
  const markers: string[] = [];
  for (const record of index.records) {
    if (record.tool !== "codex") continue;
    for (const entry of record.entries) {
      workspaces.push(entry.workspace);
      const since = Date.parse(entry.registeredAt);
      if (Number.isFinite(since)) workspaceSince.set(entry.workspace, since);
      if (entry.marker !== "") markers.push(entry.marker);
      if (entry.threadId === null) continue;
      threadIds.add(entry.threadId);
      // 바이트는 늘 넘기고 지문은 있을 때만 넘긴다. 지문이 없으면 커진 기록을 나누지 않고 귀속 불명으로 본다
      if (typeof entry.endBytes === "number") endBytes.set(entry.threadId, entry.endBytes);
      if (typeof entry.endBytes === "number" && typeof entry.endDigest === "string") endDigest.set(entry.threadId, entry.endDigest);
      const ended = entry.endedAt === null ? Number.NaN : Date.parse(entry.endedAt);
      if (Number.isFinite(ended)) endedAtMs.set(entry.threadId, ended);
    }
  }
  return { threadIds, workspaces, endedAtMs, endBytes, endDigest, workspaceSince, markers };
}

/** cwd가 든 시험 문항 폴더(정확한 경계로 본다). 없으면 null이다 */
export function workspaceOf(cwd: string | null, workspaces: readonly string[]): string | null {
  if (cwd === null) return null;
  const path = normalizePath(cwd);
  return workspaces.find((root) => path === root || path.startsWith(`${root}/`)) ?? null;
}

/** cwd가 시험 문항 폴더이거나 그 아래인지 */
export function insideWorkspace(cwd: string | null, workspaces: readonly string[]): boolean {
  return workspaceOf(cwd, workspaces) !== null;
}
