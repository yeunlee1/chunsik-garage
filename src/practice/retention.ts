// 2교시 자료의 보관 기한과 정리: 완료 30일 뒤 자세한 성적·영수증·문항 기록을 지우고 날짜·도구·버전·완주 여부 요약만 두며, 90일 뒤 그 회차를 지운다. 전체 정리는 진행 중 시험을 지키고 새 시작과 같은 잠금 안에서 한다
import { lstat, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectedRealDir, removeTree } from "../state/folder.ts";
import { writeDurable } from "../tune/work.ts";
import { groupDir, groupReportPath, listGroups } from "./group.ts";
import { DETAIL_KEEP_MS, SUMMARY_KEEP_MS } from "./result.ts";
import { examDir, isPracticeId, loadExam, loadPlan, planPath, practiceDir, readPracticeIndex, saveExam, startLinkPath, takePracticeLock } from "./state.ts";
import { loadResult, sweepExpiredWorkspaces } from "./supervisor.ts";
import { ACTIVE_EXAM_PHASES, isPracticeTool, type ExamRecord, type PracticeTool } from "./types.ts";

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

/** 만료 요약을 읽는다. 없거나 깨졌으면 null이다 */
export async function loadSummary(stateDir: string, examId: string): Promise<ExamSummary | null> {
  if (!isPracticeId(examId)) return null;
  try {
    const value = JSON.parse(await readFile(summaryPath(stateDir, examId), "utf8")) as ExamSummary;
    return value?.examId === examId && typeof value.finishedAt === "string" && isPracticeTool(value.tool) ? value : null;
  } catch {
    return null;
  }
}

/** 회차가 끝난 시각. 끝나지 않았으면 null이다 */
const endedAt = (exam: ExamRecord): number | null => {
  if (ACTIVE_EXAM_PHASES.includes(exam.phase)) return null;
  const at = Date.parse(exam.finishedAt ?? exam.createdAt);
  return Number.isFinite(at) ? at : null;
};

const exists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * 만료된 2교시 자료를 지운다. 2교시 잠금 안에서 하고, 진행 중 회차와 읽지 못한 회차는 건드리지 않는다.
 * 지우기는 상태 폴더 밖과 링크의 대상을 건드리지 않는 removeTree를 쓴다. 출처 색인(origins)은 1교시 제외에 쓰므로 여기서 지우지 않는다
 */
