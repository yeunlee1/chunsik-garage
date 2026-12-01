// 2교시 상태 폴더(~/.chunsik-garage/practice)의 계획·회차·문항 기록과 중복 시작 방지, 소유자 확인 잠금
import { createHash, randomBytes } from "node:crypto";
import { link, mkdir, open, readdir, readFile, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isAlive, writeDurable } from "../tune/work.ts";
import { planIdOf } from "../tune/plan.ts";
import { isItemKey } from "./item-keys.ts";
import {
  ACTIVE_EXAM_PHASES,
  EXAM_SCHEMA,
  type ExamRecord,
  type ItemRecord,
  type PlanConditions,
  type PlanRecord,
} from "./types.ts";

export const PRACTICE_DIR = "practice";
/** 계획·시험 번호의 꼴. 경로로 쓰이는 글이라 이 꼴만 받는다 */
export const PRACTICE_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{6}$/;

export interface PracticeClock {
  nowMs: number;
  /** 번호 끝의 6자리 16진수. 없으면 무작위다 */
  random?: () => string;
}

export const practiceDir = (stateDir: string): string => join(stateDir, PRACTICE_DIR);
const plansDir = (stateDir: string): string => join(practiceDir(stateDir), "plans");
const examsDir = (stateDir: string): string => join(practiceDir(stateDir), "exams");
const startsDir = (stateDir: string): string => join(practiceDir(stateDir), "starts");
export const planPath = (stateDir: string, planId: string): string => join(plansDir(stateDir), `${planId}.json`);
export const examDir = (stateDir: string, examId: string): string => join(examsDir(stateDir), examId);
const examPath = (stateDir: string, examId: string): string => join(examDir(stateDir, examId), "exam.json");
const itemsDir = (stateDir: string, examId: string): string => join(examDir(stateDir, examId), "items");
/** 계획 번호와 시험 번호를 잇는 연결. 배타 생성으로 한 번만 생긴다 */
export const startLinkPath = (stateDir: string, planId: string): string => join(startsDir(stateDir), `${planId}.json`);

export const isPracticeId = (value: unknown): value is string => typeof value === "string" && PRACTICE_ID.test(value);

export function newPracticeId(clock: PracticeClock): string {
  return planIdOf(clock.nowMs, clock.random?.() ?? randomBytes(3).toString("hex"));
}

const iso = (clock: PracticeClock): string => new Date(clock.nowMs).toISOString();

/** 지문에 넣을 조건만 정해진 칸으로 다시 만든다. 모르는 칸(원래 설정 글, 인증값 등)은 버린다 */
export function pickConditions(input: PlanConditions): PlanConditions {
  const executable = input.executable;
  return {
    os: String(input.os),
    tool: input.tool,
    executable: {
      path: String(executable.path),
      version: executable.version ?? null,
      fingerprint: executable.fingerprint ?? null,
      shellArgs: executable.shellArgs.map(String),
    },
    configFingerprint: input.configFingerprint ?? null,
    permissions: input.permissions ?? null,
    costCap: input.costCap === null ? null : { currency: String(input.costCap.currency), amount: Number(input.costCap.amount) },
    suiteVersion: String(input.suiteVersion),
    examRulesVersion: String(input.examRulesVersion),
    runs: Number(input.runs),
    lang: input.lang,
    retestOf: input.retestOf ?? null,
  };
}

/** 정해진 칸의 차례대로 묶은 글의 sha256. 같은 조건이면 같고 하나라도 다르면 달라진다 */
export function planFingerprint(conditions: PlanConditions): string {
  return createHash("sha256").update(JSON.stringify(pickConditions(conditions))).digest("hex");
}

async function readJson(path: string): Promise<{ status: "ok"; value: unknown } | { status: "missing" } | { status: "broken" }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    return { status: "broken" };
  }
  try {
    return { status: "ok", value: JSON.parse(text) as unknown };
  } catch {
    return { status: "broken" };
  }
}

