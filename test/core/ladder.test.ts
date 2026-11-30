// 등급표(2026-11-30 사용자 결정 「셋팅한 만큼 오르게」)를 기준 사용자로 시험한다. 셋팅 단계가 천장을 정하고, 그 안에서 네 기준 평균이 점수를 정한다(규칙 2.0.0, 짝 1~4차 반례)
import { describe, expect, it } from "vitest";
import { evaluate } from "../../src/core/evaluate.ts";
import { cliTool, ladderInput, rootsOf, type LadderUser } from "../helpers/ladder.ts";

const run = (user: LadderUser) => evaluate(ladderInput(user));
/** 많이 쓰는 사람의 쓰는 양(24일, 하루 40번, 요청당 도구 8번, 프로젝트 넷) */
const HEAVY = { days: 24, requestsPerDay: 40, callsPerRequest: 8, projects: 4 } as const;
const LIGHT = { days: 5, requestsPerDay: 6, callsPerRequest: 4, projects: 1 } as const;
const GUIDED = { global: true, project: true } as const;

describe("기본 상태(아무 셋팅 없음)는 아무리 많이 써도 D다", () => {
  it.each([
    ["가볍게", { ...LIGHT }],
    ["많이", { ...HEAVY }],
    ["세션을 길게 묶어 많이(짝 1차의 91 S)", { ...HEAVY, projects: 2 }],
    ["설정에 없는 MCP(호스트가 붙인 것)만 매일(짝 3차의 63 C)", { ...HEAVY, hostMcpDays: 24 }],
    ["이 도구 자신의 스킬과 세션 시작 훅만 매일", { ...HEAVY, selfSkillDays: 24, hookDays: 24, hook: "self" as const }],
    ["공백뿐인 전역 지침 파일", { ...HEAVY, blankGlobal: true }],
  ])("%s", (_, user) => {
    const result = run(user);
    expect(result.score).toMatchObject({ stage: 0, ceiling: 49, grade: "D" });
    expect(result.score.aq).toBeLessThanOrEqual(49);
  });
  it("웹 채팅 기록을 더해도 D다(짝 1차의 42 D → 58 C)", () => {
    const result = run({ ...LIGHT, web: { days: 24, requestsPerDay: 40 } });
    expect(result.score).toMatchObject({ stage: 0, grade: "D" });
  });
  it("셋팅·상황 적합 기준은 0이다. 문제가 없다는 것만으로 점수가 나지 않는다", () => {
    expect(run({ ...HEAVY }).axes.map((axis) => axis.score)).toEqual([0, expect.any(Number), 0, 100]);
  });
});

describe("지침 파일만 넣으면 C까지다", () => {
  it.each([
    ["두 지침, 많이", { ...HEAVY, ...GUIDED }],
    ["두 지침에 스킬을 깔기만 함", { ...HEAVY, ...GUIDED, skillInstalled: true }],
    ["두 지침에 MCP를 하루만 부름", { ...HEAVY, ...GUIDED, mcpDays: 1 }],
    ["두 지침에 superpowers와 글자가 같은 옛 공통 훅만 매일(주인이 모호)", { ...HEAVY, ...GUIDED, hookDays: 24, hook: "legacy" as const }],
    ["두 지침에 관리 정책 훅만 매일", { ...HEAVY, ...GUIDED, hookDays: 24, hook: "managed" as const }],
    ["두 지침에 지금 셋팅 어디에도 없는 훅만 매일", { ...HEAVY, ...GUIDED, hookDays: 24, hook: "unregistered" as const }],
  ])("%s", (_, user) => {
    expect(run(user).score).toMatchObject({ stage: 1, ceiling: 64, aq: 64, grade: "C" });
  });
  it("지침 없이 맞춘 도구를 꾸준히 쓰기만 해도 1단계다", () => {
    expect(run({ ...HEAVY, mcpDays: 24 }).score).toMatchObject({ stage: 1, ceiling: 64 });
  });
  it("천장은 상한이지 보장이 아니다. 지침만 있고 적게 쓰면 D일 수 있다", () => {
    const result = run({ ...LIGHT, global: true });
    expect(result.score.stage).toBe(1);
    expect(result.score.aq).toBeLessThan(50);
  });
});

