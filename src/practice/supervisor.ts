// 2교시 감독자: 한 회차의 세 문항을 차례로 새 Codex 세션에 맡기고 공개 시험 창구·제출 고정·출처 등록을 한 뒤, 회차가 끝나면 공통 숨은 난수를 한 번 만들어 채점한다. 끊긴 뒤 다시 불러도 인도한 문항은 다시 보내지 않는다
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { listCodexFiles, codexHome } from "../adapters/codex/locate.ts";
import { isAlive, writeDurable } from "../tune/work.ts";
import { launchOf, runCodexItem, type CodexUsage, type Runner } from "./codex.ts";
import { gradeItem, prepareHidden } from "./grade.ts";
import { ITEM_KEYS, type PracticeItemKey } from "./item-keys.ts";
import { attachThread, finishOrigin, registerOrigin } from "./origin.ts";
import { BUDGETS } from "./process.ts";
import { PublicDesk, readLedger } from "./public.ts";
import { scoreItem, scoreTool, type ItemEvidence, type ItemScore } from "./score.ts";
import { freezeSubmission, readFrozen } from "./submission.ts";
import { examDir, loadExam, loadItems, loadPlan, saveItem, updateExam } from "./state.ts";
import { SUITE, type Variant } from "./suite.ts";
import { EXAM_RULES_VERSION, EXAM_SCHEMA, SUITE_VERSION, type ItemRecord, type PlanRecord, type PracticeLang } from "./types.ts";
import { createWorkspace } from "./workspace.ts";

/** 끊긴 상황을 시험에서 만들 때 쓰는 경계 */
export type CrashPoint = "registered" | "delivered" | "frozen" | "before_result";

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
  crashAt?: (point: CrashPoint, item: PracticeItemKey | null) => void;
  /** 숨은 난수를 만든다(시험에서 횟수를 센다) */
  makeSeed?: () => string;
  /** 시험 스레드 기록 파일의 지금 바이트(문항이 끝났을 때 종료 지문으로 남긴다) */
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

export type SuperviseOutcome = { status: "done" | "cancelled"; result: ExamResultFile } | { status: "busy" | "missing" | "broken" | "finished" };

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

/** 감독자 잠금(exams/<번호>/supervisor.lock). 살아 있는 감독자가 있으면 null이다 */
async function takeSupervisorLock(dir: string): Promise<{ release: () => Promise<void> } | null> {
  const path = join(dir, "supervisor.lock");
  const token = randomBytes(12).toString("hex");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, "wx");
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token }));
      } finally {
        await handle.close();
      }
      return {
        release: async () => {
          try {
            if ((JSON.parse(await readFile(path, "utf8")) as { token?: string }).token === token) await unlink(path);
          } catch {
            // 이미 없다
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let pid: unknown = null;
    try {
      pid = (JSON.parse(await readFile(path, "utf8")) as { pid?: unknown }).pid;
    } catch {
      return null;
    }
    if (typeof pid !== "number" || isAlive(pid)) return null;
    await unlink(path).catch(() => undefined);
  }
  return null;
}

/** 기본 종료 지문: 평소 Codex 홈에서 그 스레드의 기록 파일을 찾아 바이트를 잰다(압축하지 않은 것) */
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

/** 이 감독자가 만든 임시 문항 폴더만 지운다(이름과 위치를 다시 확인한다) */
async function removeWorkspace(path: string | null | undefined, root: string): Promise<void> {
  if (!path || !basename(path).startsWith("aq-practice-") || !path.startsWith(root)) return;
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) return;
  } catch {
    return;
  }
  await rm(path, { recursive: true, force: true }).catch(() => undefined);
}

const isFinal = (phase: ItemRecord["phase"]): boolean => phase === "frozen" || phase === "graded" || phase === "cancelled" || phase === "unmeasured" || phase === "unknown";