const isPlan = (value: unknown, planId: string): value is PlanRecord => {
  const plan = value as PlanRecord | null;
  return typeof plan === "object" && plan !== null && plan.planId === planId && typeof plan.fingerprint === "string" && typeof plan.conditions === "object" && plan.conditions !== null && typeof plan.approvals === "object" && plan.approvals !== null;
};

const isExam = (value: unknown, examId: string): value is ExamRecord => {
  const exam = value as ExamRecord | null;
  return typeof exam === "object" && exam !== null && exam.examId === examId && isPracticeId(exam.planId) && typeof exam.phase === "string";
};

export async function loadPlan(stateDir: string, planId: string): Promise<PlanRecord | null> {
  if (!isPracticeId(planId)) return null;
  const read = await readJson(planPath(stateDir, planId));
  return read.status === "ok" && isPlan(read.value, planId) ? read.value : null;
}

export async function savePlan(stateDir: string, plan: PlanRecord): Promise<void> {
  if (!isPracticeId(plan.planId)) throw new Error("invalid plan id");
  await mkdir(plansDir(stateDir), { recursive: true });
  const record: PlanRecord = {
    examSchema: EXAM_SCHEMA,
    planId: plan.planId,
    createdAt: plan.createdAt,
    fingerprint: plan.fingerprint,
    conditions: pickConditions(plan.conditions),
    approvals: { policy: plan.approvals.policy, start: plan.approvals.start },
    supersededBy: plan.supersededBy,
  };
  await writeDurable(planPath(stateDir, plan.planId), `${JSON.stringify(record, null, 2)}\n`);
}

/** 새 계획을 만든다. 승인은 비어 있다 */
export async function createPlan(stateDir: string, conditions: PlanConditions, clock: PracticeClock): Promise<PlanRecord> {
  const picked = pickConditions(conditions);
  const plan: PlanRecord = {
    examSchema: EXAM_SCHEMA,
    planId: newPracticeId(clock),
    createdAt: iso(clock),
    fingerprint: planFingerprint(picked),
    conditions: picked,
    approvals: { policy: null, start: null },
    supersededBy: null,
  };
  await savePlan(stateDir, plan);
  return plan;
}

export type ApproveOutcome = "approved" | "stale" | "superseded" | "invalid" | "missing";

/** 사람이 승인한 단계를 계획에 적는다. 승인한 때의 지문이 계획 지문과 같을 때만 붙는다 */
export async function approvePlan(stateDir: string, planId: string, stage: "policy" | "start", fingerprint: string, clock: PracticeClock): Promise<ApproveOutcome> {
  if (!isPracticeId(planId)) return "invalid";
  const plan = await loadPlan(stateDir, planId);
  if (plan === null) return "missing";
  if (plan.supersededBy !== null) return "superseded";
  if (plan.fingerprint !== fingerprint) return "stale";
  plan.approvals[stage] = { at: iso(clock), fingerprint };
  await savePlan(stateDir, plan);
  return "approved";
}

export async function loadExam(stateDir: string, examId: string): Promise<ExamRecord | null> {
  if (!isPracticeId(examId)) return null;
  const read = await readJson(examPath(stateDir, examId));
  return read.status === "ok" && isExam(read.value, examId) ? read.value : null;
}

export async function saveExam(stateDir: string, exam: ExamRecord): Promise<void> {
  if (!isPracticeId(exam.examId)) throw new Error("invalid exam id");
  await mkdir(examDir(stateDir, exam.examId), { recursive: true });
  await writeDurable(examPath(stateDir, exam.examId), `${JSON.stringify(exam, null, 2)}\n`);
}

