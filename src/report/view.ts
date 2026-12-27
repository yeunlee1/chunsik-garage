// 평가 결과와 실행 기록에서 결과 화면이 그리는 칸만 고른다. 평가 결과에 있는 절대 경로(따로 둔 자리의 프로젝트 경로, 알림의 경로, 정밀 점검 단서)는 옮기지 않고, 프로젝트는 폴더 이름으로 옮긴다(순수 함수, 설계 13.1, 19.1, 「3단계 계획 전 결정」의 10번)
import type { LocalDate } from "../adapters/common/dates.ts";
import { stageConditionText } from "../core/copy/next-grade.ts";
import type { ToolId } from "../adapters/types.ts";
import { stepText, type FindingText, type StepText } from "../core/copy/findings.ts";
import type { ResultText } from "../core/copy/grades.ts";
import type { Lang, Texts } from "../core/copy/lang.ts";
import { daysBefore } from "../core/installs/age.ts";
import { unguardedTools, type CountedProblem } from "../core/metrics/setup.ts";
import type { CheckupResult, FailedServer, ResultFinding, SecretPlace, UnjudgedServer } from "../core/result/assemble.ts";
import { projectsShort } from "../core/result/summary.ts";
import type { ResultUsage } from "../core/result/usage.ts";
import type { AxisScore, Withheld } from "../core/scoreboard.ts";

/** 화면에 그리는 규칙 하나. 문장은 결과 파일의 두 언어 문장 그대로다 */
export interface ViewFinding {
  ruleId: ResultFinding["ruleId"];
  axis: ResultFinding["axis"];
  category: ResultFinding["category"];
  severity: ResultFinding["severity"];
  /** 규칙을 쟀다(점수가 있다) */
  measured: boolean;
  /** 예상 효과. 없으면 null이다 */
  gain: number | null;
  /** 잰 값과 규칙 점수(0~1). 못 쟀으면 null이다(0.3.0. 덧붙이는 말과 다음 등급으로 가는 법에 쓴다). 도구마다 채점하는 규칙이면 응답 수로 평균한 것이고, 합산 규칙(E1·E2)이면 모든 도구를 더한 값이다 */
  value: number | null;
  score: number | null;
  /** 잰 도구마다의 값과 점수(0.3.0 짝 3차 필수 2번). 만점 기준은 도구마다 맞춰야 한다. 합산 규칙(E1·E2)에서는 현황일 뿐이다. 합쳐 재는 규칙이면 비었다 */
  tools: { tool: ToolId; value: number; score: number }[];
  /** 정리할 것의 이름(정비 후보의 대상). 후보의 차례 그대로다 */
  targets: string[];
  /** 규칙은 쟀지만 비율을 못 잰 도구 가운데 후보가 나온 도구(먼저 고칠 것의 덧붙이는 말) */
  unmeasuredTools: ToolId[];
  text: Texts<FindingText>;
}

/** 판정에서 뺀 서버 하나. 프로젝트는 폴더 이름만 옮긴다 */
export interface ViewServer {
  tool: ToolId;
  name: string;
  scope: UnjudgedServer["scope"];
  projectName: string | null;
  why: UnjudgedServer["why"];
  /** 판정을 시작할 수 있는 날까지 남은 날 수(평가 시계의 오늘에서). 날을 모르면 null이다 */
  daysUntil: number | null;
}

