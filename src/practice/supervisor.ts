// 2교시 감독자: 한 회차의 세 문항을 차례로 새 Codex 세션에 맡기고 공개 시험 창구·제출 고정·출처 등록을 한 뒤, 회차가 끝나면 공통 숨은 난수를 한 번 만들어 채점한다. 끊긴 뒤 다시 불러도 인도한 문항은 다시 보내지 않는다
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { normalizePath } from "../adapters/claude/locate.ts";
import { listCodexFiles, codexHome } from "../adapters/codex/locate.ts";
import { isAlive, writeDurable } from "../tune/work.ts";
import { launchOf, runCodexItem, type CodexUsage, type Runner } from "./codex.ts";
import { gradeItem, prepareHidden } from "./grade.ts";
import { ITEM_KEYS, type PracticeItemKey } from "./item-keys.ts";
import { attachThread, finishOrigin, readOrigins, registerOrigin } from "./origin.ts";
import { BUDGETS } from "./process.ts";
import { PublicDesk, readLedger } from "./public.ts";
import { scoreItem, scoreTool, type ItemEvidence, type ItemScore } from "./score.ts";
import { freezeSubmission, readFrozen } from "./submission.ts";
import { examDir, loadExam, loadItems, loadPlan, readItemSlot, saveItem, takeFileLock, updateExam } from "./state.ts";
import { MARKER_DIR, SUITE, type Variant } from "./suite.ts";
import { EXAM_RULES_VERSION, EXAM_SCHEMA, SUITE_VERSION, type ItemRecord, type PlanRecord, type PracticeLang } from "./types.ts";
import { createWorkspace } from "./workspace.ts";

/** 끊긴 상황을 시험에서 만들 때 쓰는 경계 */
export type CrashPoint = "registered" | "delivered" | "frozen" | "before_result" | "before_finish";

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
  cancelPollMs?: number;
  now?: () => number;
  /** 숨은 사례 준비와 채점(시험에서 바꿔 끼운다) */
  grader?: { prepare: typeof prepareHidden; grade: typeof gradeItem };
}

export interface ResultItem {
  key: PracticeItemKey;
  /** 회차(재시험 계획은 1·2) */
  round: number;
  evidence: ItemEvidence;
  score: ItemScore;
  run: ItemRecord["run"] | null;
}

/** 회차의 성적 파일(exams/<번호>/result.json). 원시 코드·출력 없이 재계산 근거만 둔다 */
export interface ExamResultFile {
  examSchema: number;
  examId: string;
  planId: string;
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
function defaultRolloutBytes(env: NodeJS.ProcessEnv, homedir: string): (threadId: string) => Promise<{ bytes: number; digest: string } | null> {
  return async (threadId) => {
    try {
      const list = await listCodexFiles(codexHome(env, homedir), null);
      const file = list.files.find((entry) => entry.recordId === threadId && !entry.compressed);
      if (file === undefined) return null;
      const body = await readFile(file.path);
      return { bytes: body.length, digest: createHash("sha256").update(body).digest("hex") };
    } catch {
      return null;
    }
  };
}

const exists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * 이 시험의 문항 폴더만 지운다. 실제 경로가 임시 루트 바로 아래의 그 문항 이름이고, 폴더 안 표식이 이 시험·문항·문항 표식과 같고,
 * 응시 CLI가 살아 있지 않을 때만 지운다. 하나라도 확인되지 않으면 두고 false다
 */
async function removeWorkspace(record: Pick<ItemRecord, "examId" | "key" | "workspace" | "itemToken" | "writerPid" | "launchedAt">, root: string, options: { writerGone?: boolean } = {}): Promise<boolean> {
  const path = record.workspace;
  if (!path || !record.itemToken) return false;
  // 작성자가 끝난 것을 이 실행에서 확인하지 않았으면, 띄웠는데 번호를 모르거나 번호가 살아 있을 때 두고 간다
  if (!options.writerGone && record.launchedAt && (typeof record.writerPid !== "number" || isAlive(record.writerPid))) return false;
  let real: string;
  let realRoot: string;
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    real = await realpath(path);
    realRoot = await realpath(root);
  } catch {
    return false;
  }
  if (normalizePath(dirname(real)) !== normalizePath(realRoot) || !basename(real).startsWith(`aq-practice-${record.key}-`)) return false;
  try {
    const marker = JSON.parse(await readFile(join(real, MARKER_DIR, "item.json"), "utf8")) as { examId?: unknown; item?: unknown; itemToken?: unknown };
    if (marker.examId !== record.examId || marker.item !== record.key || marker.itemToken !== record.itemToken) return false;
  } catch {
    return false;
  }
  await rm(real, { recursive: true, force: true }).catch(() => undefined);
  return true;
}

