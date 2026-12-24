// 입력 묶음에서 평가를 낸다. 규칙 스물셋을 재고 설치를 판정해 점수판으로 묶는다. 입력 묶음이 같으면 결과는 글자 하나 다르지 않다(순수 함수, 설계 9.3, 12.1, 12.2)
import { makeWindows, type LocalDate } from "../adapters/common/dates.ts";
import type { SessionSummary, ToolCoverage, ToolId } from "../adapters/types.ts";
import type { ClaudeSetupFacts, CodexSetupFacts, GeminiSetupFacts, ProjectFact } from "../scan/types.ts";
import type { InstallRecord } from "../state/state.ts";
import { candidatesOf, type Candidate, type SelfIdentity } from "./installs/candidates.ts";
import { BLANK_INSTALL_EVIDENCE } from "./installs/gate.ts";
import { sessionListings } from "./installs/listing.ts";
import { judgeServers, type JudgedServer } from "./installs/servers.ts";
import { calledMcpNames, usedSkillNames } from "./installs/signals.ts";
import { judgeSkills, type SkillBundle } from "./installs/skills.ts";
import { recordMap } from "./installs/verdict.ts";
import { fitToolRules, mergedFitRules, type MissingInstructions, type WorstOverlap } from "./metrics/fit.ts";
import { intensityRules } from "./metrics/intensity.ts";
import { failedConnections, highestMainVersion, mergedSetupRules, setupToolRules, type CountedProblem, type FailedConnections, type ToolSafeguard, type ToolSetup } from "./metrics/setup.ts";
import { usageRules } from "./metrics/usage.ts";
import { projectLookup, projectUsage, type NormalizedCwds, type ProjectUsage } from "./projects.ts";
import { blank, unmeasured } from "./measure.ts";
import { locked, unread } from "./readability.ts";
import { RULES_VERSION } from "./rules.ts";
import { cliDays, customUse, gateEfficiency, gateIntensity, instructionFacts, s6, safeguardFacts, stageOf, steadiness, useObservationComplete, type StageResult } from "./stage.ts";
import { overall, scoreboard, type AxisScore, type Finding, type Overall, type ToolMeasured } from "./scoreboard.ts";
import { toolTotals, type ToolTotals, type ToolUsage } from "./totals.ts";

interface ToolInputCommon {
  /** 날짜별 세션 요약(주 세션과 하위 세션) */
  summaries: readonly SessionSummary[];
  /** 지표마다 이 도구가 그것을 기록하는지 */
  coverage: ToolCoverage;
  /** 셸 명령 도구의 이름. 도구 오류(E2)에서 뺀다 */
  shellTools: readonly string[];
  /** 스킬 사용과 MCP 호출의 관측이 빠짐없는지(설계 9.8) */
  complete: { skills: boolean; mcp: boolean };
}

/** 도구 하나의 입력. 어댑터와 스캐너가 낸 것이다. 셋팅 사실의 꼴은 도구마다 다르고, 웹 채팅은 내보내기 파일에 셋팅이 없어 null이다(설계 「5단계 3부 계획 전 결정」 4번, 「0.5.0에서 정한 것」) */
export type ToolInput = ToolInputCommon &
  ({ tool: "claude-code"; setup: ClaudeSetupFacts } | { tool: "codex"; setup: CodexSetupFacts } | { tool: "gemini"; setup: GeminiSetupFacts } | { tool: "web-chatgpt"; setup: null } | { tool: "web-claude"; setup: null });
/** 셋팅 사실이 있는 도구의 입력 */
export type SetupToolInput = Exclude<ToolInput, { setup: null }>;

/** 셋팅 사실이 있는 도구만(차례는 그대로) */
export const setupTools = (tools: readonly ToolInput[]): SetupToolInput[] => tools.filter((tool): tool is SetupToolInput => tool.setup !== null);

/** 입력 묶음(설계 12.1). 평가 시계와 경로의 정규화처럼 순수하지 않은 것은 조립하는 쪽이 미리 해서 넣는다 */
export interface EvaluationInput {
  /** 평가 시계. 점검을 시작한 시각과 시간대 */
  clock: { nowMs: number; timeZone: string };
  tools: readonly ToolInput[];
  /** 프로젝트 목록(도구를 합친 것) */
  projects: readonly ProjectFact[];
  /** 세션의 작업 폴더(기록에 적힌 그대로) → 정규화한 경로 */
  normalizedCwds: NormalizedCwds;
  /** 지난 점검까지의 설치마다의 관측 기록. null이면 첫 점검이다 */
  installs: readonly InstallRecord[] | null;
  /** 이 도구 자신. 정비 후보에서 뺀다 */
  self: SelfIdentity;
}

export interface ToolEvaluation {
  tool: ToolId;
  /** 점수에 넣는 도구다(점수 구간에 응답이 하나라도 있다) */
  scored: boolean;
  /** 달력에 넣는 도구다(수집 구간에 응답이 하나라도 있다) */
  inCalendar: boolean;
  totals: ToolTotals;
  /** 판정한 스킬 묶음과 서버. 점수에 넣지 않는 도구의 설치는 판정하지 않아 비어 있다 */
  skills: SkillBundle[];
  servers: JudgedServer[];
  /** 지금 켜 둔 서버 가운데 점수 구간의 주 세션에서 연결에 실패한 것(S5가 센 것) */
  failedServers: FailedConnections["servers"];
}

