// 평가 결과의 규칙 하나에서 문장(제목, 설명, 처방, 어떻게 쟀나)을 만든다. 분류와 상태에 따라 문구 표에서 고르고 숫자를 끼운다. 이름과 경로는 넣지 않는다(순수 함수, 설계 11.5, 12.2, 13.1, 19.1)
import type { Coverage, ToolId } from "../../adapters/types.ts";
import type { Evidence } from "../measure.ts";
import { projectsToName, type MissingInstructions } from "../metrics/fit.ts";
import { unguardedTools, type ToolSafeguard } from "../metrics/setup.ts";
import type { Reason } from "../reasons.ts";
import type { ResultFinding, ResultToolValue, UnjudgedServer } from "../result/assemble.ts";
import { ruleSpec, type RuleId, type ValueKind } from "../rules.ts";
import { settleScore } from "../score.ts";
import { COMPACTION_LINE, OTHER_TOOL_COPY, PROXY_LINE, REASON_COPY, SAFEGUARD_COPY, SUMMARY_COPY, TOOL_CALL_GRAIN, TOOL_CALL_GRAIN_JOIN, TOOL_LINE, TOOL_NAMES, UNJUDGED_COPY } from "./common.ts";
import { fill, formatValue, rulePlaces, slots } from "./format.ts";
import type { Lang, Texts } from "./lang.ts";
import { EFFICIENCY_COPY } from "./rules-efficiency.ts";
import { FIT_COPY } from "./rules-fit.ts";
import { INTENSITY_COPY } from "./rules-intensity.ts";
import { SETUP_COPY } from "./rules-setup.ts";
import type { ReasonCopy, RuleCopy } from "./types.ts";

/** 규칙 스물셋의 문구(규칙 표의 차례) */
export const RULE_COPY: Record<RuleId, Texts<RuleCopy>> = { ...SETUP_COPY, ...EFFICIENCY_COPY, ...FIT_COPY, ...INTENSITY_COPY };

/** 규칙 하나의 문장(한 언어) */
export interface FindingText {
  /** 규칙 이름 */
  name: string;
  /** 분류에 맞는 제목. 잘하고 있는 것은 잘하는 것, 정비할 것은 할 일, 보통과 잴 수 없음은 규칙 이름이다 */
  title: string;
  /** 잰 값(숫자 부분). 못 쟀으면 null이다 */
  value: string | null;
  /** 잰 값의 단위. 못 쟀으면 null이다 */
  unit: string | null;
  /** 못 잰 이유의 낱말. 점수 자리에 "잴 수 없음"과 함께 보인다. 쟀으면 null이다 */
  reason: string | null;
  description: string;
  /** 처방. 보통과 정비할 것에만 있다. 도구가 둘 이상 걸리면 도구마다 한 줄이다(줄바꿈으로 나눈다) */
  prescription: string | null;
  /** 어떻게 쟀나. 계산식 한 줄과 근거 숫자의 줄(도구별 규칙은 도구마다 한 줄) */
  method: string[];
  /** 덧붙이는 정보. E6 항목의 판정에서 뺀 서버다 */
  notes: string[];
}

/** 문장을 붙이기 전의 규칙 하나 */
export type FindingInput = Omit<ResultFinding, "text">;

/** 규칙의 근거 가운데 문장에 쓰는 것 */
export interface FindingDetails {
  safeguards: readonly ToolSafeguard[];
  unjudgedServers: readonly UnjudgedServer[];
  /** S1에서 전역 지침이 없다고 확인된 도구와 F3에서 전용 지침이 모자란 프로젝트. 없으면 빈 것이다 */
  missingGlobal?: readonly ToolId[];
  missingInstructions?: readonly MissingInstructions[];
  /** 합침 규칙을 잰 도구와 그 관측 범위(결과 조립이 넘긴다). 없으면 빈 것이다 */
  mergedTools?: Readonly<Partial<Record<RuleId, readonly { tool: ToolId; observed: Coverage }[]>>>;
}

/** 잰 값에 단위를 붙인 글. %는 두 언어 모두 붙여 쓰고, 그 밖의 단위는 영어만 띄어 쓴다 */
export function joinValue(value: string, unit: string, lang: Lang): string {
  return unit === "%" || lang === "ko" ? `${value}${unit}` : `${value} ${unit}`;
}