const isFinal = (phase: ItemRecord["phase"]): boolean => phase === "frozen" || phase === "graded" || phase === "cancelled" || phase === "unmeasured" || phase === "unknown";

/** 문항 기록이 없는데 인도했을 수 있는 흔적(스레드·끝난 시각이 적힌 출처, 고정 묶음, 영수증 장부, 읽지 못한 등록부)이 있는지 */
async function deliveryTraces(deps: SupervisorDeps, key: PracticeItemKey, round: number): Promise<boolean> {
  const origins = await readOrigins(deps.stateDir);
  if (origins.broken.includes(deps.examId)) return true;
  const entry = origins.records.find((record) => record.examId === deps.examId)?.entries.find((item) => item.item === key && (item.round ?? 1) === round);
  if (entry !== undefined && (entry.threadId !== null || entry.endedAt !== null)) return true;
  return (await exists(frozenPath(deps.stateDir, deps.examId, key, round))) || (await exists(ledgerPath(deps.stateDir, deps.examId, key, round)));
}

type StopReason = "cancelled" | "conditions_changed" | "writer_remains";

/**
 * 감독자 본체. 순서는 조건 재검사 → 출처 등록 → 취소 재확인 → 새 세션 기동 → 인도 기록 → 공개 창구 열기 → 작성자 종료 → 제출 고정이다.
 * 띄우기 전에 끊긴 문항만 새로 시작한다. 띄운 뒤 끊겼거나 기록이 깨졌거나 인도 흔적이 있는 문항은 불명으로 두고 다시 보내지 않는다.
 * 작성자가 남았을 수 있으면 다음 문항을 멈춘다. 회차가 끝났을 때만 공통 숨은 난수를 한 번 만들고 채점한다.
 * 저장된 성적이 있으면 그것을 기준으로 마무리만 다시 한다.
 */
