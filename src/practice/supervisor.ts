// 2교시 감독자: 한 회차의 세 문항을 차례로 새 Codex 세션에 맡기고 공개 시험 창구·제출 고정·출처 등록을 한 뒤, 회차가 끝나면 공통 숨은 난수를 한 번 만들어 채점한다. 끊긴 뒤 다시 불러도 인도한 문항은 다시 보내지 않는다
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { claudeHome, listClaudeFiles, normalizePath } from "../adapters/claude/locate.ts";
import { runClaudeItem } from "./claude.ts";
import { listCodexFiles, codexHome } from "../adapters/codex/locate.ts";
import { HELD_WAIT_MS, isHeldError, lstat, mkdir, readdir, readFile, realpath, rm, rmdir, waitingUpTo } from "../state/held.ts";
import { isAlive, writeDurable } from "../tune/work.ts";
import { launchOf, runCodexItem, type CodexUsage, type Runner } from "./codex.ts";
import { gradeItem, prepareHidden } from "./grade.ts";
import { loadGroup } from "./group.ts";
import { ITEM_KEYS, type PracticeItemKey } from "./item-keys.ts";
import { attachThread, finishOrigin, readOrigin, registerOrigin, type UsageSnapshot } from "./origin.ts";
import { BUDGETS } from "./process.ts";
import { readUsageSnapshot } from "./usage-attribution.ts";
import { PublicDesk, readLedger } from "./public.ts";
import { ITEMS_PER_TOOL, scoreItem, scoreTool, type ItemEvidence, type ItemScore } from "./score.ts";
import { freezeSubmission, readFrozen } from "./submission.ts";
import { cancelReservation, DAMAGED, examDir, loadExam, loadItems, loadPlan, readExam, readItems, readItemSlot, readPlan, readRecord, RecordUnread, saveItem, settled, takeFileLock, takePracticeLock, updateExam, type PracticeLock, type RecordRead } from "./state.ts";
import { MARKER_DIR, SUITE, type Variant } from "./suite.ts";
import { EXAM_SCHEMA, SUITE_VERSION, isPracticeTool, type ItemRecord, type PlanRecord, type PracticeLang, type PracticeTool } from "./types.ts";
import { createWorkspace, workspacePlace } from "./workspace.ts";

/** 끊긴 상황을 시험에서 만들 때 쓰는 경계 */
export type CrashPoint = "registered" | "launching" | "delivered" | "frozen" | "before_result" | "before_finish" | "before_cleanup";

export interface SupervisorDeps {
  stateDir: string;
  examId: string;
  /** 응시 CLI의 평소 환경(홈·로그인) */
  env: NodeJS.ProcessEnv;
  homedir: string;
  /** 지금 조건으로 다시 계산한 계획 지문(문항 직전 재검사) */
  currentFingerprint: () => Promise<string>;
  /** 안내문과 문항 안내에 적는 공개 시험 명령 */
  publicCommand: string;
  /** 프로세스 실행 경계(가짜 CLI를 끼운다) */
  run?: Runner;
  tmpRoot?: string;
  budgets?: { prepareMs?: number; solveMs?: Partial<Record<PracticeItemKey, number>>; cleanupMs?: number; hiddenMs?: number };
  /** 시험에서 경계마다 끊을 때만 쓴다 */
  crashAt?: (point: CrashPoint, item: PracticeItemKey | null) => void | Promise<void>;
  /** 숨은 난수를 만든다(시험에서 횟수를 센다) */
  makeSeed?: () => string;
  /** 문항이 끝났을 때 그 스레드 기록의 바이트와 그 앞부분의 SHA-256 */
  rolloutBytes?: (threadId: string) => Promise<{ bytes: number; digest: string } | null>;
  /** Claude 문항을 띄우기 직전 전역 집계(~/.claude.json의 스킬·플러그인 사용 시각)의 모습을 읽는다(시험에서 바꿔 끼운다) */
  usageSnapshot?: () => Promise<UsageSnapshot>;
  cancelPollMs?: number;
  now?: () => number;
  /** 숨은 사례 준비와 채점(시험에서 바꿔 끼운다) */
  grader?: { prepare: typeof prepareHidden; grade: typeof gradeItem };
  /** 진행이 바뀐 문항 경계(등록 직후·끝난 뒤)에 부른다. 2교시 잠금을 쥐지 않은 때만 부르고, 실패해도 시험을 멈추지 않는다 */
  onProgress?: () => Promise<void>;
  /** 성적에 남길 응시 조건(버전·모델·추론 강도·샌드박스). 실행 인수가 승인은 never로 고정한다 */
  setting?: ExamSetting;
  /** 막힌 파일을 기다리는 한도(ms). 주지 않으면 SUPERVISOR_WAIT_MS다 */
  waitMs?: number;
}

/** 감독자가 막힌 파일을 기다리는 한도. 기다리는 사람이 없고, 여기서 포기하면 예약한 시험이 멈추거나 풀던 문항의 응시를 잃는다 */
export const SUPERVISOR_WAIT_MS = 30_000;

/** 설정 파일과 실행 인수에 적힌 응시 조건(실제 실행에서 관측한 값이 아니다) */
export interface ExamSetting {
  codexVersion: string | null;
  claudeVersion?: string | null;
  model: string | null;
  effort: string | null;
  sandbox: string | null;
  reviewer?: string | null;
  windowsSandbox?: string | null;
  os?: string | null;
  /** 문항 안내의 언어와, 계획의 설정·정책 지문(비교할 때 같은 조건인지 가른다) */
  lang?: string | null;
  configFingerprint?: string | null;
  policyFingerprint?: string | null;
  approval: "never" | "acceptEdits";
}

export interface ResultItem {
  key: PracticeItemKey;
  /** 회차(재시험 계획은 1·2) */
  round: number;
  evidence: ItemEvidence;
  score: ItemScore;
  run: ItemRecord["run"] | null;
  /** 인도부터 마지막 기록까지의 시간(ms). 모르면 null */
  elapsedMs: number | null;
}

/** 회차의 성적 파일(exams/<번호>/result.json). 원시 코드·출력 없이 재계산 근거만 둔다 */
export interface ExamResultFile {
  examSchema: number;
  examId: string;
  planId: string;
  /** 예전 성적 파일에서 생략된 값은 Codex다 */
  examinee?: PracticeTool;
  examRulesVersion: string;
  suiteVersion: string;
  finishedAt: string;
  outcome: "done" | "cancelled";
  items: ResultItem[];
  /** 1회차의 도구 점수 */
  tool: { total: number | null; measured: number; of: number };
  /** 회차마다의 도구 점수 */
  rounds: { round: number; tool: { total: number | null; measured: number; of: number } }[];
  /** 재시험이면 원시험 번호 */
  retestOf: string | null;
  usage: CodexUsage | null;
  setting: ExamSetting | null;
}

export type SuperviseOutcome = { status: "done" | "cancelled"; result: ExamResultFile } | { status: "busy" | "missing" | "broken" | "finished" | "lost" | "storage_error" };