/** 틀의 자리를 근거 숫자로 채운다. 근거 숫자에 없는 자리는 세지 못한 것으로 둔다 */
function fillEvidence(template: string, evidence: Evidence, extra: Readonly<Record<string, string | number>> = {}): string {
  return fill(template, { ...Object.fromEntries(slots(template).map((slot) => [slot, null])), ...evidence, ...extra });
}

function reasonOf(copy: RuleCopy, reason: Reason, lang: Lang): ReasonCopy {
  const own = copy.reasons?.[reason];
  const common = REASON_COPY[reason][lang];
  return { word: own?.word ?? common.word, text: own?.text ?? common.text };
}

/** 잰 값과 단위. 소수 자리는 규칙마다 정한 것이고(rulePlaces), 영어 단위의 단수와 복수는 보이는 수로 가른다 */
function measured(kind: ValueKind, value: number, copy: RuleCopy, places: number): { value: string; unit: string } {
  const shown = formatValue(kind, value, places);
  return { value: shown, unit: fill(copy.unit, { value: shown === "1" ? 1 : 0 }) };
}

function toolLine(kind: ValueKind, places: number, value: ResultToolValue, copy: RuleCopy, lang: Lang): string {
  const tool = TOOL_NAMES[value.tool][lang];
  const evidence = fillEvidence(copy.evidence, value.evidence);
  if (value.status === "scored") {
    const shown = measured(kind, value.value!, copy, places);
    return fill(TOOL_LINE[lang].measured, { tool, value: joinValue(shown.value, shown.unit, lang), evidence });
  }
  return fill(TOOL_LINE[lang].unmeasured, { tool, reason: reasonOf(copy, value.reason!, lang).word, evidence });
}

/** 못 잰 이유를 낸 근거 숫자. 도구별 규칙은 규칙의 이유와 같은 이유를 낸 첫 도구의 것이다 */
function reasonEvidence(finding: FindingInput): Evidence {
  if (finding.tools.length === 0) return finding.evidence;
  return finding.tools.find((value) => value.reason === finding.reason)?.evidence ?? {};
}

/** 비율은 못 쟀는데 정비 후보가 나온 도구(설계 11.5) */
const candidateSources = (finding: FindingInput): (ResultToolValue & { reason: "too_little" | "watching" })[] =>
  finding.tools.filter((value): value is ResultToolValue & { reason: "too_little" | "watching" } => value.status === "unmeasured" && value.candidates.length > 0 && (value.reason === "too_little" || value.reason === "watching"));

function description(finding: FindingInput, copy: RuleCopy, details: FindingDetails, lang: Lang, shown: { value: string; unit: string } | null): string {
  if (finding.category === "strength" || finding.category === "average") return copy.why;
  if (finding.category === "unmeasured") return fillEvidence(reasonOf(copy, finding.reason!, lang).text, reasonEvidence(finding));
  const sources = candidateSources(finding);
  if (finding.status === "unmeasured") {
    const sentences = sources.map((value) => {
      const sentence = fillEvidence(copy.repairUnmeasured?.[value.reason] ?? reasonOf(copy, value.reason, lang).text, value.evidence, { candidates: value.candidates.length });
      return sources.length > 1 ? `${TOOL_NAMES[value.tool][lang]}: ${sentence}` : sentence;
    });
    return sentences.length > 0 ? sentences.join(" ") : fillEvidence(reasonOf(copy, finding.reason!, lang).text, reasonEvidence(finding));
  }
  const others = sources.map((value) => fillEvidence(OTHER_TOOL_COPY[value.reason][lang], value.evidence, { tool: TOOL_NAMES[value.tool][lang], candidates: value.candidates.length }));
  // 안전장치가 없는 도구는 이름으로 알린다. 거의 쓰지 않은 도구라도 비중(99.9%)만으로는 어느 도구인지 알 수 없다
  const named = finding.ruleId === "S2" ? unguardedTools(details.safeguards).map((tool) => TOOL_NAMES[tool][lang]).join(SUMMARY_COPY[lang].toolJoin) : "";
  const problem = named !== "" && copy.problemNamed !== undefined ? copy.problemNamed : copy.problem;
  return [fill(problem, { value: joinValue(shown!.value, shown!.unit, lang), tools: named }), ...others].join(" ");
}

