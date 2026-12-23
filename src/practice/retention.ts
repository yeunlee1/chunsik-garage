// 2교시 자료의 보관 기한과 정리: 완료 30일 뒤 자세한 성적·영수증·문항 기록을 지우고 날짜·도구·버전·완주 여부 요약만 두며, 90일 뒤 그 회차를 지운다. 전체 정리는 진행 중 시험을 지키고 새 시작과 같은 잠금 안에서 한다
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectedRealDir, removeTree, type TreeSize } from "../state/folder.ts";
import { lstat, readdir } from "../state/held.ts";
import { writeDurable } from "../tune/work.ts";
import { activeExamId, groupDir, groupReportPath, readGroups } from "./group.ts";
import { DETAIL_KEEP_MS, SUMMARY_KEEP_MS, summaryFields } from "./result.ts";
import { DAMAGED, examDir, examUnread, idTime, lockHolder, planPath, practiceDir, readPlan, readPracticeIndex, readRecord, RecordUnread, saveExam, settled, startLinkPath, takePracticeLock, takeReportLock, type PracticeLock, type RecordRead, type PracticeIndex } from "./state.ts";
import { keepWriterEvidence, readResult, sweepExpiredWorkspaces } from "./supervisor.ts";
import { ACTIVE_EXAM_PHASES, type ExamRecord, type PracticeTool } from "./types.ts";

/** 만료 뒤 남기는 요약(exams/<번호>/summary.json). 숫자 성적·근거는 없다 */
export interface ExamSummary {
  examId: string;
  finishedAt: string;
  tool: PracticeTool;
  outcome: string;
  examRulesVersion: string | null;
  suiteVersion: string | null;
}

export interface PruneReport {
  status: "ok" | "locked" | "link";
  /** 자세한 성적을 지우고 요약만 남긴 회차 */
  detailsRemoved: string[];
  /** 통째로 지운 회차 */
  examsRemoved: string[];
  plansRemoved: number;
  /** 지우다 실패한 것(코드만) */
  failed: { name: string; code: string }[];
}

const summaryPath = (stateDir: string, examId: string): string => join(examDir(stateDir, examId), "summary.json");

/** 만료 요약을 읽는다. 바뀐 파일의 원문이 조회에 나가지 않게, 정해 둔 칸만 모양을 다시 확인해 싣는다 */
export async function readSummary(stateDir: string, examId: string): Promise<RecordRead<ExamSummary>> {
  const read = await readRecord(summaryPath(stateDir, examId), (value): value is ExamSummary => (value as ExamSummary).examId === examId && summaryFields(examId, value as ExamSummary) !== null);
  return read.status === "ok" ? { status: "ok", value: summaryFields(examId, read.value)! } : read;
}

/** 만료 요약. 없거나 깨졌으면 null이고, 지금 읽지 못하면 RecordUnread를 낸다 */
export const loadSummary = async (stateDir: string, examId: string): Promise<ExamSummary | null> => settled(await readSummary(stateDir, examId));

/** 회차가 끝난 시각. 끝나지 않았으면 null이다 */
const endedAt = (exam: ExamRecord): number | null => {
  if (ACTIVE_EXAM_PHASES.includes(exam.phase)) return null;
  const at = Date.parse(exam.finishedAt ?? exam.createdAt);
  return Number.isFinite(at) ? at : null;
};

/**
 * 끝난 시각으로 본 보관 상태. 조회·재시험 계획·성적표·정리가 모두 이것을 따른다. 다른 프로그램이 파일을 쥐고 있거나 정리가 돌지 못해 남은 자료가 기한 뒤에 다시 쓰이지 않게 한다.
 * full은 자세한 성적이 있는 동안(끝나지 않은 회차도), summary는 요약만 보일 때, gone은 아무것도 보이지 않을 때다
 */
export function retentionOf(exam: ExamRecord, nowMs: number): "full" | "summary" | "gone" {
  const ended = endedAt(exam);
  if (ended === null || nowMs < ended + DETAIL_KEEP_MS) return "full";
  return nowMs < ended + SUMMARY_KEEP_MS ? "summary" : "gone";
}

