// 2교시 상태 폴더(~/.chunsik-garage/practice)의 계획·회차·문항 기록과 중복 시작 방지, 소유자 확인 잠금
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { link, mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, waitLimit } from "../state/held.ts";
import { isAlive, writeDurable } from "../tune/work.ts";
import { planIdOf } from "../tune/plan.ts";
import { isItemKey, type PracticeItemKey } from "./item-keys.ts";
import {
  ACTIVE_EXAM_PHASES,
  EXAM_SCHEMA,
  type Approval,
  type ExamPhase,
  type ExamRecord,
  type ItemRecord,
  type PlanConditions,
  type PlanRecord,
} from "./types.ts";

export const PRACTICE_DIR = "practice";
/** 계획·시험 번호의 꼴. 경로로 쓰이는 글이라 이 꼴만 받는다 */
export const PRACTICE_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{6}$/;
/** 내용을 읽을 수 없는 잠금·표시는 이보다 오래됐을 때만 버려진 것으로 본다(게시는 내용을 다 쓴 뒤라 정상 주인의 것은 늘 읽힌다) */
export const LOCK_STALE_MS = 10 * 60_000;
/** 잠금을 기다리는 기본 한도 */
const LOCK_WAIT_MS = 3000;

const EXAM_PHASES: readonly ExamPhase[] = ["reserved", "running", "grading", "done", "cancelled", "unmeasured"];
const SHA256 = /^[0-9a-f]{64}$/;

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

/** 번호를 만든다. 두 번째부터는 주입한 난수가 아니라 진짜 무작위 값을 쓴다(같은 값이 겹쳐 되풀이되지 않게) */
export function newPracticeId(clock: PracticeClock, attempt = 0): string {
  const given = attempt === 0 ? clock.random?.() : undefined;
  const random = typeof given === "string" && /^[0-9a-f]{6}$/.test(given) ? given : randomBytes(3).toString("hex");
  const id = planIdOf(clock.nowMs, random);
  if (!isPracticeId(id)) throw new Error("invalid generated id");
  return id;
}

const iso = (clock: PracticeClock): string => new Date(clock.nowMs).toISOString();

/** 지문에 넣을 조건만 정해진 칸으로 다시 만든다. 모르는 칸(원래 설정 글, 인증값 등)은 버린다 */
export function pickConditions(input: PlanConditions): PlanConditions {
  const executable = input.executable;
  return {
    os: String(input.os),
    tool: input.tool,
    ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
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
    policy: input.policy?.status === "checked" ? { status: "checked", fingerprint: input.policy.fingerprint ?? null } : { status: "pending", fingerprint: null },
  };
}

/** 정해진 칸의 차례대로 묶은 글의 sha256. 같은 조건이면 같고 하나라도 다르면 달라진다 */
export function planFingerprint(conditions: PlanConditions): string {
  return createHash("sha256").update(JSON.stringify(pickConditions(conditions))).digest("hex");
}

/** 파일은 있는데 이 프로그램이 쓴 내용이 아닐 때의 코드. 다시 읽어도 풀리지 않는다 */
export const DAMAGED = "damaged";

/**
 * 기록 하나를 읽은 결과. broken은 파일이 있는데 쓰지 못하는 것이고 code가 까닭이다. DAMAGED면 내용이 깨진 것, 그 밖은 지금 읽지 못한 오류 코드다(다른 프로그램이 쥐고 있는 것 따위라 뒤에 풀릴 수 있다).
 * 읽지 못한 것을 없는 것으로 보면 진행 중인 시험을 지우거나 한 번뿐인 재시험을 두 번 쓰게 된다. 부르는 쪽은 missing과 늘 가른다
 */
export type RecordRead<T> = { status: "ok"; value: T } | { status: "missing" } | { status: "broken"; code: string };

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? "unknown";

/** 기록이 있는데 지금 읽지 못했다(다른 프로그램이 쥐고 있는 것 따위). 없는 것으로 다루지 않게 오류로 낸다. code는 RecordRead의 것이다 */
export class RecordUnread extends Error {
  constructor(readonly code: string) {
    super("record unreadable");
  }
}

/** 읽은 기록. 없거나 내용이 깨졌으면 null이고, 지금 읽지 못한 것이면 RecordUnread를 낸다 */
export function settled<T>(read: RecordRead<T>): T | null {
  if (read.status === "broken" && read.code !== DAMAGED) throw new RecordUnread(read.code);
  return read.status === "ok" ? read.value : null;
}

/** JSON 기록 하나를 읽는다. check는 이 프로그램이 쓴 모양인지 보고, 던져도 모양이 틀린 것으로 본다 */
export async function readRecord<T>(path: string, check: (value: unknown) => value is T): Promise<RecordRead<T>> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    return codeOf(error) === "ENOENT" ? { status: "missing" } : { status: "broken", code: codeOf(error) };
  }
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (check(value)) return { status: "ok", value };
  } catch {
    // 내용이 깨졌다
  }
  return { status: "broken", code: DAMAGED };
}

const isNullableString = (value: unknown): boolean => value === null || typeof value === "string";
/**
 * 이 프로그램이 쓰는 시각 모양(toISOString)인지. 바뀐 기록의 원문이 시각 칸으로 조회에 나가거나 취소 요청으로 읽히지 않게 한다.
 * 달력에 없는 날(2월 31일 같은 것)은 Date.parse가 다음 날로 넘겨 읽으므로, 다시 쓴 모양이 원문과 같을 때만 받는다
 */
const isIsoTime = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
};
const isNullableIsoTime = (value: unknown): boolean => value === null || isIsoTime(value);
const isApproval = (value: unknown): value is Approval | null =>
  value === null || (typeof value === "object" && typeof (value as Approval).at === "string" && typeof (value as Approval).fingerprint === "string");

const isNullableSha = (value: unknown): boolean => value === null || (typeof value === "string" && value !== "");

