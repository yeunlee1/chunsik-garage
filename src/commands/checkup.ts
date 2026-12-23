// aq checkup을 돌린다. 상태를 열고, 입력 묶음을 모아 평가하고, 평가 결과와 결과 화면을 결과 폴더(저장하지 않는 실행이면 OS 임시 폴더)에 쓰고, 상태와 이력을 고치고, 오래된 결과와 원본이 없어진 캐시를 정리하고, 결과 화면을 연다. 상태 폴더에 쓰다가 막히면 남은 저장을 멈추고 저장 없는 실행으로 바꾼다(설계 7.4, 12.2, 12.3, 18.1, 19.2, 20.1, 20.2)
import { release } from "node:os";
import { basename, join } from "node:path";
import type { EvalClock } from "../collect/claude.ts";
import type { Lang } from "../core/copy/lang.ts";
import { evaluate, type Evaluation, type EvaluationInput } from "../core/evaluate.ts";
import { blank } from "../core/measure.ts";
import { checkupResult, type CheckupResult } from "../core/result/assemble.ts";
import { resultUsage } from "../core/result/usage.ts";
import { AXES } from "../core/scoreboard.ts";
import { checkupSummary, type CheckupSummary } from "../core/result/summary.ts";
import { assetsDirOf, loadArt } from "../report/assets.ts";
import { reportHtml } from "../report/html.ts";
import { reportView } from "../report/view.ts";
import { pruneCache } from "../state/cache.ts";
import { lstat, StateBusy } from "../state/held.ts";
import { appendHistory, historyCount, historyEntry, recentAq } from "../state/history.ts";
import { nextState, openReadable, openState, type OpenedState } from "../state/next-state.ts";
import { KEEP_REPORTS, pruneReports, REPORTS_DIR, resultStamp, writeReport, writeResult, writeTempReport, writeTempResult } from "../state/reports.ts";
import { saveState, type StateFile } from "../state/state.ts";
import { inTurn } from "../state/turn.ts";
import { readWebExports } from "../state/web-exports.ts";
import { nextNames, notifyNames, type NotifyNames } from "../hook/notify.ts";
import { PROGRAM_VERSION } from "../version.ts";
import { gatherCheckupInput, type CheckupInput } from "./checkup-input.ts";
import { latestPracticeResult, practiceLink } from "./practice.ts";
import { runNoticeText } from "./run-notices.ts";
import { selfIdentity } from "./self.ts";

export interface CheckupOptions {
  env: Record<string, string | undefined>;
  homedir: string;
  tmpdir: string;
  platform: NodeJS.Platform;
  /** 평가 시계. 점검을 시작한 시각과 시간대 */
  clock: EvalClock;
  /** 처음 보일 언어(설계 13.2) */
  lang: Lang;
  stateDir: string;
  /** 상태 폴더에 캐시, 결과, 이력, 상태를 쓴다. --no-save면 거짓이다 */
  save: boolean;
  /** 캐시를 믿지 않고 모두 다시 읽는다 */
  rescan: boolean;
  /** 실행한 파일의 경로. 이 도구 자신을 알아보는 데 쓴다 */
  entryFile: string;
  /** 관리 정책 파일의 폴더. 주지 않으면 OS의 자리다 */
  managedDir?: string;
  /** 걸린 시간을 재는 시계(밀리초). 주지 않으면 Date.now다 */
  now?: () => number;
  /** 결과 화면을 여는 것. 주지 않으면(--no-open) 열지 않는다. 열지 못하면 거짓이다 */
  open?: (path: string) => Promise<boolean>;
}

/** 실행 기록의 알림. 평가 결과가 아니라 이번 실행에서 생긴 것이다 */
export type RunNotice =
  /** 상태 폴더에 쓰다가 막혀 그 뒤의 저장을 멈추고 저장 없는 실행으로 바꿨다 */
  | { kind: "save_failed"; step: "result" | "state" | "history"; code: string }
  /** 오래된 결과나 원본이 없어진 캐시를 정리하지 못했다. 저장은 끝났다 */
  | { kind: "prune_failed"; what: "reports" | "cache"; code: string }
  /** 상태 폴더나 그 안의 폴더가 링크라서 정리하지 않았다 */
  | { kind: "prune_skipped"; what: "reports" | "cache"; link: "state" | "reports" | "cache" }
  /** 저장하지 않는 실행이다. 이력 비교와 캐시가 없다 */
  | { kind: "not_saved" }
  /** 2교시 시험 기록이 일반 사용과 섞였거나 출처를 확인하지 못해 저장하지 않았다 */
  | { kind: "practice_unknown" }
  /** 상태 폴더의 기록을 지금 읽지 못해(다른 프로그램이 쥐고 있는 것 따위) 그것 없이 점검했다. 저장하려던 점검의 상태 파일은 save_failed가 알린다 */
  | { kind: "read_failed"; what: "state" | "web_exports"; code: string }
  /** OS 임시 폴더에도 평가 결과 파일을 쓰지 못했다 */
  | { kind: "result_unwritten"; code: string }
  /** 저장한 점검의 결과 화면을 결과 폴더에 쓰지 못했다. OS 임시 폴더에 쓴다 */
  | { kind: "report_failed"; code: string }
  /** OS 임시 폴더에도 결과 화면을 쓰지 못했다 */
  | { kind: "report_unwritten"; code: string }
  /** 결과 화면을 브라우저로 열지 못했다. 경로는 실행 기록의 reportPath에 있다 */
  | { kind: "report_unopened" };