/** 30일이 지나도 90일까지 남기는 회차 파일 */
const SUMMARY_FILES = ["exam.json", "summary.json", "writers.json"];

/**
 * 만료 뒤 남길 요약을 지금 있는 기록으로 만든다. 요약 칸은 정해 둔 모양만 쓴다(성적 파일의 버전 칸 같은 데 든 원문이 요약으로 옮겨 가지 않게).
 * 성적이나 계획을 지금 읽지 못하면 도구나 버전을 짐작하지 않고 오류를 낸다
 */
export async function summaryOf(stateDir: string, exam: ExamRecord): Promise<ExamSummary | null> {
  const result = settled(await readResult(stateDir, exam.examId));
  const tool = result?.examinee ?? settled(await readPlan(stateDir, exam.planId))?.conditions.tool ?? "codex";
  return summaryFields(exam.examId, { finishedAt: exam.finishedAt ?? exam.createdAt, tool, outcome: result?.outcome ?? exam.phase, examRulesVersion: result?.examRulesVersion ?? null, suiteVersion: result?.suiteVersion ?? null });
}

const exists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
};

/** 지우기를 이어 하며 지운 양과 처음 난 오류를 모은다. 하나가 막혀도 나머지(점수가 든 성적 파일)를 지우고, 못 지운 것은 다음 정리가 다시 지운다 */
class Eraser {
  readonly total: TreeSize = { files: 0, bytes: 0, links: 0 };
  blocked: unknown = null;
  constructor(private readonly boundary: string) {}

  /** 지웠으면 참, 막혔으면 거짓이다 */
  async remove(path: string): Promise<boolean> {
    try {
      const size = await removeTree(path, this.boundary);
      this.total.files += size.files;
      this.total.bytes += size.bytes;
      this.total.links += size.links;
      return true;
    } catch (error) {
      this.blocked ??= error;
      return false;
    }
  }

  /** 폴더 안에서 남길 것(keep) 밖의 것을 지운다. 다 지웠으면 참이다. 폴더가 아닌 것(없는 것, 링크)의 안은 보지 않는다 */
  async inside(path: string, keep: readonly string[]): Promise<boolean> {
    let clear = true;
    try {
      if (!(await exists(path)) || !(await lstat(path)).isDirectory()) return true;
      for (const name of await readdir(path)) if (!keep.includes(name)) clear = (await this.remove(join(path, name))) && clear;
    } catch (error) {
      this.blocked ??= error;
      return false;
    }
    return clear;
  }

  /** 막힌 것이 있었으면 그 오류를 낸다 */
  check(): void {
    if (this.blocked !== null) throw this.blocked;
  }
}

const supervisorLock = (stateDir: string, examId: string): string => join(examDir(stateDir, examId), "supervisor.lock");

/**
 * 회차 폴더에서 회차 기록 밖의 것을 지운다. 다 지웠으면 참이다. 남은 임시 문항 폴더를 먼저 지우고(실제 경로·표식을 다시 확인한다), 지우지 못했으면 문항 기록도 남긴다(그 자리는 문항 기록에만 있다)
 */
async function eraseInside(eraser: Eraser, stateDir: string, examId: string, tmpRoot: string): Promise<boolean> {
  const swept = await sweepExpiredWorkspaces(stateDir, examId, tmpRoot);
  eraser.blocked ??= swept;
  return (await eraser.inside(examDir(stateDir, examId), swept === null ? ["exam.json"] : ["exam.json", "items"])) && swept === null;
}

/** 성적표를 쓰는 쪽과 같은 차례(게시 차례 → 2교시 잠금)로 둘 다 잡는다. 하나라도 잡지 못하면 잡은 것을 놓는다 */
async function takeLocks(stateDir: string): Promise<{ order: PracticeLock; lock: PracticeLock } | null> {
  const order = await takeReportLock(stateDir);
  if (order === null) return null;
  let lock: PracticeLock | null = null;
  try {
    lock = await takePracticeLock(stateDir);
  } finally {
    if (lock === null) await order.release();
  }
  return lock === null ? null : { order, lock };
}