/** 저장된 조건의 자료형을 칸마다 본다 */
export function isConditions(value: unknown): value is PlanConditions {
  const c = value as PlanConditions | null;
  if (typeof c !== "object" || c === null || typeof c.os !== "string" || (c.tool !== "codex" && c.tool !== "claude-code")) return false;
  if (c.groupId !== undefined && (typeof c.groupId !== "string" || !c.groupId.startsWith("g-") || !isPracticeId(c.groupId.slice(2)))) return false;
  const e = c.executable as PlanConditions["executable"] | null;
  if (typeof e !== "object" || e === null || typeof e.path !== "string" || !isNullableString(e.version) || !isNullableSha(e.fingerprint)) return false;
  if (!Array.isArray(e.shellArgs) || !e.shellArgs.every((arg) => typeof arg === "string")) return false;
  if (!isNullableSha(c.configFingerprint) || !isNullableSha(c.permissions)) return false;
  if (c.costCap !== null && (typeof c.costCap !== "object" || typeof c.costCap.currency !== "string" || typeof c.costCap.amount !== "number" || !Number.isFinite(c.costCap.amount) || c.costCap.amount < 0)) return false;
  if (typeof c.suiteVersion !== "string" || typeof c.examRulesVersion !== "string") return false;
  if (!Number.isInteger(c.runs) || c.runs < 1 || c.runs > 3 || (c.lang !== "ko" && c.lang !== "en")) return false;
  if (typeof c.policy !== "object" || c.policy === null || (c.policy.status !== "pending" && c.policy.status !== "checked") || !isNullableSha(c.policy.fingerprint)) return false;
  return c.retestOf === null || isPracticeId(c.retestOf);
}

/** 계획 기록의 형식 버전·모양과, 저장된 조건으로 다시 계산한 지문이 저장된 지문과 같은지까지 본다 */
const isPlan = (value: unknown, planId: string): value is PlanRecord => {
  const plan = value as PlanRecord | null;
  if (typeof plan !== "object" || plan === null || plan.examSchema !== EXAM_SCHEMA || plan.planId !== planId || typeof plan.fingerprint !== "string" || !SHA256.test(plan.fingerprint)) return false;
  if (!isConditions(plan.conditions)) return false;
  if (typeof plan.createdAt !== "string" || !(plan.supersededBy === null || isPracticeId(plan.supersededBy))) return false;
  if (typeof plan.approvals !== "object" || plan.approvals === null || !("policy" in plan.approvals) || !("start" in plan.approvals)) return false;
  if (!isApproval(plan.approvals.policy) || !isApproval(plan.approvals.start)) return false;
  try {
    return planFingerprint(plan.conditions) === plan.fingerprint;
  } catch {
    return false;
  }
};

const isExam = (value: unknown, examId: string): value is ExamRecord => {
  const exam = value as ExamRecord | null;
  return (
    typeof exam === "object" && exam !== null && exam.examSchema === EXAM_SCHEMA && exam.examId === examId && isPracticeId(exam.planId) && typeof exam.planFingerprint === "string" && SHA256.test(exam.planFingerprint) &&
    isIsoTime(exam.createdAt) && EXAM_PHASES.includes(exam.phase) && isNullableIsoTime(exam.cancelRequestedAt) && isNullableIsoTime(exam.finishedAt) && isNullableString(exam.reason) && (exam.hiddenSeed === undefined || isNullableString(exam.hiddenSeed))
  );
};

export const readPlan = (stateDir: string, planId: string): Promise<RecordRead<PlanRecord>> => readRecord(planPath(stateDir, planId), (value): value is PlanRecord => isPlan(value, planId));

export const readExam = (stateDir: string, examId: string): Promise<RecordRead<ExamRecord>> => readRecord(examPath(stateDir, examId), (value): value is ExamRecord => isExam(value, examId));

export async function loadPlan(stateDir: string, planId: string): Promise<PlanRecord | null> {
  if (!isPracticeId(planId)) return null;
  const read = await readPlan(stateDir, planId);
  return read.status === "ok" ? read.value : null;
}

const planText = (plan: PlanRecord): string =>
  `${JSON.stringify(
    {
      examSchema: EXAM_SCHEMA,
      planId: plan.planId,
      createdAt: plan.createdAt,
      fingerprint: plan.fingerprint,
      conditions: pickConditions(plan.conditions),
      approvals: { policy: plan.approvals.policy, start: plan.approvals.start },
      supersededBy: plan.supersededBy,
    },
    null,
    2,
  )}\n`;

/** 있는 계획을 다시 쓴다(잠금 안에서 부른다) */
async function savePlan(stateDir: string, plan: PlanRecord): Promise<void> {
  if (!isPracticeId(plan.planId)) throw new Error("invalid plan id");
  await mkdir(plansDir(stateDir), { recursive: true });
  await writeDurable(planPath(stateDir, plan.planId), planText(plan));
}

/** 배타 게시를 하지 못했다. 코드는 까닭이 된 파일 오류의 것이다 */
class PublishFailed extends Error {
  readonly code: string;
  constructor(cause: unknown) {
    super("exclusive publish failed", { cause });
    this.code = codeOf(cause);
  }
}

