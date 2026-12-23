// 2교시 접수의 도구별 계획·회차 연결과 상태를 보관한다
import { join } from "node:path";
import { mkdir, readdir } from "../state/held.ts";
import { writeDurable } from "../tune/work.ts";
import { DAMAGED, isPracticeId, newPracticeId, practiceDir, readRecord, settled, takeFileLock, type PracticeIndex, type RecordRead } from "./state.ts";
import { ACTIVE_EXAM_PHASES, isPracticeTool, type PracticeLang, type PracticeTool } from "./types.ts";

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

/**
 * 끝나지 않은 시험을 보거나 취소할 때 쓰는 번호(접수에 속하면 접수 번호). 없으면 null이다.
 * waiting을 주면 그 접수의 행이 기다리는 다른 회차를 찾는다. 이때는 번호를 붙인 직후 끊긴 예약도 새 시작을 막으므로 함께 본다
 */
export async function activeExamId(stateDir: string, index: PracticeIndex, waiting: string | null = null): Promise<string | null> {
  for (const exam of waiting === null ? index.exams : [...index.exams, ...index.reserved]) {
    if (!ACTIVE_EXAM_PHASES.includes(exam.phase)) continue;
    const groupId = index.plans.find((plan) => plan.planId === exam.planId)?.conditions.groupId;
    if (waiting === null || groupId !== waiting) return isGroupId(groupId) && !(await groupLost(stateDir, groupId)) ? groupId : exam.examId;
  }
  return null;
}

const isGroup = (value: unknown, id: string): value is PracticeGroup => {
  const doc = value as PracticeGroup;
  if (doc.groupSchema !== 1 || doc.groupId !== id || !Number.isFinite(Date.parse(doc.createdAt)) || !["en", "ko"].includes(doc.lang)) return false;
  if (!Array.isArray(doc.rows) || doc.rows.length < 1 || doc.rows.length > 2 || new Set(doc.rows.map(row => row.tool)).size !== doc.rows.length) return false;
  return doc.rows.every(row => isPracticeTool(row.tool) && isPracticeId(row.initialPlanId) && isPracticeId(row.planId) && (row.examId === null || isPracticeId(row.examId)) && typeof row.status === "string" && (row.reason === null || typeof row.reason === "string"));
};

const readGroup = (stateDir: string, id: string): Promise<RecordRead<PracticeGroup>> => readRecord(groupPath(stateDir, id), (value): value is PracticeGroup => isGroup(value, id));

/** 접수를 읽는다. 없거나 깨졌으면 null이고, 지금 읽지 못하면 RecordUnread를 낸다 */
export const loadGroup = async (stateDir: string, id: string): Promise<PracticeGroup | null> => (isGroupId(id) ? settled(await readGroup(stateDir, id)) : null);

/** 접수 기록이 없거나 내용이 깨졌는가. 그 접수의 명령은 모두 missing이므로 회차 번호로 보고 취소하게 한다. 지금 읽지 못하는 것뿐이면 거짓이다 */
export async function groupLost(stateDir: string, id: string): Promise<boolean> {
  const read = await readGroup(stateDir, id);
  return read.status === "missing" || (read.status === "broken" && read.code === DAMAGED);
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

export interface GroupIndex {
  groups: PracticeGroup[];
  /** 접수 기록이 없거나 깨진 접수의 번호 */
  lost: string[];
  /** 지금 읽지 못한 접수의 번호와 오류 코드 */
  unread: Map<string, string>;
}

/** 접수를 새것부터 모두 읽는다. 목록을 읽지 못하면 오류를 낸다 */
export async function readGroups(stateDir: string): Promise<GroupIndex> {
  let names: string[];
  try {
    names = await readdir(groupsDir(stateDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { groups: [], lost: [], unread: new Map() };
    throw error;
  }
  const index: GroupIndex = { groups: [], lost: [], unread: new Map() };
  for (const id of names.filter(isGroupId).sort().reverse()) {
    const read = await readGroup(stateDir, id);
    if (read.status === "ok") index.groups.push(read.value);
    else if (read.status === "broken" && read.code !== DAMAGED) index.unread.set(id, read.code);
    else index.lost.push(id);
  }
  return index;
}