/**
 * 성적표에 만료된 성적이 있을 수 있는 회차인가: 자세한 성적이 만료됐거나, 재시험인데 원시험이 만료됐거나 기록이 없는 것(재시험의 성적표에는 원시험의 점수와 그 점수로 낸 중앙값도 있다).
 * 지금 읽지 못한 원시험은 만료됐는지 모르므로 다음에 본다
 */
export function scoresExpired(index: PracticeIndex, nowMs: number): (exam: ExamRecord) => boolean {
  const expired = (exam: ExamRecord): boolean => retentionOf(exam, nowMs) !== "full";
  return (exam) => {
    if (expired(exam)) return true;
    const retestOf = index.plans.find((plan) => plan.planId === exam.planId)?.conditions.retestOf ?? null;
    if (retestOf === null || index.unread.exams.has(retestOf)) return false;
    const original = index.exams.find((other) => other.examId === retestOf);
    return original === undefined || expired(original);
  };
}

/**
 * 만료된 2교시 자료를 지운다. 2교시 잠금 안에서 하고, 진행 중 회차와 읽지 못한 회차는 건드리지 않는다.
 * 지우기는 상태 폴더 밖과 링크의 대상을 건드리지 않는 removeTree를 쓴다. 출처 색인(origins)은 1교시 제외에 쓰므로 여기서 지우지 않는다.
 *
 * 회차를 통째로 지울 때는 계획, 시작 연결, 폴더 안의 나머지, 회차 기록의 차례다. 계획에는 받은 승인이 들어 있어, 회차부터 지우고 막히면 남은 계획으로 확인창 없이 새 시험이 시작된다.
 * 계획이 막히면 연결과 회차 기록을 남겨 같은 계획이 그 회차를 가리키게 하고, 계획이 지워진 뒤에 막히면 조회에는 없는 회차가 되어 다음 정리가 마저 지운다.
 *
 * prepareReport: 2교시 잠금 안에서 성적표(접수 번호나 접수 없는 회차 번호)를 저장된 사실로 만들고(쓰지는 않는다) 그 화면을 쓸 함수를 돌려준다(보일 것이 없으면 null).
 * 돌려준 함수는 2교시 잠금을 놓은 뒤 게시 차례 안에서 부른다(쓰지 못하면 false). 주지 않았거나 보일 것이 없거나 쓰지 못하면 만료된 성적이 있는 성적표는 지운다
 */