export async function superviseExam(deps: SupervisorDeps): Promise<SuperviseOutcome> {
  const now = deps.now ?? Date.now;
  const iso = (): string => new Date(now()).toISOString();
  if ((await loadExam(deps.stateDir, deps.examId)) === null) return { status: "missing" };
  const lock = await takeFileLock(join(examDir(deps.stateDir, deps.examId), "supervisor.lock"), { waitMs: 0 });
  if (lock === null) return { status: "busy" };
  const owned = async (): Promise<void> => {
    if (!(await lock.held())) throw new SupervisorLost();
  };
  const root = deps.tmpRoot ?? tmpdir();
  try {
    // 잠금을 잡은 뒤 다시 읽는다
    const exam = await loadExam(deps.stateDir, deps.examId);
    if (exam === null) return { status: "missing" };
    if (exam.phase === "done" || exam.phase === "cancelled" || exam.phase === "unmeasured") return { status: "finished" };
    const plan = await loadPlan(deps.stateDir, exam.planId);
    if (plan === null || plan.fingerprint !== exam.planFingerprint) return { status: "broken" };
    const lang = plan.conditions.lang;
    const rounds = Array.from({ length: Math.max(1, Math.min(plan.conditions.runs, 2)) }, (_, index) => index + 1);
    let result = await loadResult(deps.stateDir, deps.examId);

    if (result === null) {
      await owned();
      if ((await updateExam(deps.stateDir, deps.examId, (current) => ({ ...current, phase: current.phase === "reserved" ? "running" : current.phase }))) === null) return { status: "storage_error" };
      let stop: StopReason | null = null;
      for (const round of rounds) {
        for (const key of ITEM_KEYS) {
          const slot = await readItemSlot(deps.stateDir, deps.examId, key, round);
          if (slot.status === "ok" && isFinal(slot.item.phase)) continue;
          if (slot.status === "broken") {
            // 기록이 깨졌다. 인도했는지 알 수 없어 다시 보내지 않고, 작성자가 남았을 수 있어 다음 문항을 멈춘다
            await saveItem(deps.stateDir, { examId: deps.examId, key, round, phase: "unknown", reason: "record_unreadable", updatedAt: iso() });
            stop ??= "writer_remains";
            continue;
          }
          if (slot.status === "ok" && slot.item.launchedAt) {
            // 띄운 뒤 끊겼다. 처리 여부를 모르므로 다시 보내지 않는다. 작성자가 끝난 것이 확인될 때만 폴더를 지우고 다음 문항으로 간다
            const gone = typeof slot.item.writerPid === "number" && !isAlive(slot.item.writerPid);
            await saveItem(deps.stateDir, { ...slot.item, phase: "unknown", reason: "interrupted", updatedAt: iso() });
            if (gone) await removeWorkspace(slot.item, root);
            else stop ??= "writer_remains";
            continue;
          }
          if (slot.status === "absent" && (await deliveryTraces(deps, key, round))) {
            await saveItem(deps.stateDir, { examId: deps.examId, key, round, phase: "unknown", reason: "record_missing", updatedAt: iso() });
            stop ??= "writer_remains";
            continue;
          }
          // 여기부터는 띄우지 않은 것이 확실하다(기록 없음·흔적 없음, 또는 띄우기 전에 끊긴 등록)
          if (slot.status === "ok") await removeWorkspace(slot.item, root);
          if (stop === null && (await deps.currentFingerprint()) !== exam.planFingerprint) stop = "conditions_changed";
          if (stop === null && (await loadExam(deps.stateDir, deps.examId))?.cancelRequestedAt) stop = "cancelled";
          if (stop !== null) {
            await saveItem(deps.stateDir, { examId: deps.examId, key, round, phase: stop === "cancelled" ? "cancelled" : "unmeasured", reason: stop, updatedAt: iso() });
            continue;
          }
          await owned();
          const outcome = await runItem(deps, plan, key, round, variantOf(deps.examId, lang, round), root, iso, owned);
          if (outcome === "cancelled") stop ??= "cancelled";
          if (outcome === "writer_remains") stop ??= "writer_remains";
        }
      }
      result = await gradeRound(deps, plan, rounds, root, iso, owned);
      if (result === null) return { status: "storage_error" };
    }

    // 마무리: 성적 → 문항 채점 표시 → 회차 완료 확인 → 풀이 사본 정리. 회차 완료를 확인하기 전에는 고정 묶음을 지우지 않는다
    await deps.crashAt?.("before_finish", null);
    await owned();
    const items = await loadItems(deps.stateDir, deps.examId);
    for (const record of items) if (record.phase === "frozen") await saveItem(deps.stateDir, { ...record, phase: "graded", updatedAt: iso() });
    const outcome = result.outcome;
    const finished = await updateExam(deps.stateDir, deps.examId, (current) => ({ ...current, phase: outcome === "cancelled" ? "cancelled" : "done", finishedAt: result.finishedAt, reason: outcome === "cancelled" ? "user_cancelled" : null }));
    if (finished === null || finished.phase !== (outcome === "cancelled" ? "cancelled" : "done")) return { status: "storage_error" };
    // 고정까지 간 문항은 작성자 종료를 확인했다. 그 밖의 문항은 작성자 상태를 다시 본다
    for (const record of items) await removeWorkspace(record, root, { writerGone: record.phase === "frozen" || record.phase === "graded" });
    // 풀이 사본(고정 묶음)은 채점이 끝나고 회차 완료를 확인한 뒤 지운다. 성적 근거는 result.json에 남는다
    await rm(join(examDir(deps.stateDir, deps.examId), "frozen"), { recursive: true, force: true }).catch(() => undefined);
    return { status: outcome, result };
  } catch (error) {
    if (error instanceof SupervisorLost) return { status: "lost" };
    throw error;
  } finally {
    await lock.release();
  }
}