/** 도구마다 안전장치가 인정된 조건. Codex는 확인 훅을 안전장치로 치지 않고, 승인 없음과 전면 해제를 함께 쓰는 곳이 없는 것으로 본다(설계 「5단계 3부 계획 전 결정」 5번) */
function safeguardCondition(safeguard: ToolSafeguard, copy: (typeof SAFEGUARD_COPY)[Lang]): string {
  const { guardHook, permissionChecks } = safeguard;
  if (guardHook === null || permissionChecks === null) return copy.unknown;
  if (safeguard.tool === "codex") return permissionChecks ? copy.codexGuarded : copy.codexNone;
  // 제미나이도 확인 훅을 안전장치로 치지 않는다. 이 버전은 제미나이의 훅을 읽지 않는다(설계 「0.4.0에서 정한 것」)
  if (safeguard.tool === "gemini") return permissionChecks ? copy.geminiGuarded : copy.geminiNone;
  return guardHook && permissionChecks ? copy.both : guardHook ? copy.hook : permissionChecks ? copy.permissions : copy.none;
}

function safeguardLine(safeguard: ToolSafeguard, lang: Lang): string {
  const copy = SAFEGUARD_COPY[lang];
  return fill(copy.line, { tool: TOOL_NAMES[safeguard.tool][lang], condition: safeguardCondition(safeguard, copy) });
}

/**
 * 처방이 가리키는 도구. S1은 전역 지침이, S2는 안전장치가 없다고 확인된 도구(읽지 못해 뺀 도구는 아니다)이고, F3은 이름을 드는 프로젝트에서 지침이 모자란 도구,
 * E6은 정비 후보가 나온 도구(「6단계 1부 계획 전 결정」 8번), 그 밖의 도구별 규칙은 만점이 아닌 도구다
 */
function pointedTools(finding: FindingInput, details: FindingDetails): ToolId[] {
  switch (finding.ruleId) {
    case "S1":
      return [...(details.missingGlobal ?? [])];
    case "S2":
      return unguardedTools(details.safeguards);
    case "F3":
      return projectsToName(details.missingInstructions ?? [], finding.score).named.flatMap((project) => project.tools);
    case "E6":
      return finding.tools.filter((value) => value.candidates.length > 0).map((value) => value.tool);
    default:
      return finding.tools.filter((value) => value.score !== null && settleScore(value.score) < 1).map((value) => value.tool);
  }
}

/** 처방. 도구마다의 처방이 있는 규칙은 그 규칙이 가리키는 도구마다의 글을 도구의 차례로 한 줄씩 적는다. 가리키는 도구가 없으면 도구를 가리지 않는 처방이다 */
function prescriptionOf(finding: FindingInput, copy: RuleCopy, details: FindingDetails): string {
  const byTool = copy.prescriptionByTool;
  if (byTool === undefined) return copy.prescription;
  const sentences = [...new Set(pointedTools(finding, details))]
    .sort()
    .map((tool) => byTool[tool])
    .filter((sentence): sentence is string => sentence !== undefined);
  return sentences.length > 0 ? sentences.join("\n") : copy.prescription;
}

/**
 * 어떻게 쟀나에 덧붙는 줄. 그 규칙을 대신 본 값으로 잰 도구마다 가까운 값이라는 줄, I3을 두 도구로 쟀으면 도구 호출을 세는 굵기의 줄이다. 도구별 규칙은 잰 도구별 값으로,
 * 도구별 값이 없는 합침 규칙은 결과 조립이 넘긴 그 규칙을 잰 도구로 본다(설계 9.7, 「5단계 4부 계획 전 결정」 7번)
 */
