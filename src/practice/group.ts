// 2교시 접수의 도구별 계획·회차 연결과 상태를 보관한다
import { lstat, mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { writeDurable } from "../tune/work.ts";
import { SUMMARY_KEEP_MS } from "./result.ts";
import { isPracticeId, newPracticeId, practiceDir, takeFileLock } from "./state.ts";
import { isPracticeTool, type PracticeLang, type PracticeTool } from "./types.ts";

export const isGroupId = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("g-") && isPracticeId(value.slice(2));

export interface GroupRow {
  tool: PracticeTool;
  initialPlanId: string;
  planId: string;
  examId: string | null;
  status: string;
  reason: string | null;
}

export interface PracticeGroup {
  groupSchema: 1;
  groupId: string;
  createdAt: string;
  lang: PracticeLang;
  rows: GroupRow[];
}

const groupsDir = (stateDir: string): string => join(practiceDir(stateDir), "groups");
export const groupDir = (stateDir: string, groupId: string): string => join(groupsDir(stateDir), groupId);
export const groupReportPath = (stateDir: string, groupId: string): string => join(groupDir(stateDir, groupId), "report.html");
const groupPath = (stateDir: string, groupId: string): string => join(groupDir(stateDir, groupId), "group.json");
export const newGroupId = (nowMs: number): string => "g-" + newPracticeId({ nowMs });

export async function loadGroup(stateDir: string, id: string): Promise<PracticeGroup | null> {
  if (!isGroupId(id)) return null;
  try {
    const doc = JSON.parse(await readFile(groupPath(stateDir, id), "utf8")) as PracticeGroup;
    if (doc?.groupSchema !== 1 || doc.groupId !== id || !Number.isFinite(Date.parse(doc.createdAt)) || !["en", "ko"].includes(doc.lang)) return null;
    if (!Array.isArray(doc.rows) || doc.rows.length < 1 || doc.rows.length > 2 || new Set(doc.rows.map(row => row.tool)).size !== doc.rows.length) return null;
    if (!doc.rows.every(row => isPracticeTool(row.tool) && isPracticeId(row.initialPlanId) && isPracticeId(row.planId) && (row.examId === null || isPracticeId(row.examId)) && typeof row.status === "string" && (row.reason === null || typeof row.reason === "string"))) return null;
    return doc;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof SyntaxError || error instanceof TypeError) return null;
    throw error;
  }
}

export async function createGroup(stateDir: string, group: PracticeGroup): Promise<void> {
  if (!isGroupId(group.groupId)) throw new Error("invalid group");
  await mkdir(groupsDir(stateDir), { recursive: true });
  await mkdir(groupDir(stateDir, group.groupId));
  await writeDurable(groupPath(stateDir, group.groupId), JSON.stringify(group) + "\n");
}

/** 잠금 안에서 갱신한다. 사용자 동의와 자식 실행은 이 함수 밖에서 한다. */
export async function updateGroupRows(stateDir: string, groupId: string, update: (rows: GroupRow[]) => GroupRow[]): Promise<PracticeGroup | null> {
  if (!isGroupId(groupId)) return null;
  const lock = await takeFileLock(join(groupDir(stateDir, groupId), "group.lock"), { waitMs: 3000 });
  if (lock === null) return null;
  try {
    const old = await loadGroup(stateDir, groupId);
    if (old === null || !(await lock.held())) return null;
    const next = { ...old, rows: update(old.rows) };
    await writeDurable(groupPath(stateDir, groupId), JSON.stringify(next) + "\n");
    return next;
  } finally {
    await lock.release();
  }
}

export async function listGroups(stateDir: string): Promise<PracticeGroup[]> {
  let names: string[];
  try {
    names = await readdir(groupsDir(stateDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const records = await Promise.all(names.filter(isGroupId).sort().reverse().map(id => loadGroup(stateDir, id)));
  return records.filter((record): record is PracticeGroup => record !== null);
}

export async function latestGroupWithReport(stateDir: string, nowMs: number): Promise<string | null> {
  for (const group of await listGroups(stateDir)) {
    if (nowMs >= Date.parse(group.createdAt) + SUMMARY_KEEP_MS) continue;
    const path = groupReportPath(stateDir, group.groupId);
    if ((await lstat(path).catch(() => null))?.isFile()) return group.groupId;
  }
  return null;
}