/** 시험 기록을 읽어 고쳐 다시 쓴다. 없거나 깨졌으면 null이다 */
export async function updateExam(stateDir: string, examId: string, change: (exam: ExamRecord) => ExamRecord): Promise<ExamRecord | null> {
  const exam = await loadExam(stateDir, examId);
  if (exam === null) return null;
  const next = change(exam);
  await saveExam(stateDir, next);
  return next;
}

export async function saveItem(stateDir: string, item: ItemRecord): Promise<void> {
  if (!isPracticeId(item.examId) || !isItemKey(item.key)) throw new Error("invalid item");
  await mkdir(itemsDir(stateDir, item.examId), { recursive: true });
  await writeDurable(join(itemsDir(stateDir, item.examId), `${item.key}.json`), `${JSON.stringify(item, null, 2)}\n`);
}

/** 문항 기록 전부(열쇠 차례). 풀리지 않는 것은 건너뛴다 */
export async function loadItems(stateDir: string, examId: string): Promise<ItemRecord[]> {
  if (!isPracticeId(examId)) return [];
  let names: string[];
  try {
    names = await readdir(itemsDir(stateDir, examId));
  } catch {
    return [];
  }
  const items: ItemRecord[] = [];
  for (const name of names.sort()) {
    const key = name.endsWith(".json") ? name.slice(0, -5) : "";
    if (!isItemKey(key)) continue;
    const read = await readJson(join(itemsDir(stateDir, examId), name));
    if (read.status !== "ok") continue;
    const item = read.value as ItemRecord;
    if (item?.examId === examId && item.key === key) items.push(item);
  }
  return items;
}

async function listIds(path: string, suffix: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(path);
  } catch {
    return [];
  }
  return names
    .map((name) => (suffix === "" ? name : name.endsWith(suffix) ? name.slice(0, -suffix.length) : ""))
    .filter(isPracticeId)
    .sort();
}

export interface PracticeIndex {
  plans: PlanRecord[];
  exams: ExamRecord[];
}

/** 계획과 시험 기록을 읽기만 한다. 폴더가 없어도 아무것도 만들지 않는다 */
export async function readPracticeIndex(stateDir: string): Promise<PracticeIndex> {
  const plans: PlanRecord[] = [];
  for (const id of await listIds(plansDir(stateDir), ".json")) {
    const plan = await loadPlan(stateDir, id);
    if (plan !== null) plans.push(plan);
  }
  const exams: ExamRecord[] = [];
  for (const id of await listIds(examsDir(stateDir), "")) {
    const exam = await loadExam(stateDir, id);
    if (exam !== null) exams.push(exam);
  }
  return { plans, exams };
}

export interface PracticeLock {
  release(): Promise<void>;
}

