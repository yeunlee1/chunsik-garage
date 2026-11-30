// 셋팅 단계의 재료를 하나씩 시험한다. 사용자가 맞춘 도구를 쓴 날의 주인 가리기, S6, 지침 사실, 안전장치, 관문 효율, CLI 사용일(규칙 2.0.0, 짝 3·4차)
import { describe, expect, it } from "vitest";
import { fnv1a64 } from "../../src/adapters/common/hash.ts";
import { hookFingerprint } from "../../src/adapters/common/hook-fingerprint.ts";
import { makeWindows } from "../../src/adapters/common/dates.ts";
import { CLAUDE_COVERAGE } from "../../src/adapters/claude/observation.ts";
import { CODEX_COVERAGE } from "../../src/adapters/codex/observation.ts";
import type { ToolSetup } from "../../src/core/metrics/setup.ts";
import { projectUsage, projectLookup } from "../../src/core/projects.ts";
import { cliDays, customUse, gateEfficiency, instructionFacts, LEGACY_SHARED_HOOK, s6, safeguardFacts, stageOf, type StageFacts } from "../../src/core/stage.ts";
import { toolTotals } from "../../src/core/totals.ts";
import type { ClaudeSetupFacts, CodexSetupFacts } from "../../src/scan/types.ts";
import { codexFacts, facts, instructionFile, instructions, mcpServer, project, skill } from "../helpers/facts.ts";
import { SELF } from "../helpers/ladder.ts";
import { summary, type SummaryInput } from "../helpers/summaries.ts";

const windows = makeWindows(Date.UTC(2026, 10, 13, 3, 0), "Asia/Seoul");
const claude = (setup: Partial<ClaudeSetupFacts>, sessions: SummaryInput[] = []): { setup: ToolSetup; summaries: ReturnType<typeof summary>[] } => {
  const summaries = sessions.map((s) => summary(s));
  return { setup: { tool: "claude-code", totals: toolTotals(summaries, windows, ["Bash"]), coverage: CLAUDE_COVERAGE, setup: facts(setup), highestVersion: "2.1.300" }, summaries };
};
const codex = (setup: Partial<CodexSetupFacts>, sessions: SummaryInput[] = []): { setup: ToolSetup; summaries: ReturnType<typeof summary>[] } => {
  const summaries = sessions.map((s) => summary({ tool: "codex", ...s }));
  return { setup: { tool: "codex", totals: toolTotals(summaries, windows, ["shell"]), coverage: CODEX_COVERAGE, setup: codexFacts(setup), highestVersion: "0.166.0" }, summaries };
};
const on = (date: string, cell: SummaryInput["days"] extends Record<string, infer D> | undefined ? D : never): SummaryInput => ({ days: { [date]: { responses: 1, ...cell } } });

describe("옛 공통 훅 명령", () => {
  it("상수는 그 명령의 지문과 같다", () => {
    expect(LEGACY_SHARED_HOOK).toBe(hookFingerprint('"${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.cmd" session-start'));
  });
});

