// 다음 등급까지 할 일의 문장. 영어가 원본이고 한국어를 나란히 둔다. 규칙 이름과 숫자만 넣고 사용자의 스킬·서버·프로젝트 이름은 넣지 않는다(설계 「0.2.0에서 정한 것」)
import type { NextGrade } from "../next-grade.ts";
import type { RuleId } from "../rules.ts";
import type { StageCondition, StageConditionId } from "../stage.ts";
import { fill } from "./format.ts";
import type { Lang, Texts } from "./lang.ts";

const COPY: Texts<{ reaches: string; partial: string; step: string; join: string; stage: string; ceiling: string; noCeiling: string; stageOnly: string; stageShort: string; thenSteps: string; thenPartial: string }> = {
  en: {
    reaches: "{need} {need:point|points} to grade {grade}. Fix in this order: {steps}.",
    partial: "{need} {need:point|points} to grade {grade}. Fix in this order: {steps}. These alone reach {last}.",
    stage: "{need} {need:point|points} to grade {grade}. It needs setup stage {stage} ({ceiling}): {conditions}.",
    ceiling: "ceiling {ceiling}",
    noCeiling: "no ceiling",
    stageOnly: "Your average already reaches it.",
    stageShort: "Your average is {mean}, so the stage alone does not reach it.",
    thenSteps: "Then fix in this order: {steps}.",
    thenPartial: "Then fix in this order: {steps}. These bring your average to {last}.",
    // 화살표와 숫자 사이는 보통 빈칸이다. 모델이 그대로 옮기기 쉽게 하고, 결과 화면이 둘을 묶어 떨어지지 않게 한다(0.3.0)
    step: "{name} (→ {aq})",
    join: ", ",
  },
  ko: {
    reaches: "{grade}등급까지 {need}점입니다. 고칠 차례: {steps}.",
    partial: "{grade}등급까지 {need}점입니다. 고칠 차례: {steps}. 이것만으로는 {last}점입니다.",
    step: "{name}(→ {aq})",
    join: ", ",
    stage: "{grade}등급까지 {need}점입니다. 셋팅 {stage}단계가 필요합니다({ceiling}): {conditions}.",
    ceiling: "천장 {ceiling}점",
    noCeiling: "천장 없음",
    stageOnly: "네 기준 평균은 이미 닿았습니다.",
    stageShort: "네 기준 평균이 {mean}점이라 단계만 채워서는 닿지 않습니다.",
    thenSteps: "그다음 고칠 차례: {steps}.",
    thenPartial: "그다음 고칠 차례: {steps}. 이것으로 평균이 {last}점이 됩니다.",
  },
};

/**
 * 셋팅 단계 조건 하나의 할 일. {current}와 {need}는 숫자로 견주는 조건의 지금 값과 필요한 값이다. 근거가 없어 지금 값이 없는 조건은 unknown 문장을 쓴다(규칙 2.0.0).
 * 기록이나 설정을 다 읽지 못해 찾은 만큼만 센 조건은 partial 문장을 쓴다. 확인된 미사용과 확인하지 못한 것을 가른다(짝 5차)
 */
