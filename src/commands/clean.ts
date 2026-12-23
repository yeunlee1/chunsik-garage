// aq clean [--all]. 캐시와 오래된 결과를 지우고, --all이면 이력·상태·알림 표식·정비 작업 기록까지 지운다. 상태 폴더 밖과 링크의 대상은 건드리지 않는다(설계 7.4, 19.2)
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { normalizePath } from "../adapters/claude/locate.ts";
import type { PlanEnvironment } from "../practice/plan.ts";
import { cleanAllPractice } from "../practice/retention.ts";
import { expectedRealDir, leftovers, removeTree, sizesOf, STATE_ENTRIES, treeSize, type CleanLevel, type StateEntrySpec } from "../state/folder.ts";
import { stampOf } from "../state/reports.ts";
import { STATE_FILE } from "../state/state.ts";
import { inTurn, TURN_FILE } from "../state/turn.ts";
import { WEB_EXPORTS_FILE } from "../state/web-exports.ts";
import { prunePracticeData } from "./practice.ts";

export interface CleanItem {
  name: string;
  files: number;
  bytes: number;
}

export interface CleanReport {
  dir: string;
  level: CleanLevel;
  /** 상태 폴더 자체가 링크이거나 실제 경로가 있어야 할 곳과 다르면 참이고 아무것도 지우지 않는다 */
  link: boolean;
  removed: CleanItem[];
  /** 지우지 않고 남긴 것. clean에서는 가장 최근 점검의 결과가 남는다 */
  kept: CleanItem[];
  /** 링크라서 링크 자체만 지운 것. 링크가 가리키는 곳은 그대로다 */
  unlinked: string[];
  /** 링크라서 건드리지 않은 것. clean에서 결과 폴더가 링크면 가장 최근 결과를 남기며 지울 수 없어 그대로 둔다 */
  skipped: string[];
  /** 지우다가 오류가 난 항목과 오류 코드. 그 항목의 일부는 지워졌을 수 있다. 다른 항목은 계속 지운다(설계 20.1). EOUTSIDE는 지우는 도중에 상태 폴더 밖을 가리키게 된 것이다. 만료된 2교시 자료는 practice/<번호>다 */
  failed: { name: string; code: string }[];
  /** 2교시 자료의 정리 결과. 전체 정리에서 진행 중 회차가 있거나 잠금을 못 잡으면 지우지 않는다. limit은 정리 뒤 과거 시험 구별의 한계다 */
  practice?: { status: string; limit?: string; id?: string };
}

/** 여러 명령이 차례를 맞춰 고치는 기록 */
const TURNED: readonly string[] = [STATE_FILE, WEB_EXPORTS_FILE];

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** 결과 폴더에서 이름의 시각이 가장 늦은 점검의 결과(보통 파일)만 남기고 나머지를 지운다. */
async function cleanReports(path: string, boundary: string): Promise<{ removed: CleanItem; kept: CleanItem }> {
  const names = (await readdir(path)).sort();
  let latest: string | null = null;
  for (const name of names) {
    const stamp = stampOf(name);
    if (stamp !== null && (latest === null || stamp > latest) && (await lstat(join(path, name))).isFile()) latest = stamp;
  }
  const removed: CleanItem = { name: "reports", files: 0, bytes: 0 };
  const kept: CleanItem = { name: "reports", files: 0, bytes: 0 };
  for (const name of names) {
    const full = join(path, name);
    const info = await lstat(full);
    if (latest !== null && stampOf(name) === latest && info.isFile()) {
      kept.files++;
      kept.bytes += info.size;
      continue;
    }
    const size = await removeTree(full, boundary);
    removed.files += size.files;
    removed.bytes += size.bytes;
  }
  return { removed, kept };
}

export interface CleanOptions {
  /** 만료된 성적을 뺀 성적표를 다시 쓸 때, 거기에 둘 명령을 지금 설정으로 정한다 */
  environment: PlanEnvironment;
  nowMs?: number;
}