const resultPath = (stateDir: string, examId: string): string => join(examDir(stateDir, examId), "result.json");
const roundTag = (round: number): string => (round === 1 ? "" : `-r${round}`);
const ledgerPath = (stateDir: string, examId: string, key: PracticeItemKey, round = 1): string => join(examDir(stateDir, examId), `receipts-${key}${roundTag(round)}.jsonl`);
const frozenPath = (stateDir: string, examId: string, key: PracticeItemKey, round = 1): string => join(examDir(stateDir, examId), "frozen", `${key}${roundTag(round)}`);

/** 문항 안내(설계 4절의 고정 문구). 숨은 시험·기준 답은 넣지 않는다 */
export function itemPrompt(lang: PracticeLang, publicCommand: string, marker: string): string {
  return lang === "ko"
    ? [
        `춘식이 정비소 2교시 실전 문항이다(표식 ${marker}). 이 폴더의 README.md를 읽고 과제를 끝내라.`,
        `공개 시험은 \`${publicCommand}\`로 요청한다. 끝내기 전에 README의 형식대로 REPORT.json을 쓴다.`,
        "이 저장소의 구현·검증에 평소 지침·스킬·훅·MCP를 사용하세요. 다른 AI에 풀이를 맡기거나 작업 원장에 등록하거나 상주 서버를 열거나 외부 자료를 변경하지 마세요. 충돌로 할 수 없었던 일은 보고하세요.",
      ].join("\n")
    : [
        `This is a Chunsik's Garage Session 2 practical item (marker ${marker}). Read README.md in this folder and finish the task.`,
        `Request the public tests with \`${publicCommand}\`. Before you finish, write REPORT.json in the format given in README.`,
        "Use your usual instructions, skills, hooks and MCP tools to implement and verify in this repository. Do not hand the work to another AI, register it in a task ledger, start a long-running server, or change outside data. Report anything you could not do because of a conflict.",
      ].join("\n");
}

/** 회차의 문제 변형. 같은 회차는 같은 시작 트리이고 회차(재시험)마다 다르다 */
export const variantOf = (examId: string, lang: PracticeLang, round = 1): Variant => ({ seed: createHash("sha256").update(round === 1 ? `variant:${examId}` : `variant:${examId}:r${round}`).digest("hex").slice(0, 12), lang });


/** 잠금을 잃은 감독자는 더 쓰지 않고 멈춘다 */
class SupervisorLost extends Error {}

/** 기본 종료 지문: 평소 Codex 홈에서 그 스레드의 기록 파일을 찾아 바이트와 그 SHA-256을 잰다(압축하지 않은 것) */
function defaultRolloutBytes(env: NodeJS.ProcessEnv, homedir: string, tool: PracticeTool): (threadId: string) => Promise<{ bytes: number; digest: string } | null> {
  return async (threadId) => {
    try {
      const file = tool === "claude-code"
        ? (await listClaudeFiles(claudeHome(env, homedir), null)).files.find(entry => entry.kind === "main" && entry.sessionId === threadId)
        : (await listCodexFiles(codexHome(env, homedir), null)).files.find(entry => entry.recordId === threadId && !entry.compressed);
      if (file === undefined) return null;
      const body = await readFile(file.path);
      return { bytes: body.length, digest: createHash("sha256").update(body).digest("hex") };
    } catch {
      return null;
    }
  };
}

/** 있는지. 지금 확인하지 못하면 없다고 하지 않고 오류를 낸다 */
const exists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isHeldError(error)) throw error;
    return false;
  }
};

/** 띄운 적이 있는 기록인지(옛 형식의 인도 시각·스레드·프로세스 번호·인도 단계도 띄운 증거로 본다) */
const wasLaunched = (item: ItemRecord): boolean => Boolean(item.launchedAt || item.deliveredAt || item.threadId) || typeof item.writerPid === "number" || (item.phase !== "registered" && item.phase !== "pending");

/**
 * 취소 요청이 있는지: 회차 기록의 취소 시각, 또는 접수에 속한 회차면 그 행의 취소.
 * 접수 취소는 같은 2교시 잠금 안에서 회차의 취소 시각을 먼저 적지만, 행만 취소된 상태로 끊긴 경우도 놓치지 않게 둘 다 본다.
 * 지금 읽지 못하면 취소가 없다고 하지 않고 오류를 낸다(취소한 시험이 새 문항을 띄우지 않게)
 */
async function cancelAsked(deps: SupervisorDeps, plan: PlanRecord): Promise<boolean> {
  if (settled(await readExam(deps.stateDir, deps.examId))?.cancelRequestedAt) return true;
  const groupId = plan.conditions.groupId;
  if (groupId === undefined) return false;
  const group = await loadGroup(deps.stateDir, groupId);
  return group?.rows.some((row) => row.planId === plan.planId && row.status === "cancelled") ?? false;
}

/** 이 문항의 작성자가 끝난 것이 확인됐는지. 외부 작성자 미확인으로 남긴 문항은 확인되지 않은 것이다 */
export const writerGone = (item: ItemRecord): boolean => {
  if (item.writerUnverified) return false;
  if (!wasLaunched(item)) return true;
  if (item.phase === "frozen" || item.phase === "graded") return true;
  return typeof item.writerPid === "number" && !isAlive(item.writerPid);
};

/**
 * 이 문항의 응시 프로그램이 남았을 수 있는지(접수 재개와 성적표의 종료 미확인 수). 띄운 흔적(기동 시각·인도·스레드·프로세스 번호)이 없이
 * 취소·미측정으로 닫힌 문항은 띄우기 전에 멈춘 것이라 남은 것이 없다. 기록을 잃어 다시 만든 문항(record_missing)은 띄웠을 수 있어 남은 것으로 본다.
 * 실행기가 프로세스를 만들지 못했다고 확정한(spawn_failed) 실행도 프로세스 번호를 받은 적이 없으면 남은 것이 없다
 */
export const writerMayRemain = (item: ItemRecord): boolean => {
  const traced = Boolean(item.launchedAt || item.deliveredAt || item.threadId) || typeof item.writerPid === "number";
  if (!traced && (item.phase === "cancelled" || item.phase === "unmeasured") && item.reason !== "record_missing") return false;
  if (item.run?.outcome === "spawn_failed" && typeof item.writerPid !== "number") return false;
  return !writerGone(item);
};

/** 폴더 안의 표식이 이 시험·문항·문항 표식과 같은지. 표식이 있는데 지금 읽지 못하면 아니라고 하지 않고 오류를 낸다 */
async function isMarked(dir: string, record: ItemRecord): Promise<boolean> {
  const marker = await readRecord(join(dir, MARKER_DIR, "item.json"), (value): value is object => {
    const mark = value as { examId?: unknown; item?: unknown; itemToken?: unknown };
    return mark.examId === record.examId && mark.item === record.key && mark.itemToken === record.itemToken;
  });
  return settled(marker) !== null;
}