export async function prunePractice(stateDir: string, nowMs: number, options: { tmpRoot?: string; prepareReport?: (id: string) => Promise<(() => Promise<boolean>) | null> } = {}): Promise<PruneReport> {
  const report: PruneReport = { status: "ok", detailsRemoved: [], examsRemoved: [], plansRemoved: 0, failed: [] };
  if (!(await exists(practiceDir(stateDir)))) return report;
  const info = await lstat(practiceDir(stateDir));
  if (info.isSymbolicLink() || !info.isDirectory()) return { ...report, status: "link" };
  // 지우거나 다시 쓴 성적표 위에 앞서 그린 화면이 다시 써지지 않게 게시 차례도 잡는다
  const locks = await takeLocks(stateDir);
  if (locks === null) return { ...report, status: "locked" };
  const { order, lock } = locks;
  // 만료된 성적을 뺀 성적표는 2교시 잠금 안에서 만들어 두고, 잠금을 놓은 뒤 게시 차례 안에서 쓴다
  const rewrites: { id: string; path: string; publish: (() => Promise<boolean>) | null }[] = [];
  const rewrite = async (id: string, path: string): Promise<void> => {
    rewrites.push({ id, path, publish: (await options.prepareReport?.(id).catch(() => null)) ?? null });
  };
  /** 지우지 못한 것은 번호마다 한 번만 알린다 */
  const fail = (name: string, error: unknown): void => {
    if (!report.failed.some((entry) => entry.name === name)) report.failed.push({ name, code: (error as NodeJS.ErrnoException).code ?? "unknown" });
  };
  const viewPath = (examId: string): string => join(practiceDir(stateDir), "views", examId + ".html");
  const tmpRoot = options.tmpRoot ?? tmpdir();
  try {
    const boundary = await expectedRealDir(stateDir);
    const index = await readPracticeIndex(stateDir);
    // 목록을 읽지 못하면 무엇이 보관 중인지 알 수 없다
    if (index.listError !== null) throw new RecordUnread(index.listError);
    const plans = new Map(index.plans.map((plan) => [plan.planId, plan]));
    const planOf = new Map([...index.links].map(([planId, examId]) => [examId, planId]));
    const hasPlan = (planId: string): boolean => plans.has(planId) || index.unread.plans.has(planId);
    /** 보관 중이거나 읽지 못한 회차가 쓰는 계획과, 회차와 함께 지우려 한 계획(막힌 까닭은 그 회차 번호로 알렸다) */
    const settledPlans = new Set<string>();

    const eraseExam = async (examId: string, planId: string | null): Promise<void> => {
      if (planId !== null) settledPlans.add(planId);
      const eraser = new Eraser(boundary);
      const planGone = planId === null || (await eraser.remove(planPath(stateDir, planId)));
      if (planGone && planId !== null) await eraser.remove(startLinkPath(stateDir, planId));
      // 성적표도 회차 기록보다 먼저 지운다(회차 없이 남은 성적표는 다시 찾지 못한다)
      const viewGone = await eraser.remove(viewPath(examId));
      const clear = await eraseInside(eraser, stateDir, examId, tmpRoot);
      if (planGone && viewGone && clear) await eraser.remove(examDir(stateDir, examId));
      eraser.check();
    };

    for (const exam of index.exams) {
      // 계획이 없는 끝난 회차는 앞선 정리가 계획까지 지우고 막힌 것이다. 조회에도 없는 회차라 나이와 상관없이 마저 지운다
      const kept = !ACTIVE_EXAM_PHASES.includes(exam.phase) && !hasPlan(exam.planId) ? "gone" : retentionOf(exam, nowMs);
      if (kept !== "gone") settledPlans.add(exam.planId);
      if (kept === "full") continue;
      const dir = examDir(stateDir, exam.examId);
      try {
        if (!(await lock.held())) break;
        if (kept === "gone") {
          await eraseExam(exam.examId, exam.planId);
          report.examsRemoved.push(exam.examId);
          continue;
        }
        // 문항 기록을 지우기 전에, 남은 임시 문항 폴더를 실제 경로·표식을 다시 확인해 지운다
        let held = await sweepExpiredWorkspaces(stateDir, exam.examId, tmpRoot);
        // 요약이 있는데 남은 것이 있으면 앞선 정리가 도중에 막힌 것이라 마저 지운다. 띄우기 전에 닫은 회차처럼 처음부터 상세 기록이 없었으면 그대로 둔다
        const details = (await readdir(dir)).filter((name) => !SUMMARY_FILES.includes(name));
        if (details.includes("result.json") || details.includes("items") || (details.length > 0 && (await exists(summaryPath(stateDir, exam.examId))))) {
          // 앞선 정리가 도중에 멈췄으면 성적은 지워졌고 요약만 있다. 있는 요약을 덜 아는 것으로 덮지 않는다
          const summary = (await loadSummary(stateDir, exam.examId)) ?? (await summaryOf(stateDir, exam));
          if (!(await lock.held())) break;
          // 요약을 먼저 쓰고 자세한 것을 지운다(중간에 끊겨도 요약은 남는다)
          if (summary !== null) await writeDurable(summaryPath(stateDir, exam.examId), `${JSON.stringify(summary, null, 2)}\n`);
          // 문항 기록을 지워도 접수의 다음 도구가 앞 작성자의 종료를 같은 근거로 판정하도록 종료 증거만 따로 남긴다
          await keepWriterEvidence(stateDir, exam.examId).catch((error: unknown) => (held ??= error));
          // 회차 기록의 숨은 난수도 지운다(만료 뒤에는 채점 근거를 되살릴 수 없게)
          if (exam.hiddenSeed) await saveExam(stateDir, { ...exam, hiddenSeed: null });
          const eraser = new Eraser(boundary);
          eraser.blocked = held;
          // 문항 폴더나 증거를 마저 볼 것이 있으면 문항 기록을 남긴다. 나머지(점수가 든 성적 파일)는 지운다
          await eraser.inside(dir, held === null ? SUMMARY_FILES : [...SUMMARY_FILES, "items"]);
          eraser.check();
          report.detailsRemoved.push(exam.examId);
        }
      } catch (error) {
        fail(exam.examId, error);
      }
    }
    for (const [examId, code] of index.unread.exams) {
      const planId = planOf.get(examId) ?? null;
      const at = idTime(examId);
      // 내용이 깨진 회차는 끝난 때를 알 수 없어 번호를 붙인 때로 90일을 세고, 감독자가 없을 때만 지운다
      if (code === DAMAGED && nowMs >= at + SUMMARY_KEEP_MS && (await lockHolder(supervisorLock(stateDir, examId))) === "none") {
        try {
          if (!(await lock.held())) break;
          await eraseExam(examId, planId);
          report.examsRemoved.push(examId);
        } catch (error) {
          fail(examId, error);
        }
        continue;
      }
      // 끝났는지 알 수 없으므로 딸린 계획·연결·접수도 둔다. 지금 읽지 못한 것은 기한이 지났을 수 있을 때만 알린다
      if (planId !== null) settledPlans.add(planId);
      if (code !== DAMAGED && nowMs >= at + DETAIL_KEEP_MS) fail(examId, new RecordUnread(code));
    }
    // 앞선 정리가 회차 기록까지 지우고 막힌 것(0.7.0은 회차 기록부터 지웠다)을 마저 지운다
    for (const { examId, planId } of index.remains) {
      try {
        if (!(await lock.held())) break;
        if ((await lockHolder(supervisorLock(stateDir, examId))) === "none") await eraseExam(examId, planId);
      } catch (error) {
        fail(examId, error);
      }
    }
    // 파생 성적표에도 상세 점수가 들어 있으므로 해당 회차와 같은 기한을 적용한다
    const outdated = scoresExpired(index, nowMs);
    // 저장된 1교시 결과 화면이 접수 없는 회차의 성적표로 잇는다. 요약이 남은 동안은 만료된 성적을 뺀 화면으로 다시 쓰고, 회차를 지웠으면 그릴 것이 없어 아래에서 지운다
    for (const exam of index.exams) {
      const path = viewPath(exam.examId);
      if (outdated(exam) && (await exists(path))) await rewrite(exam.examId, path);
    }
    const { groups, lost, unread: unreadGroups } = await readGroups(stateDir);
    for (const group of groups) {
      const exams = index.exams.filter(exam => group.rows.some(row => row.planId === exam.planId));
      const expired = exams.some(outdated);
      // 계획이 하나도 없는 접수는 앞선 정리가 계획까지 지우고 막힌 것이다
      const old = nowMs >= Date.parse(group.createdAt) + SUMMARY_KEEP_MS || !group.rows.some(row => hasPlan(row.planId) || hasPlan(row.initialPlanId));
      const stale = old && exams.every(exam => report.examsRemoved.includes(exam.examId)) && group.rows.every(row => examUnread(index, row.planId, row.examId) === null);
      if (!(await lock.held())) break;
      try {
        // 성적표는 파생 자료다. 만료된 행이 있으면 그 행의 상세를 뺀 화면을 만들어 둔다(다른 행은 살아 있다)
        if (stale) {
          const eraser = new Eraser(boundary);
          const path = groupDir(stateDir, group.groupId);
          if (await eraser.inside(path, ["group.json"])) await eraser.remove(path);
          eraser.check();
        } else if (expired) await rewrite(group.groupId, groupReportPath(stateDir, group.groupId));
      } catch (error) {
        fail(group.groupId, error);
      }
    }
    // 접수 기록이 없거나 깨진 접수는 조회에 없고 만든 때를 번호로만 안다
    const groupTime = (groupId: string): number => idTime(groupId.slice(2));
    for (const groupId of lost) {
      if (nowMs < groupTime(groupId) + SUMMARY_KEEP_MS || !(await lock.held())) continue;
      await removeTree(groupDir(stateDir, groupId), boundary).catch((error: unknown) => fail(groupId, error));
    }
    for (const [groupId, code] of unreadGroups) if (nowMs >= groupTime(groupId) + DETAIL_KEEP_MS) fail(groupId, new RecordUnread(code));
    // 진행 중이거나 보관 중인 회차가 쓰지 않는 계획은 만든 지 90일이 지나면 지운다. 읽지 못한 계획은 만든 때를 번호로 안다
    for (const planId of [...plans.keys(), ...index.unread.plans.keys()]) {
      if (settledPlans.has(planId)) continue;
      const created = Date.parse(plans.get(planId)?.createdAt ?? "") || idTime(planId);
      if (!Number.isFinite(created) || nowMs < created + SUMMARY_KEEP_MS) continue;
      try {
        if (!(await lock.held())) break;
        // 연결을 읽지 못하면 그 계획의 회차가 있는지 알 수 없다
        const linkCode = index.unread.links.get(planId);
        if (linkCode !== undefined && linkCode !== DAMAGED) throw new RecordUnread(linkCode);
        await removeTree(planPath(stateDir, planId), boundary);
        await removeTree(startLinkPath(stateDir, planId), boundary);
        report.plansRemoved++;
      } catch (error) {
        fail(planId, error);
      }
    }
    // 계획이 없는 시작 연결은 계획까지 지우고 막힌 것이다
    for (const planId of [...index.links.keys(), ...index.unread.links.keys()]) {
      if (hasPlan(planId) || settledPlans.has(planId) || !(await lock.held())) continue;
      await removeTree(startLinkPath(stateDir, planId), boundary).catch((error: unknown) => fail(planId, error));
    }
    // 2교시 잠금을 놓고 게시 차례 안에서 성적표를 쓴다(느린 쓰기가 다른 접수의 취소·기동을 막지 않게). 보일 것이 없거나 쓰지 못하면 만료된 상세가 남지 않게 지운다
    await lock.release();
    for (const { id, path, publish } of rewrites) {
      if (!(await order.held())) break;
      try {
        if (publish === null || !(await publish().catch(() => false))) await removeTree(path, boundary);
      } catch (error) {
        fail(id, error);
      }
    }
  } finally {
    // 이미 놓은 잠금을 다시 놓아도 아무 일도 없다(자기 것일 때만 지운다)
    await lock.release();
    await order.release();
  }
  return report;
}