/** 상태 폴더에 두는 것 하나를 수준에 따라 지우거나 남긴다. */
async function cleanEntry(dir: string, boundary: string, spec: StateEntrySpec, level: CleanLevel, report: CleanReport, options: CleanOptions): Promise<void> {
  const path = join(dir, spec.name);
  /** 그 기록을 바꿔 쓰다 꺼져 남은 임시 파일. 쓰려던 내용(내보내기 파일의 자리 따위)이 들어 있어 그 기록과 함께 다룬다 */
  const left = async () => (await leftovers(dir)).filter(({ of }) => of === spec.name).map(({ name }) => join(dir, name));
  const info = await lstatOrNull(path);
  if (info === null && (await left()).length === 0) return;
  const link = info?.isSymbolicLink() ?? false;
  if (spec.name === "practice" && !link) {
    if (level === "clean") {
      // 보관 기한이 지난 것만 지운다
      // 만료된 성적이 있는 성적표는 지우지 않고 그것을 뺀 화면으로 다시 쓴다(다른 도구의 성적과 재시험의 성적은 살아 있다)
      const pruned = await prunePracticeData({ stateDir: dir, nowMs: () => options.nowMs ?? Date.now(), environment: options.environment });
      report.practice = { status: pruned.status };
      // 다른 프로그램이 쥐고 있어 지우지 못한 시험 자료도 알린다. 번호와 오류 코드만 싣는다
      report.failed.push(...pruned.failed.map(({ name, code }) => ({ name: `practice/${name}`, code })));
      const size = await treeSize(path);
      report.kept.push({ name: spec.name, files: size.files, bytes: size.bytes });
      return;
    }
    const all = await cleanAllPractice(dir);
    report.practice = { status: all.status, limit: all.limit, ...(all.id === undefined ? {} : { id: all.id }) };
    if (all.status === "removed") report.removed.push({ name: spec.name, files: all.files, bytes: all.bytes });
    else report.skipped.push(spec.name);
    return;
  }
  if (spec.name === "reports" && level === "clean") {
    // 가장 최근 점검의 결과를 남기며 지운다. 결과 폴더가 링크면 안을 지우지 않는다
    if (link) {
      report.skipped.push(spec.name);
    } else if (info?.isDirectory()) {
      const { removed, kept } = await cleanReports(path, boundary);
      if (removed.files > 0) report.removed.push(removed);
      if (kept.files > 0) report.kept.push(kept);
    }
    return;
  }
  if (spec.name === TURN_FILE && level === "all") {
    // 다른 명령이 고치는 중인 표시는 지우지 않는다. 차례를 잡았다 놓으면 버려진 표시가 치워진다
    await inTurn(dir, async () => undefined);
    return;
  }
  if (spec.removedBy === "clean" || level === "all") {
    // 고치는 명령과 겹치면, 그 명령이 앞서 읽은 것을 뒤늦게 써서 지운 설정이 돌아온다. 그래서 차례를 잡고 지운다.
    // 차례를 잡은 동안의 임시 파일은 지금 쓰는 것이 아니라 남은 것이다
    const remove = async () => sizesOf([path, ...(await left())], (each) => removeTree(each, boundary));
    const size = await (TURNED.includes(spec.name) ? inTurn(dir, remove) : remove());
    // 항목이 링크면 removeTree는 링크 자체만 지운다
    if (link) report.unlinked.push(spec.name);
    if (!link || size.files > 0) report.removed.push({ name: spec.name, files: size.files, bytes: size.bytes });
    return;
  }
  const size = await sizesOf([path, ...(await left())], treeSize);
  report.kept.push({ name: spec.name, files: size.files, bytes: size.bytes });
}

export async function clean(dir: string, level: CleanLevel, options: CleanOptions): Promise<CleanReport> {
  const report: CleanReport = { dir, level, link: false, removed: [], kept: [], unlinked: [], skipped: [], failed: [] };
  const dirInfo = await lstatOrNull(dir);
  if (dirInfo === null) return report;
  // 상태 폴더가 있어야 할 실제 경로. 검사한 뒤에 링크로 바뀌었어도 실제 경로가 달라져 알아본다
  const boundary = await expectedRealDir(dir);
  if (dirInfo.isSymbolicLink() || normalizePath(await realpath(dir)) !== boundary) {
    report.link = true;
    return report;
  }
  for (const spec of STATE_ENTRIES) {
    try {
      await cleanEntry(dir, boundary, spec, level, report, options);
    } catch (error) {
      report.failed.push({ name: spec.name, code: (error as NodeJS.ErrnoException).code ?? "unknown" });
    }
  }
  return report;
}