/**
 * 감독자 본체. 순서는 조건 재검사 → 출처 등록 → 새 세션 기동 → 인도 기록 → 공개 요청 처리 → 작성자 종료 → 제출 고정이다.
 * 등록·인도 경계에서 끊긴 문항은 처리 여부를 알 수 없어 불명으로 두고 다시 보내지 않는다. 각 문항의 제출은 다음 문항 전에 고정한다.
 * 회차가 끝났을 때만 공통 숨은 난수를 한 번 만들고(저장한 것이 있으면 그대로) 채점한 뒤 성적을 저장하고 풀이 사본을 정리한다.
 */
export async function superviseExam(deps: SupervisorDeps): Promise<SuperviseOutcome> {
  const now = deps.now ?? Date.now;
  const iso = (): string => new Date(now()).toISOString();
  const exam = await loadExam(deps.stateDir, deps.examId);
  if (exam === null) return { status: "missing" };
  if (exam.phase === "done" || exam.phase === "cancelled" || exam.phase === "unmeasured") return { status: "finished" };
  const plan = await loadPlan(deps.stateDir, exam.planId);
  if (plan === null || plan.fingerprint !== exam.planFingerprint) return { status: "broken" };
  const lock = await takeSupervisorLock(examDir(deps.stateDir, deps.examId));
  if (lock === null) return { status: "busy" };
  const root = deps.tmpRoot ?? tmpdir();
  try {
    await updateExam(deps.stateDir, deps.examId, (current) => ({ ...current, phase: current.phase === "reserved" ? "running" : current.phase }));
    const lang = plan.conditions.lang;
    const rounds = Array.from({ length: Math.max(1, Math.min(plan.conditions.runs, 2)) }, (_, index) => index + 1);
    let stopReason: "cancelled" | "conditions_changed" | null = null;
    for (const round of rounds) for (const key of ITEM_KEYS) {
      const variant = variantOf(deps.examId, lang, round);
      const existing = (await loadItems(deps.stateDir, deps.examId)).find((item) => item.key === key && (item.round ?? 1) === round) ?? null;
      if (existing !== null && isFinal(existing.phase)) continue;
      if (existing !== null && (existing.phase === "registered" || existing.phase === "delivered")) {
        // 인도 경계에서 끊겼다. 처리 여부를 모르므로 다시 보내지 않는다
        await saveItem(deps.stateDir, { ...existing, phase: "unknown", reason: "interrupted", updatedAt: iso() });
        await removeWorkspace(existing.workspace, root);
        continue;
      }
      const latest = await loadExam(deps.stateDir, deps.examId);
      if (stopReason === null && latest?.cancelRequestedAt) stopReason = "cancelled";
      if (stopReason === null && (await deps.currentFingerprint()) !== exam.planFingerprint) stopReason = "conditions_changed";
      if (stopReason !== null) {
        await saveItem(deps.stateDir, { examId: deps.examId, key, round, phase: stopReason === "cancelled" ? "cancelled" : "unmeasured", reason: stopReason, updatedAt: iso() });
        continue;
      }
      await runItem(deps, plan, key, round, variant, root, iso);
    }

    // 회차 종결: 공통 숨은 난수는 여기서 한 번만 만든다
    const items = await loadItems(deps.stateDir, deps.examId);
    let current = (await loadExam(deps.stateDir, deps.examId))!;
    if (current.hiddenSeed === undefined || current.hiddenSeed === null) {
      const seed = (deps.makeSeed ?? (() => randomBytes(16).toString("hex")))();
      current = (await updateExam(deps.stateDir, deps.examId, (exam) => ({ ...exam, phase: "grading", hiddenSeed: exam.hiddenSeed ?? seed })))!;
    }
    const hiddenSeed = current.hiddenSeed!;
    const resultItems: ResultItem[] = [];
    for (const round of rounds) for (const key of ITEM_KEYS) {
      const spec = SUITE[key];
      const variant = variantOf(deps.examId, lang, round);
      const record = items.find((item) => item.key === key && (item.round ?? 1) === round) ?? null;
      const ledger = await readLedger(ledgerPath(deps.stateDir, deps.examId, key, round), { examId: deps.examId, item: key });
      const grader = deps.grader ?? { prepare: prepareHidden, grade: gradeItem };
      let evidence: ItemEvidence;
      if (record?.phase === "frozen" && record.frozen) {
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
    deps.crashAt?.("before_result", null);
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
    await writeDurable(resultPath(deps.stateDir, deps.examId), `${JSON.stringify(result, null, 2)}\n`);
    for (const record of items) {
      if (record.phase === "frozen") await saveItem(deps.stateDir, { ...record, phase: "graded", updatedAt: iso() });
      await removeWorkspace(record.workspace, root);
    }
    // 풀이 사본(고정 묶음)은 채점 직후 지운다. 성적 근거는 result.json에 남는다
    await rm(join(examDir(deps.stateDir, deps.examId), "frozen"), { recursive: true, force: true }).catch(() => undefined);
    await updateExam(deps.stateDir, deps.examId, (exam) => ({ ...exam, phase: cancelled ? "cancelled" : "done", finishedAt: result.finishedAt, reason: cancelled ? "user_cancelled" : null }));
    return { status: cancelled ? "cancelled" : "done", result };
  } finally {
    await lock.release();
  }
}

async function runItem(deps: SupervisorDeps, plan: PlanRecord, key: PracticeItemKey, round: number, variant: Variant, root: string, iso: () => string): Promise<void> {
  const spec = SUITE[key];
  const itemToken = randomBytes(12).toString("hex");
  const marker = `aq-exam-${itemToken}`;
  const workspace = await createWorkspace({ key, variant, publicCommand: deps.publicCommand, marker: { examId: deps.examId, item: key, itemToken }, tmpRoot: root });
  // 응시 CLI를 띄우기 전에 출처를 먼저 등록한다
  await registerOrigin(deps.stateDir, deps.examId, { item: key, round, workspace: workspace.realDir, marker, registeredAt: iso() });
  let record: ItemRecord = { examId: deps.examId, key, round, phase: "registered", updatedAt: iso(), reason: null, workspace: workspace.dir, itemToken, threadId: null, deliveredAt: null, frozen: null, run: null };
  await saveItem(deps.stateDir, record);
  deps.crashAt?.("registered", key);

  const desk = new PublicDesk({ workspace: workspace.dir, marker: { examId: deps.examId, item: key, itemToken }, variant, ledgerPath: ledgerPath(deps.stateDir, deps.examId, key, round), tmpRoot: root });
  desk.start(200);
  const abort = new AbortController();
  const prepareMs = deps.budgets?.prepareMs ?? BUDGETS.prepareMs;
  const solveMs = deps.budgets?.solveMs?.[key] ?? BUDGETS.solveMs[key];
  let timedOut = false;
  let solveTimer: NodeJS.Timeout | null = null;
  // 준비 한도 안에 인도(첫 스레드)가 확인되지 않으면 끝낸다. 풀이 시간은 인도를 확인한 때부터 잰다
  const prepareTimer = setTimeout(() => abort.abort(), prepareMs);
  const writes: Promise<unknown>[] = [];
  const cancelPoll = setInterval(() => {
    void loadExam(deps.stateDir, deps.examId).then((exam) => {
      if (exam?.cancelRequestedAt) abort.abort();
    });
  }, deps.cancelPollMs ?? 1000);
  let threadId: string | null = null;
  const run = await runCodexItem({
    launch: launchOf(plan),
    dir: workspace.dir,
    prompt: itemPrompt(plan.conditions.lang, deps.publicCommand, marker),
    env: deps.env,
    timeoutMs: prepareMs + solveMs + (deps.budgets?.cleanupMs ?? BUDGETS.cleanupMs),
    closeGraceMs: deps.budgets?.cleanupMs ?? BUDGETS.cleanupMs,
    signal: abort.signal,
    run: deps.run,
    onThread: (id) => {
      threadId = id;
      clearTimeout(prepareTimer);
      solveTimer = setTimeout(() => {
        timedOut = true;
        abort.abort();
      }, solveMs);
      record = { ...record, phase: "delivered", threadId: id, deliveredAt: iso(), updatedAt: iso() };
      writes.push(attachThread(deps.stateDir, deps.examId, key, id, round), saveItem(deps.stateDir, record));
    },
  });
  clearTimeout(prepareTimer);
  if (solveTimer !== null) clearTimeout(solveTimer);
  clearInterval(cancelPoll);
  await Promise.all(writes);
  deps.crashAt?.("delivered", key);
  await desk.close();

  const cancelled = (await loadExam(deps.stateDir, deps.examId))?.cancelRequestedAt != null && !timedOut;
  const runSummary = { outcome: timedOut ? "timeout" : run.managed.outcome, exitCode: run.managed.exit?.code ?? null, usage: run.usage, brokenLines: run.brokenLines, outputIncomplete: run.managed.outputIncomplete, unreaped: run.managed.unreaped };
  const end = threadId === null ? null : await (deps.rolloutBytes ?? defaultRolloutBytes(deps.env, deps.homedir))(threadId);
  await finishOrigin(deps.stateDir, deps.examId, key, iso(), end, round);
  if (cancelled) {
    await saveItem(deps.stateDir, { ...record, phase: "cancelled", reason: "user_cancelled", updatedAt: iso(), run: runSummary });
    return;
  }
  if (threadId === null) {
    await saveItem(deps.stateDir, { ...record, phase: "unmeasured", reason: run.failed ?? "not_delivered", updatedAt: iso(), run: runSummary });
    return;
  }
  // 작성자(응시 CLI)의 종료를 확인한 뒤에만 고정한다
  const writerExited = run.managed.exit !== null && !run.managed.unreaped;
  await mkdir(join(examDir(deps.stateDir, deps.examId), "frozen"), { recursive: true });
  const frozen = await freezeSubmission({ workspace: workspace.dir, allowed: spec.allowedFiles, writerExited, dest: frozenPath(deps.stateDir, deps.examId, key, round) });
  if (frozen.status !== "frozen") {
    await saveItem(deps.stateDir, { ...record, phase: "unmeasured", reason: frozen.reason, updatedAt: iso(), run: runSummary });
    return;
  }
  await saveItem(deps.stateDir, { ...record, phase: "frozen", frozen: { dir: frozen.dir, fingerprint: frozen.manifest.fingerprint }, updatedAt: iso(), run: runSummary });
  deps.crashAt?.("frozen", key);
}

/** 이 시험에만 취소를 요청한다. 여러 번 불러도 처음 요청 시각을 둔다 */
export async function requestCancel(stateDir: string, examId: string, at: string): Promise<"requested" | "finished" | "missing"> {
  const exam = await loadExam(stateDir, examId);
  if (exam === null) return "missing";
  if (exam.phase === "done" || exam.phase === "cancelled" || exam.phase === "unmeasured") return "finished";
  const updated = await updateExam(stateDir, examId, (current) => ({ ...current, cancelRequestedAt: current.cancelRequestedAt ?? at }));
  return updated === null ? "missing" : "requested";
}

/** 저장된 성적을 읽는다. 없거나 깨졌으면 null이다 */
export async function loadResult(stateDir: string, examId: string): Promise<ExamResultFile | null> {
  try {
    const value = JSON.parse(await readFile(resultPath(stateDir, examId), "utf8")) as ExamResultFile;
    return value?.examId === examId && Array.isArray(value.items) ? value : null;
  } catch {
    return null;
  }
}