export interface PracticeCleanAll {
  status: "removed" | "active" | "locked" | "link" | "missing";
  files: number;
  bytes: number;
  /** 정리 전에 알릴 한계: 원본의 표식까지 손상된 과거 시험은 이후 일반 기록과 구분할 수 없다 */
  limit: "past_exam_records_may_count_as_general";
  /** 끝나지 않아 정리를 막은 시험의 번호(접수에 속하면 접수 번호, 접수 기록을 잃었으면 회차 번호). active일 때만 있고, 기록을 읽지 못한 회차가 막았으면 없다 */
  id?: string;
}

/** 전체 정리에서 지우는 폴더의 차례. 승인이 든 계획을 가장 먼저 지운다(까닭은 prunePractice와 같다) */
const ALL_ORDER = ["plans", "starts", "exams"];

/**
 * 전체 정리(clean --all)의 2교시 몫. 2교시 잠금 안에서 진행 중 회차가 없을 때만 지운다(제외 색인 포함). 잠금 파일은 잠금을 풀 때 지운다.
 * 진행 중 회차가 있으면 아무것도 지우지 않는다. 다른 프로그램이 쥔 파일이 있으면 나머지를 지우고 처음 난 오류를 낸다(다시 부르면 마저 지운다).
 * 계획을 지우지 못한 회차는 연결·성적표·출처·접수까지 그대로 둔다(반만 지워진 회차가 다른 도구나 다른 진행 수로 보이지 않는다)
 */