/** 회차 종결: 채점 단계로 바꾸며 공통 숨은 난수를 한 번만 정하고(저장한 것이 있으면 그대로), 취소 여부도 그 갱신에서 읽는다. 채점해 성적을 저장한다 */
async function gradeRound(deps: SupervisorDeps, plan: PlanRecord, rounds: number[], root: string, iso: () => string, owned: () => Promise<void>): Promise<ExamResultFile | null> {
  const before = await loadExam(deps.stateDir, deps.examId);
  const seed = before?.hiddenSeed ? null : (deps.makeSeed ?? (() => randomBytes(16).toString("hex")))();
  await owned();
  const current = await updateExam(deps.stateDir, deps.examId, (exam) => ({ ...exam, phase: "grading", hiddenSeed: exam.hiddenSeed ?? seed }));
  if (current === null || !current.hiddenSeed) return null;
  const hiddenSeed = current.hiddenSeed;
  const items = await loadItems(deps.stateDir, deps.examId);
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
      if ((record?.phase === "frozen" || record?.phase === "graded") && record.frozen) {
        const prep = await grader.prepare(spec, variant, round === 1 ? hiddenSeed : `${hiddenSeed}:r${round}`, { budgetMs: deps.budgets?.hiddenMs, tmpRoot: root });
        const frozen = await readFrozen(record.frozen.dir, { fingerprint: record.frozen.fingerprint, allowed: spec.allowedFiles });
        evidence = await grader.grade({ spec, variant, prep, frozen, expectedFingerprint: record.frozen.fingerprint, ledger, unmeasuredReason: frozen === null ? "frozen_mismatch" : null, tmpRoot: root });
      } else {
        // 측정하지 못한 문항은 숨은 사례를 돌리지 않는다
        const empty = { cases: [], perCaseMs: 0, control: [], start: [] };
        evidence = await grader.grade({ spec, variant, prep: empty, frozen: null, expectedFingerprint: null, ledger, unmeasuredReason: record?.reason ?? record?.phase ?? "not_run", tmpRoot: root });
      }
      resultItems.push({ key, round, evidence, score: scoreItem(evidence), run: record?.run ?? null });
    }
  }
  await deps.crashAt?.("before_result", null);
  const cancelled = items.some((item) => item.phase === "cancelled") || current.cancelRequestedAt !== null;
  const usage = resultItems.reduce<CodexUsage | null>((sum, item) => {
    const value = item.run?.usage ?? null;
    if (value === null) return sum;
    return { inputTokens: (sum?.inputTokens ?? 0) + value.inputTokens, cachedInputTokens: (sum?.cachedInputTokens ?? 0) + value.cachedInputTokens, outputTokens: (sum?.outputTokens ?? 0) + value.outputTokens };
  }, null);
  const result: ExamResultFile = {
    examSchema: EXAM_SCHEMA,
    examId: deps.examId,
    planId: plan.planId,
    examRulesVersion: EXAM_RULES_VERSION,
    suiteVersion: SUITE_VERSION,
    finishedAt: iso(),
    outcome: cancelled ? "cancelled" : "done",
    items: resultItems,
    tool: scoreTool(resultItems.filter((item) => item.round === 1).map((item) => item.score)),
    rounds: rounds.map((round) => ({ round, tool: scoreTool(resultItems.filter((item) => item.round === round).map((item) => item.score)) })),
    retestOf: plan.conditions.retestOf,
    usage,
  };
  await owned();
  await writeDurable(resultPath(deps.stateDir, deps.examId), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

type ItemOutcome = "frozen" | "unmeasured" | "cancelled" | "writer_remains";

async function runItem(deps: SupervisorDeps, plan: PlanRecord, key: PracticeItemKey, round: number, variant: Variant, root: string, iso: () => string, owned: () => Promise<void>): Promise<ItemOutcome> {
  const spec = SUITE[key];
  const itemToken = randomBytes(12).toString("hex");
  const marker = `aq-exam-${itemToken}`;
  const workspace = await createWorkspace({ key, variant, publicCommand: deps.publicCommand, marker: { examId: deps.examId, item: key, itemToken }, tmpRoot: root });
  // 응시 CLI를 띄우기 전에 출처를 먼저 등록한다. 문항 기록은 한 줄로 차례대로 쓴다(늦게 끝난 쓰기가 새 상태를 덮지 않게)
  await registerOrigin(deps.stateDir, deps.examId, { item: key, round, workspace: workspace.realDir, marker, registeredAt: iso() });
  let record: ItemRecord = { examId: deps.examId, key, round, phase: "registered", updatedAt: iso(), reason: null, workspace: workspace.dir, itemToken, threadId: null, deliveredAt: null, frozen: null, run: null, launchedAt: null, writerPid: null };
  let chain: Promise<void> = Promise.resolve();
  const persist = (next: ItemRecord): Promise<void> => {
    record = next;
    chain = chain.then(() => saveItem(deps.stateDir, next));
    return chain;
  };
  await persist(record);
  await deps.crashAt?.("registered", key);

  // 띄우기 직전에 취소와 잠금을 다시 본다. 이 뒤의 취소는 실행 중 취소로 처리한다
  await owned();
  if ((await loadExam(deps.stateDir, deps.examId))?.cancelRequestedAt) {
    await persist({ ...record, phase: "cancelled", reason: "cancelled", updatedAt: iso() });
    await removeWorkspace(record, root);
    return "cancelled";
  }
  await persist({ ...record, launchedAt: iso(), updatedAt: iso() });

  const desk = new PublicDesk({ workspace: workspace.dir, marker: { examId: deps.examId, item: key, itemToken }, variant, ledgerPath: ledgerPath(deps.stateDir, deps.examId, key, round), tmpRoot: root });
  const abort = new AbortController();
  // 멈추라는 신호가 오면 새 공개 요청을 바로 닫는다(진행 중인 실행은 끝까지)
  abort.signal.addEventListener("abort", () => void desk.close().catch(() => undefined), { once: true });
  const prepareMs = deps.budgets?.prepareMs ?? BUDGETS.prepareMs;
  const solveMs = deps.budgets?.solveMs?.[key] ?? BUDGETS.solveMs[key];
  let timedOut = false;
  let prepareExpired = false;
  let solveTimer: NodeJS.Timeout | null = null;
  // 준비 한도 안에 인도(첫 스레드)가 확인되지 않으면 끝낸다. 풀이 시간은 인도를 확인한 때부터 잰다
  const prepareTimer = setTimeout(() => {
    prepareExpired = true;
    abort.abort();
  }, prepareMs);
  const cancelPoll = setInterval(() => {
    void loadExam(deps.stateDir, deps.examId)
      .then((exam) => {
        if (exam?.cancelRequestedAt) abort.abort();
      })
      .catch(() => undefined);
  }, deps.cancelPollMs ?? 1000);
  let threadId: string | null = null;
  const writes: Promise<unknown>[] = [];
  let run: Awaited<ReturnType<typeof runCodexItem>>;
  try {
    run = await runCodexItem({
      launch: launchOf(plan),
      dir: workspace.dir,
      prompt: itemPrompt(plan.conditions.lang, deps.publicCommand, marker),
      env: deps.env,
      timeoutMs: prepareMs + solveMs + (deps.budgets?.cleanupMs ?? BUDGETS.cleanupMs),
      closeGraceMs: deps.budgets?.cleanupMs ?? BUDGETS.cleanupMs,
      signal: abort.signal,
      run: deps.run,
      onSpawn: (child) => {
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
        const delivered = Promise.all([attachThread(deps.stateDir, deps.examId, key, id, round), persist({ ...record, phase: "delivered", threadId: id, deliveredAt: iso(), updatedAt: iso() })]).then(() => {
          if (!abort.signal.aborted) desk.start(200);
        });
        writes.push(delivered);
      },
    });
  } finally {
    clearTimeout(prepareTimer);
    if (solveTimer !== null) clearTimeout(solveTimer);
    clearInterval(cancelPoll);
    await Promise.allSettled(writes);
    await desk.close().catch(() => undefined);
  }
  await Promise.all(writes);
  await deps.crashAt?.("delivered", key);

  const cancelled = (await loadExam(deps.stateDir, deps.examId))?.cancelRequestedAt != null && !timedOut;
  const runSummary = { outcome: timedOut ? "timeout" : run.managed.outcome, exitCode: run.managed.exit?.code ?? null, usage: run.usage, brokenLines: run.brokenLines, outputIncomplete: run.managed.outputIncomplete, unreaped: run.managed.unreaped };
  const end = threadId === null ? null : await (deps.rolloutBytes ?? defaultRolloutBytes(deps.env, deps.homedir))(threadId);
  await finishOrigin(deps.stateDir, deps.examId, key, iso(), end, round);
  // 작성자(응시 CLI와 출력을 물려받은 자식)의 종료가 확인돼야 고정한다. 남았을 수 있으면 미측정이고 다음 문항을 멈춘다
  const writerExited = run.managed.exit !== null && !run.managed.unreaped && !run.managed.outputIncomplete && run.managed.externalChildren === "none_observed";
  if (!writerExited && run.managed.outcome !== "spawn_failed") {
    await persist({ ...record, phase: "unmeasured", reason: "writer_running", updatedAt: iso(), run: runSummary });
    return "writer_remains";
  }
  if (cancelled) {
    await persist({ ...record, phase: "cancelled", reason: "user_cancelled", updatedAt: iso(), run: runSummary });
    await removeWorkspace(record, root, { writerGone: true });
    return "cancelled";
  }
  if (threadId === null) {
    const reason = run.managed.outcome === "spawn_failed" ? "spawn_failed" : prepareExpired ? "prepare_timeout" : (run.failed ?? "not_delivered");
    await persist({ ...record, phase: "unmeasured", reason, updatedAt: iso(), run: runSummary });
    await removeWorkspace(record, root, { writerGone: true });
    return "unmeasured";
  }
  // 실행 장애(턴 실패·오류 이벤트)와 정상 완료 없는 종료는 제출 실패가 아니라 미측정이다. 마감으로 끝낸 것은 확정된 제출을 채점한다
  if (!timedOut && (run.failed !== null || !run.completed)) {
    await persist({ ...record, phase: "unmeasured", reason: run.failed ?? "abnormal_exit", updatedAt: iso(), run: runSummary });
    await removeWorkspace(record, root, { writerGone: true });
    return "unmeasured";
  }
  await mkdir(join(examDir(deps.stateDir, deps.examId), "frozen"), { recursive: true });
  const frozen = await freezeSubmission({ workspace: workspace.dir, allowed: spec.allowedFiles, writerExited, dest: frozenPath(deps.stateDir, deps.examId, key, round) });
  if (frozen.status !== "frozen") {
    await persist({ ...record, phase: "unmeasured", reason: frozen.reason, updatedAt: iso(), run: runSummary });
    return "unmeasured";
  }
  await persist({ ...record, phase: "frozen", frozen: { dir: frozen.dir, fingerprint: frozen.manifest.fingerprint }, updatedAt: iso(), run: runSummary });
  await deps.crashAt?.("frozen", key);
  return "frozen";
}

/** 이 시험에만 취소를 요청한다. 잠금 안에서 최신 상태를 다시 읽어, 채점에 들어갔거나 끝난 회차에는 적지 않는다. 여러 번 불러도 처음 요청 시각을 둔다 */
export async function requestCancel(stateDir: string, examId: string, at: string): Promise<"requested" | "finished" | "missing" | "busy"> {
  if ((await loadExam(stateDir, examId)) === null) return "missing";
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

/** 저장된 성적을 읽는다. 없거나 깨졌으면 null이다 */
export async function loadResult(stateDir: string, examId: string): Promise<ExamResultFile | null> {
  try {
    const value = JSON.parse(await readFile(resultPath(stateDir, examId), "utf8")) as ExamResultFile;
    return value?.examId === examId && value.examSchema === EXAM_SCHEMA && Array.isArray(value.items) && Array.isArray(value.rounds) && (value.outcome === "done" || value.outcome === "cancelled") ? value : null;
  } catch {
    return null;
  }
}