function measurementNotes(finding: FindingInput, details: FindingDetails, lang: Lang): string[] {
  if (finding.status !== "scored") return [];
  const used =
    ruleSpec(finding.ruleId).unit === "merged"
      ? (details.mergedTools?.[finding.ruleId] ?? [])
      : finding.tools.filter((value) => value.status === "scored").map((value) => ({ tool: value.tool, observed: value.observed }));
  const proxyLine = finding.ruleId === "E3" ? COMPACTION_LINE : PROXY_LINE;
  const lines = used.filter((item) => item.observed === "proxy").map((item) => fill(proxyLine[lang], { tool: TOOL_NAMES[item.tool][lang] }));
  // 도구 호출을 세는 굵기는 Codex만 다르다. Codex와 다른 도구로 함께 쟀을 때만 붙이고, 모델이 낸 호출 하나를 하나로 세는 도구의 이름을 넣는다(0.4.0)
  const usedTools = new Set(used.map((item) => item.tool));
  const modelGrain = (["claude-code", "gemini"] as const).filter((tool) => usedTools.has(tool));
  if (finding.ruleId === "I3" && usedTools.has("codex") && modelGrain.length > 0) {
    lines.push(fill(TOOL_CALL_GRAIN[lang], { models: modelGrain.map((tool) => TOOL_NAMES[tool][lang]).join(TOOL_CALL_GRAIN_JOIN[lang]) }));
  }
  return lines;
}

const WHY_ORDER: readonly UnjudgedServer["why"][] = ["no_definition", "plugin_unread", "not_established", "observation_incomplete"];

/** E6 항목의 정보. 도구마다 까닭마다 수를 적고, claude.ai에 연결한 서버가 있으면 직접 막는 방법을 적는다 */
function unjudgedNotes(servers: readonly UnjudgedServer[], lang: Lang): string[] {
  if (servers.length === 0) return [];
  const copy = UNJUDGED_COPY[lang];
  const lines = [copy.intro];
  for (const tool of [...new Set(servers.map((server) => server.tool))].sort()) {
    for (const why of WHY_ORDER) {
      const count = servers.filter((server) => server.tool === tool && server.why === why).length;
      if (count > 0) lines.push(fill(copy.line, { tool: TOOL_NAMES[tool][lang], why: copy.why[why], count }));
    }
  }
  if (servers.some((server) => server.scope === "claude-ai")) lines.push(copy.deny);
  return lines;
}

/** 규칙의 값 하나를 잰 값과 같은 꼴로 단위까지 붙인 글(0.3.0. 기준값을 보일 때 쓴다) */
export function ruleValueText(ruleId: RuleId, value: number, lang: Lang): string {
  const spec = ruleSpec(ruleId);
  const shown = measured(spec.kind, value, RULE_COPY[ruleId][lang], rulePlaces(spec));
  return joinValue(shown.value, shown.unit, lang);
}

/** 다음 등급으로 가는 차례에 적는 할 일과 처방. 잘하고 있는 것과 보통인 것도 만점이 아니면 차례에 들므로, 분류와 상관없이 정비할 것의 제목과 처방을 쓴다 */
export interface StepText {
  title: string;
  /** 도구가 둘 이상 걸리면 도구마다 한 줄이다(줄바꿈으로 나눈다) */
  prescription: string;
}

export function stepText(finding: FindingInput, details: FindingDetails, lang: Lang): StepText {
  const copy = RULE_COPY[finding.ruleId][lang];
  return { title: copy.fix, prescription: prescriptionOf(finding, copy, details) };
}

export function findingText(finding: FindingInput, details: FindingDetails, lang: Lang): FindingText {
  const copy = RULE_COPY[finding.ruleId][lang];
  const places = rulePlaces(ruleSpec(finding.ruleId));
  const shown = finding.status === "scored" ? measured(finding.kind, finding.value!, copy, places) : null;
  const method = [copy.method];
  if (ruleSpec(finding.ruleId).unit === "merged") method.push(fillEvidence(copy.evidence, finding.evidence));
  for (const value of finding.tools) method.push(toolLine(finding.kind, places, value, copy, lang));
  if (finding.ruleId === "S2") for (const safeguard of details.safeguards) method.push(safeguardLine(safeguard, lang));
  method.push(...measurementNotes(finding, details, lang));
  return {
    name: copy.name,
    title: finding.category === "strength" ? copy.good : finding.category === "repair" ? copy.fix : copy.name,
    value: shown?.value ?? null,
    unit: shown?.unit ?? null,
    reason: finding.status === "unmeasured" ? reasonOf(copy, finding.reason!, lang).word : null,
    description: description(finding, copy, details, lang, shown),
    prescription: finding.category === "average" || finding.category === "repair" ? prescriptionOf(finding, copy, details) : null,
    method,
    notes: finding.ruleId === "E6" ? unjudgedNotes(details.unjudgedServers, lang) : [],
  };
}