export async function prunePractice(stateDir: string, nowMs: number, options: { tmpRoot?: string } = {}): Promise<PruneReport> {
  const report: PruneReport = { status: "ok", detailsRemoved: [], examsRemoved: [], plansRemoved: 0, failed: [] };
  if (!(await exists(practiceDir(stateDir)))) return report;
  const info = await lstat(practiceDir(stateDir));
  if (info.isSymbolicLink() || !info.isDirectory()) return { ...report, status: "link" };
  const lock = await takePracticeLock(stateDir);
  if (lock === null) return { ...report, status: "locked" };
  try {
    const boundary = await expectedRealDir(stateDir);
    const index = await readPracticeIndex(stateDir);
    const keptPlans = new Set<string>();
    for (const exam of index.exams) {
      const ended = endedAt(exam);
      if (ended === null) {
        keptPlans.add(exam.planId);
        continue;
      }
      const dir = examDir(stateDir, exam.examId);
      try {
        if (nowMs >= ended + SUMMARY_KEEP_MS) {
          if (!(await lock.held())) break;
          await removeTree(dir, boundary);
          report.examsRemoved.push(exam.examId);
          continue;
        }
        keptPlans.add(exam.planId);
        if (nowMs >= ended + DETAIL_KEEP_MS && (await exists(join(dir, "result.json")) || (await exists(join(dir, "items"))))) {
          // 문항 기록을 지우기 전에, 남은 임시 문항 폴더를 실제 경로·표식을 다시 확인해 지운다
          await sweepExpiredWorkspaces(stateDir, exam.examId, options.tmpRoot ?? tmpdir());
          const result = await loadResult(stateDir, exam.examId);
          const summary: ExamSummary = { examId: exam.examId, finishedAt: exam.finishedAt ?? exam.createdAt, tool: result?.examinee ?? (await loadPlan(stateDir, exam.planId))?.conditions.tool ?? "codex", outcome: result?.outcome ?? exam.phase, examRulesVersion: result?.examRulesVersion ?? null, suiteVersion: result?.suiteVersion ?? null };
          if (!(await lock.held())) break;
          // 요약을 먼저 쓰고 자세한 것을 지운다(중간에 끊겨도 요약은 남는다)
          await writeDurable(summaryPath(stateDir, exam.examId), `${JSON.stringify(summary, null, 2)}\n`);
          // 회차 기록의 숨은 난수도 지운다(만료 뒤에는 채점 근거를 되살릴 수 없게)
          if (exam.hiddenSeed) await saveExam(stateDir, { ...exam, hiddenSeed: null });
          for (const name of await readdir(dir)) {
            if (name === "exam.json" || name === "summary.json") continue;
            await removeTree(join(dir, name), boundary);
          }
          report.detailsRemoved.push(exam.examId);
        }
      } catch (error) {
        report.failed.push({ name: exam.examId, code: (error as NodeJS.ErrnoException).code ?? "unknown" });
      }
    }
    // 파생 성적표에도 상세 점수가 들어 있으므로 해당 회차와 같은 기한을 적용한다
    for (const exam of index.exams) {
      const ended = endedAt(exam);
      if (ended === null || nowMs < ended + DETAIL_KEEP_MS) continue;
      if (!(await lock.held())) break;
      await removeTree(join(practiceDir(stateDir), "views", exam.examId + ".html"), boundary).catch(error => {
        report.failed.push({ name: exam.examId, code: (error as NodeJS.ErrnoException).code ?? "unknown" });
      });
    }
    for (const group of await listGroups(stateDir)) {
      const exams = index.exams.filter(exam => group.rows.some(row => row.planId === exam.planId));
      const expired = exams.some(exam => {
        const ended = endedAt(exam);
        return ended !== null && nowMs >= ended + DETAIL_KEEP_MS;
      });
      const stale = nowMs >= Date.parse(group.createdAt) + SUMMARY_KEEP_MS && exams.every(exam => report.examsRemoved.includes(exam.examId));
      if (!(await lock.held())) break;
      try {
        if (stale) await removeTree(groupDir(stateDir, group.groupId), boundary);
        else if (expired) await removeTree(groupReportPath(stateDir, group.groupId), boundary);
      } catch (error) {
        report.failed.push({ name: group.groupId, code: (error as NodeJS.ErrnoException).code ?? "unknown" });
      }
    }
    // 진행 중이거나 보관 중인 회차가 쓰지 않는 계획은 만든 지 90일이 지나면 지운다
    for (const plan of index.plans) {
      if (keptPlans.has(plan.planId)) continue;
      const created = Date.parse(plan.createdAt);
      if (!Number.isFinite(created) || nowMs < created + SUMMARY_KEEP_MS) continue;
      try {
        if (!(await lock.held())) break;
        await removeTree(planPath(stateDir, plan.planId), boundary);
        await removeTree(startLinkPath(stateDir, plan.planId), boundary);
        report.plansRemoved++;
      } catch (error) {
        report.failed.push({ name: plan.planId, code: (error as NodeJS.ErrnoException).code ?? "unknown" });
      }
    }
    // 지운 회차를 가리키던 시작 연결도 치운다
    for (const examId of report.examsRemoved) {
      const exam = index.exams.find((item) => item.examId === examId);
      if (exam !== undefined && !keptPlans.has(exam.planId)) await removeTree(startLinkPath(stateDir, exam.planId), boundary).catch(() => undefined);
    }
  } finally {
    await lock.release();
  }
  return report;
}

export interface PracticeCleanAll {
  status: "removed" | "active" | "locked" | "link" | "missing";
  files: number;
  bytes: number;
  /** 정리 전에 알릴 한계: 원본의 표식까지 손상된 과거 시험은 이후 일반 기록과 구분할 수 없다 */
  limit: "past_exam_records_may_count_as_general";
}

/**
 * 전체 정리(clean --all)의 2교시 몫. 2교시 잠금 안에서 진행 중 회차가 없을 때만 지운다(제외 색인 포함). 잠금 파일은 잠금을 풀 때 지운다.
 * 진행 중 회차가 있으면 아무것도 지우지 않는다
 */
export async function cleanAllPractice(stateDir: string): Promise<PracticeCleanAll> {
  const base = { files: 0, bytes: 0, limit: "past_exam_records_may_count_as_general" as const };
  const dir = practiceDir(stateDir);
  if (!(await exists(dir))) return { ...base, status: "missing" };
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) return { ...base, status: "link" };
  const lock = await takePracticeLock(stateDir);
  if (lock === null) return { ...base, status: "locked" };
  try {
    const index = await readPracticeIndex(stateDir);
    if (index.exams.some((exam) => ACTIVE_EXAM_PHASES.includes(exam.phase))) return { ...base, status: "active" };
    // 읽지 못한 회차가 진행 중일 수도 있다. 번호 폴더는 있는데 기록을 읽지 못하면 지우지 않는다
    for (const name of await readdir(join(dir, "exams")).catch(() => [] as string[])) {
      if (isPracticeId(name) && (await loadExam(stateDir, name)) === null) return { ...base, status: "active" };
    }
    const boundary = await expectedRealDir(stateDir);
    let files = 0;
    let bytes = 0;
    for (const name of await readdir(dir)) {
      if (name === "lock" || name === "lock.break") continue;
      if (!(await lock.held())) return { ...base, files, bytes, status: "locked" };
      const size = await removeTree(join(dir, name), boundary);
      files += size.files;
      bytes += size.bytes;
    }
    return { ...base, files, bytes, status: "removed" };
  } finally {
    await lock.release();
  }
}