describe("사용자가 맞춘 도구를 쓴 날", () => {
  it("claude.ai 연결은 기록에서 만들어진 것이라 셋팅 증거로 세지 않는다. 설정 파일의 서버만 센다(짝 4차)", () => {
    const servers = [mcpServer("claude.ai Gmail", { scope: "claude-ai", recordNames: ["claude.ai Gmail", "claude_ai_Gmail"] }), mcpServer("ctx")];
    const use = customUse([claude({ mcpServers: servers }, [on("2026-11-10", { mcpCalls: { claude_ai_Gmail: 1 } }), on("2026-11-11", { mcpCalls: { ctx: 1 } })])], windows, SELF);
    expect(use.days.mcp).toEqual(["2026-11-11"]);
  });
  it("이 도구의 이름(aq)을 가진 스킬은 누가 깔았든 자기 것으로 보고 세지 않는다(정비 후보의 자기 가리기와 같은 기준). 남의 스킬은 센다", () => {
    const skills = [skill("aq", { scope: "plugin", pluginId: "chunsik-garage@chunsik-garage" }), skill("aq", { path: "/home/u/.claude/skills/aq-copy", realPath: "/home/u/.claude/skills/aq-copy" }), skill("helper")];
    const use = customUse([claude({ skills }, [on("2026-11-10", { skillSignals: { aq: { tool: 1 } } }), on("2026-11-11", { skillSignals: { helper: { tool: 1 } } })])], windows, SELF);
    expect(use.days.skills).toEqual(["2026-11-11"]);
  });
  it("Codex는 연 SKILL.md의 폴더 이름을 깐 스킬의 폴더 이름과 맞춘다. 깔지 않은 이름은 세지 않는다", () => {
    const skills = [skill("helper", { path: "/home/u/.codex/skills/helper", recordNames: ["helper-skill"] })];
    const use = customUse([codex({ skills }, [on("2026-11-10", { skillReads: { [fnv1a64("helper")]: 1 } }), on("2026-11-11", { skillReads: { [fnv1a64("stranger")]: 3 } })])], windows, SELF);
    expect(use.days.skills).toEqual(["2026-11-10"]);
  });
  it("점수 구간 밖의 날은 세지 않는다", () => {
    const use = customUse([claude({ mcpServers: [mcpServer("ctx")] }, [on("2026-10-01", { mcpCalls: { ctx: 1 } })])], windows, SELF);
    expect(use.days.mcp).toEqual([]);
  });
});

describe("S6", () => {
  const use = (days: { hooks?: number; skills?: number; mcp?: number }) => {
    const dates = (n = 0) => Array.from({ length: n }, (_, i) => new Date(Date.UTC(2026, 10, 12 - i)).toISOString().slice(0, 10));
    return { days: { hooks: dates(days.hooks), skills: dates(days.skills), mcp: dates(days.mcp) }, observable: { hooks: true, skills: true, mcp: true }, ambiguousHookRuns: 0, unknownHookRuns: 0, ambiguousSkillDays: 0 };
  };
  it("이틀 이상 쓴 종류 수에 셋팅을 쓴 날 12일 이상이면 1을 더하고 2에서 자른다", () => {
    expect([use({}), use({ mcp: 1 }), use({ mcp: 2 }), use({ mcp: 2, skills: 2 }), use({ mcp: 12 }), use({ mcp: 12, skills: 12, hooks: 12 })].map((u) => (s6(1, u) as { value: number }).value)).toEqual([0, 0, 1, 2, 2, 2]);
  });
  it("셋팅 도구가 없으면 no_data, 기록을 다 읽지 못했으면 만점 아래는 incomplete다", () => {
    expect(s6(0, use({}))).toMatchObject({ status: "unmeasured", reason: "no_data" });
    expect(s6(1, use({ mcp: 2 }), false)).toMatchObject({ status: "unmeasured", reason: "incomplete" });
    expect(s6(1, use({ mcp: 12 }), false)).toMatchObject({ status: "scored", value: 2 });
  });
});

describe("지침 사실", () => {
  const usageOf = (tools: ToolSetup[], roots: string[]) => projectUsage(tools, projectLookup(roots.map((root) => project(root)), Object.fromEntries(roots.map((root) => [root, root]))));
  it("전역 지침과 같은 실제 파일인 프로젝트 지침은 프로젝트 지침이 아니다(짝 3차의 Codex 사례)", () => {
    const global = instructions({ files: [instructionFile("/home/u/.claude/CLAUDE.md", { bytes: 300, contentBytes: 300, realPath: "/store/guide.md" })] });
    const same = instructions({ files: [instructionFile("/work/a/CLAUDE.md", { bytes: 300, contentBytes: 300, realPath: "/store/guide.md", sameAsGlobal: false })] });
    const tool = claude({ globalInstructions: global, projects: [project("/work/a", { instructions: same })] }, [{ cwd: "/work/a", days: { "2026-11-10": { responses: 1 } } }]).setup;
    expect(instructionFacts([tool], usageOf([tool], ["/work/a"]))).toEqual({ global: "present", project: "absent" });
  });
  it("프로젝트 지침도 공백을 뺀 글이 200바이트 이상이어야 하고, 읽지 못한 것만 있으면 모름이다", () => {
    const small = instructions({ files: [instructionFile("/work/a/CLAUDE.md", { bytes: 150, contentBytes: 150 })] });
    const unread = instructions({ unreadable: ["/work/b/CLAUDE.md"] });
    const tool = claude({ projects: [project("/work/a", { instructions: small }), project("/work/b", { instructions: unread })] }, [{ cwd: "/work/a", days: { "2026-11-10": { responses: 1 } } }, { cwd: "/work/b", days: { "2026-11-11": { responses: 1 } } }]).setup;
    expect(instructionFacts([tool], usageOf([tool], ["/work/a", "/work/b"]))).toEqual({ global: "absent", project: "unknown" });
  });
});