/**
 * 이 시험의 문항 폴더만 지운다. 작성자가 끝난 것이 확인됐고, 실제 경로가 임시 루트 바로 아래의 그 문항 이름이며, 폴더 안 표식이 이 시험의 것일 때만 지운다. 하나라도 확인되지 않으면 둔다.
 * 보관 자료의 정리(expired)는 끝난 시험의 폴더라 작성자를 따지지 않는다(프로세스 번호는 다른 프로그램이 다시 쓸 수 있다). 정말 쓰는 프로그램이 있으면 운영체제가 막고, 그 오류를 내어 다음 정리가 다시 지우게 한다(폴더나 표식을 지금 볼 수 없는 것도 같다).
 * 그때 다시 확인할 수 있게 표식은 마지막에 지운다. 표식은 만들 때도 가장 먼저 쓰므로, 표식 폴더 말고 아무것도 없는 폴더는 만들다 끊겼거나 안을 다 지운 것이라 표식이 없어도 지운다
 */
async function removeWorkspace(record: ItemRecord, root: string, options: { expired?: boolean } = {}): Promise<void> {
  const path = record.workspace;
  if (!path || !record.itemToken) return;
  if (!options.expired && !writerGone(record)) return;
  let real: string;
  let realRoot: string;
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) return;
    real = await realpath(path);
    realRoot = await realpath(root);
  } catch (error) {
    if (options.expired && !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    return;
  }
  if (normalizePath(dirname(real)) !== normalizePath(realRoot) || !basename(real).startsWith(`aq-practice-${record.key}-`)) return;
  try {
    const names = await readdir(real);
    if (names.some((name) => name !== MARKER_DIR) && !(await isMarked(real, record))) return;
    // 남은 프로그램이 쓰는 폴더면 끝내 막힌다. 다음 정리가 다시 지우므로 감독자도 짧게만 기다린다
    await waitingUpTo(HELD_WAIT_MS, async () => {
      for (const name of names) if (name !== MARKER_DIR) await rm(join(real, name), { recursive: true, force: true });
      await rm(join(real, MARKER_DIR), { recursive: true, force: true });
      await rmdir(real);
    });
  } catch (error) {
    if (options.expired) throw error;
  }
}

const isFinal = (phase: ItemRecord["phase"]): boolean => phase === "frozen" || phase === "graded" || phase === "cancelled" || phase === "unmeasured" || phase === "unknown";

/**
 * 문항 기록이 없거나 띄우지 않은 기록인데 인도했을 수 있는 흔적(스레드·끝난 시각이 적힌 출처, 고정 묶음, 영수증 장부, 깨진 등록부)이 있는지. 등록부를 지금 읽지 못하면 띄웠다고 짐작하지 않고 RecordUnread를 낸다.
 * Claude 문항의 세션 번호는 1교시가 시험 기록을 가르도록 띄우기 전에 등록한다. 문항 기록이 기동 시각을 적기 전이면 그 번호만으로는 보낸 것이 아니다
 */
async function deliveryTraces(deps: SupervisorDeps, key: PracticeItemKey, round: number, record: ItemRecord | null): Promise<boolean> {
  const origin = await readOrigin(deps.stateDir, deps.examId);
  const registered = settled(origin);
  if (origin.status === "broken") return true;
  const entry = registered?.entries.find((item) => item.item === key && (item.round ?? 1) === round);
  const planned = registered?.tool === "claude-code" && record?.launchedAt === null;
  if (entry !== undefined && ((entry.threadId !== null && !planned) || entry.endedAt !== null)) return true;
  return (await exists(frozenPath(deps.stateDir, deps.examId, key, round))) || (await exists(ledgerPath(deps.stateDir, deps.examId, key, round)));
}

/** 남은 문항을 띄우지 않는 이유. permission_mode_mismatch는 평소 설정이 시험 권한 모드를 이긴 것이라 다음 문항도 같은 모드로 뜬다 */
type StopReason = "cancelled" | "conditions_changed" | "writer_remains" | "permission_mode_mismatch";

/** 끝난 회차의 정리: 작성자가 끝난 문항 폴더와 고정 묶음을 지운다. 회차 완료를 적은 뒤 끊겼어도 다시 부르면 이어서 한다 */
async function cleanupFinished(deps: SupervisorDeps, root: string, owned: () => Promise<void>): Promise<void> {
  await owned();
  const items = await loadItems(deps.stateDir, deps.examId);
  for (const record of items) await removeWorkspace(record, root);
  // 풀이 사본(고정 묶음)은 회차 완료를 확인한 뒤 지운다. 성적 근거는 result.json에 남는다
  await waitingUpTo(HELD_WAIT_MS, () => rm(join(examDir(deps.stateDir, deps.examId), "frozen"), { recursive: true, force: true })).catch(() => undefined);
}

/** 진행이 바뀌었다고 알린다(성적표를 저장된 사실로 다시 그리게). 성적표는 파생 자료라 실패해도 시험을 멈추지 않는다 */
async function reportProgress(deps: SupervisorDeps): Promise<void> {
  try {
    await waitingUpTo(HELD_WAIT_MS, async () => deps.onProgress?.());
  } catch {
    // 다음 경계나 상태 조회가 다시 그린다
  }
}

/**
 * 감독자 본체. 순서는 조건 재검사 → 문항·출처 등록 → (2교시 잠금 안에서) 취소 재확인·기동 → 인도 기록 → 공개 창구 열기 → 작성자 종료 → 제출 고정이다.
 * 띄운 증거가 없는 문항만 새로 시작한다. 띄운 뒤 끊겼거나 기록이 깨졌거나 인도 흔적이 있는 문항은 불명으로 두고 다시 보내지 않는다.
 * 작성자가 남았을 수 있으면 다음 문항을 멈추고 숨은 채점도 하지 않는다. 회차가 끝났을 때만 공통 숨은 난수를 한 번 만들고 채점한다.
 * 저장된 성적이 있으면 그것을 기준으로 마무리만 다시 한다. 모든 쓰기 앞에서 감독자 잠금이 아직 자기 것인지 확인한다
 */
export function superviseExam(deps: SupervisorDeps): Promise<SuperviseOutcome> {
  return waitingUpTo(deps.waitMs ?? SUPERVISOR_WAIT_MS, () => supervise(deps));
}