export interface ReportView {
  /** 처음 보일 언어 */
  lang: Lang;
  today: LocalDate;
  /** 점수 구간 */
  window: { from: LocalDate; to: LocalDate };
  /** 기록을 찾은 도구 */
  tools: ToolId[];
  /** 이 점검을 상태 폴더에 저장했다 */
  saved: boolean;
  /** 저장한 점검의 회차(이력의 줄 수). 저장하지 않았거나 이력을 세지 못했으면 null이다 */
  round: number | null;
  /** 최근 점검의 시각과 AQ(오래된 것부터). 저장하지 않았으면 비어 있다(점검 이력 그래프) */
  /** rulesVersion이 바뀌는 곳에서 그래프의 선과 차이를 끊는다(규칙 2.0.0) */
  history: { at: string; aq: number | null; rulesVersion: string }[];
  /** mean은 네 기준 평균, stage와 ceiling은 셋팅 단계와 천장(규칙 2.0.0). AQ를 내지 않았으면 null이다 */
  score: { aq: number | null; grade: string | null; tier: number | null; withheld: Withheld[]; mean: number | null; stage: number | null; ceiling: number | null };
  /** AQ를 내지 않았다는 알림의 문장. AQ를 냈으면 null이다 */
  withheldText: Texts<string> | null;
  /** 기록을 읽지 못했다는 알림이 있다(점수를 못 낸 화면의 장면 고르기) */
  unreadable: boolean;
  text: Texts<ResultText>;
  axes: AxisScore[];
  /** 결과의 차례 그대로(설계 11.5) */
  findings: ViewFinding[];
  usage: ResultUsage;
  /** 알림의 종류와 문장. AQ를 내지 않았다는 알림은 점수 띠에 따로 보이므로 뺀다 */
  notices: { kind: string; tool: ToolId | null; text: Texts<string> }[];
  /** 설정에 그대로 적힌 비밀값의 자리(0.2.0). 그 도구의 알림 아래에 보인다 */
  credentialPlaces: SecretPlace[];
  /** 점수 구간에 연결에 실패한 MCP 서버와 세션 수(0.3.0). S5 항목에 보인다 */
  failedServers: FailedServer[];
  servers: ViewServer[];
  setupProblems: CountedProblem[];
  /** S2에서 안전장치가 없다고 확인된 도구 */
  unguarded: ToolId[];
  /** F3에서 전용 지침이 모자란 프로젝트. 이름을 들 것의 폴더 이름과 지침 없이 일한 날 수(많이 일한 차례), 지침이 모자란 도구(도구를 하나만 재면 비었다), 그 밖에 하루 이틀 쓴 것의 수다 */
  missingInstructions: ReturnType<typeof projectsShort>;
  /** F4에서 전역 지침과 가장 많이 겹친 프로젝트의 폴더 이름 */
  worstOverlap: string | null;
  /** 다음 등급까지 할 일의 문장(0.2.0). 없으면 null이다 */
  nextGrade: Texts<string> | null;
  /** 사용자가 그대로 두기로 한 규칙(0.3.0). 정비할 것에 꼬리표를 붙이고 진단 칸의 먼저 고칠 것에서 뺀다 */
  ignored: ResultFinding["ruleId"][];
  /** 다음 등급까지 할 일의 차례(0.3.0, 다음 등급으로 가는 셋팅 방법). 없으면 null이다 */
  nextPlan: { grade: string; need: number; reaches: boolean; mean: number; steps: { ruleId: ResultFinding["ruleId"]; aq: number; text: Texts<StepText> }[]; stage: { stage: number; ceiling: number; conditions: Texts<string>[] } | null } | null;
  /** 「일부만 읽었다」 띠를 띄울 도구마다 읽지 못한 비율(낼 수 없으면 null)과 그 비율이 아래 경계인지다(설계 9.8, 20.1) */
  partialReads: { tool: ToolId; share: number | null; lowerBound: boolean }[];
}

/** 화면이 결과 파일 밖에서 받는 것. 실행 기록의 저장 여부와 이력의 회차다 */
export interface ReportRun {
  saved: boolean;
  round: number | null;
  /** 이력의 최근 점검(이 점검을 넣은 것). 주지 않으면 없다 */
  history?: readonly { at: string; aq: number | null; rulesVersion: string }[];
}

