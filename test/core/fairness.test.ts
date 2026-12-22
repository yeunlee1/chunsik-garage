// 실제 기록 해석부터 등급 경계까지 점수 재검토에서 드러난 반례를 확인한다.
import { describe, expect, it } from "vitest";
import { evaluate } from "../../src/core/evaluate.ts";
import { ladderInput, type LadderUser } from "../helpers/ladder.ts";
import { assistant, parseLines, toolResult, toolUse, user } from "../helpers/claude-lines.ts";
import { codexTool } from "../helpers/evaluation.ts";

const base: LadderUser = { days: 24, requestsPerDay: 40, callsPerRequest: 8, projects: 4, global: true, project: true, mcpDays: 24 };
const run = (changes: Partial<LadderUser> = {}) => evaluate(ladderInput({ ...base, ...changes }));

describe("측정 근거와 점수의 연속성", () => {
  it("전역 지침 사본과 한 글자는 지침이 없는 경우와 같다", () => {
    const input = ladderInput(base);
    const setup = input.tools[0]!.setup!;
    for (const project of setup.projects.slice(1)) project.instructions.files[0]!.contentBytes = 1;
    const short = evaluate(input);
    expect(short.missingInstructions).toHaveLength(3);
    for (const project of setup.projects.slice(1)) project.instructions.files[0] = { ...setup.globalInstructions.files[0]! };
    expect(evaluate(input).score).toEqual(short.score);
    for (const project of setup.projects.slice(1)) project.instructions.files = [];
    expect(evaluate(input).score).toEqual(short.score);
  });

  it("설정한 서버 호출이 전부 실패해도 정비용 호출 이력만 남긴다", () => {
    const input = ladderInput(base);
    const tool = input.tools[0]!;
    const calls = (failed: boolean) => Array.from({ length: 12 }, (_, i) => {
      const at = new Date(Date.UTC(2026, 10, 13 - i)).toISOString();
      return parseLines([assistant({ at, id: "a" + i, usage: { input: 100 }, content: [toolUse("t", "mcp__ctx__read")] }), user({ at, content: [toolResult("t", failed)] })]);
    });
    const withCalls = (failed: boolean) => evaluate({ ...input, tools: [{ ...tool, summaries: calls(failed) }] });
    expect(calls(true)[0]!.days["2026-11-13"]!.mcpCalls.ctx).toBe(1);
    expect(withCalls(true).stage.facts.setupDays).toBe(0);
    expect(withCalls(false).stage.facts.setupDays).toBe(12);
    const attributed = calls(true);
    for (const s of attributed) Object.values(s.days)[0]!.mcpAttributions.ctx = 1;
    expect(evaluate({ ...input, tools: [{ ...tool, summaries: attributed }] }).stage.facts.setupDays).toBe(0);
  });

  it("두 번째 도구에서 응답 한 번으로 주 도구의 지침 점수가 반 토막 나지 않는다", () => {
    const extra = codexTool({ sessions: [{ tool: "codex", sessionId: "one", days: { "2026-11-13": { responses: 1, humanRequests: 1 } } }] });
    const result = evaluate(ladderInput(base, [extra]));
    expect(result.findings.find((x) => x.ruleId === "S1")!.value).toBeCloseTo(960 / 961, 8);
    expect(result.score.aq).toBe(run().score.aq);
  });

  it("오류율과 캐시 적중은 응답량에 무관하게 실제 분모로 합치며 48건 실패도 빠지지 않는다", () => {
    for (const responses of [1, 960, 5000]) {
      const extra = codexTool({ sessions: [{ tool: "codex", sessionId: "bad", days: { "2026-11-13": {
        responses, humanRequests: 1, tokens: { input: 24000, cacheRead: 0 }, tools: { apply_patch: { calls: 48, results: 48, errors: 48 } },
      } } }] });
      const result = evaluate(ladderInput(base, [extra]));
      const value = (id: string) => result.findings.find((f) => f.ruleId === id)!.value;
      expect(value("E2")).toBeCloseTo(48 / (240 + 48), 10);
      expect(value("E1")).toBeCloseTo(0.95 / 2, 10);
    }
  });

  it("셸 밖 결과 한 건, 캐시 0.1% 차이로 두 등급을 뛰지 않는다", () => {
    const score = (count: number) => {
      const input = ladderInput({ ...base, resultsPerDay: 2 });
      for (const session of input.tools[0]!.summaries.slice(0, count - 48)) {
        const tools = Object.values(session.days)[0]!.tools;
        tools.Read!.calls++;
        tools.Read!.results++;
        tools.Bash!.calls--;
      }
      return evaluate(input).score.aq!;
    };
    expect(score(50)).toBe(100);
    expect(score(50) - score(49)).toBeLessThanOrEqual(2);
    expect(run({ cache: 0.656 }).score.aq! - run({ cache: 0.655 }).score.aq!).toBeLessThanOrEqual(3);
  });

  it("사용일이 늘면 천장이 조금씩 오르고 같은 양의 요청에 호출을 반복해도 점수가 오르지 않는다", () => {
    const scores = Array.from({ length: 13 }, (_, mcpDays) => run({ mcpDays }).score.aq!);
    for (let d = 1; d < scores.length; d++) expect(scores[d]! - scores[d - 1]!).toBeGreaterThanOrEqual(0);
    expect(Math.max(...scores.slice(1).map((n, i) => n - scores[i]!))).toBeLessThanOrEqual(4);
    const active = { days: 18, requestsPerDay: 20 };
    expect(run({ ...active, callsPerRequest: 8 }).score.aq).toBe(run({ ...active, callsPerRequest: 1 }).score.aq);
    expect(run({ days: 20, requestsPerDay: 1, resultsPerDay: 4 }).score.aq).toBeLessThan(90);
  });

  it("지침 없는 두 프로젝트를 이틀씩 쓰고 하나를 하루 더 써도 급락하지 않는다", () => {
    const points = (days: number) => run({ projects: 2, days, project: false }).score.aq!;
    expect(Math.abs(points(4) - points(5))).toBeLessThanOrEqual(4);
  });
});