describe("안전장치, 관문 효율, CLI 사용일", () => {
  it("안전장치는 도구마다 확인돼야 한다. 정하지 못한 도구가 있으면 모름이다", () => {
    expect(safeguardFacts([{ tool: "claude-code", guardHook: false, permissionChecks: true }])).toEqual({ confirmed: true, unknown: false });
    expect(safeguardFacts([{ tool: "claude-code", guardHook: false, permissionChecks: true }, { tool: "codex", guardHook: null, permissionChecks: null }])).toEqual({ confirmed: false, unknown: true });
    expect(safeguardFacts([])).toEqual({ confirmed: false, unknown: false });
  });
  it("관문 효율은 도구를 합친 표본으로 낸다. 셸 밖 결과가 합쳐 50개에 못 미치면 근거 부족이다", () => {
    const tool = (results: number, errors: number, cacheRead: number) => claude({}, [{ days: { "2026-11-10": { responses: 1, tokens: { input: 100 - cacheRead, cacheRead }, tools: { Read: { calls: results, results, errors } } } } }]).setup;
    expect(gateEfficiency([tool(36, 0, 95), tool(36, 0, 95)])).toMatchObject({ value: 100, results: 72 });
    expect(gateEfficiency([tool(24, 0, 95), tool(24, 0, 95)])).toMatchObject({ value: null, results: 48 });
  });
  it("CLI 사용일은 주 세션에 응답이 있었던 날이다. 하위 세션만 있던 날은 넣지 않는다", () => {
    const tool = claude({}, [{ kind: "main", days: { "2026-11-10": { responses: 1 } } }, { kind: "sub", sessionId: "child", parentSessionId: "s", days: { "2026-11-11": { responses: 5 } } }]).setup;
    expect(cliDays([tool])).toBe(1);
  });
});

describe("단계", () => {
  const FULL: StageFacts = { instructions: { global: "present", project: "present" }, steadyKinds: 2, setupDays: 20, cliDays: 20, gateEfficiency: 95, gateIntensity: 90, safeguardsConfirmed: true, safeguardsUnknown: false, allAxesMeasured: true };
  it("앞 단계의 조건을 모두 채워야 다음 단계다", () => {
    expect([
      stageOf({ ...FULL, instructions: { global: "absent", project: "absent" }, steadyKinds: 0 }).stage,
      stageOf({ ...FULL, steadyKinds: 0 }).stage,
      stageOf({ ...FULL, cliDays: 11 }).stage,
      stageOf({ ...FULL, setupDays: 11 }).stage,
      stageOf(FULL).stage,
      // 3단계 조건이 모자라면 4단계 조건을 다 채워도 2단계다
      stageOf({ ...FULL, gateEfficiency: null }).stage,
    ]).toEqual([0, 1, 2, 3, 4, 2]);
  });
  it("모르는 것은 채운 것이 아니라 모름으로 적는다", () => {
    const result = stageOf({ ...FULL, instructions: { global: "unknown", project: "absent" }, steadyKinds: 0 });
    expect(result.stage).toBe(0);
    expect(result.conditions[1]).toEqual([{ id: "instructions_or_tool", met: false, unknown: true, current: null, need: null }]);
  });
});