export function reportView(result: CheckupResult, run: ReportRun): ReportView {
  const targetsOf = (finding: ResultFinding): string[] => finding.candidates.map((id) => result.candidates.find((candidate) => candidate.id === id)?.target ?? id);
  const withheld = result.score.aq === null ? (result.notices.find((notice) => notice.kind === "score_withheld")?.text ?? null) : null;
  return {
    lang: result.lang,
    today: result.window.today,
    window: { from: result.window.score.from, to: result.window.score.to },
    tools: result.tools.filter((tool) => tool.detected).map((tool) => tool.tool),
    saved: run.saved,
    round: run.saved ? run.round : null,
    history: run.saved ? [...(run.history ?? [])] : [],
    score: { aq: result.score.aq, grade: result.score.grade, tier: result.score.tier, withheld: [...result.score.withheld], mean: result.score.mean ?? null, stage: result.score.stage ?? null, ceiling: result.score.ceiling ?? null },
    withheldText: withheld,
    // 건너뛴 압축 파일도 읽지 못한 기록이다(설계 「5단계 계획 전 결정」 2번, 「5단계 4부 계획 전 결정」 2번)
    unreadable: result.notices.some((notice) => notice.kind === "record_unreadable" || notice.kind === "record_skipped"),
    text: result.text,
    axes: result.axes,
    findings: result.findings.map((finding) => ({
      ruleId: finding.ruleId,
      axis: finding.axis,
      category: finding.category,
      severity: finding.severity,
      measured: finding.status === "scored",
      gain: finding.gain,
      value: finding.value,
      score: finding.score,
      tools: finding.tools.flatMap((value) => (value.status === "scored" ? [{ tool: value.tool, value: value.value!, score: value.score! }] : [])),
      targets: targetsOf(finding),
      unmeasuredTools: finding.tools.filter((value) => value.status === "unmeasured" && value.candidates.length > 0).map((value) => value.tool),
      text: finding.text,
    })),
    usage: result.usage,
    notices: result.notices.filter((notice) => !(notice.kind === "score_withheld" && result.score.aq === null)).map((notice) => ({ kind: notice.kind, tool: "tool" in notice ? notice.tool : null, text: notice.text })),
    credentialPlaces: result.details.credentialPlaces,
    failedServers: result.details.failedMcpServers.map((server) => ({ ...server })),
    servers: result.details.unjudgedServers.map((server) => ({
      tool: server.tool,
      name: server.name,
      scope: server.scope,
      projectName: server.projectName,
      why: server.why,
      daysUntil: server.judgeFrom === null ? null : daysBefore(server.judgeFrom, result.window.today),
    })),
    setupProblems: result.details.setupProblems,
    unguarded: unguardedTools(result.details.safeguards),
    missingInstructions: projectsShort(result),
    worstOverlap: result.details.worstOverlap?.name ?? null,
    nextGrade: result.nextGrade?.text ?? null,
    ignored: [...result.ignored],
    nextPlan:
      result.nextGrade === null
        ? null
        : {
            grade: result.nextGrade.grade,
            need: result.nextGrade.need,
            reaches: result.nextGrade.reaches,
            mean: result.nextGrade.mean,
            steps: result.nextGrade.steps.map((step) => {
              const finding = result.findings.find((candidate) => candidate.ruleId === step.ruleId)!;
              return { ruleId: step.ruleId, aq: step.aq, text: { en: stepText(finding, result.details, "en"), ko: stepText(finding, result.details, "ko") } };
            }),
            stage: result.nextGrade.stage === null ? null : { stage: result.nextGrade.stage.stage, ceiling: result.nextGrade.stage.ceiling, conditions: result.nextGrade.stage.conditions.map((condition) => ({ en: stageConditionText(condition, "en"), ko: stageConditionText(condition, "ko") })) },
          },
    partialReads: result.coverage.filter((coverage) => coverage.partial).map((coverage) => ({ tool: coverage.tool, share: coverage.unreadableShare, lowerBound: coverage.lowerBound })),
  };
}