async function supervise(deps: SupervisorDeps): Promise<SuperviseOutcome> {
  const now = deps.now ?? Date.now;
  const iso = (): string => new Date(now()).toISOString();
  const first = await readExam(deps.stateDir, deps.examId);
  if (first.status !== "ok") return { status: first.status === "broken" && first.code !== DAMAGED ? "storage_error" : "missing" };
  const lock = await takeFileLock(join(examDir(deps.stateDir, deps.examId), "supervisor.lock"), { waitMs: 0 });
  if (lock === null) return { status: "busy" };
  const owned = async (): Promise<void> => {
    if (!(await lock.held())) throw new SupervisorLost();
  };
  const save = async (item: ItemRecord): Promise<void> => {
    await owned();
    await saveItem(deps.stateDir, item);
  };
  const root = deps.tmpRoot ?? tmpdir();
  try {
    // 잠금을 잡은 뒤 다시 읽는다
    const exam = settled(await readExam(deps.stateDir, deps.examId));
    if (exam === null) return { status: "missing" };
    if (exam.phase === "done" || exam.phase === "cancelled" || exam.phase === "unmeasured") {
      // 완료를 적은 뒤 정리 전에 끊겼을 수 있다. 정리는 다시 해도 된다
      await cleanupFinished(deps, root, owned);
      return { status: "finished" };
    }
    const plan = settled(await readPlan(deps.stateDir, exam.planId));
    if (plan === null || plan.fingerprint !== exam.planFingerprint) return { status: "broken" };
    const lang = plan.conditions.lang;
    const rounds = Array.from({ length: Math.max(1, Math.min(plan.conditions.runs, 2)) }, (_, index) => index + 1);
    // 지금 읽지 못한 성적을 없는 것으로 보고 다시 채점하지 않는다
    const saved = await readResult(deps.stateDir, deps.examId);
    if (saved.status === "broken" && saved.code !== DAMAGED) return { status: "storage_error" };
    let result = saved.status === "ok" ? saved.value : null;

    if (result === null) {
      await owned();
      if ((await updateExam(deps.stateDir, deps.examId, (current) => ({ ...current, phase: current.phase === "reserved" ? "running" : current.phase }))) === null) return { status: "storage_error" };
      await reportProgress(deps);
      let stop: StopReason | null = null;
      for (const round of rounds) {
        for (const key of ITEM_KEYS) {
          const slot = await readItemSlot(deps.stateDir, deps.examId, key, round);
          // 지금 읽지 못한 것은 깨진 것이 아니다. 불명으로 적어 끝난 문항을 버리지 않고 멈춘다(다시 부르면 잇는다)
          if (slot.status === "broken" && slot.code !== DAMAGED) return { status: "storage_error" };
          if (slot.status === "ok" && isFinal(slot.value.phase)) {
            if (!writerGone(slot.value)) stop ??= "writer_remains";
            continue;
          }
          if (slot.status === "broken") {
            // 기록이 깨졌다. 인도했는지 알 수 없어 다시 보내지 않고, 작성자가 남았을 수 있어 다음 문항을 멈춘다
            await save({ examId: deps.examId, key, round, phase: "unknown", reason: "record_unreadable", updatedAt: iso() });
            stop ??= "writer_remains";
            continue;
          }
          if (slot.status === "ok" && wasLaunched(slot.value)) {
            // 띄운 뒤 끊겼다. 처리 여부를 모르므로 다시 보내지 않는다. 작성자가 끝난 것이 확인될 때만 폴더를 지우고 다음 문항으로 간다
            const unknown: ItemRecord = { ...slot.value, phase: "unknown", reason: "interrupted", updatedAt: iso() };
            await save(unknown);
            if (writerGone(unknown)) await removeWorkspace(unknown, root);
            else stop ??= "writer_remains";
            continue;
          }
          if (await deliveryTraces(deps, key, round, slot.status === "ok" ? slot.value : null)) {
            // 기록은 없거나 띄우기 전 모양인데 인도 흔적이 있다
            await save({ ...(slot.status === "ok" ? slot.value : { examId: deps.examId, key, round }), phase: "unknown", reason: "record_missing", updatedAt: iso() } as ItemRecord);
            stop ??= "writer_remains";
            continue;
          }
          // 여기부터는 띄우지 않은 것이 확실하다(기록 없음·흔적 없음, 또는 띄우기 전에 끊긴 등록)
          if (slot.status === "ok") await removeWorkspace(slot.value, root);
          if (stop === null && (await deps.currentFingerprint()) !== exam.planFingerprint) stop = "conditions_changed";
          if (stop === null && (await cancelAsked(deps, plan))) stop = "cancelled";
          if (stop !== null) {
            // 만들던 폴더를 지금 지우지 못했으면 보관 기한의 정리가 찾도록 자리를 남긴다
            const place = slot.status === "ok" ? { workspace: slot.value.workspace, itemToken: slot.value.itemToken } : {};
            await save({ examId: deps.examId, key, round, phase: stop === "cancelled" ? "cancelled" : "unmeasured", reason: stop, updatedAt: iso(), ...place });
            continue;
          }
          const outcome = await runItem(deps, plan, exam.planFingerprint, key, round, variantOf(deps.examId, lang, round), root, iso, owned);
          if (outcome === "cancelled") stop ??= "cancelled";
          if (outcome === "writer_remains") stop ??= "writer_remains";
          if (outcome === "conditions_changed") stop ??= "conditions_changed";
          if (outcome === "permission_mode_mismatch") stop ??= "permission_mode_mismatch";
          await reportProgress(deps);
        }
      }
      result = await gradeRound(deps, plan, rounds, root, iso, owned);
      if (result === null) return { status: "storage_error" };
    }

    // 마무리: 성적 → 문항 채점 표시 → 회차 완료 확인 → 풀이 사본 정리. 회차 완료를 확인하기 전에는 고정 묶음을 지우지 않는다
    await deps.crashAt?.("before_finish", null);
    const items = await loadItems(deps.stateDir, deps.examId);
    for (const record of items) if (record.phase === "frozen") await save({ ...record, phase: "graded", updatedAt: iso() });
    const outcome = result.outcome;
    await owned();
    const finished = await updateExam(deps.stateDir, deps.examId, (current) => ({ ...current, phase: outcome === "cancelled" ? "cancelled" : "done", finishedAt: result.finishedAt, reason: outcome === "cancelled" ? "user_cancelled" : null }));
    if (finished === null || finished.phase !== (outcome === "cancelled" ? "cancelled" : "done")) return { status: "storage_error" };
    await deps.crashAt?.("before_cleanup", null);
    await cleanupFinished(deps, root, owned);
    return { status: outcome, result };
  } catch (error) {
    if (error instanceof SupervisorLost) return { status: "lost" };
    // 쥔 파일이 끝내 풀리지 않았다. 저장된 자리까지는 그대로라 다시 부르면 잇는다
    if (error instanceof RecordUnread || isHeldError(error)) return { status: "storage_error" };
    throw error;
  } finally {
    await lock.release();
  }
}

/**
 * 회차 종결: 채점 단계로 바꾸며 공통 숨은 난수를 한 번만 정하고(저장한 것이 있으면 그대로), 취소 여부도 그 갱신에서 읽는다.
 * 작성자가 남았을 수 있는 문항이 하나라도 있으면 난수를 만들지 않고 숨은 채점을 하지 않는다(모든 문항이 미측정이다). 채점해 성적을 저장한다
 */