export interface LockOptions {
  /** 잡을 때까지 기다리는 시간. 0이면 한 번만 해 본다 */
  waitMs?: number;
  alive?: (pid: number) => boolean;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 2교시 잠금(practice/lock)을 잡는다. 내용에 프로세스 번호와 무작위 표식을 적고, 풀 때 표식이 자기 것일 때만 지운다.
 * 끝난 프로세스가 남긴 잠금은 지우고 다시 잡는다. 읽지 못하는 잠금은 살아 있는 것으로 본다.
 */
export async function takePracticeLock(stateDir: string, options: LockOptions = {}): Promise<PracticeLock | null> {
  const alive = options.alive ?? isAlive;
  const path = join(practiceDir(stateDir), "lock");
  const token = randomBytes(16).toString("hex");
  const deadline = Date.now() + (options.waitMs ?? 3000);
  await mkdir(practiceDir(stateDir), { recursive: true });
  for (;;) {
    try {
      const handle = await open(path, "wx");
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
      } finally {
        await handle.close();
      }
      return {
        release: async () => {
          const read = await readJson(path);
          if (read.status === "ok" && (read.value as { token?: unknown })?.token === token) await unlink(path).catch(() => undefined);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const read = await readJson(path);
    if (read.status === "ok") {
      const pid = (read.value as { pid?: unknown })?.pid;
      if (typeof pid === "number" && !alive(pid)) {
        await unlink(path).catch(() => undefined);
        continue;
      }
    }
    if (Date.now() >= deadline) return null;
    await delay(15);
  }
}

export type StartOutcome =
  | { status: "started"; examId: string; created: boolean }
  | { status: "busy"; examId: string }
  | { status: "broken"; examId: string | null }
  | { status: "invalid" | "missing" | "not_approved" | "consent_required" | "superseded" | "locked" };

export interface StartRequest {
  planId: string;
  /** 지금 다시 계산한 계획 지문 */
  fingerprint: string;
}

/** 연결 글을 임시 파일에 다 쓴 뒤 하드 링크로 배타 게시한다. 이미 있으면 false다(같은 볼륨이라 반쯤 쓴 연결이 보이지 않는다) */
async function publishExclusive(path: string, data: string): Promise<boolean> {
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeDurable(temporary, data);
  try {
    await link(temporary, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * 확정한 계획으로 시험 번호를 받는다. 같은 계획은 언제 불러도 같은 번호를 돌려준다(created=false).
 * 순서는 잠금 → 계획·승인·지문 확인 → 다른 활성 시험 확인 → 계획과 번호의 연결 배타 게시 → 시험 기록(예약) 쓰기다.
 * 연결만 남고 시험 기록이 없으면(번호를 붙인 직후 끊김) 그 번호로 예약 하나를 만든다. 깨진 시험 기록은 덮어쓰지 않는다.
 */
export async function startExam(stateDir: string, request: StartRequest, clock: PracticeClock, options: LockOptions = {}): Promise<StartOutcome> {
  if (!isPracticeId(request.planId)) return { status: "invalid" };
  const plan = await loadPlan(stateDir, request.planId);
  if (plan === null) return { status: "missing" };
  if (plan.supersededBy !== null) return { status: "superseded" };
  if (plan.approvals.start === null || plan.approvals.start.fingerprint !== plan.fingerprint) return { status: "not_approved" };
  if (request.fingerprint !== plan.fingerprint) return { status: "consent_required" };
  const lock = await takePracticeLock(stateDir, options);
  if (lock === null) return { status: "locked" };
  try {
    const linkPath = startLinkPath(stateDir, plan.planId);
    let linked = await readJson(linkPath);
    if (linked.status === "missing") {
      for (const exam of (await readPracticeIndex(stateDir)).exams) {
        if (exam.planId !== plan.planId && ACTIVE_EXAM_PHASES.includes(exam.phase)) return { status: "busy", examId: exam.examId };
      }
      await mkdir(startsDir(stateDir), { recursive: true });
      const examId = newPracticeId(clock);
      await publishExclusive(linkPath, `${JSON.stringify({ planId: plan.planId, examId, fingerprint: plan.fingerprint })}\n`);
      linked = await readJson(linkPath);
    }
    if (linked.status !== "ok") return { status: "broken", examId: null };
    const value = linked.value as { planId?: unknown; examId?: unknown; fingerprint?: unknown };
    if (value?.planId !== plan.planId || !isPracticeId(value.examId) || value.fingerprint !== plan.fingerprint) return { status: "broken", examId: null };
    const examId = value.examId;
    const existing = await readJson(examPath(stateDir, examId));
    if (existing.status === "ok") return isExam(existing.value, examId) ? { status: "started", examId, created: false } : { status: "broken", examId };
    if (existing.status === "broken") return { status: "broken", examId };
    await saveExam(stateDir, {
      examSchema: EXAM_SCHEMA,
      examId,
      planId: plan.planId,
      planFingerprint: plan.fingerprint,
      createdAt: iso(clock),
      phase: "reserved",
      cancelRequestedAt: null,
      finishedAt: null,
      reason: null,
    });
    return { status: "started", examId, created: true };
  } finally {
    await lock.release();
  }
}