export const STAGE_CONDITION_COPY: Texts<Record<StageConditionId, { todo: string; unknown?: string; partial?: string }>> = {
  en: {
    instructions_or_tool: {
      todo: "write an instruction file, or use a tool you set up (hook, skill, MCP server) on 2 or more days",
      unknown: "make the instruction and settings files readable, or use a tool you set up on 2 or more days",
      partial: "write an instruction file, or use a tool you set up on 2 or more days (some records or settings could not be read, so not every day was counted)",
    },
    instructions: { todo: "write a global or project instruction file (200 bytes or more, not counting blank space)", unknown: "make the instruction and settings files readable" },
    steady_tool: { todo: "use a tool you set up (hook, skill, MCP server) on 2 or more days", partial: "use a tool you set up (hook, skill, MCP server) on 2 or more days (some records or settings could not be read, so not every day was counted)" },
    efficiency: { todo: "raise the gate efficiency (cache hits and tool errors) to {need} (now {current})", unknown: "build up records for the gate efficiency ({what})" },
    cli_requests: { todo: "record at least {need} CLI requests (now {current})" },
    results: { todo: "collect at least {need} non-shell tool results (now {current})" },
    cli_days: { todo: "use the CLI tools on {need} or more days in 30 (now {current})" },
    intensity: { todo: "raise the CLI intensity to {need} (now {current})", unknown: "use the CLI tools enough to measure intensity" },
    global_instructions: { todo: "write global instructions (200 bytes or more, not counting blank space)", unknown: "make the global instruction files and the settings files readable" },
    project_instructions: { todo: "write project instructions in a project you work in (200 bytes or more, not counting blank space or text copied from the global file)", unknown: "make all the instruction and settings files readable" },
    setup_days: { todo: "use the tools you set up on {need} or more days in 30 (now {current})", partial: "use the tools you set up on {need} or more days in 30 ({current} found; some records or settings could not be read)" },
    safeguards: { todo: "keep a safeguard in every tool (no bypass mode, no full access without approval)", unknown: "make every tool's safety settings readable" },
    all_axes: { todo: "use the tools enough for all four dimensions to be measured" },
  },
  ko: {
    instructions_or_tool: {
      todo: "지침 파일을 만들거나, 직접 맞춘 도구(훅·스킬·MCP 서버)를 이틀 이상 쓰기",
      unknown: "지침 파일과 설정 파일을 읽을 수 있게 하거나, 직접 맞춘 도구를 이틀 이상 쓰기",
      partial: "지침 파일을 만들거나, 직접 맞춘 도구를 이틀 이상 쓰기(기록이나 설정을 다 읽지 못해 쓴 날을 다 세지 못함)",
    },
    instructions: { todo: "전역이나 프로젝트 지침 파일 만들기(공백을 뺀 글 200바이트 이상)", unknown: "지침 파일과 설정 파일을 읽을 수 있게 하기" },
    steady_tool: { todo: "직접 맞춘 도구(훅·스킬·MCP 서버)를 이틀 이상 쓰기", partial: "직접 맞춘 도구(훅·스킬·MCP 서버)를 이틀 이상 쓰기(기록이나 설정을 다 읽지 못해 쓴 날을 다 세지 못함)" },
    efficiency: { todo: "관문 효율(캐시 적중과 도구 오류)을 {need} 이상으로(지금 {current})", unknown: "관문 효율을 낼 기록 쌓기({what})" },
    cli_requests: { todo: "CLI 요청 {need}건 이상(지금 {current}건)" },
    results: { todo: "셸 밖 도구 결과 {need}건 이상(지금 {current}건)" },
    cli_days: { todo: "30일 가운데 CLI를 쓴 날 {need}일 이상(지금 {current}일)" },
    intensity: { todo: "CLI 강도를 {need} 이상으로(지금 {current})", unknown: "강도를 잴 만큼 CLI 쓰기" },
    global_instructions: { todo: "전역 지침 만들기(공백을 뺀 글 200바이트 이상)", unknown: "전역 지침 파일과 설정 파일을 읽을 수 있게 하기" },
    project_instructions: { todo: "일하는 프로젝트에 프로젝트 지침 만들기(공백과 전역 지침에서 옮긴 글을 빼고 200바이트 이상)", unknown: "전역 지침과 프로젝트 지침 파일, 설정 파일을 모두 읽을 수 있게 하기" },
    setup_days: { todo: "30일 가운데 직접 맞춘 도구를 쓴 날 {need}일 이상(지금 {current}일)", partial: "30일 가운데 직접 맞춘 도구를 쓴 날 {need}일 이상(찾은 날 {current}일, 기록이나 설정을 다 읽지 못함)" },
    safeguards: { todo: "도구마다 안전장치 두기(권한 우회 모드, 승인 없는 전면 허용을 쓰지 않기)", unknown: "도구마다 안전 설정을 읽을 수 있게 하기" },
    all_axes: { todo: "네 기준을 모두 잴 만큼 쓰기" },
  },
};

/** 관문 효율에 모자란 기록. 캐시 적중을 낼 토큰 기록과 도구 오류를 낼 셸 밖 결과 50개다(짝 5차) */
const EFFICIENCY_GAP: Texts<Record<"cache" | "results", string>> = {
  en: { cache: "responses with token records", results: "non-shell tool results" },
  ko: { cache: "토큰 기록이 있는 응답", results: "셸 밖 도구 결과" },
};

/** 단계 조건 하나의 문장 */
export function stageConditionText(condition: StageCondition, lang: Lang): string {
  const copy = STAGE_CONDITION_COPY[lang][condition.id];
  const template = condition.unknown ? (condition.partial === true && copy.partial !== undefined ? copy.partial : (copy.unknown ?? copy.todo)) : copy.todo;
  const what = (condition.missing ?? ["results"]).map((part) => EFFICIENCY_GAP[lang][part]).join(", ");
  return fill(template, { need: condition.need ?? 0, current: condition.current ?? 0, what });
}

/**
 * 차례마다 「규칙 이름(→ 그때의 AQ)」을 이은 한 문장. 다음 등급에 닿지 못하면 마지막 AQ를 덧붙인다.
 * 셋팅 단계의 천장이 막으면 필요한 단계와 조건을 먼저 적고, 규칙 차례는 「그다음」으로 이어 평균을 적는다(규칙 2.0.0)
 */
export function nextGradeText(next: NextGrade, nameOf: (ruleId: RuleId) => string, lang: Lang): string {
  const copy = COPY[lang];
  const steps = next.steps.map((step) => fill(copy.step, { name: nameOf(step.ruleId), aq: step.aq })).join(copy.join);
  if (next.stage === null) return fill(next.reaches ? copy.reaches : copy.partial, { need: next.need, grade: next.grade, steps, last: next.steps.at(-1)!.aq });
  const conditions = next.stage.conditions.map((condition) => stageConditionText(condition, lang)).join(copy.join);
  const ceiling = next.stage.ceiling === 100 ? copy.noCeiling : fill(copy.ceiling, { ceiling: next.stage.ceiling });
  const head = fill(copy.stage, { need: next.need, grade: next.grade, stage: next.stage.stage, ceiling, conditions });
  // 차례가 없으면 평균이 이미 닿았거나, 고칠 수 있는 규칙이 남지 않았다(그대로 두기로 했거나 잴 수 없음). 둘을 가른다(짝 5차)
  if (next.steps.length === 0) return head + " " + (next.reaches ? copy.stageOnly : fill(copy.stageShort, { mean: next.mean }));
  const last = next.steps.at(-1)!;
  return head + " " + fill(next.reaches ? copy.thenSteps : copy.thenPartial, { steps, last: last.mean });
}