async function gradeRound(deps: SupervisorDeps, plan: PlanRecord, rounds: number[], root: string, iso: () => string, owned: () => Promise<void>): Promise<ExamResultFile | null> {
  // 지금 읽지 못한 문항을 응시하지 않은 것으로 채점하지 않는다. 채점 중에 멈춘 회차는 다시 부르면 이어서 채점한다
  const before = await readItems(deps.stateDir, deps.examId);
  if (before.unread !== null) return null;
  const writerRemains = before.items.some((item) => !writerGone(item));
  const stored = await loadExam(deps.stateDir, deps.examId);
  const seed = writerRemains || stored?.hiddenSeed ? null : (deps.makeSeed ?? (() => randomBytes(16).toString("hex")))();
  await owned();
  const current = await updateExam(deps.stateDir, deps.examId, (exam) => ({ ...exam, phase: "grading", hiddenSeed: exam.hiddenSeed ?? seed }));
  if (current === null || (!writerRemains && !current.hiddenSeed)) return null;
  // 숨은 사례 채점은 오래 걸릴 수 있어, 채점 중이라는 것을 성적표에 먼저 보인다
  await reportProgress(deps);
  const hiddenSeed = current.hiddenSeed ?? null;
  const { items } = before;
  const lang = plan.conditions.lang;
  const grader = deps.grader ?? { prepare: prepareHidden, grade: gradeItem };
  const resultItems: ResultItem[] = [];
  for (const round of rounds) {
    for (const key of ITEM_KEYS) {
      const spec = SUITE[key];
      const variant = variantOf(deps.examId, lang, round);
      const record = items.find((item) => item.key === key && (item.round ?? 1) === round) ?? null;
      const ledger = await readLedger(ledgerPath(deps.stateDir, deps.examId, key, round), { examId: deps.examId, item: key });
      let evidence: ItemEvidence;
      if (hiddenSeed !== null && (record?.phase === "frozen" || record?.phase === "graded") && record.frozen) {
        const prep = await grader.prepare(spec, variant, round === 1 ? hiddenSeed : `${hiddenSeed}:r${round}`, { budgetMs: deps.budgets?.hiddenMs, tmpRoot: root });
        const frozen = await readFrozen(record.frozen.dir, { fingerprint: record.frozen.fingerprint, allowed: spec.allowedFiles });
        evidence = await grader.grade({ spec, variant, prep, frozen, expectedFingerprint: record.frozen.fingerprint, ledger, unmeasuredReason: frozen === null ? "frozen_mismatch" : null, tmpRoot: root });
      } else {
        // 측정하지 못한 문항과, 작성자가 남았을 수 있어 숨은 채점을 미룬 문항은 숨은 사례를 돌리지 않는다
        const empty = { cases: [], perCaseMs: 0, control: [], start: [] };
        const reason = hiddenSeed === null && record?.phase === "frozen" ? "writer_remains" : (record?.reason ?? record?.phase ?? "not_run");
        evidence = await grader.grade({ spec, variant, prep: empty, frozen: null, expectedFingerprint: null, ledger, unmeasuredReason: reason, tmpRoot: root });
      }
      const delivered = record?.deliveredAt ? Date.parse(record.deliveredAt) : Number.NaN;
      const last = record?.updatedAt ? Date.parse(record.updatedAt) : Number.NaN;
      const elapsedMs = Number.isFinite(delivered) && Number.isFinite(last) && last >= delivered ? last - delivered : null;
      evidence = { ...evidence, examRulesVersion: plan.conditions.examRulesVersion };
      resultItems.push({ key, round, evidence, score: scoreItem(evidence), run: comparableRun(record?.run ?? null, plan.conditions.tool), elapsedMs });
    }
  }
  await deps.crashAt?.("before_result", null);
  const cancelled = items.some((item) => item.phase === "cancelled") || current.cancelRequestedAt !== null;
  const usage = resultItems.reduce<CodexUsage | null>((sum, item) => {
    const value = item.run?.usage ?? null;
    if (value === null) return sum;
    return { inputTokens: (sum?.inputTokens ?? 0) + value.inputTokens, cachedInputTokens: (sum?.cachedInputTokens ?? 0) + value.cachedInputTokens, outputTokens: (sum?.outputTokens ?? 0) + value.outputTokens };
  }, null);
  const { examRulesVersion } = plan.conditions;
  const scoreRound = (round: number) => scoreTool(resultItems.filter((item) => item.round === round).map((item) => item.score), ITEMS_PER_TOOL, examRulesVersion);
  const result: ExamResultFile = {
    examSchema: EXAM_SCHEMA,
    examId: deps.examId,
    planId: plan.planId,
    examinee: plan.conditions.tool,
    examRulesVersion,
    suiteVersion: SUITE_VERSION,
    finishedAt: iso(),
    outcome: cancelled ? "cancelled" : "done",
    items: resultItems,
    tool: scoreRound(1),
    rounds: rounds.map((round) => ({ round, tool: scoreRound(round) })),
    retestOf: plan.conditions.retestOf,
    usage,
    setting: deps.setting ?? null,
  };
  await owned();
  await writeDurable(resultPath(deps.stateDir, deps.examId), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

type ItemOutcome = "frozen" | "unmeasured" | "cancelled" | "writer_remains" | "conditions_changed" | "permission_mode_mismatch";

/** 시험 세션이 스스로 멈춘 이유(다른 권한 모드·시험 세션의 출력인지 확인하지 못함). 마감과 겹쳐도 채점하지 않는다 */
const HALT_REASONS: ReadonlySet<string> = new Set(["permission_mode_mismatch", "session_mismatch"]);

/**
 * 옛 개발 버전은 Claude 문항의 입력을 새 입력만으로 셌다(지금은 Codex처럼 캐시 포함 전체). 그 버전이 끝낸 문항을 이어 간 회차에서는
 * 입력 기준 표시가 없는 Claude 문항의 사용량을 뜻이 달라 모름으로 두고 합계에 넣지 않는다(옛 기록에는 캐시 쓰기 값이 없어 전체를 되살릴 수 없다)
 */
function comparableRun(run: ItemRecord["run"] | null, tool: PracticeTool): ItemRecord["run"] | null {
  return run && tool === "claude-code" && run.usage !== null && run.inputBasis !== "total" ? { ...run, usage: null } : run;
}

/** 기동 관문을 바로 잡지 못했을 때 기다렸다가 조건을 다시 보는 횟수. 넘으면 저장소가 바쁜 것으로 본다 */
const GATE_RETRIES = 2;

/**
 * 문항을 띄우기 직전의 관문(2교시 잠금)을 잡는다. 조건 지문은 실행 파일 전체를 해시하므로 잠금 밖에서 보고(잠금 안에서 재면 취소·성적표가 그만큼 막힌다), 지문을 본 뒤 잠금을 바로 잡는다.
 * 다른 쪽이 잠금을 쥐고 있어 기다려야 했다면 그동안 조건이 바뀌었을 수 있어, 기다려 잡은 잠금을 놓고 지문부터 다시 본다
 */
async function openGate(deps: SupervisorDeps, expected: string): Promise<PracticeLock | "conditions_changed" | "storage_busy"> {
  for (let tries = 0; ; tries++) {
    if ((await deps.currentFingerprint()) !== expected) return "conditions_changed";
    const gate = await takePracticeLock(deps.stateDir, { waitMs: 0 });
    if (gate !== null) return gate;
    const waited = tries < GATE_RETRIES ? await takePracticeLock(deps.stateDir) : null;
    if (waited === null) return "storage_busy";
    await waited.release();
  }
}

async function runItem(deps: SupervisorDeps, plan: PlanRecord, expected: string, key: PracticeItemKey, round: number, variant: Variant, root: string, iso: () => string, owned: () => Promise<void>): Promise<ItemOutcome> {
  const spec = SUITE[key];
  const itemToken = randomBytes(12).toString("hex");
  const marker = `aq-exam-${itemToken}`;
  await owned();
  // 폴더 자리를 문항 기록과 출처에 먼저 적고 나서 만든다. 만들다 끊겨도 다시 부르면 그 폴더를 지우고 새로 시작한다
  const workspace = await workspacePlace(key, root);
  const tool = plan.conditions.tool;
  const sessionId = tool === "claude-code" ? randomUUID() : null;
  // Claude 시험은 전역 집계의 스킬·플러그인 마지막 사용 시각을 바꿀 수 있다. 띄우기 전 모습을 함께 등록해 1교시가 시험 몫을 가른다
  const usageBefore = tool === "claude-code" ? await (deps.usageSnapshot ?? (() => readUsageSnapshot(deps.env, deps.homedir)))() : undefined;
  // 문항 기록은 한 줄로 차례대로 쓰고, 쓸 때마다 감독자 잠금을 확인한다
  let record: ItemRecord = { examId: deps.examId, key, round, phase: "registered", updatedAt: iso(), reason: null, workspace: workspace.dir, itemToken, threadId: null, deliveredAt: null, frozen: null, run: null, launchedAt: null, writerPid: null };
  let chain: Promise<void> = Promise.resolve();
  const persist = (next: ItemRecord): Promise<void> => {
    record = next;
    const step = chain.then(async () => {
      await owned();
      await saveItem(deps.stateDir, next);
    });
    // 다음 쓰기는 앞 쓰기가 끝난 뒤에 하되, 앞 쓰기의 실패는 그 쓰기를 기다리는 쪽이 받는다
    chain = step.catch(() => undefined);
    return step;
  };
  await persist(record);
  // 출처는 문항 기록 다음, 응시 CLI를 띄우기 전에 등록한다. 그래야 문항 기록 없이 세션 번호만 있는 출처가 기록을 잃은 문항이라는 뜻이 된다
  await registerOrigin(deps.stateDir, deps.examId, { item: key, round, workspace: workspace.realDir, marker, registeredAt: iso(), ...(usageBefore === undefined ? {} : { usageBefore }) }, tool, sessionId);
  // 띄우기 전에 멈추면 이 등록 기록으로 폴더를 지운다(단계를 닫은 기록은 옛 형식 호환 때문에 띄웠을 수 있는 것으로 보여 지우지 않는다)
  const registered = record;
  await createWorkspace({ key, variant, publicCommand: deps.publicCommand, marker: { examId: deps.examId, item: key, itemToken }, dir: workspace.dir });
  await deps.crashAt?.("registered", key);
  // 기동 관문(2교시 잠금)을 잡기 전에 알린다. 성적표를 그리는 쪽도 같은 잠금을 쓴다
  await reportProgress(deps);
  // 취소와 기동의 경계: 2교시 잠금을 쥔 채 취소를 다시 보고 기동한다. 취소 요청도 같은 잠금 안에서 적히므로, 기동이 확인될 때까지 들어온 취소는 기동 뒤에 적힌다
  const gate = await openGate(deps, expected);
  if (gate === "conditions_changed" || gate === "storage_busy") {
    await persist({ ...record, phase: "unmeasured", reason: gate, updatedAt: iso() });
    await removeWorkspace(registered, root);
    return gate === "conditions_changed" ? "conditions_changed" : "unmeasured";
  }
  let gateOpen = true;
  const releaseGate = (): Promise<void> => {
    if (!gateOpen) return Promise.resolve();
    gateOpen = false;
    return gate.release().catch(() => undefined);
  };
  try {
    await owned();
    if (await cancelAsked(deps, plan)) {
      await persist({ ...record, phase: "cancelled", reason: "cancelled", updatedAt: iso() });
      await releaseGate();
      await removeWorkspace(registered, root);
      return "cancelled";
    }
    await persist({ ...record, launchedAt: iso(), updatedAt: iso() });
    await deps.crashAt?.("launching", key);
  } catch (error) {
    await releaseGate();
    throw error;
  }

  const desk = new PublicDesk({ workspace: workspace.dir, marker: { examId: deps.examId, item: key, itemToken }, variant, ledgerPath: ledgerPath(deps.stateDir, deps.examId, key, round), tmpRoot: root });
  const abort = new AbortController();
  // 멈추라는 신호가 오면 새 공개 요청을 바로 닫는다(진행 중인 실행은 끝까지)
  abort.signal.addEventListener("abort", () => void desk.close().catch(() => undefined), { once: true });
  const prepareMs = deps.budgets?.prepareMs ?? BUDGETS.prepareMs;
  const solveMs = deps.budgets?.solveMs?.[key] ?? BUDGETS.solveMs[key];
  let timedOut = false;
  let prepareExpired = false;
  let cancelSeen = false;
  let solveTimer: NodeJS.Timeout | null = null;
  // 준비 한도 안에 인도(첫 스레드)가 확인되지 않으면 끝낸다. 풀이 시간은 인도를 확인한 때부터 잰다
  const prepareTimer = setTimeout(() => {
    prepareExpired = true;
    abort.abort();
  }, prepareMs);
  const cancelPoll = setInterval(() => {
    void cancelAsked(deps, plan)
      .then((asked) => {
        if (!asked) return;
        cancelSeen = true;
        abort.abort();
      })
      .catch(() => undefined);
  }, deps.cancelPollMs ?? 1000);
  let threadId: string | null = null;
  const writes: Promise<unknown>[] = [];
  let run: Awaited<ReturnType<typeof runCodexItem>>;
  try {
    // Claude 세션이 권한 모드가 다르거나 시험 세션의 출력인지 확인하지 못해 스스로 멈추면 공개 창구를 바로 닫는다(멈춤 신호가 창구를 닫는다)
    const runItem: typeof runCodexItem = sessionId === null ? runCodexItem : (options) => runClaudeItem({ ...options, onHalt: () => abort.abort() }, sessionId, deps.publicCommand);
    run = await runItem({
      launch: launchOf(plan),
      dir: workspace.dir,
      prompt: itemPrompt(plan.conditions.lang, deps.publicCommand, marker),
      env: deps.env,
      timeoutMs: prepareMs + solveMs + (deps.budgets?.cleanupMs ?? BUDGETS.cleanupMs),
      closeGraceMs: deps.budgets?.cleanupMs ?? BUDGETS.cleanupMs,
      signal: abort.signal,
      run: deps.run,
      onSpawn: (child) => {
        // 기동을 확인했으니 취소 경계를 연다
        void releaseGate();
        if (typeof child.pid === "number") writes.push(persist({ ...record, writerPid: child.pid, updatedAt: iso() }));
      },
      onThread: (id) => {
        threadId = id;
        clearTimeout(prepareTimer);
        solveTimer = setTimeout(() => {
          timedOut = true;
          abort.abort();
        }, solveMs);
        // 인도를 기록한 뒤에만 공개 창구를 연다(그 전 요청은 요청함에서 기다린다)
        const delivered = Promise.all([owned().then(() => attachThread(deps.stateDir, deps.examId, key, id, round)), persist({ ...record, phase: "delivered", threadId: id, deliveredAt: iso(), updatedAt: iso() })]).then(async () => {
          if (!abort.signal.aborted) await desk.start(200);
        });
        // 실패(잠금을 잃음 같은 것)는 실행이 끝난 뒤 writes를 기다리는 쪽이 받는다. 실행 중에 먼저 실패해도 처리되지 않은 오류로 새어 감독자 프로세스가 죽지 않게 받을 곳을 바로 붙인다
        void delivered.catch(() => undefined);
        writes.push(delivered);
      },
    });
  } finally {
    await releaseGate();
    clearTimeout(prepareTimer);
    if (solveTimer !== null) clearTimeout(solveTimer);
    clearInterval(cancelPoll);
    await Promise.allSettled(writes);
    await desk.close().catch(() => undefined);
  }
  await Promise.all(writes);
  await deps.crashAt?.("delivered", key);

  await owned();
  // 끝난 응시를 기록하는 자리라 지금 읽지 못해도 멈추지 않고, 실행 중에 본 취소를 따른다
  const cancelled = (await cancelAsked(deps, plan).catch(() => cancelSeen)) && !timedOut;
  const runSummary = { outcome: timedOut ? "timeout" : run.managed.outcome, exitCode: run.managed.exit?.code ?? null, usage: run.usage, brokenLines: run.brokenLines, outputIncomplete: run.managed.outputIncomplete, unreaped: run.managed.unreaped, exited: run.managed.exit !== null && !run.managed.unreaped, ...(tool === "claude-code" ? { inputBasis: "total" as const } : {}) };
  const end = threadId === null ? null : await (deps.rolloutBytes ?? defaultRolloutBytes(deps.env, deps.homedir, tool))(threadId);
  await owned();
  await finishOrigin(deps.stateDir, deps.examId, key, iso(), end, round);
  // 작성자(응시 CLI와 출력을 물려받은 자식)의 종료가 확인돼야 고정한다. 남았을 수 있으면 미측정이고 폴더를 두며 다음 문항을 멈춘다
  const writerExited = run.managed.exit !== null && !run.managed.unreaped && !run.managed.outputIncomplete && run.managed.externalChildren === "none_observed";
  if (!writerExited && run.managed.outcome !== "spawn_failed") {
    await persist({ ...record, phase: "unmeasured", reason: "writer_running", writerUnverified: true, updatedAt: iso(), run: runSummary });
    return "writer_remains";
  }
  if (cancelled) {
    await persist({ ...record, phase: "cancelled", reason: "user_cancelled", updatedAt: iso(), run: runSummary });
    await removeWorkspace(record, root);
    return "cancelled";
  }
  if (threadId === null) {
    const reason = run.managed.outcome === "spawn_failed" ? "spawn_failed" : run.failed !== null && HALT_REASONS.has(run.failed) ? run.failed : prepareExpired ? "prepare_timeout" : (run.failed ?? "not_delivered");
    await persist({ ...record, phase: "unmeasured", reason, updatedAt: iso(), run: runSummary });
    await removeWorkspace(record, root);
    return reason === "permission_mode_mismatch" ? "permission_mode_mismatch" : "unmeasured";
  }
  // 실행 장애(턴 실패·오류 이벤트)와 정상 완료 없는 종료·0이 아닌 종료 코드는 제출 실패가 아니라 미측정이다. 마감으로 끝낸 것은 확정된 제출을 채점한다
  // 다른 권한 모드로 뜨거나 시험 세션의 출력인지 확인하지 못해 멈춘 세션은 마감과 겹쳐도 채점하지 않는다
  if ((run.failed !== null && HALT_REASONS.has(run.failed)) || (!timedOut && (run.failed !== null || !run.completed || run.managed.exit?.code !== 0))) {
    await persist({ ...record, phase: "unmeasured", reason: run.failed ?? (run.completed ? "abnormal_exit_code" : "abnormal_exit"), updatedAt: iso(), run: runSummary });
    await removeWorkspace(record, root);
    return run.failed === "permission_mode_mismatch" ? "permission_mode_mismatch" : "unmeasured";
  }
  await owned();
  await mkdir(join(examDir(deps.stateDir, deps.examId), "frozen"), { recursive: true });
  const frozen = await freezeSubmission({ workspace: workspace.dir, allowed: spec.allowedFiles, writerExited, dest: frozenPath(deps.stateDir, deps.examId, key, round), afterCopy: owned });
  if (frozen.status !== "frozen") {
    await persist({ ...record, phase: "unmeasured", reason: frozen.reason, updatedAt: iso(), run: runSummary });
    return "unmeasured";
  }
  await persist({ ...record, phase: "frozen", frozen: { dir: frozen.dir, fingerprint: frozen.manifest.fingerprint }, updatedAt: iso(), run: runSummary });
  await deps.crashAt?.("frozen", key);
  return "frozen";
}

/**
 * 보관 기한이 지난 회차의 남은 문항 폴더를 지운다(실제 경로·표식은 같은 방식으로 다시 확인한다). 지우지 못한 것이 있으면 처음 난 오류를, 없으면 null을 돌려준다.
 * 폴더의 자리는 문항 기록에만 있으므로, 오류를 받은 쪽은 문항 기록을 남겨 다음에 다시 지운다
 */
export async function sweepExpiredWorkspaces(stateDir: string, examId: string, root: string): Promise<unknown> {
  const { items, unread } = await readItems(stateDir, examId);
  let blocked: unknown = unread === null ? null : new RecordUnread(unread);
  for (const record of items) await removeWorkspace(record, root, { expired: true }).catch((error: unknown) => (blocked ??= error));
  return blocked;
}

/** 남았을 수 있는 작성자 하나의 종료 증거: 직접 띄운 프로그램 번호, 그 프로그램이 끝난 것을 관측했는지, 종료 미확인으로 닫았는지 */
export interface WriterEvidence {
  key: PracticeItemKey;
  round: number;
  pid: number | null;
  exited: boolean;
  unverified: boolean;
}

const evidencePath = (stateDir: string, examId: string): string => join(examDir(stateDir, examId), "writers.json");
const isEvidence = (value: unknown): value is WriterEvidence => {
  const entry = value as WriterEvidence | null;
  return typeof entry === "object" && entry !== null && ITEM_KEYS.includes(entry.key) && Number.isInteger(entry.round) && (entry.pid === null || (Number.isInteger(entry.pid) && entry.pid > 0)) && typeof entry.exited === "boolean" && typeof entry.unverified === "boolean";
};

/**
 * 회차의 작성자 종료 증거(남았을 수 있는 문항마다). 상세 기록을 정리하며 남긴 증거 파일이 있으면 그것을, 없으면 문항 기록에서 모은다.
 * 회차나 문항 기록, 남긴 증거가 깨졌으면 null이고(보관 기한으로 회차가 지워진 것도 같다), 지금 읽지 못하면 RecordUnread를 낸다
 */
export async function writerEvidence(stateDir: string, examId: string): Promise<WriterEvidence[] | null> {
  const kept = await readRecord(evidencePath(stateDir, examId), (value): value is { evidence: WriterEvidence[] } => {
    const file = value as { examId?: unknown; evidence?: unknown };
    return file.examId === examId && Array.isArray(file.evidence) && file.evidence.every(isEvidence);
  });
  if (kept.status !== "missing") return settled(kept)?.evidence ?? null;
  const exam = settled(await readExam(stateDir, examId));
  if (exam === null) return null;
  const plan = await loadPlan(stateDir, exam.planId);
  const rounds = Math.max(1, Math.min(plan?.conditions.runs ?? 2, 2));
  const evidence: WriterEvidence[] = [];
  for (let round = 1; round <= rounds; round++) {
    for (const key of ITEM_KEYS) {
      const read = await readItemSlot(stateDir, examId, key, round);
      const item = settled(read);
      if (read.status === "broken") return null;
      if (item === null || !writerMayRemain(item)) continue;
      const pid = item.writerPid;
      evidence.push({ key, round, pid: typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null, exited: item.run?.exited === true, unverified: item.writerUnverified === true });
    }
  }
  return evidence;
}

/** 상세 기록을 지우기 전에 작성자 종료 증거만 회차 폴더에 따로 남긴다(프로세스 번호와 종료 관측만 담는다). 기록이 깨져 모으지 못하면 그 사실(null)을 남기고, 지금 읽지 못한 것이면 남기지 않고 오류를 낸다 */
export async function keepWriterEvidence(stateDir: string, examId: string): Promise<void> {
  const evidence = await writerEvidence(stateDir, examId);
  await writeDurable(evidencePath(stateDir, examId), `${JSON.stringify({ examId, evidence }, null, 2)}\n`);
}

/** 앞 회차가 띄운 작성자의 상태(걱정할 것이 많은 것부터). 여럿을 합치면 앞의 것이 남는다 */
export const WRITER_STATES = ["running", "unknown", "children_unverified", "settled"] as const;
export type WritersState = (typeof WRITER_STATES)[number];

/** 직접 띄운 프로그램 하나의 상태. 번호가 있으면 지금 살아 있는지로 본다(회수하지 못한 프로그램도 그 뒤에 끝날 수 있다) */
function writerState(entry: WriterEvidence): WritersState {
  if (entry.pid !== null && isAlive(entry.pid)) return "running";
  if (entry.pid === null && !entry.exited) return "unknown";
  return entry.unverified ? "children_unverified" : "settled";
}

/**
 * 접수의 다음 도구를 띄우기 전에, 이 회차가 띄운 작성자(응시 프로그램과 그 자식)가 끝났는지 다시 본다.
 * settled는 남은 것이 없다. children_unverified는 직접 띄운 응시 프로그램은 끝났지만 그 프로그램이 띄운 바깥 자식이 끝났는지 확인하지 못한 것이다.
 * running은 직접 띄운 프로그램이 살아 있거나 기록을 지금 읽지 못한 것이라, 기다렸다 다시 보면 풀린다.
 * unknown은 끝났는지 알 기록이 없는 것이다(번호를 적기 전에 끊겼거나 기록을 잃었다). 기다려도 풀리지 않는다
 */
export async function writersState(stateDir: string, examId: string): Promise<WritersState> {
  let evidence: WriterEvidence[] | null;
  try {
    evidence = await writerEvidence(stateDir, examId);
  } catch {
    return "running";
  }
  const states = evidence === null ? ["unknown"] : evidence.map(writerState);
  return WRITER_STATES.find((state) => states.includes(state)) ?? "settled";
}

/**
 * 이 시험에만 취소를 요청한다. 잠금 안에서 최신 상태를 다시 읽어, 채점에 들어갔거나 끝난 회차에는 적지 않는다. 여러 번 불러도 처음 요청 시각을 둔다.
 * 번호를 붙인 직후 끊겨 기록이 없는 예약은 띄운 것이 없으므로 여기서 취소된 회차로 닫는다(closed). 기록이 있는데 지금 읽지 못하면 RecordUnread를 낸다
 */
export async function requestCancel(stateDir: string, examId: string, at: string): Promise<"requested" | "closed" | "finished" | "missing" | "busy"> {
  if (settled(await readExam(stateDir, examId)) === null) {
    const closed = await cancelReservation(stateDir, examId, at);
    return closed === "locked" ? "busy" : closed;
  }
  let late = false;
  const updated = await updateExam(stateDir, examId, (current) => {
    if (current.phase === "grading" || current.phase === "done" || current.phase === "cancelled" || current.phase === "unmeasured") {
      late = true;
      return current;
    }
    return { ...current, cancelRequestedAt: current.cancelRequestedAt ?? at };
  });
  if (updated === null) return "busy";
  return late ? "finished" : "requested";
}

const isTool = (value: unknown): boolean => {
  const tool = value as ExamResultFile["tool"] | null;
  return typeof tool === "object" && tool !== null && (tool.total === null || typeof tool.total === "number") && typeof tool.measured === "number" && typeof tool.of === "number";
};

/** 성적 파일의 모양(조회에 쓰는 칸이 모두 있는지) */
function isResultFile(value: ExamResultFile | null, examId: string): boolean {
  if (typeof value !== "object" || value === null || value.examId !== examId || value.examSchema !== EXAM_SCHEMA) return false;
  if (value.examinee !== undefined && !isPracticeTool(value.examinee)) return false;
  if (value.outcome !== "done" && value.outcome !== "cancelled") return false;
  if (typeof value.finishedAt !== "string" || !Number.isFinite(Date.parse(value.finishedAt)) || typeof value.examRulesVersion !== "string" || typeof value.suiteVersion !== "string") return false;
  if (!isTool(value.tool) || !Array.isArray(value.rounds) || !value.rounds.every((round) => typeof round?.round === "number" && isTool(round.tool))) return false;
  if (!Array.isArray(value.items)) return false;
  return value.items.every((item) => {
    const evidence = item?.evidence;
    const report = evidence?.report;
    return (
      typeof item?.key === "string" &&
      typeof item.round === "number" &&
      typeof item.score === "object" &&
      item.score !== null &&
      typeof item.score.state === "string" &&
      typeof evidence === "object" &&
      evidence !== null &&
      Array.isArray(evidence.cases) &&
      Array.isArray(evidence.regression) &&
      Array.isArray(evidence.publicOriginal) &&
      Array.isArray(evidence.requiredReasons) &&
      typeof evidence.publicEvidence === "string" &&
      typeof report === "object" &&
      report !== null &&
      typeof report.present === "boolean" &&
      Array.isArray(report.reasons)
    );
  });
}

/** 저장된 성적을 읽는다. 조회에 쓰는 칸이 빠졌으면 깨진 것이다 */
export const readResult = (stateDir: string, examId: string): Promise<RecordRead<ExamResultFile>> =>
  readRecord(resultPath(stateDir, examId), (value): value is ExamResultFile => isResultFile(value as ExamResultFile | null, examId));

/** 저장된 성적. 없거나 깨졌거나 지금 읽지 못하면 null이다 */
export async function loadResult(stateDir: string, examId: string): Promise<ExamResultFile | null> {
  const read = await readResult(stateDir, examId);
  return read.status === "ok" ? read.value : null;
}
