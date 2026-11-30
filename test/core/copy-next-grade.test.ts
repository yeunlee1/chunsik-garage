// 다음 등급까지 할 일의 문장에 셋팅 단계 조건이 드는지 본다(규칙 2.0.0)
import { describe, expect, it } from "vitest";
import { nextGradeText, stageConditionText } from "../../src/core/copy/next-grade.ts";

const nameOf = () => "전역 지침";

describe("셋팅 단계가 막을 때의 문장", () => {
  it("단계와 천장, 조건을 먼저 적고 평균이 이미 닿았으면 그렇게 적는다", () => {
    const next = { grade: "B" as const, need: 1, steps: [], reaches: true, mean: 88, stage: { stage: 2 as const, ceiling: 79, conditions: [{ id: "steady_tool" as const, met: false, unknown: false, current: 0, need: 1 }] } };
    expect(nextGradeText(next, nameOf, "ko")).toBe("B등급까지 1점입니다. 셋팅 2단계가 필요합니다(천장 79점): 직접 맞춘 도구(훅·스킬·MCP 서버)를 이틀 이상 쓰기. 네 기준 평균은 이미 닿았습니다.");
    expect(nextGradeText(next, nameOf, "en")).toBe("1 point to grade B. It needs setup stage 2 (ceiling 79): use a tool you set up (hook, skill, MCP server) on 2 or more days. Your average already reaches it.");
  });
  it("규칙 차례가 있으면 그다음으로 잇고, 모자라면 평균을 적는다", () => {
    const next = { grade: "C" as const, need: 13, steps: [{ ruleId: "S1" as const, axis: "setup" as const, aq: 45, grade: "D" as const, mean: 45 }], reaches: false, mean: 37, stage: { stage: 1 as const, ceiling: 64, conditions: [{ id: "instructions_or_tool" as const, met: false, unknown: false, current: null, need: null }] } };
    expect(nextGradeText(next, nameOf, "ko")).toBe("C등급까지 13점입니다. 셋팅 1단계가 필요합니다(천장 64점): 지침 파일을 만들거나, 직접 맞춘 도구(훅·스킬·MCP 서버)를 이틀 이상 쓰기. 그다음 고칠 차례: 전역 지침(→ 45). 이것으로 평균이 45점이 됩니다.");
  });
  it("숫자 조건은 지금 값과 필요한 값을 넣고, 근거가 없으면 모름 문장을 쓴다", () => {
    expect(stageConditionText({ id: "cli_days", met: false, unknown: false, current: 9, need: 12 }, "ko")).toBe("30일 가운데 CLI를 쓴 날 12일 이상(지금 9일)");
    expect(stageConditionText({ id: "efficiency", met: false, unknown: true, current: null, need: 70 }, "ko")).toBe("관문 효율을 낼 기록 쌓기(셸 밖 도구 결과 50개 이상)");
  });
});

describe("차례가 없을 때(짝 5차)", () => {
  it("고칠 차례가 남지 않았는데 평균이 모자라면 이미 닿았다고 하지 않고 평균을 적는다", () => {
    const next = { grade: "C" as const, need: 20, steps: [], reaches: false, mean: 30, stage: { stage: 1 as const, ceiling: 64, conditions: [{ id: "instructions_or_tool" as const, met: false, unknown: false, current: null, need: null }] } };
    expect(nextGradeText(next, nameOf, "ko")).toBe("C등급까지 20점입니다. 셋팅 1단계가 필요합니다(천장 64점): 지침 파일을 만들거나, 직접 맞춘 도구(훅·스킬·MCP 서버)를 이틀 이상 쓰기. 네 기준 평균이 30점이라 단계만 채워서는 닿지 않습니다.");
    expect(nextGradeText(next, nameOf, "en")).toContain("Your average is 30, so the stage alone does not reach it.");
  });
});

describe("4단계는 천장이 없다", () => {
  it("4단계가 필요하면 천장 숫자 대신 천장 없음이라고 적는다", () => {
    const next = { grade: "S" as const, need: 5, steps: [], reaches: true, mean: 95, stage: { stage: 4 as const, ceiling: 100, conditions: [{ id: "safeguards" as const, met: false, unknown: false, current: null, need: null }] } };
    expect(nextGradeText(next, nameOf, "ko")).toContain("셋팅 4단계가 필요합니다(천장 없음)");
    expect(nextGradeText(next, nameOf, "en")).toContain("setup stage 4 (no ceiling)");
  });
});