export interface RunRecord {
  durationMs: number;
  /** 캐시를 쓴 기록 파일의 수 */
  cachedFiles: number;
  /** 결과, 상태, 이력을 모두 상태 폴더에 썼다 */
  saved: boolean;
  /** 결과 화면의 경로. 쓰지 못했으면 null */
  reportPath: string | null;
  /** 평가 결과 파일의 경로. 쓰지 못했으면 null */
  resultPath: string | null;
  notices: RunNotice[];
  /** 실행 알림의 문장(notices와 같은 차례, 요약의 언어) */
  text: { notices: string[] };
  /** 보관 기한 안의 가장 최근 2교시 성적(번호·날짜만, 점수는 넣지 않는다). 없으면 칸이 없다 */
  practice?: { examId: string; finishedAt: string };
}

export interface CheckupOutcome {
  summary: CheckupSummary;
  run: RunRecord;
  result: CheckupResult;
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? "unknown";

/** 2교시 귀속 불명일 때의 평가: AQ·등급과 네 기준 점수를 보류하고, 모든 발견을 「기록이 빠짐」으로 못 잰 것으로 둔다(근거 숫자·정비 후보도 비운다) */
function holdForPractice(evaluation: Evaluation): Evaluation {
  return {
    ...evaluation,
    score: { ...evaluation.score, aq: null, grade: null, tier: null, mean: null, stage: null, ceiling: null, missingAxes: [...AXES], withheld: [...evaluation.score.withheld, "practice_unknown"] },
    axes: evaluation.axes.map((axis) => ({ ...axis, score: null, strengths: 0, repairs: 0 })),
    findings: evaluation.findings.map((finding) => ({
      ...finding,
      status: "unmeasured" as const,
      reason: "incomplete" as const,
      value: null,
      score: null,
      category: "unmeasured" as const,
      severity: null,
      gain: null,
      evidence: blank(finding.evidence),
      tools: finding.tools.map((tool) => ({ ...tool, status: "unmeasured" as const, reason: "incomplete" as const, value: null, score: null, evidence: blank(tool.evidence), candidates: [] })),
      candidates: [],
    })),
    candidates: [],
  };
}

/** 귀속 불명일 때의 사용 기록 요약: 시험이 섞였을 수 있는 도구의 세션 요약을 뺀 입력으로 다시 평가해 낸다(캐시 적중 같은 잰 값도 비운다) */
function heldUsage(input: EvaluationInput, tools: Parameters<typeof resultUsage>[2], practice: CheckupInput["practice"]): CheckupResult["usage"] {
  const held = { ...input, tools: input.tools.map(tool => {
    const unknown = practice.brokenOrigins > 0 && (tool.tool === "codex" || tool.tool === "claude-code") ||
      tool.tool === "codex" && practice.mixedSessions > 0 || tool.tool === "claude-code" && practice.claudeUncertain === true ||
      (practice.registeredDuring ?? []).some((registered) => registered === tool.tool);
    return unknown ? { ...tool, summaries: [] } : tool;
  }) };
  return resultUsage(held, holdForPractice(evaluate(held)), tools);
}

export async function runCheckup(options: CheckupOptions): Promise<CheckupOutcome> {
  const now = options.now ?? Date.now;
  const started = now();
  // 저장하지 않는 실행도 지난 상태는 읽는다. 무작위 값과 관측 기록이 판정에 든다
  const opened = await openState(options.stateDir);
  // 가져온 웹 채팅 내보내기의 자리. 목록이 깨졌으면 웹 채팅 없이 세고 알린다(0.5.0)
  const webExports = await readWebExports(options.stateDir);
  const gathered = await gatherCheckupInput({
    env: options.env,
    homedir: options.homedir,
    tmpdir: options.tmpdir,
    platform: options.platform,
    clock: options.clock,
    cacheDir: options.save ? join(options.stateDir, "cache") : null,
    rescan: options.rescan,
    state: opened.state,
    self: await selfIdentity(options.entryFile),
    ...(options.managedDir === undefined ? {} : { managedDir: options.managedDir }),
    webExports: webExports.entries,
    stateDir: options.stateDir,
  });
  const evaluated = evaluate(gathered.input);
  // 2교시 귀속 불명: 시험분이 섞였을 수 있는 AQ·기준 점수·발견은 못 잰 것으로 두고(저장하지 않는 점검도), 사용 기록 요약에서 Codex를 뺀다. 셋팅 알림은 그대로 둔다
  const attributionUnknown = gathered.practice.attribution === "unknown";
  const evaluation = attributionUnknown ? holdForPractice(evaluated) : evaluated;
  const assembled = checkupResult({ input: gathered.input, evaluation, collected: gathered.tools, appVersion: PROGRAM_VERSION, lang: options.lang, run: { stateBroken: opened.broken && opened.unread === undefined, webExportsBroken: webExports.status === "broken" && webExports.unread === undefined }, ignored: opened.broken ? [] : (opened.state.ignoredRules ?? []) });
  const result: CheckupResult = attributionUnknown ? { ...assembled, usage: heldUsage(gathered.input, gathered.tools, gathered.practice) } : assembled;
  const stamp = resultStamp(options.clock.nowMs);

  const notices: RunNotice[] = [];
  if (webExports.status === "broken" && webExports.unread !== undefined) notices.push({ kind: "read_failed", what: "web_exports", code: webExports.unread });
  const saves = options.save && !attributionUnknown;
  if (opened.unread !== undefined && !saves) notices.push({ kind: "read_failed", what: "state", code: opened.unread });
  let saved = false;
  let resultPath: string | null = null;
  let reportPath: string | null = null;
  /** 지금까지 저장한 것으로 그린 결과 화면. 회차는 이력의 줄 수다(설계 13.1) */
  const page = async (practical: string | null): Promise<string> => {
    const round = saved ? await historyCount(options.stateDir).catch(() => null) : null;
    const history = saved ? await recentAq(options.stateDir).catch(() => []) : [];
    const view = reportView(result, { saved, round, history });
    const repairs = view.findings.filter((finding) => finding.category === "repair").length;
    return reportHtml(view, await loadArt(assetsDirOf(options.entryFile), { tier: result.score.tier, unreadable: view.unreadable, repairs }), practical);
  };
  const tidy = async (what: "reports" | "cache", prune: () => Promise<{ skipped: "state" | "reports" | "cache" | null }>): Promise<void> => {
    try {
      const { skipped } = await prune();
      if (skipped !== null) notices.push({ kind: "prune_skipped", what, link: skipped });
    } catch (error) {
      notices.push({ kind: "prune_failed", what, code: codeOf(error) });
    }
  };
  // 2교시 성적표 링크(가장 최근 접수나 단독 회차). 저장하는 점검은 상태 폴더의 성적표를 다시 써서 잇고, 저장하지 않는 점검은 상태 폴더에 쓰지 않고 임시 출력 옆에 사본을 둔다
  const environment = { env: options.env, homedir: options.homedir, platform: options.platform, osRelease: release(), tmpRoot: options.tmpdir };
  const practical = (write: boolean) => practiceLink({ stateDir: options.stateDir, lang: options.lang, nowMs: () => options.clock.nowMs, environment }, write).catch(() => null);
  // 2교시 시험과 일반 사용이 섞였거나 출처를 확인하지 못하면 결과·상태·이력을 저장하지 않는다(설치 열쇠·마지막 점검 시각·알림·배지 근거를 지킨다)
  if (saves) {
    // 2교시 잠금을 기다릴 수 있는 일은 차례를 잡기 전에 한다
    const href = (await practical(true))?.href ?? null;
    const names = notifyNames(options.env, options.homedir);
    let step: "result" | "state" | "history" = "result";
    try {
      // 결과 파일, 상태, 이력, 결과 화면을 한 차례에 쓴다. 나눠 쓰면 그 사이의 전체 정리가 앞에 쓴 것만 지워, 저장했다고 알린 결과 파일이 없다(짝 8차)
      await inTurn(options.stateDir, async () => {
        resultPath = await writeResult(options.stateDir, stamp, result);
        step = "state";
        // 지금 읽지 못한 상태 파일을 새 상태로 덮으면 관측 기록, 알림 설정, 그대로 두기로 한 항목을 잃는다
        if (opened.unread !== undefined) throw new StateBusy(opened.unread);
        const latest = await openReadable(options.stateDir);
        // 관측 기록은 지금 있는 것에 잇는다. 점검하는 동안 모두 지웠으면 지우기 전 것을 되살리지 않고, 함께 돌던 다른 점검이 먼저 저장했으면 그것에 잇는다.
        // 무작위 값이 다르면(지워져 없거나 그 뒤에 새로 생긴 파일) 이번에 본 설치의 열쇠와 견줄 수 없어, 이번에 쓴 값으로 처음부터 적는다
        const past = latest.broken ? opened.state : latest.state.salt === opened.state.salt ? latest.state : { ...latest.state, salt: opened.state.salt, installs: null };
        await saveState(options.stateDir, withLatestChoices(nextState(past, gathered.facts, evaluation.windows.today, new Date(options.clock.nowMs).toISOString()), latest, names));
        step = "history";
        await appendHistory(options.stateDir, historyEntry(evaluation, options.clock.nowMs));
        saved = true;
        try {
          // 차례를 기다리는 동안 전체 정리가 성적표를 지웠으면 잇지 않는다
          const linked = href !== null && (await lstat(join(options.stateDir, REPORTS_DIR, decodeURIComponent(href))).then((info) => info.isFile(), () => false));
          reportPath = await writeReport(options.stateDir, stamp, await page(linked ? href : null));
        } catch (error) {
          notices.push({ kind: "report_failed", code: codeOf(error) });
        }
        // 이번 점검의 결과는 시계가 뒤로 가 있어도 남긴다
        await tidy("reports", () => pruneReports(options.stateDir, KEEP_REPORTS, stamp));
      });
    } catch (error) {
      notices.push({ kind: "save_failed", step, code: codeOf(error) });
    }
    if (saved) await tidy("cache", () => pruneCache(options.stateDir));
  } else {
    if (!options.save) notices.push({ kind: "not_saved" });
    if (attributionUnknown) notices.push({ kind: "practice_unknown" });
  }
  if (resultPath === null) {
    try {
      resultPath = await writeTempResult(options.tmpdir, stamp, result);
    } catch (error) {
      notices.push({ kind: "result_unwritten", code: codeOf(error) });
    }
  }

  // 저장하지 않았거나 결과 폴더에 쓰지 못한 점검의 결과 화면은 OS 임시 폴더에 쓴다(설계 13.2, 20.2)
  if (reportPath === null) {
    const copy = await practical(false);
    const companion = copy === null ? null : await writeTempReport(options.tmpdir, `${stamp}-practice`, copy.html).then((path) => encodeURIComponent(basename(path)), () => null);
    try {
      reportPath = await writeTempReport(options.tmpdir, stamp, await page(companion));
    } catch (error) {
      notices.push({ kind: "report_unwritten", code: codeOf(error) });
    }
  }
  if (reportPath !== null && options.open !== undefined && !(await options.open(reportPath))) notices.push({ kind: "report_unopened" });

  const latest = await latestPracticeResult(options.stateDir, options.clock.nowMs).catch(() => null);
  const run: RunRecord = { durationMs: now() - started, cachedFiles: gathered.collected.claude.read.fromCache + gathered.collected.codex.read.fromCache + gathered.collected.gemini.read.fromCache, saved, reportPath, resultPath, notices, text: { notices: notices.map((notice) => runNoticeText(notice, options.lang)) }, ...(latest === null ? {} : { practice: latest }) };
  return { summary: checkupSummary(result, reportPath), run, result };
}

/**
 * 저장할 다음 상태에 사용자가 고른 것(알림, 그대로 두기로 한 항목)을 맞춘다. 점검이 도는 동안 다른 명령(aq notify off, aq clean --all 같은 것)이 바꿨을 수 있어, 저장할 차례에 다시 읽은 상태(latest)의 것을 쓴다(7단계 구현 검증).
 * 알림이 켜져 있으면 알림용 이름 목록을 훅과 같은 함수로 지은 지금 것(names)으로 바꾼다(설계 18.1)
 */
export function withLatestChoices(next: StateFile, latest: OpenedState, names: NotifyNames): StateFile {
  const { notify, ignoredRules } = latest.broken ? next : latest.state;
  return { ...next, notify: notify?.on === true ? { ...notify, names: nextNames(notify.names, names) } : notify, ignoredRules };
}