export interface Evaluation {
  rulesVersion: string;
  windows: { today: LocalDate; score: { from: LocalDate; to: LocalDate }; collect: { from: LocalDate; to: LocalDate } };
  /** 도구 식별자의 차례 */
  tools: ToolEvaluation[];
  score: Overall;
  axes: AxisScore[];
  /** 설계 11.5의 차례 */
  findings: Finding[];
  candidates: Candidate[];
  /** S1에서 전역 지침이 없다고 확인된 도구. 읽지 못해 모르는 도구는 넣지 않는다 */
  missingGlobal: ToolId[];
  /** S2의 근거. 점수에 넣는 도구마다 안전장치가 있는지와 인정된 조건 */
  safeguards: ToolSafeguard[];
  /** F3에서 전용 지침이 모자란 프로젝트(지침 없이 많이 일한 차례). 화면과 요약에 이름을 들 것은 projectsToName이 고른다 */
  missingInstructions: MissingInstructions[];
  /** F4에서 전역 지침과 가장 많이 겹친 프로젝트 지침 */
  worstOverlap: WorstOverlap | null;
  /** S3가 센 문제(위치와 종류) */
  setupProblems: CountedProblem[];
  /** 점수 구간에 주 세션이 있었던 프로젝트 */
  projects: ProjectUsage;
  /** 셋팅 단계와 천장, 그 사실과 단계마다의 조건(규칙 2.0.0) */
  stage: StageResult;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * 웹 채팅의 도구별 규칙. 기록으로 재는 규칙은 관측 범위대로(모두 못 봄이다), 셋팅으로 재는 규칙(S5, F5)과 설치 판정(E5, E6)은 셋팅 사실이 없어 못 봄이다.
 * 근거 숫자의 열쇠는 다른 도구와 같고 값은 비운다
 */
function webToolRules(tool: ToolUsage): ToolMeasured["rules"] {
  const install = unmeasured("unsupported", blank(BLANK_INSTALL_EVIDENCE));
  return {
    ...usageRules(tool.totals, tool.coverage, tool.tool),
    S5: unmeasured("unsupported", { enabledServers: null, failedSessions: null, leftOutSessions: null, mainSessions: null }),
    F5: unmeasured("unsupported", { differingCopies: null, identicalCopies: null, skillKinds: null }),
    E5: install,
    E6: install,
  };
}
const span = (dates: readonly LocalDate[]): { from: LocalDate; to: LocalDate } => ({ from: dates[0]!, to: dates[dates.length - 1]! });

export function evaluate(input: EvaluationInput): Evaluation {
  const windows = makeWindows(input.clock.nowMs, input.clock.timeZone);
  const day = { today: windows.today, timeZone: input.clock.timeZone };
  const lookup = projectLookup(input.projects, input.normalizedCwds);
  const records = recordMap(input.installs);

  const all = [...input.tools].sort((a, b) => byText(a.tool, b.tool)).map((tool) => ({ input: tool, totals: toolTotals(tool.summaries, windows, tool.shellTools) }));
  // 점수에 넣는 도구에서만 규칙을 재고 설치를 판정한다. 관측 기록은 이것과 상관없이 부르는 쪽이 적는다
  const scored = all.filter((tool) => tool.totals.responses > 0);
  // 셋팅으로 재는 규칙(S1~S3, F3·F4·F6, 설치 판정)과 프로젝트는 셋팅 사실이 있는 도구만 본다. 웹 채팅은 기록으로 재는 규칙에만 들고 도구별 규칙은 못 봄이다(설계 「0.5.0에서 정한 것」)
  const withSetup = scored.filter((tool): tool is { input: SetupToolInput; totals: ToolTotals } => tool.input.setup !== null);
  const setups = withSetup.map(({ input: tool, totals }): ToolSetup => {
    const common = { totals, coverage: tool.coverage, highestVersion: highestMainVersion(tool.summaries) };
    if (tool.tool === "codex") return { ...common, tool: "codex", setup: tool.setup };
    if (tool.tool === "gemini") return { ...common, tool: "gemini", setup: tool.setup };
    return { ...common, tool: "claude-code", setup: tool.setup };
  });
  const usage = projectUsage(setups, lookup);

  const judged = withSetup.map((tool, index) => {
    const setup = setups[index]!;
    const { summaries } = tool.input;
    const base = { day, windows, records };
    const skills = judgeSkills(setup, { ...base, used: usedSkillNames(summaries, windows), listings: sessionListings(summaries, "skill", input.normalizedCwds, lookup), complete: tool.input.complete.skills });
    const servers = judgeServers(setup, { ...base, used: calledMcpNames(summaries, windows), listings: sessionListings(summaries, "mcp", input.normalizedCwds, lookup), complete: tool.input.complete.mcp });
    const candidates = candidatesOf(setup, skills, servers, day, input.self);
    const failures = failedConnections(setup, lookup);
    const measured: ToolMeasured = {
      tool: setup.tool,
      responses: setup.totals.responses,
      rules: { ...usageRules(setup.totals, setup.coverage, setup.tool), ...setupToolRules(setup, failures), ...fitToolRules(setup), E5: skills.measurement, E6: servers.measurement },
      candidates,
    };
    return { tool: setup.tool, skills: skills.bundles, servers: servers.servers, failedServers: failures.servers, candidates, measured };
  });

  const web = scored.filter((tool) => tool.input.setup === null).map(({ input: tool, totals }): ToolMeasured => ({ tool: tool.tool, responses: totals.responses, rules: webToolRules({ tool: tool.tool, totals, coverage: tool.coverage }), candidates: [] }));
  // 강도 규칙은 웹 채팅까지 합쳐 잰다. 프로젝트 수(I4)는 셋팅 사실이 있는 도구의 것이다
  const usages = scored.map(({ input: tool, totals }): ToolUsage => ({ tool: tool.tool, totals, coverage: tool.coverage }));

  const { S1, S2, S3, missingGlobal, safeguards, setupProblems } = mergedSetupRules(setups, usage);
  const { F3, F4, F6, missingInstructions, worstOverlap } = mergedFitRules(setups, usage, input.projects);
  // 사용자가 맞춘 도구를 실제로 쓴 날(S6과 셋팅 단계의 재료). 셋팅 사실이 있는 CLI 도구에서만 센다(규칙 2.0.0)
  const useSources = withSetup.map((tool, index) => ({ setup: setups[index]!, summaries: tool.input.summaries }));
  // 기록이나 주인을 잇는 설정을 다 읽지 못했으면 쓴 날은 찾은 만큼이다. 만점 아래의 S6과 단계 조건은 모름으로 둔다(짝 5차)
  const useComplete = withSetup.every((tool, index) => useObservationComplete(setups[index]!, tool.input));
  // 켜고 끄는 파일을 지금 열지 못한 곳의 날은 꺼 둔 것의 날일 수 있어, 그 파일이 정하는 종류를 찾은 날로 세지 않는다(짝 16·17차). S6의 만점은 그 파일을 다 읽고 푼 곳의 날만으로 확인한다(짝 13차)
  const useWithout = (lost: typeof unread) => customUse(useSources, windows, input.self, lookup, useComplete ? null : lost);
  const use = useWithout(locked);
  const S6 = s6(setups.length, use, useComplete, useWithout(unread));
  const measuredTools = [...judged.map((tool) => tool.measured), ...web].sort((a, b) => byText(a.tool, b.tool));
  const board = scoreboard({ merged: { S1, S2, S3, S6, F3, F4, F6, ...intensityRules(usages, usage) }, tools: measuredTools });
  // 셋팅 단계. 관문의 효율과 강도는 웹 채팅을 뺀 CLI 도구의 공통 재료로만 낸다(설계 3안 1절)
  const guard = safeguardFacts(safeguards);
  const gate = gateEfficiency(setups);
  const stage = stageOf({
    instructions: instructionFacts(setups, usage),
    ...steadiness(use),
    useComplete,
    cliDays: cliDays(setups),
    cliRequests: setups.reduce((sum, tool) => sum + tool.totals.humanRequests, 0),
    gateResults: gate.results,
    gateEfficiency: gate.value,
    gateEfficiencyMissing: gate.missing,
    gateIntensity: gateIntensity(intensityRules(setups.map((tool): ToolUsage => ({ tool: tool.tool, totals: tool.totals, coverage: tool.coverage })), usage)),
    safeguardsConfirmed: guard.confirmed,
    safeguardsUnknown: guard.unknown,
    allAxesMeasured: board.axes.every((axis) => axis.score !== null),
  });

  const humanRequests = scored.reduce((sum, tool) => sum + tool.totals.humanRequests, 0);
  const activeDays = new Set(scored.flatMap((tool) => tool.totals.activeDates)).size;
  const judgedByTool = new Map<ToolId, (typeof judged)[number]>(judged.map((tool) => [tool.tool, tool]));

  return {
    rulesVersion: RULES_VERSION,
    windows: { today: windows.today, score: span(windows.scoreDates), collect: span(windows.collectDates) },
    tools: all.map((tool): ToolEvaluation => {
      const own = judgedByTool.get(tool.input.tool);
      return { tool: tool.input.tool, scored: tool.totals.responses > 0, inCalendar: tool.totals.collectResponses > 0, totals: tool.totals, skills: own?.skills ?? [], servers: own?.servers ?? [], failedServers: own?.failedServers ?? [] };
    }),
    score: overall(board.axes, humanRequests, activeDays, scored.length > 0 && withSetup.length === 0, stage),
    axes: board.axes,
    findings: board.findings,
    candidates: judged.flatMap((tool) => tool.candidates),
    missingGlobal,
    safeguards,
    missingInstructions,
    worstOverlap,
    setupProblems,
    projects: usage,
    stage,
  };
}