describe("지침과 실제로 쓰는 도구가 있으면 B까지다", () => {
  it.each([
    ["두 지침에 MCP 이틀, 보통으로 씀(10일, 하루 20번)", { days: 10, requestsPerDay: 20, projects: 2, ...GUIDED, mcpDays: 2, setupFrom: 3 }],
    ["두 지침에 MCP 매일, CLI는 사흘 몰아서(짝 2차의 92 S)", { ...HEAVY, ...GUIDED, days: 3, mcpDays: 3 }],
    ["두 지침에 MCP 매일, 캐시 적중 50%(관문 효율 모자람)", { ...HEAVY, ...GUIDED, mcpDays: 24, cache: 0.5 }],
    ["두 지침에 MCP 매일, 셸 밖 도구 결과 48개(관문 효율 근거 부족)", { ...HEAVY, ...GUIDED, mcpDays: 24, resultsPerDay: 2 }],
  ])("%s", (_, user) => {
    // 평균은 80 이상이어도 천장 79에 걸려 실제 등급이 B다(짝 5차: 상한만 보던 것을 등급까지 본다)
    const result = run(user);
    expect(result.score).toMatchObject({ stage: 2, ceiling: 79, aq: 79, grade: "B" });
    expect(result.score.mean).toBeGreaterThanOrEqual(80);
  });
  it("근거가 모자란 것은 낭비가 많은 것과 다르다. 관문 효율이 없다고 적는다", () => {
    const result = run({ ...HEAVY, ...GUIDED, mcpDays: 24, resultsPerDay: 2 });
    expect(result.stage.facts.gateEfficiency).toBeNull();
    expect(result.stage.conditions[3].find((condition) => condition.id === "efficiency")).toMatchObject({ met: false, unknown: true, current: null, need: 70 });
  });
});

describe("거기에 낭비가 적고 꾸준히 쓰면 A까지다", () => {
  it.each([
    ["두 지침에 MCP 이틀, 많이·꾸준히(등급표의 A 줄 그대로)", { ...HEAVY, ...GUIDED, mcpDays: 2, setupFrom: 3 }],
    ["두 지침에 MCP 매일, 권한 우회 모드(안전장치 없음)", { ...HEAVY, ...GUIDED, mcpDays: 24, bypass: true }],
    ["두 지침에 훅과 MCP를 같은 이틀만(짝 3차의 96 S)", { ...HEAVY, ...GUIDED, mcpDays: 2, hookDays: 2, setupFrom: 5 }],
    ["두 지침에 MCP 11일", { ...HEAVY, ...GUIDED, mcpDays: 11 }],
  ])("%s", (_, user) => {
    // 실제 등급까지 본다. 평균이 90을 넘어도 천장 89에 걸려 A다(짝 5차)
    const result = run(user);
    expect(result.score).toMatchObject({ stage: 3, ceiling: 89, aq: 89, grade: "A" });
  });
  it("천장은 상한이지 보장이 아니다. 전역 지침만 두면 3단계여도 프로젝트 지침이 없어 상황 적합이 0이라 B다", () => {
    const result = run({ ...HEAVY, global: true, mcpDays: 24 });
    expect(result.score).toMatchObject({ stage: 3, ceiling: 89, aq: 75, grade: "B" });
    expect(result.axes.find((axis) => axis.axis === "fit")!.score).toBe(0);
  });
});

describe("거의 다 갖추고 잘 굴리면 S다", () => {
  it.each([
    ["Claude Code, 두 지침에 훅·스킬·MCP 매일", { ...HEAVY, ...GUIDED, mcpDays: 24, skillDays: 24, hookDays: 24 }],
    ["Claude Code, 두 지침에 MCP 12일(한 종류를 거의 매일)", { ...HEAVY, ...GUIDED, mcpDays: 12 }],
    ["Codex, 두 지침에 MCP 매일", { ...HEAVY, ...GUIDED, tool: "codex" as const, mcpDays: 24 }],
    ["Codex, 두 지침에 스킬 파일을 연 날 매일", { ...HEAVY, ...GUIDED, tool: "codex" as const, skillDays: 24 }],
    ["Gemini CLI, 두 지침에 MCP 매일", { ...HEAVY, ...GUIDED, tool: "gemini" as const, mcpDays: 24 }],
  ])("%s", (_, user) => {
    const result = run(user);
    expect(result.score).toMatchObject({ stage: 4, ceiling: 100, grade: "S" });
  });
  it("Claude Code와 Codex를 하루씩 번갈아 써도 관문 효율의 표본을 합쳐 본다(짝 4차의 97 S와 79 B)", () => {
    const roots = rootsOf(4);
    const half = { ...HEAVY, ...GUIDED, days: 12, mcpDays: 12, resultsPerDay: 3 };
    const claude = cliTool({ ...half }, roots, 0, 2);
    const codex = cliTool({ ...half, tool: "codex" }, roots, 1, 2);
    const input = ladderInput({ ...half, days: 0 }, []);
    const result = evaluate({ ...input, tools: [claude, codex] });
    expect(result.stage.facts.cliDays).toBe(24);
    expect(result.stage.facts.gateEfficiency).not.toBeNull();
    expect(result.score).toMatchObject({ stage: 4 });
    // 한 도구만 쓴 같은 양과 같은 단계다
    expect(run({ ...HEAVY, ...GUIDED, mcpDays: 24, resultsPerDay: 3 }).score).toMatchObject({ stage: 4 });
  });
});

describe("다음 단계 조건", () => {
  it("단계 1~4의 조건이 모두 있고 채운 것과 못 채운 것을 가른다", () => {
    const result = run({ ...HEAVY, ...GUIDED, mcpDays: 24, bypass: true });
    expect(result.stage.conditions[4].map((condition) => [condition.id, condition.met])).toEqual([
      ["global_instructions", true],
      ["project_instructions", true],
      ["setup_days", true],
      ["safeguards", false],
      ["all_axes", true],
    ]);
  });
});