/** 글을 임시 파일에 다 쓴 뒤 하드 링크로 배타 게시한다. 이미 있으면 false다(같은 볼륨이라 반쯤 쓴 파일이 보이지 않는다) */
async function publishExclusive(path: string, data: string): Promise<boolean> {
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeDurable(temporary, data);
  try {
    await link(temporary, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw new PublishFailed(error);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** 새 계획을 만든다. 승인은 비어 있다. 같은 번호의 계획이 이미 있으면 덮지 않고 새 번호를 만든다 */
export async function createPlan(stateDir: string, conditions: PlanConditions, clock: PracticeClock): Promise<PlanRecord> {
  const picked = pickConditions(conditions);
  await mkdir(plansDir(stateDir), { recursive: true });
  for (let attempt = 0; attempt < 8; attempt++) {
    const plan: PlanRecord = {
      examSchema: EXAM_SCHEMA,
      planId: newPracticeId(clock, attempt),
      createdAt: iso(clock),
      fingerprint: planFingerprint(picked),
      conditions: picked,
      approvals: { policy: null, start: null },
      supersededBy: null,
    };
    if (await publishExclusive(planPath(stateDir, plan.planId), planText(plan))) return plan;
  }
  throw new Error("could not allocate a plan id");
}

export interface PracticeLock {
  /** 잠금이 아직 자기 것인지 */
  held(): Promise<boolean>;
  release(): Promise<void>;
}

export interface LockOptions {
  /** 잡을 때까지 기다리는 시간. 0이면 한 번만 해 본다. 주지 않으면 3초이고, 막힌 파일을 더 오래 기다리는 쪽(감독자)은 그만큼이다 */
  waitMs?: number;
  alive?: (pid: number) => boolean;
  /** 버려진 잠금을 봤을 때 치우기 직전에 부른다. 시험에서 경합을 만들 때만 쓴다 */
  onStale?: () => Promise<void>;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * ok: 내용을 읽어 주인을 알았다. unreadable: 내용을 끝까지 읽었는데 잠금 꼴이 아니다(지문으로 같은 것인지 비교한다).
 * read_error: 읽기 자체가 실패했다(권한 등). 주인이 끝났다는 근거가 아니므로 치우지 않는다.
 */
type LockSeen =
  | { kind: "missing" }
  | { kind: "ok"; pid: number; token: string; atMs: number }
  | { kind: "unreadable"; mtimeMs: number; digest: string }
  | { kind: "read_error" };

async function readLock(path: string): Promise<LockSeen> {
  let mtimeMs: number;
  let bytes: Buffer;
  try {
    mtimeMs = (await stat(path)).mtimeMs;
    bytes = await readFile(path);
  } catch (error) {
    return codeOf(error) === "ENOENT" ? { kind: "missing" } : { kind: "read_error" };
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    parsed = null;
  }
  const value = typeof parsed === "object" ? (parsed as { pid?: unknown; token?: unknown; at?: unknown } | null) : null;
  const atMs = typeof value?.at === "string" ? Date.parse(value.at) : Number.NaN;
  if (typeof value?.pid === "number" && typeof value.token === "string" && Number.isFinite(atMs)) return { kind: "ok", pid: value.pid, token: value.token, atMs };
  return { kind: "unreadable", mtimeMs, digest: createHash("sha256").update(bytes).digest("hex") };
}

const sameLock = (a: LockSeen, b: LockSeen): boolean =>
  (a.kind === "ok" && b.kind === "ok" && a.token === b.token) || (a.kind === "unreadable" && b.kind === "unreadable" && a.mtimeMs === b.mtimeMs && a.digest === b.digest);

/**
 * 버려진 잠금을 치운다. 치우는 사람 표시(lock.break)를 배타 게시한 사람만, 잠금이 본 것 그대로인지 다시 확인한 뒤 지운다.
 * 다른 사람이 이미 치우고 새로 잡은 잠금은 지우지 않는다. 지웠으면 true다. 실패는 던지지 않는다(부른 쪽이 기한을 지킨다).
 */
/**
 * 본 그 파일만 치운다. 고유한 이름으로 옮긴 뒤(이름 바꾸기는 하나만 성공한다) 옮긴 것이 본 것과 같은지 확인한다.
 * 그 사이 다른 사람이 새로 게시한 것을 옮겼으면, 자리가 비어 있을 때 되돌려 놓고 false다.
 */
async function retire(path: string, seen: LockSeen): Promise<boolean> {
  const grave = `${path}.${randomBytes(6).toString("hex")}.dead`;
  try {
    await rename(path, grave);
  } catch {
    return false;
  }
  const moved = await readLock(grave);
  if (sameLock(seen, moved)) {
    // 보통 파일이면 지우고, 폴더(누가 만든 것)면 비어 있을 때만 지운다. 따라가지 않는다
    await unlink(grave).catch(() => rmdir(grave).catch(() => undefined));
    return true;
  }
  await link(grave, path).catch(() => undefined);
  await unlink(grave).catch(() => undefined);
  return false;
}

/**
 * 버려졌는지: 읽히는 잠금·표시는 주인 프로세스가 끝났을 때만이다. 살아 있는 주인의 것은 오래돼도 치우지 않는다(주인이 다시 움직여 쓰면 배타성이 깨진다).
 * 번호가 다른 프로세스에 재사용돼 살아 있어 보이면 그 프로세스가 끝날 때까지 잠금을 못 잡는다(안전한 쪽의 한계).
 */
const isStale = (seen: LockSeen, alive: (pid: number) => boolean, now: number): boolean =>
  seen.kind === "ok" ? !alive(seen.pid) : seen.kind === "unreadable" && now - seen.mtimeMs > LOCK_STALE_MS;

/** 잠금 파일의 주인. none은 잠금이 없거나 버려진 것이고, unknown은 잠금이 있는데 주인을 읽지 못한 것이다(살아 있는 주인일 수 있다) */
export async function lockHolder(path: string): Promise<"none" | "alive" | "unknown"> {
  const seen = await readLock(path);
  if (seen.kind === "missing" || isStale(seen, isAlive, Date.now())) return "none";
  return seen.kind === "ok" ? "alive" : "unknown";
}

/**
 * 버려진 잠금을 치운다. 치우는 사람 표시(lock.break, 프로세스 번호와 표식)를 배타 게시한 한 사람만, 잠금이 본 것 그대로인지 다시 확인한 뒤 치운다.
 * 치우는 사람 표시도 주인이 끝났을 때만(본 것 그대로인지 확인하며) 치운다. 지웠으면 true다. 실패는 던지지 않는다(부른 쪽이 기한을 지킨다).
 */
async function breakStale(path: string, seen: LockSeen, alive: (pid: number) => boolean): Promise<boolean> {
  const breaker = `${path}.break`;
  const token = randomBytes(16).toString("hex");
  let mine = false;
  try {
    mine = await publishExclusive(breaker, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
  } catch {
    return false;
  }
  if (!mine) {
    const other = await readLock(breaker);
    if (isStale(other, alive, Date.now())) await retire(breaker, other);
    return false;
  }
  try {
    if (!sameLock(seen, await readLock(path))) return false;
    return await retire(path, seen);
  } finally {
    const still = await readLock(breaker);
    if (still.kind === "ok" && still.token === token) await unlink(breaker).catch(() => undefined);
  }
}

/**
 * 2교시 잠금(practice/lock)을 잡는다. 프로세스 번호·무작위 표식·시각을 다 쓴 파일만 배타 게시하고, 풀 때 표식이 자기 것일 때만 지운다.
 * 주인 프로세스가 끝났거나 내용을 읽을 수 없는 채로 LOCK_STALE_MS(10분)보다 오래된 잠금은 치우고 다시 잡는다. 살아 있는 주인의 잠금은 치우지 않는다.
 * 오래돼 잠금을 잃은 주인은 held()로 알아채고 쓰지 않는다. 기한을 넘기면 null이다.
 */
export async function takePracticeLock(stateDir: string, options: LockOptions = {}): Promise<PracticeLock | null> {
  return takeFileLock(join(practiceDir(stateDir), "lock"), options);
}

/**
 * 성적표 게시 차례. 성적표 파일은 2교시 잠금 밖에서 쓰므로(느린 쓰기가 취소·기동을 막지 않게), 쓰는 쪽과 정리는 이 잠금으로 차례를 지킨다.
 * 2교시 잠금과 함께 쥘 때는 늘 이것을 먼저 잡는다
 */
export async function takeReportLock(stateDir: string, options: LockOptions = {}): Promise<PracticeLock | null> {
  return takeFileLock(join(practiceDir(stateDir), "report.lock"), options);
}

/** 같은 방식(배타 게시·주인 확인·버려진 잠금만 치움)의 잠금을 다른 자리에 잡는다. 감독자 잠금(exams/<번호>/supervisor.lock)이 쓴다 */
export async function takeFileLock(path: string, options: LockOptions = {}): Promise<PracticeLock | null> {
  const alive = options.alive ?? isAlive;
  const token = randomBytes(16).toString("hex");
  // 다른 명령이 이 잠금을 쥔 채 막힌 파일을 몇 초 기다릴 수 있다. 감독자가 먼저 포기하면 그 문항을 띄우지 못한다
  const deadline = Date.now() + (options.waitMs ?? Math.max(LOCK_WAIT_MS, waitLimit()));
  await mkdir(dirname(path), { recursive: true });
  for (;;) {
    if (await publishExclusive(path, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }))) {
      const held = async (): Promise<boolean> => {
        const seen = await readLock(path);
        return seen.kind === "ok" && seen.token === token;
      };
      return {
        held,
        release: async () => {
          if (await held()) await unlink(path).catch(() => undefined);
        },
      };
    }
    const seen = await readLock(path);
    if (isStale(seen, alive, Date.now())) {
      await options.onStale?.();
      if (await breakStale(path, seen, alive)) continue;
    }
    if (Date.now() >= deadline) return null;
    if (seen.kind !== "missing") await delay(15);
  }
}

class LockLost extends Error {}

/** 잠금 안에서 body를 부른다. body는 쓰기 직전에 guard()로 잠금이 아직 자기 것인지 확인한다(잃었으면 쓰지 않고 locked) */
async function withLock<T>(stateDir: string, options: LockOptions, body: (guard: () => Promise<void>) => Promise<T>): Promise<T | "locked"> {
  const lock = await takePracticeLock(stateDir, options);
  if (lock === null) return "locked";
  const guard = async (): Promise<void> => {
    if (!(await lock.held())) throw new LockLost();
  };
  try {
    return await body(guard);
  } catch (error) {
    if (error instanceof LockLost) return "locked";
    throw error;
  } finally {
    await lock.release();
  }
}

export type ApproveOutcome = "approved" | "stale" | "superseded" | "invalid" | "missing" | "broken" | "locked";

/** 사람이 승인한 단계를 계획에 적는다. 잠금 안에서 계획을 다시 읽고, 승인한 때의 지문이 저장 조건의 지문과 같을 때만 붙는다 */
export async function approvePlan(stateDir: string, planId: string, stage: "policy" | "start", fingerprint: string, clock: PracticeClock, options: LockOptions = {}): Promise<ApproveOutcome> {
  if (!isPracticeId(planId)) return "invalid";
  if ((await readPlan(stateDir, planId)).status === "missing") return "missing";
  return withLock(stateDir, options, async (guard): Promise<ApproveOutcome> => {
    const read = await readPlan(stateDir, planId);
    if (read.status !== "ok") return read.status;
    const plan = read.value;
    if (plan.supersededBy !== null) return "superseded";
    if (plan.fingerprint !== fingerprint) return "stale";
    plan.approvals[stage] = { at: iso(clock), fingerprint };
    await guard();
    await savePlan(stateDir, plan);
    return "approved";
  });
}

export type SupersedeOutcome = "superseded" | "taken" | "invalid" | "missing" | "broken" | "busy" | "locked";

/**
 * 조건이 바뀐 계획을 새 계획 번호로 대체한다. 대체된 계획은 승인·시작에 쓰이지 않는다.
 * 그 계획의 회차가 이미 진행 중이면 대체하지 않는다(busy). 연결만 남고 시험 기록이 없는 예약(시작 직후 끊김)은
 * 취소한 회차로 닫아, 새 계획이 그 예약에 막히지 않게 한다.
 */
/** 시작하지 않은(연결이 없는) 계획 파일을 지운다. 대체를 저장하지 못한 확정 후보를 남기지 않을 때 쓴다 */
export async function discardPlan(stateDir: string, planId: string): Promise<void> {
  if (!isPracticeId(planId)) return;
  if ((await readLink(stateDir, planId)).status !== "missing") return;
  await rm(planPath(stateDir, planId), { force: true });
}

export async function supersedePlan(stateDir: string, planId: string, by: string, clock: PracticeClock, options: LockOptions = {}): Promise<SupersedeOutcome> {
  if (!isPracticeId(planId) || !isPracticeId(by) || planId === by) return "invalid";
  return withLock(stateDir, options, async (guard): Promise<SupersedeOutcome> => {
    const read = await readPlan(stateDir, planId);
    if (read.status !== "ok") return read.status;
    // 다른 번호로 이미 대체된 계획이면 그 번호가 승자다
    if (read.value.supersededBy !== null && read.value.supersededBy !== by) return "taken";
    const linked = await readLink(stateDir, planId);
    if (linked.status === "broken") return "broken";
    if (linked.status === "ok") {
      // 연결이 이 계획·지문의 것이고, 같은 시험 번호를 다른 계획의 연결이 가리키지 않을 때만 그 예약을 닫는다
      if (linked.value.fingerprint !== read.value.fingerprint) return "broken";
      const owners = await linkOwnersOf(stateDir, linked.value.examId);
      if (owners === null || owners.some((owner) => owner !== planId)) return "broken";
      const exam = await readExam(stateDir, linked.value.examId);
      if (exam.status === "broken") return "broken";
      if (exam.status === "ok" && (exam.value.planId !== planId || exam.value.planFingerprint !== read.value.fingerprint)) return "broken";
      if (exam.status === "ok" && ACTIVE_EXAM_PHASES.includes(exam.value.phase)) return "busy";
      if (exam.status === "missing") {
        await guard();
        await saveExam(stateDir, { ...reservation(read.value, linked.value.examId, clock), phase: "cancelled", finishedAt: iso(clock), reason: "superseded_before_start" });
      }
    }
    await guard();
    if (read.value.supersededBy === null) await savePlan(stateDir, { ...read.value, supersededBy: by });
    return "superseded";
  });
}

export async function loadExam(stateDir: string, examId: string): Promise<ExamRecord | null> {
  if (!isPracticeId(examId)) return null;
  const read = await readExam(stateDir, examId);
  return read.status === "ok" ? read.value : null;
}

export async function saveExam(stateDir: string, exam: ExamRecord): Promise<void> {
  if (!isPracticeId(exam.examId)) throw new Error("invalid exam id");
  await mkdir(examDir(stateDir, exam.examId), { recursive: true });
  await writeDurable(examPath(stateDir, exam.examId), `${JSON.stringify(exam, null, 2)}\n`);
}

/** 시험 기록을 잠금 안에서 읽어 고쳐 다시 쓴다. 없거나 깨졌거나 잠금을 못 잡으면 null이다 */
export async function updateExam(stateDir: string, examId: string, change: (exam: ExamRecord) => ExamRecord, options: LockOptions = {}): Promise<ExamRecord | null> {
  if (!isPracticeId(examId)) return null;
  const result = await withLock(stateDir, options, async (guard) => {
    const read = await readExam(stateDir, examId);
    if (read.status !== "ok") return null;
    const next = change(read.value);
    await guard();
    await saveExam(stateDir, next);
    return next;
  });
  return result === "locked" ? null : result;
}

/** 문항 기록 파일 이름. 1회차는 <열쇠>.json, 그 뒤 회차는 <열쇠>-r<회차>.json이다 */
export const itemFileName = (key: string, round = 1): string => (round === 1 ? `${key}.json` : `${key}-r${round}.json`);

export async function saveItem(stateDir: string, item: ItemRecord): Promise<void> {
  const round = item.round ?? 1;
  if (!isPracticeId(item.examId) || !isItemKey(item.key) || !Number.isInteger(round) || round < 1 || round > 3) throw new Error("invalid item");
  await mkdir(itemsDir(stateDir, item.examId), { recursive: true });
  await writeDurable(join(itemsDir(stateDir, item.examId), itemFileName(item.key, round)), `${JSON.stringify(item, null, 2)}\n`);
}

/** 문항 기록 한 칸: 파일이 없으면 missing, 있는데 읽지 못하거나 모양이 틀리면 broken이다(감독자가 새로 시작해도 되는지 가른다) */
export async function readItemSlot(stateDir: string, examId: string, key: PracticeItemKey, round = 1): Promise<RecordRead<ItemRecord>> {
  if (!isPracticeId(examId)) return { status: "broken", code: DAMAGED };
  return readRecord(join(itemsDir(stateDir, examId), itemFileName(key, round)), (value): value is ItemRecord => {
    const item = value as ItemRecord;
    return item.examId === examId && item.key === key && (item.round ?? 1) === round && typeof item.phase === "string";
  });
}

/** 문항 기록 전부(회차·문항 차례). 내용이 깨진 것은 건너뛴다. 지금 읽지 못한 것이 있으면 unread에 처음 난 오류 코드가 있고, 그때 items는 일부일 수 있다 */
export async function readItems(stateDir: string, examId: string): Promise<{ items: ItemRecord[]; unread: string | null }> {
  if (!isPracticeId(examId)) return { items: [], unread: null };
  let names: string[];
  try {
    names = await readdir(itemsDir(stateDir, examId));
  } catch (error) {
    return { items: [], unread: codeOf(error) === "ENOENT" ? null : codeOf(error) };
  }
  const items: ItemRecord[] = [];
  let unread: string | null = null;
  for (const name of names.sort()) {
    const match = /^([a-z]+)(?:-r(\d))?\.json$/.exec(name);
    if (match === null || !isItemKey(match[1])) continue;
    const read = await readItemSlot(stateDir, examId, match[1], match[2] === undefined ? 1 : Number(match[2]));
    if (read.status === "ok") items.push(read.value);
    else if (read.status === "broken" && read.code !== DAMAGED) unread ??= read.code;
  }
  // 회차 차례, 그 안에서 문항 차례
  const order = (item: ItemRecord): number => (item.round ?? 1) * 10 + ["ledger", "queue", "settle"].indexOf(item.key);
  return { items: items.sort((a, b) => order(a) - order(b)), unread };
}

/** 문항 기록 가운데 읽히는 것 */
export const loadItems = async (stateDir: string, examId: string): Promise<ItemRecord[]> => (await readItems(stateDir, examId)).items;

/** 폴더의 번호 목록. 폴더가 없으면 빈 목록이고, 읽지 못하면 그 오류 코드(글)다 */
async function listIds(path: string, suffix: string): Promise<string[] | string> {
  let names: string[];
  try {
    names = await readdir(path);
  } catch (error) {
    return codeOf(error) === "ENOENT" ? [] : codeOf(error);
  }
  return names
    .map((name) => (suffix === "" ? name : name.endsWith(suffix) ? name.slice(0, -suffix.length) : ""))
    .filter(isPracticeId)
    .sort();
}

/** 계획·회차 번호를 붙인 시각(ms). 기록을 읽지 못해 만든 때를 모를 때 쓴다 */
export const idTime = (id: string): number => Date.parse(id.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z-[0-9a-f]{6}$/, "$1:$2:$3.$4Z"));

export interface PracticeIndex {
  plans: PlanRecord[];
  exams: ExamRecord[];
  /** 파일은 있는데 읽지 못한 기록의 번호와 까닭(RecordRead의 code). 연결은 계획 번호로 싣는다 */
  unread: { plans: Map<string, string>; exams: Map<string, string>; links: Map<string, string> };
  /** 시작 연결(계획 번호 → 회차 번호) */
  links: Map<string, string>;
  /** 연결만 게시되고 회차 기록이 없는 예약(번호를 붙인 직후 끊긴 것). 저장된 기록이 아니라 만든 것이므로 exams와 나눈다 */
  reserved: ExamRecord[];
  /** 지우다 남은 회차: 회차 기록이 없는 폴더와, 한 번 돈 뒤 폴더까지 지워진 연결. planId는 연결이 있을 때만 있다 */
  remains: { examId: string; planId: string | null }[];
  /** 계획·회차·연결의 목록을 읽지 못한 오류 코드. null이 아니면 위의 것이 빠져 있을 수 있다 */
  listError: string | null;
}

/** 계획과 시험 기록을 읽기만 한다. 폴더가 없어도 아무것도 만들지 않는다 */
export async function readPracticeIndex(stateDir: string): Promise<PracticeIndex> {
  const index: PracticeIndex = { plans: [], exams: [], unread: { plans: new Map(), exams: new Map(), links: new Map() }, links: new Map(), reserved: [], remains: [], listError: null };
  const ids = async (path: string, suffix: string): Promise<string[]> => {
    const listed = await listIds(path, suffix);
    if (typeof listed !== "string") return listed;
    index.listError ??= listed;
    return [];
  };
  for (const id of await ids(plansDir(stateDir), ".json")) {
    const read = await readPlan(stateDir, id);
    if (read.status === "ok") index.plans.push(read.value);
    else if (read.status === "broken") index.unread.plans.set(id, read.code);
  }
  const bare = new Set<string>();
  for (const id of await ids(examsDir(stateDir), "")) {
    const read = await readExam(stateDir, id);
    if (read.status === "ok") index.exams.push(read.value);
    else if (read.status === "broken") index.unread.exams.set(id, read.code);
    else bare.add(id);
  }
  const recorded = new Set([...index.exams.map((exam) => exam.examId), ...index.unread.exams.keys()]);
  for (const planId of await ids(startsDir(stateDir), ".json")) {
    const read = await readLink(stateDir, planId);
    if (read.status === "broken") index.unread.links.set(planId, read.code);
    if (read.status !== "ok") continue;
    const { examId } = read.value;
    index.links.set(planId, examId);
    // 계획이나 회차의 목록을 읽지 못했으면 기록이 없는 회차인지 알 수 없다
    if (recorded.has(examId) || index.listError !== null) continue;
    const plan = index.plans.find((entry) => entry.planId === planId);
    if (await wasRun(stateDir, examId)) index.remains.push({ examId, planId });
    else if (plan !== undefined) index.reserved.push(reservation(plan, examId, { nowMs: idTime(examId) }));
    else continue;
    bare.delete(examId);
  }
  for (const examId of bare) index.remains.push({ examId, planId: null });
  return index;
}

/**
 * 이 계획의 회차가 있는지 알 수 없으면 그 까닭(목록이나 연결, 그 회차를 읽지 못한 코드)이고, 알 수 있으면 null이다. null이 아니면 회차가 없는 것으로 다루지 않는다.
 * known은 접수의 행에 적힌 회차 번호다. 연결을 잃었어도 그 회차를 본다. 연결의 내용이 깨져 번호를 모르면, 어느 연결도 가리키지 않는 읽지 못한 회차가 이 계획의 것일 수 있다
 */
export function examUnread(index: PracticeIndex, planId: string, known: string | null = null): string | null {
  const link = index.unread.links.get(planId) ?? null;
  if (index.listError !== null || (link !== null && link !== DAMAGED)) return index.listError ?? link;
  const code = index.unread.exams.get(index.links.get(planId) ?? known ?? "") ?? null;
  if (link === null || code !== null) return code;
  const linked = new Set(index.links.values());
  return [...index.unread.exams].find(([examId]) => !linked.has(examId))?.[1] ?? null;
}

/**
 * 회차 기록이 없는 번호가 한 번이라도 돈 회차의 것인가(회차 폴더에 남은 파일이나 출처 등록이 있다). 그러면 시작하다 끊긴 예약이 아니라 지우다 남은 것이다.
 * 예약으로 보면 승인이 든 계획이 남아 있을 때 확인창 없이 새 시험이 시작된다. 흔적을 볼 수 없으면 돈 것으로 본다
 */
async function wasRun(stateDir: string, examId: string): Promise<boolean> {
  try {
    // 저장하다 끊긴 회차 기록의 임시 파일은 흔적이 아니다
    if ((await readdir(examDir(stateDir, examId))).some((name) => !name.startsWith("exam.json"))) return true;
  } catch (error) {
    if (codeOf(error) !== "ENOENT") return true;
  }
  try {
    await stat(join(practiceDir(stateDir), "origins", `${examId}.json`));
    return true;
  } catch (error) {
    return codeOf(error) !== "ENOENT";
  }
}

/** 이 시험 번호를 가리키는 연결의 계획 번호들. 연결 목록·내용을 읽지 못하면 null이다 */
async function linkOwnersOf(stateDir: string, examId: string): Promise<string[] | null> {
  const ids = await listIds(startsDir(stateDir), ".json");
  if (typeof ids === "string") return null;
  const owners: string[] = [];
  for (const planId of ids) {
    const read = await readLink(stateDir, planId);
    if (read.status === "broken") return null;
    if (read.status === "ok" && read.value.examId === examId) owners.push(planId);
  }
  return owners;
}

interface StartLink {
  planId: string;
  examId: string;
  fingerprint: string;
}

const readLink = (stateDir: string, planId: string): Promise<RecordRead<StartLink>> =>
  readRecord(startLinkPath(stateDir, planId), (value): value is StartLink => {
    const link = value as StartLink;
    return link.planId === planId && isPracticeId(link.examId) && typeof link.fingerprint === "string";
  });

/**
 * 회차 기록을 모두 읽고(exams) 진행 중인 회차를 모은다. 활성 단계의 시험 기록과, 연결만 게시되고 시험 기록이 아직 없는 예약(번호를 붙인 직후 끊긴 것)을 진행 중으로 센다.
 * 계획이 없거나 깨진 연결은 시작할 수 없고 한 번 돈 회차의 연결은 정리가 도중에 막혀 남은 것이라 세지 않는다. 시험 기록이 깨졌거나 모양이 어긋나 활성 여부를 알 수 없는 회차가 있으면 unknown에 담는다.
 * 읽지 못한 연결은 그 계획의 회차 기록이 있으면 그것으로 안다. 내용이 깨진 연결에 회차 기록이 없으면 띄운 것이 없다(문항은 회차 기록을 쓴 뒤에 띄운다)
 */
async function scanActive(stateDir: string): Promise<{ exams: ExamRecord[]; active: { examId: string; planId: string }[]; unknown: string[] }> {
  const exams: ExamRecord[] = [];
  const active: { examId: string; planId: string }[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  const examIds = await listIds(examsDir(stateDir), "");
  const linkIds = await listIds(startsDir(stateDir), ".json");
  if (typeof examIds === "string") unknown.push("list:exams");
  if (typeof linkIds === "string") unknown.push("list:starts");
  for (const id of typeof examIds === "string" ? [] : examIds) {
    const read = await readExam(stateDir, id);
    if (read.status === "missing") continue;
    seen.add(id);
    if (read.status === "broken") {
      unknown.push(id);
      continue;
    }
    exams.push(read.value);
    if (ACTIVE_EXAM_PHASES.includes(read.value.phase)) active.push({ examId: id, planId: read.value.planId });
  }
  for (const planId of typeof linkIds === "string" ? [] : linkIds) {
    const read = await readLink(stateDir, planId);
    if (read.status === "missing" || (read.status === "ok" && seen.has(read.value.examId))) continue;
    if (read.status === "broken" && (read.code === DAMAGED || exams.some((exam) => exam.planId === planId))) continue;
    const plan = await readPlan(stateDir, planId);
    if (plan.status === "missing" || (plan.status === "broken" && plan.code === DAMAGED)) continue;
    if (read.status === "broken") unknown.push(`link:${planId}`);
    else if ((await readExam(stateDir, read.value.examId)).status === "missing" && !(await wasRun(stateDir, read.value.examId))) active.push({ examId: read.value.examId, planId });
  }
  return { exams, active, unknown };
}

export type StartOutcome =
  | { status: "started"; examId: string; created: boolean }
  | { status: "busy"; examId: string }
  | { status: "broken"; examId: string | null }
  | { status: "storage_error" }
  | { status: "invalid" | "missing" | "not_approved" | "consent_required" | "superseded" | "locked" };

export interface StartRequest {
  planId: string;
  /** 지금 다시 계산한 계획 지문 */
  fingerprint: string;
  /** 주면 잠금을 잡은 뒤 예약 직전에 지문을 한 번 더 계산해 본다(기다리는 사이 조건이 바뀌었는지) */
  verify?: () => Promise<string>;
}

/**
 * 확정한 계획으로 시험 번호를 받는다. 같은 계획은 언제 불러도 같은 번호를 돌려준다(created=false). 시작 연결을 잃었거나 그 내용이 깨졌어도 회차 기록에 그 계획의 것이 있으면 그 번호다(받은 승인 하나로 두 번 응시하지 않는다).
 * 잠금 안에서 계획·승인·지문을 다시 확인하고, 다른 계획의 진행 중인 회차(연결만 남은 예약 포함)나 상태를 알 수 없는 회차가 있으면 새 예약을 하지 않는다.
 * 연결을 배타 게시한 뒤 시험 기록(예약)을 쓴다. 연결만 남고 시험 기록이 없으면 그 번호로 예약 하나를 만든다.
 * 이미 있는 시험 기록은 그 계획·지문의 것일 때만 돌려주고, 깨진 기록은 덮어쓰지 않는다.
 */
export async function startExam(stateDir: string, request: StartRequest, clock: PracticeClock, options: LockOptions = {}): Promise<StartOutcome> {
  if (!isPracticeId(request.planId)) return { status: "invalid" };
  if ((await readPlan(stateDir, request.planId)).status === "missing") return { status: "missing" };
  try {
    const result = await withLock(stateDir, options, async (guard): Promise<StartOutcome> => {
      const read = await readPlan(stateDir, request.planId);
      if (read.status === "missing") return { status: "missing" };
      if (read.status === "broken") return { status: "broken", examId: null };
      const plan = read.value;
      if (plan.supersededBy !== null) return { status: "superseded" };
      if (plan.approvals.start === null || plan.approvals.start.fingerprint !== plan.fingerprint) return { status: "not_approved" };
      if (request.fingerprint !== plan.fingerprint) return { status: "consent_required" };
      if (request.verify !== undefined && (await request.verify()) !== plan.fingerprint) return { status: "consent_required" };

      const linked = await readLink(stateDir, plan.planId);
      if (linked.status === "broken" && linked.code !== DAMAGED) return { status: "broken", examId: null };
      if (linked.status === "ok") {
        const { examId, fingerprint } = linked.value;
        if (fingerprint !== plan.fingerprint) return { status: "broken", examId };
        const existing = await readExam(stateDir, examId);
        if (existing.status === "broken") return { status: "broken", examId };
        if (existing.status === "ok") {
          const exam = existing.value;
          return exam.planId === plan.planId && exam.planFingerprint === plan.fingerprint ? { status: "started", examId, created: false } : { status: "broken", examId };
        }
        // 정리가 회차를 지우고 계획에서 막혀 남은 연결이다. 승인이 남아 있어도 다시 시작하지 않는다
        if (await wasRun(stateDir, examId)) return { status: "missing" };
        // 연결만 남은 예약을 되살린다. 다른 계획의 회차가 진행 중이면 기다린다
        const scan = await scanActive(stateDir);
        if (scan.unknown.length > 0) return { status: "broken", examId: isPracticeId(scan.unknown[0]) ? scan.unknown[0] : null };
        const other = scan.active.find((entry) => entry.planId !== plan.planId);
        if (other !== undefined) return { status: "busy", examId: other.examId };
        await guard();
        await saveExam(stateDir, reservation(plan, examId, clock));
        return { status: "started", examId, created: true };
      }

      const scan = await scanActive(stateDir);
      const own = scan.exams.findLast((exam) => exam.planId === plan.planId);
      if (own !== undefined) return own.planFingerprint === plan.fingerprint ? { status: "started", examId: own.examId, created: false } : { status: "broken", examId: own.examId };
      if (scan.unknown.length > 0) return { status: "broken", examId: isPracticeId(scan.unknown[0]) ? scan.unknown[0] : null };
      if (linked.status === "broken") return { status: "broken", examId: null };
      const other = scan.active.at(0);
      if (other !== undefined) return { status: "busy", examId: other.examId };
      await mkdir(startsDir(stateDir), { recursive: true });
      let examId = "";
      for (let attempt = 0; attempt < 8 && examId === ""; attempt++) {
        const candidate = newPracticeId(clock, attempt);
        try {
          await stat(examDir(stateDir, candidate));
        } catch {
          examId = candidate;
        }
      }
      if (examId === "") throw new Error("could not allocate an exam id");
      await guard();
      if (!(await publishExclusive(startLinkPath(stateDir, plan.planId), `${JSON.stringify({ planId: plan.planId, examId, fingerprint: plan.fingerprint })}\n`))) {
        return { status: "broken", examId: null };
      }
      await guard();
      await saveExam(stateDir, reservation(plan, examId, clock));
      return { status: "started", examId, created: true };
    });
    return result === "locked" ? { status: "locked" } : result;
  } catch (error) {
    if (error instanceof PublishFailed) return { status: "storage_error" };
    throw error;
  }
}

export type PlanCancel =
  | { state: "none" | "broken"; examId: string | null }
  | { state: "requested" | "closed" | "finished"; examId: string };

/**
 * 2교시 잠금을 쥔 쪽에서 부른다(held로 잠금이 아직 자기 것인지 쓰기 직전에 본다). 이 계획의 회차에 취소를 적는다.
 * 끝나지 않은 회차는 취소 시각을 적어 감독자가 처리하게 하고(requested), 연결만 게시되고 시험 기록이 없는 예약(띄우기 전에 끊긴 것)은
 * 취소된 회차로 닫아(closed) 다른 계획의 시작을 막지 않게 한다. 회차가 없으면 none, 이미 끝났으면 finished, 회차 기록이 깨졌거나 연결이나 회차 기록을 지금 읽지 못하면 broken이다.
 * known은 회차 기록이나 접수의 행에서 찾은 이 계획의 회차 번호다. 연결이 없거나 깨졌거나 읽히지 않아도 그 회차를 취소한다.
 * 번호를 모르는데 연결이 없거나 깨졌으면 시작한 회차가 없는 것이다(다른 회차 기록을 읽지 못해 알 수 없는 경우는 부르는 쪽이 examUnread로 먼저 가른다)
 */
export async function cancelPlanExamLocked(stateDir: string, planId: string, at: string, held: () => Promise<boolean>, known: string | null = null): Promise<PlanCancel> {
  const linked = await readLink(stateDir, planId);
  const examId = linked.status === "ok" ? linked.value.examId : known;
  if (examId === null) return { state: linked.status === "broken" && linked.code !== DAMAGED ? "broken" : "none", examId };
  const existing = await readExam(stateDir, examId);
  if (existing.status === "broken") return { state: "broken", examId };
  if (existing.status === "ok") {
    const exam = existing.value;
    if (exam.planId !== planId) return { state: "broken", examId };
    // 채점에 들어간 회차는 직접 취소(requestCancel)와 같이 이미 끝난 것으로 본다
    if (exam.phase === "grading" || !ACTIVE_EXAM_PHASES.includes(exam.phase)) return { state: "finished", examId };
    if (exam.cancelRequestedAt === null) {
      if (!(await held())) throw Object.assign(new Error("practice lock lost"), { code: "ELOCKLOST" });
      await saveExam(stateDir, { ...exam, cancelRequestedAt: at });
    }
    return { state: "requested", examId };
  }
  // 정리가 회차를 지우고 막혀 남은 연결이면 취소할 회차가 없다. 연결을 잃은 회차의 기록도 없으면 마찬가지다
  if (linked.status !== "ok" || (await wasRun(stateDir, examId))) return { state: "none", examId: null };
  const plan = await readPlan(stateDir, planId);
  if (plan.status !== "ok") return { state: "broken", examId };
  if (!(await held())) throw Object.assign(new Error("practice lock lost"), { code: "ELOCKLOST" });
  await saveExam(stateDir, { ...reservation(plan.value, examId, { nowMs: Date.parse(at) }), phase: "cancelled", cancelRequestedAt: at, finishedAt: at, reason: "user_cancelled" });
  return { state: "closed", examId };
}

/** 회차 기록 없이 연결만 남은 예약을 회차 번호로 찾는다. 없으면 null이고, 연결이나 그 계획을 지금 읽지 못해 있는지 알 수 없으면 RecordUnread를 낸다 */
export async function findReservation(stateDir: string, examId: string): Promise<ExamRecord | null> {
  const index = await readPracticeIndex(stateDir);
  const reserved = index.reserved.find((exam) => exam.examId === examId);
  if (reserved !== undefined) return reserved;
  const planId = [...index.links].find(([, linked]) => linked === examId)?.[0];
  const code = index.listError ?? (planId === undefined ? [...index.unread.links.values()].find((entry) => entry !== DAMAGED) : index.unread.plans.get(planId));
  if (code !== undefined && code !== DAMAGED) throw new RecordUnread(code);
  return null;
}

/** 연결만 남은 예약을 회차 번호로 취소한다(취소된 회차로 닫는다). 그런 예약이 없으면 missing이다 */
export async function cancelReservation(stateDir: string, examId: string, at: string, options: LockOptions = {}): Promise<"closed" | "missing" | "locked"> {
  const lock = await takePracticeLock(stateDir, options);
  if (lock === null) return "locked";
  try {
    const reserved = await findReservation(stateDir, examId);
    if (reserved === null) return "missing";
    return (await cancelPlanExamLocked(stateDir, reserved.planId, at, lock.held)).state === "closed" ? "closed" : "missing";
  } catch (error) {
    if (codeOf(error) === "ELOCKLOST") return "locked";
    throw error;
  } finally {
    await lock.release();
  }
}

function reservation(plan: PlanRecord, examId: string, clock: PracticeClock): ExamRecord {
  return {
    examSchema: EXAM_SCHEMA,
    examId,
    planId: plan.planId,
    planFingerprint: plan.fingerprint,
    createdAt: iso(clock),
    phase: "reserved",
    cancelRequestedAt: null,
    finishedAt: null,
    reason: null,
  };
}