export async function cleanAllPractice(stateDir: string, options: { tmpRoot?: string } = {}): Promise<PracticeCleanAll> {
  const base = { files: 0, bytes: 0, limit: "past_exam_records_may_count_as_general" as const };
  const dir = practiceDir(stateDir);
  if (!(await exists(dir))) return { ...base, status: "missing" };
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) return { ...base, status: "link" };
  // 다 지운 뒤 앞서 그린 성적표가 다시 써지지 않게 게시 차례도 잡는다
  const locks = await takeLocks(stateDir);
  if (locks === null) return { ...base, status: "locked" };
  const { order, lock } = locks;
  try {
    const index = await readPracticeIndex(stateDir);
    if (index.listError !== null) throw new RecordUnread(index.listError);
    const active = await activeExamId(stateDir, index);
    if (active !== null) return { ...base, status: "active", id: active };
    // 지금 읽지 못한 회차와, 기록이 깨졌는데 감독자가 남았을 수 있는 회차는 진행 중일 수 있다
    for (const [examId, code] of index.unread.exams) {
      if (code !== DAMAGED || (await lockHolder(supervisorLock(stateDir, examId))) !== "none") return { ...base, status: "active" };
    }
    const boundary = await expectedRealDir(stateDir);
    const eraser = new Eraser(boundary);
    const planOf = new Map([...[...index.links].map(([planId, examId]) => [examId, planId] as const), ...index.exams.map((exam) => [exam.examId, exam.planId] as const)]);
    /** 지우지 못한 계획. 그 계획에 딸린 것은 지우지 않는다 */
    const stuck = new Set<string>();
    const { groups } = await readGroups(stateDir);
    const attached = (name: string, child: string): boolean => {
      const id = child.replace(/\.(json|html)$/, "");
      if (name === "starts") return stuck.has(id);
      if (name === "groups") return groups.some((group) => group.groupId === id && group.rows.some((row) => stuck.has(row.planId)));
      return stuck.has(planOf.get(id) ?? "");
    };
    const rank = (name: string): number => (ALL_ORDER.includes(name) ? ALL_ORDER.indexOf(name) : ALL_ORDER.length);
    // 쥔 잠금은 풀 때 지운다. 버려진 잠금을 지금 치우는 쪽의 표시는 그쪽이 지우고, 치우다 꺼진 쪽의 표시는 여기서 지운다
    const names: string[] = [];
    for (const name of await readdir(dir)) {
      if (["lock", "report.lock"].includes(name)) continue;
      if (["lock.break", "report.lock.break"].includes(name) && (await lockHolder(join(dir, name))) !== "none") continue;
      names.push(name);
    }
    names.sort((a, b) => rank(a) - rank(b));
    for (const name of names) {
      if (!(await lock.held())) return { ...base, files: eraser.total.files, bytes: eraser.total.bytes, status: "locked" };
      const path = join(dir, name);
      let clear = true;
      for (const child of (await lstat(path)).isDirectory() ? await readdir(path) : []) {
        const target = join(path, child);
        // 회차 폴더와 접수 폴더는 그것을 찾는 기록을 마지막에 지운다(기록부터 지우면 남은 파일을 다시 찾지 못한다)
        const inner = attached(name, child) ? false : name === "exams" ? await eraseInside(eraser, stateDir, child, options.tmpRoot ?? tmpdir()) : name === "groups" ? await eraser.inside(target, ["group.json"]) : true;
        const gone = inner && (await eraser.remove(target));
        if (!gone && name === "plans") stuck.add(child.replace(/\.json$/, ""));
        clear = gone && clear;
      }
      if (clear) await eraser.remove(path);
    }
    eraser.check();
    return { ...base, files: eraser.total.files, bytes: eraser.total.bytes, status: "removed" };
  } finally {
    await lock.release();
    await order.release();
  }
}
