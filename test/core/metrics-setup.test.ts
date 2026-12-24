// 셋팅 규칙 넷(S1, S2, S3, S5)을 시험한다. 안전장치의 두 조건과 훅을 제한하는 설정, 버전으로 가르는 기본 모드, 읽지 못한 설정(설계 11.3 「셋팅」, 11.4 「규칙마다의 이유」, 21.1)
import { describe, expect, it } from "vitest";
import { CLAUDE_COVERAGE } from "../../src/adapters/claude/observation.ts";
import { CODEX_COVERAGE } from "../../src/adapters/codex/observation.ts";
import { GEMINI_COVERAGE } from "../../src/adapters/gemini/observation.ts";
import { makeWindows } from "../../src/adapters/common/dates.ts";
import type { ToolCoverage } from "../../src/adapters/types.ts";
import { failedConnections, highestMainVersion, mergedSetupRules, setupToolRules, type ToolSetup } from "../../src/core/metrics/setup.ts";
import type { ProjectUsage } from "../../src/core/projects.ts";
import { toolTotals } from "../../src/core/totals.ts";
import type { HookSource, ShellGuard } from "../../src/scan/hooks.ts";
import type { ClaudeSetupFacts, CodexSetupFacts, FileStatus, GeminiSetupFacts, McpBlocks, McpFact, SetupProblem } from "../../src/scan/types.ts";
import { codexFacts, codexProject, codexSafety, EVERYWHERE, facts, geminiFacts, geminiProject, instructionFile, instructions, instructionText, mcpBlocks, mcpServer, NEAR_GUIDE, plugin, project, SHORT_GUIDE } from "../helpers/facts.ts";
import { summary, type SummaryInput } from "../helpers/summaries.ts";

const windows = makeWindows(Date.UTC(2026, 10, 13, 3, 0), "Asia/Seoul");
const D = "2026-11-10";

interface ToolOptions {
  sessions?: SummaryInput[];
  coverage?: ToolCoverage;
  version?: string | null;
}
const tool = (setup: Partial<ClaudeSetupFacts> = {}, options: ToolOptions = {}): ToolSetup => ({
  tool: "claude-code",
  totals: toolTotals((options.sessions ?? []).map((s) => summary(s)), windows, ["Bash"]),
  coverage: options.coverage ?? CLAUDE_COVERAGE,
  setup: facts(setup),
  highestVersion: options.version === undefined ? "2.1.300" : options.version,
});
/** Codex 하나. 셸 명령 도구는 Codex의 것이다 */
const codexTool = (setup: Partial<CodexSetupFacts> = {}, options: Omit<ToolOptions, "version"> = {}): ToolSetup => ({
  tool: "codex",
  totals: toolTotals((options.sessions ?? []).map((s) => summary(s)), windows, ["shell"]),
  coverage: options.coverage ?? CODEX_COVERAGE,
  setup: codexFacts(setup),
  highestVersion: "0.166.0",
});
const geminiTool = (setup: Partial<GeminiSetupFacts> = {}, sessions: SummaryInput[] = []): ToolSetup => ({
  tool: "gemini",
  totals: toolTotals(sessions.map((s) => summary({ tool: "gemini", ...s })), windows, ["run_shell_command"]),
  coverage: GEMINI_COVERAGE,
  setup: geminiFacts(setup),
  highestVersion: null,
});
/** 이 프로젝트들에서 한 도구로 하루씩 일했다 */
const workedWith = (tool: "claude-code" | "gemini", roots: readonly string[]): ProjectUsage => ({ projects: roots.map((root) => ({ project: project(root), sessions: { [tool]: 1 }, total: 1, days: { [tool]: [D] }, dayCount: 1 })), unlinkedSessions: 0 });
const workedIn = (...roots: string[]): ProjectUsage => workedWith("gemini", roots);
const hooks = (input: Partial<ClaudeSetupFacts["hooks"]> = {}): ClaudeSetupFacts["hooks"] => ({ ...facts().hooks, ...input });
const guard = (source: HookSource = "user", input: Partial<ShellGuard> = {}): ShellGuard => ({ source, pluginId: null, coversShell: true, canBlock: true, ...input });
const mode = (user: "bypass" | "other" | null, managed: "bypass" | "other" | null = null, status: FileStatus = "ok"): ClaudeSetupFacts["settings"] => ({
  user: status,
  managedParts: [],
  defaultMode: { user, managed },
  bypassDisabled: false,
});
const BYPASS = mode("bypass");

describe("S1 전역 지침이 있다", () => {
  const withBytes = (bytes: number): Partial<ClaudeSetupFacts> => ({ globalInstructions: instructions({ files: [instructionFile("/home/u/.claude/CLAUDE.md", { bytes })] }) });
  it("전역 지침 파일들의 크기를 합쳐 200바이트 이상인 도구의 몫이다", () => {
    expect(mergedSetupRules([tool(withBytes(200))]).S1).toEqual({ status: "scored", value: 1, evidence: { tools: 1, withInstructions: 1, unreadTools: 0 } });
    expect(mergedSetupRules([tool(withBytes(199))]).S1).toEqual({ status: "scored", value: 0, evidence: { tools: 1, withInstructions: 0, unreadTools: 0 } });
    expect(mergedSetupRules([tool(withBytes(5000)), codexTool()]).S1).toMatchObject({ status: "scored", value: 0.5 });
    // Codex의 전역 지침도 같은 꼴로 잰다(설계 「5단계 3부 계획 전 결정」 4번)
    const codexGuide = instructions({ files: [instructionFile("/home/u/.codex/AGENTS.md", { bytes: 300 })] });
    expect(mergedSetupRules([tool(withBytes(5000)), codexTool({ globalInstructions: codexGuide })]).S1).toEqual({ status: "scored", value: 1, evidence: { tools: 2, withInstructions: 2, unreadTools: 0 } });
  });
  it("크기는 파일을 합쳐서 본다. 규칙 파일로만 나눠 둔 지침도 지침이다", () => {
    const split = instructions({ files: [instructionFile("/home/u/.claude/rules/a.md", { bytes: 120 }), instructionFile("/home/u/.claude/rules/b.md", { bytes: 80 })] });
    expect(mergedSetupRules([tool({ globalInstructions: split })]).S1).toMatchObject({ status: "scored", value: 1 });
  });
  it("쓰는 도구가 없으면 no_data다", () => {
    expect(mergedSetupRules([]).S1).toEqual({ status: "unmeasured", reason: "no_data", evidence: { tools: 0, withInstructions: 0, unreadTools: 0 } });
  });
  it("한 파일 안의 공백도 빼고 잰다. 공백 199개와 글자 하나인 파일은 지침이 아니다(규칙 2.0.0, 짝 3차)", () => {
    const one = instructions({ files: [instructionFile("/home/u/.claude/CLAUDE.md", { bytes: 200, contentBytes: 1 })] });
    expect(mergedSetupRules([tool({ globalInstructions: one })]).S1).toMatchObject({ status: "scored", value: 0 });
    const real = instructions({ files: [instructionFile("/home/u/.claude/CLAUDE.md", { bytes: 260, contentBytes: 200 })] });
    expect(mergedSetupRules([tool({ globalInstructions: real })]).S1).toMatchObject({ status: "scored", value: 1 });
  });
  it("내용이 있는 파일의 크기만 더한다. 공백만 있는 파일은 크기가 커도 지침이 아니다(규칙 2.0.0, 짝 1·2차)", () => {
    const blank = instructions({ files: [instructionFile("/home/u/.claude/CLAUDE.md", { bytes: 300, contentBytes: 0, hasContent: false })] });
    expect(mergedSetupRules([tool({ globalInstructions: blank })]).S1).toMatchObject({ status: "scored", value: 0 });
    // 공백 199바이트에 글자 하나짜리 파일을 더해도 내용은 1바이트다
    const padded = instructions({ files: [instructionFile("/home/u/.claude/CLAUDE.md", { bytes: 199, contentBytes: 0, hasContent: false }), instructionFile("/home/u/.claude/rules/x.md", { bytes: 1, contentBytes: 1 })] });
    expect(mergedSetupRules([tool({ globalInstructions: padded })]).S1).toMatchObject({ status: "scored", value: 0 });
  });
  it("확인된 지침이 모자라고 읽지 못한 지침이 있으면 그 도구는 모름이라 분모에서 뺀다. 남는 도구가 없으면 unreadable이다", () => {
    const unread = instructions({ unreadable: ["/home/u/.claude/CLAUDE.md"] });
    expect(mergedSetupRules([tool({ globalInstructions: unread })]).S1).toEqual({ status: "unmeasured", reason: "unreadable", evidence: { tools: 0, withInstructions: 0, unreadTools: 1 } });
    const dir = instructions({ unreadableDirs: ["/home/u/.claude/rules"] });
    const codexGuide = instructions({ files: [instructionFile("/home/u/.codex/AGENTS.md", { bytes: 300 })] });
    expect(mergedSetupRules([tool({ globalInstructions: dir }), codexTool({ globalInstructions: codexGuide })]).S1).toEqual({ status: "scored", value: 1, evidence: { tools: 1, withInstructions: 1, unreadTools: 1 } });
    // 처방은 지침이 없다고 확인된 도구만 가리킨다
    expect(mergedSetupRules([tool({ globalInstructions: dir }), codexTool({ globalInstructions: instructions() })]).missingGlobal).toEqual(["codex"]);
    // 읽은 내용만으로 200바이트를 넘으면 읽지 못한 파일이 있어도 있다
    const enough = instructions({ files: [instructionFile("/home/u/.claude/CLAUDE.md", { bytes: 400 })], unreadable: ["/home/u/.claude/rules/x.md"] });
    expect(mergedSetupRules([tool({ globalInstructions: enough })]).S1).toEqual({ status: "scored", value: 1, evidence: { tools: 1, withInstructions: 1, unreadTools: 0 } });
    // 다만 읽은 파일이 실리는지 모르면(Codex의 override를 읽지 못함) 크기가 넉넉해도 모른다. 더 있을 수만 있는 것(제미나이의 다른 이름)은 읽은 것만으로 있다(짝 15차 뒤)
    const loaded = (loading: "more" | "unknown") => mergedSetupRules([codexTool({ globalInstructions: instructions({ files: [instructionFile("/home/u/.codex/AGENTS.md", { bytes: 400 })], loading }) })]).S1;
    expect(loaded("unknown")).toEqual({ status: "unmeasured", reason: "unreadable", evidence: { tools: 0, withInstructions: 0, unreadTools: 1 } });
    expect(loaded("more")).toMatchObject({ status: "scored", value: 1 });
  });

  it("읽지 못한 지침이 있으면 한 파일 안에 되풀이한 글도 한 번만 센다. 읽지 못한 지침을 되풀이해 옮겨 적은 것일 수 있다(짝 16차)", () => {
    const s1 = (input: Parameters<typeof instructions>[0]) => mergedSetupRules([tool({ globalInstructions: instructions(input) })]).S1;
    const main = instructionText("/home/u/.claude/CLAUDE.md", SHORT_GUIDE);
    const rule = instructionText("/home/u/.claude/rules/b.md", [SHORT_GUIDE, SHORT_GUIDE, SHORT_GUIDE].join("\n"));
    expect([main.contentBytes, rule.contentBytes]).toEqual([133, 399]);
    // 다 읽으면 규칙 파일의 글은 모두 CLAUDE.md를 옮겨 적은 것이다
    expect(s1({ files: [main, rule] })).toMatchObject({ status: "scored", value: 0 });
    expect(s1({ files: [rule], unreadable: [main.path] })).toMatchObject({ status: "unmeasured", reason: "unreadable" });
    expect(s1({ files: [rule], loading: "more" })).toMatchObject({ status: "unmeasured", reason: "unreadable" });
    // 다 읽었을 때의 셈은 그대로이고, 서로 다른 낱말만으로 기준을 넘으면 무엇을 옮겨 적었든 지침은 있다
    expect(s1({ files: [rule] })).toMatchObject({ status: "scored", value: 1 });
    const long = instructionText("/home/u/.claude/rules/c.md", Array.from({ length: 40 }, (_, index) => `word${index}`).join(" "));
    expect(s1({ files: [long], unreadable: [main.path] })).toMatchObject({ status: "scored", value: 1 });
  });

  it("읽지 못한 것보다 앞선 파일의 분량은 그대로 센다. 되풀이한 글은 앞 파일의 것으로 세어 뒤의 것이 무엇이든 달라지지 않는다(짝 17차)", () => {
    const s1 = (input: Parameters<typeof instructions>[0]) => mergedSetupRules([tool({ globalInstructions: instructions(input) })]).S1;
    const present = { status: "scored", value: 1 };
    const unknown = { status: "unmeasured", reason: "unreadable" };
    const main = instructionText("/home/u/.claude/CLAUDE.md", NEAR_GUIDE);
    const rule = "/home/u/.claude/rules/ui.md";
    expect(main.contentBytes).toBe(204);
    expect(s1({ files: [main], unreadable: [rule], settled: 1 })).toMatchObject(present);
    expect(s1({ files: [main], unreadableDirs: ["/home/u/.claude/rules"], settled: 1 })).toMatchObject(present);
    // 읽지 못한 것이 앞에 오면 이 글이 그것을 되풀이해 옮겨 적은 것일 수 있다. 설정이 더한 이름의 지침은 어디에 오는지 모른다
    expect(s1({ files: [main], unreadable: [rule], settled: 0 })).toMatchObject(unknown);
    expect(s1({ files: [main], loading: "more", settled: 1 })).toMatchObject(unknown);
    // 앞선 파일이 모자라면 뒤의 파일에서는 앞에 없는 낱말만 한 번씩 더한다. 앞의 것이 133바이트라 67바이트가 더 있어야 한다
    const short = instructionText("/home/u/.claude/CLAUDE.md", SHORT_GUIDE);
    const word = "가".repeat(22);
    const added = (text: string) => s1({ files: [short, instructionText("/home/u/.claude/rules/z.md", text)], unreadable: [rule], settled: 1 });
    for (const text of [word, `${word} ${word}`, `${word} 보고하세요.`]) expect(added(text), text).toMatchObject(unknown);
    expect(added(`${word} a`)).toMatchObject(present);
  });

  const set = (bytes: number, loading: "known" | "some" | "more" = "known") => instructions({ loading, files: bytes === 0 ? [] : [instructionFile("/home/u/.gemini/AGENTS.md", { bytes })] });
  type Inside = Record<string, ReturnType<typeof set> | null>;
  /** 프로젝트 밖과 프로젝트마다의 전역 지침, 일한 프로젝트로 본 S1과 지침이 없다고 확인된 도구 */
  const seen = (outside: number, inside: Inside, worked = Object.keys(inside), loading: "known" | "more" = "known", setup: Partial<GeminiSetupFacts> = {}, sessions: SummaryInput[] = []) => {
    const projects = Object.entries(inside).map(([root, globalInstructions]) => geminiProject(root, { globalInstructions }));
    const { S1, missingGlobal } = mergedSetupRules([geminiTool({ globalInstructions: set(outside, loading), projects, ...setup }, sessions)], workedIn(...worked));
    return [S1.status === "scored" ? S1.value : S1.reason, missingGlobal.length];
  };

  it("제미나이에서 프로젝트 설정이 더한 이름의 전역 지침은 그 프로젝트에서만 실린다. 프로젝트 밖에서 실리는 것이 없으면 일한 프로젝트마다 실릴 때만 있다(짝 16차)", () => {
    expect(seen(0, { "/work/a": set(300) })).toEqual([1, 0]);
    expect(seen(0, { "/work/a": set(300), "/work/b": set(250) })).toEqual([1, 0]);
    expect(seen(0, { "/work/a": set(300), "/work/b": null })).toEqual([0, 1]);
    expect(seen(0, { "/work/a": set(300), "/work/b": null }, ["/work/a"])).toEqual([1, 0]);
    expect(seen(0, { "/work/a": set(300) }, [])).toEqual([0, 1]);
    // 다 알 수 없으면, 실리지 않는 프로젝트가 하나라도 확실할 때만 없다고 한다
    expect(seen(0, { "/work/a": set(300), "/work/b": set(0, "more") })).toEqual(["unreadable", 0]);
    expect(seen(0, { "/work/a": set(0, "more"), "/work/b": null })).toEqual([0, 1]);
    expect(seen(0, { "/work/a": set(300), "/work/b": null }, undefined, "more")).toEqual(["unreadable", 0]);
    // 스캐너가 읽지 않은 폴더(지금 PC에 없는 것)는 보지 않는다
    const gone = geminiTool({ projects: [geminiProject("/work/a", { globalInstructions: set(300) }), geminiProject("/work/gone", { scanned: false, trusted: false })] });
    expect(mergedSetupRules([gone], workedIn("/work/a", "/work/gone")).S1).toMatchObject({ status: "scored", value: 1 });
  });

  it("제미나이로 일한 프로젝트가 모두 다른 이름을 정했으면 프로젝트 밖의 전역 지침은 어디서도 실리지 않는다. 한 곳이라도 그대로 실리면 있다(짝 17차)", () => {
    expect(seen(300, { "/work/a": set(0) })).toEqual([0, 1]);
    expect(seen(300, { "/work/a": set(0), "/work/b": set(250) })).toEqual([0, 1]);
    expect(seen(300, { "/work/a": set(300), "/work/b": set(250) })).toEqual([1, 0]);
    expect(seen(300, { "/work/a": set(0), "/work/b": null })).toEqual([1, 0]);
    expect(seen(300, { "/work/a": set(0), "/work/b": null }, ["/work/a"])).toEqual([0, 1]);
    expect(seen(300, { "/work/a": set(0) }, [])).toEqual([1, 0]);
    // 설정이나 신뢰를 읽지 못한 프로젝트에서는 확실히 실리는 것만 센다. 거기서 프로젝트 밖의 것이 그대로 실릴 수도 있어 없다고도 하지 않는다
    for (const loading of ["some", "more"] as const) {
      expect([loading, ...seen(300, { "/work/a": set(0, loading) })]).toEqual([loading, "unreadable", 0]);
      expect([loading, ...seen(300, { "/work/a": set(0), "/work/b": set(0, loading) })]).toEqual([loading, "unreadable", 0]);
      expect([loading, ...seen(300, { "/work/a": set(250, loading) })]).toEqual([loading, 1, 0]);
      expect([loading, ...seen(300, { "/work/a": set(0, loading), "/work/b": null })]).toEqual([loading, 1, 0]);
    }
    // 더 실린다 해도 프로젝트 밖의 것뿐인데 그것이 모자라면 없는 것이 확실하다
    expect(seen(150, { "/work/a": set(0, "some") })).toEqual([0, 1]);
    expect(seen(150, { "/work/a": set(300), "/work/b": set(0, "some") })).toEqual([0, 1]);
    expect(seen(150, { "/work/a": set(0, "more") })).toEqual(["unreadable", 0]);
    expect(seen(150, { "/work/a": set(0), "/work/b": set(0, "more") })).toEqual([0, 1]);
  });

  it("Claude Code에서 일한 프로젝트의 설정이 모두 전역 지침을 뺐으면(claudeMdExcludes) 어디서도 실리지 않는다. 한 곳이라도 그대로 실리면 있다(짝 17차)", () => {
    const seen = (outside: ReturnType<typeof instructions>, inside: Inside, worked = Object.keys(inside)) => {
      const projects = Object.entries(inside).map(([root, globalInstructions]) => project(root, { globalInstructions }));
      const { S1, missingGlobal } = mergedSetupRules([tool({ globalInstructions: outside, projects })], workedWith("claude-code", worked));
      return [S1.status === "scored" ? S1.value : S1.reason, missingGlobal.length];
    };
    expect(seen(set(300), { "/work/a": set(0) })).toEqual([0, 1]);
    expect(seen(set(300), { "/work/a": set(250) })).toEqual([1, 0]);
    expect(seen(set(300), { "/work/a": set(0), "/work/b": null })).toEqual([1, 0]);
    expect(seen(set(300), { "/work/a": set(0), "/work/b": null }, ["/work/a"])).toEqual([0, 1]);
    // 프로젝트의 설정을 읽지 못하면 거기서 실리는지 모른다
    expect(seen(set(300), { "/work/a": set(0, "some") })).toEqual(["unreadable", 0]);
    expect(seen(set(150), { "/work/a": set(0, "some") })).toEqual([0, 1]);
    // 스캐너가 읽지 않은 폴더(지금 PC에 없는 것, 프로젝트로 보지 않는 것)는 보지 않는다
    for (const unseen of [{ exists: false }, { excluded: true }]) {
      const projects = [project("/work/a", { globalInstructions: set(0) }), project("/work/gone", unseen)];
      expect(mergedSetupRules([tool({ globalInstructions: set(300), projects })], workedWith("claude-code", ["/work/a", "/work/gone"])).S1).toMatchObject({ status: "scored", value: 0 });
    }
  });

  it("지침을 빼는 설정을 읽지 못해 전역 지침이 실리는지 모르면 재지 않는다. 다 실려도 모자라면 없는 것이 확실하다(짝 17차)", () => {
    const seen = (bytes: number, more: Partial<ReturnType<typeof instructions>> = {}) => mergedSetupRules([tool({ globalInstructions: { ...set(bytes), ...more, loading: "unknown" } })]).S1;
    expect(seen(200)).toMatchObject({ status: "unmeasured", reason: "unreadable" });
    expect(seen(199)).toMatchObject({ status: "scored", value: 0 });
    // 읽지 못한 글이 더 있으면 얼마인지도 모른다
    expect(seen(199, { unreadable: ["/home/u/.claude/rules/a.md"] })).toMatchObject({ status: "unmeasured", reason: "unreadable" });
  });

  it("제미나이의 작업 폴더를 읽지 못한 세션에서는 어느 폴더에서든 실리는 전역 지침만 확실하다. 작업 폴더를 적지 않던 옛 기록은 보지 않는다(짝 17차)", () => {
    const at = (outside: number, globalsAnywhere: ReturnType<typeof set> | null, inside: Inside = {}, cwdUnread = true) =>
      seen(outside, inside, undefined, undefined, { globalsAnywhere }, [{ cwd: null, ...(cwdUnread ? { cwdUnread } : {}), days: { [D]: { responses: 1 } } }]);
    expect(at(300, null)).toEqual([1, 0]);
    expect(at(300, set(0, "some"))).toEqual(["unreadable", 0]);
    expect(at(300, set(250, "some"))).toEqual([1, 0]);
    expect(at(300, set(0, "some"), { "/work/a": null })).toEqual([1, 0]);
    expect(at(300, set(0, "some"), { "/work/a": set(0) })).toEqual(["unreadable", 0]);
    expect(at(0, null, { "/work/a": set(300) })).toEqual([0, 1]);
    expect(at(0, set(0, "more"), { "/work/a": set(300) })).toEqual(["unreadable", 0]);
    expect(at(300, set(0, "some"), { "/work/a": set(0) }, false)).toEqual([0, 1]);
    expect(at(300, set(0, "some"), {}, false)).toEqual([1, 0]);
  });
});

describe("S2 안전장치가 있다", () => {
  const s2 = (setup: Partial<ClaudeSetupFacts>, options: ToolOptions = {}) => mergedSetupRules([tool(setup, options)]);

  it("기본 모드가 권한 우회가 아니면 권한 규칙이나 훅이 없어도 안전장치가 있다(㉡)", () => {
    for (const settings of [mode(null), mode("other"), mode(null, "other")]) {
      const result = s2({ settings });
      expect(result.S2).toEqual({ status: "scored", value: 1, evidence: { guarded: 1, tools: 1, unreadTools: 0 } });
      expect(result.safeguards).toEqual([{ tool: "claude-code", guardHook: false, permissionChecks: true }]);
    }
  });
  it("㉡은 훅을 보지 않는다. 훅을 모두 꺼 두어도 채운다", () => {
    expect(s2({ settings: mode("other"), hooks: hooks({ userDisableAll: true, managedDisableAll: true }) }).S2).toMatchObject({ status: "scored", value: 1 });
  });
  it("기본 모드가 권한 우회이고 확인 훅이 없으면 안전장치가 없다", () => {
    const result = s2({ settings: BYPASS });
    expect(result.S2).toEqual({ status: "scored", value: 0, evidence: { guarded: 0, tools: 1, unreadTools: 0 } });
    expect(result.safeguards).toEqual([{ tool: "claude-code", guardHook: false, permissionChecks: false }]);
  });
  it("권한 우회 모드라도 셸 명령을 덮고 실행을 막을 수 있는 확인 훅이 있으면 안전장치가 있다(㉠)", () => {
    const result = s2({ settings: BYPASS, hooks: hooks({ guards: [guard("user")] }) });
    expect(result.S2).toMatchObject({ status: "scored", value: 1 });
    expect(result.safeguards).toEqual([{ tool: "claude-code", guardHook: true, permissionChecks: false }]);
  });
  it("셸 명령 도구에 걸려 있지 않거나 뒤에서 도는 훅은 확인 훅이 아니다", () => {
    expect(s2({ settings: BYPASS, hooks: hooks({ guards: [guard("user", { coversShell: false })] }) }).S2).toMatchObject({ value: 0 });
    expect(s2({ settings: BYPASS, hooks: hooks({ guards: [guard("user", { canBlock: false })] }) }).S2).toMatchObject({ value: 0 });
    expect(s2({ settings: BYPASS, hooks: hooks({ guards: [guard("user", { coversShell: false }), guard("user", { canBlock: false })] }) }).S2).toMatchObject({ value: 0 });
  });

  const SOURCES: HookSource[] = ["managed", "managed-plugin", "user", "user-plugin"];
  it.each([
    ["제한하는 설정이 없다", {}, [true, true, true, true]],
    ["사용자 설정의 disableAllHooks", { userDisableAll: true }, [true, true, false, false]],
    ["관리 정책의 allowManagedHooksOnly", { managedAllowManagedOnly: true }, [true, true, false, false]],
    ["관리 정책의 disableAllHooks", { managedDisableAll: true }, [false, false, false, false]],
    ["사용자 설정의 disableAllHooks와 관리 정책의 disableAllHooks", { userDisableAll: true, managedDisableAll: true }, [false, false, false, false]],
  ] as const)("훅을 제한하는 설정: %s", (_name, limits, runs) => {
    const guarded = SOURCES.map((source) => s2({ settings: BYPASS, hooks: hooks({ guards: [guard(source)], ...limits }) }).safeguards[0]!.guardHook);
    expect(guarded).toEqual(runs);
  });

  it("권한 우회를 못 쓰게 막아 두었으면(disableBypassPermissionsMode) 기본 모드에 적은 우회는 듣지 않는다. 프로젝트에 적은 것도 같다(짝 18차)", () => {
    const off = (settings: ClaudeSetupFacts["settings"]) => ({ settings: { ...settings, bypassDisabled: true } });
    expect(s2(off(BYPASS))).toMatchObject({ S2: { status: "scored", value: 1 }, safeguards: [{ tool: "claude-code", guardHook: false, permissionChecks: true }] });
    expect(s2(off(mode(null, "bypass"))).S2).toMatchObject({ status: "scored", value: 1 });
    expect(s2({ ...off(mode(null)), projects: [project("/work/b", { bypassInProject: true })] }, { version: "2.1.200" }).S2).toMatchObject({ status: "scored", value: 1 });
  });

  it("사용자 설정과 관리 정책이 기본 모드를 둘 다 정했으면 관리 정책의 값이다", () => {
    expect(s2({ settings: mode("other", "bypass") }).S2).toMatchObject({ status: "scored", value: 0 });
    expect(s2({ settings: mode("bypass", "other") }).S2).toMatchObject({ status: "scored", value: 1 });
  });

  describe("프로젝트 설정과 로컬 설정에 적은 권한 우회는 버전으로 갈라 본다", () => {
    const inProject = { settings: mode(null), projects: [project("/work/a"), project("/work/b", { hasSettings: true, settingsStatus: "ok" as const, bypassInProject: true })] };
    const inLocal = { settings: mode(null), projects: [project("/work/b", { hasLocalSettings: true, localSettingsStatus: "ok" as const, bypassInLocal: true })] };
    it("가장 높은 버전이 2.1.257 이상이면 사용자 설정과 관리 정책만 본다", () => {
      expect(s2(inProject, { version: "2.1.257" }).S2).toMatchObject({ status: "scored", value: 1 });
      expect(s2(inLocal, { version: "2.2.0" }).S2).toMatchObject({ status: "scored", value: 1 });
    });
    it("그보다 낮으면 한 곳에라도 있으면 기본 모드를 권한 우회로 본다. 숫자로 견준다", () => {
      expect(s2(inProject, { version: "2.1.256" }).S2).toMatchObject({ status: "scored", value: 0 });
      expect(s2(inLocal, { version: "2.1.99" }).S2).toMatchObject({ status: "scored", value: 0 });
    });
    it("버전을 아는 주 세션이 하나도 없으면 옛 버전처럼 본다", () => {
      expect(s2(inProject, { version: null }).S2).toMatchObject({ status: "scored", value: 0 });
    });
    it("그때에도 확인 훅이 있으면 안전장치가 있다(㉠만 남는다)", () => {
      const result = s2({ ...inProject, hooks: hooks({ guards: [guard("managed")] }) }, { version: "2.1.200" });
      expect(result.safeguards).toEqual([{ tool: "claude-code", guardHook: true, permissionChecks: false }]);
      expect(result.S2).toMatchObject({ status: "scored", value: 1 });
    });
  });

  describe("안전장치를 정하는 설정 파일 가운데 있는데 읽지 못한 것이 있으면 unreadable이다", () => {
    const unread = { status: "unmeasured", reason: "unreadable", evidence: { guarded: null, tools: 0, unreadTools: 1 } };
    it("사용자 설정이 풀리지 않거나 열리지 않는다", () => {
      for (const status of ["unparsable", "unreadable"] as const) {
        const result = s2({ settings: mode(null, null, status) });
        expect(result.S2).toEqual(unread);
        expect(result.safeguards).toEqual([{ tool: "claude-code", guardHook: null, permissionChecks: null }]);
      }
    });
    it("관리 정책을 이룬 파일 가운데 하나를 읽지 못했다", () => {
      const settings = { ...mode("other"), managedParts: [{ path: "/etc/claude-code/managed-settings.json", status: "ok" as const }, { path: "/etc/claude-code/managed-settings.d/10.json", status: "unreadable" as const }] };
      expect(s2({ settings }).S2).toEqual(unread);
    });
    it("프로젝트 설정이나 로컬 설정은 옛 버전에서만 안전장치를 정한다", () => {
      const projects = [project("/work/a", { hasLocalSettings: true, localSettingsStatus: "unparsable" })];
      expect(s2({ projects }, { version: "2.1.256" }).S2).toEqual(unread);
      expect(s2({ projects }, { version: null }).S2).toEqual(unread);
      expect(s2({ projects }, { version: "2.1.257" }).S2).toMatchObject({ status: "scored", value: 1 });
    });
    it("없는 설정 파일은 읽지 못한 것이 아니다", () => {
      const settings = { ...mode(null, null, "missing"), managedParts: [] };
      expect(s2({ settings, projects: [project("/work/a")] }, { version: null }).S2).toMatchObject({ status: "scored", value: 1 });
    });
    it("훅을 읽지 못한 플러그인과 설정 파일은 그 훅이 없는 것으로 볼 뿐이다", () => {
      const unreadableHooks = { hooks: hooks({ unreadableSettings: ["/home/u/.claude/settings.json"] }), plugins: [plugin("guard@market", { hooksUnreadable: true })] };
      expect(s2({ settings: BYPASS, ...unreadableHooks }).S2).toMatchObject({ status: "scored", value: 0 });
      expect(s2({ settings: mode("other"), ...unreadableHooks }).S2).toMatchObject({ status: "scored", value: 1 });
    });
  });

  it("안전장치가 있는 도구 수를 쓰는 도구 수로 나눈다. 쓰는 도구가 없으면 no_data다", () => {
    const result = mergedSetupRules([tool({ settings: BYPASS }), codexTool()]);
    expect(result.S2).toEqual({ status: "scored", value: 0.5, evidence: { guarded: 1, tools: 2, unreadTools: 0 } });
    expect(result.safeguards.map((s) => s.tool)).toEqual(["claude-code", "codex"]);
    expect(mergedSetupRules([]).S2).toEqual({ status: "unmeasured", reason: "no_data", evidence: { guarded: 0, tools: 0, unreadTools: 0 } });
    expect(mergedSetupRules([]).safeguards).toEqual([]);
  });

  describe("Codex는 승인 없음과 전면 해제를 함께 쓰는 맥락이 없을 때 안전장치가 있다(설계 「5단계 3부 계획 전 결정」 5번)", () => {
    const codexS2 = (setup: Partial<CodexSetupFacts>) => mergedSetupRules([codexTool(setup)]);
    const NEVER_FULL = codexSafety({ approval: "never", sandbox: "danger-full-access", fullAccess: true });
    it("전역 맥락이 둘을 함께 쓰면 안전장치가 없다. 하나만으로는 있다. 훅은 안전장치로 치지 않는다", () => {
      expect(codexS2({ safety: NEVER_FULL }).safeguards).toEqual([{ tool: "codex", guardHook: false, permissionChecks: false }]);
      expect(codexS2({ safety: NEVER_FULL }).S2).toEqual({ status: "scored", value: 0, evidence: { guarded: 0, tools: 1, unreadTools: 0 } });
      expect(codexS2({ safety: codexSafety({ approval: "never" }) }).S2).toMatchObject({ status: "scored", value: 1 });
      expect(codexS2({ safety: codexSafety({ sandbox: "danger-full-access", fullAccess: true }) }).S2).toMatchObject({ status: "scored", value: 1 });
      expect(codexS2({}).safeguards).toEqual([{ tool: "codex", guardHook: false, permissionChecks: true }]);
    });
    it("신뢰한 프로젝트 맥락 하나라도 둘을 함께 쓰면 안전장치가 없다. 전면 해제는 그 맥락의 판정(fullAccess)으로 본다", () => {
      expect(codexS2({ projects: [codexProject("/work/a"), codexProject("/work/b", { safety: NEVER_FULL })] }).S2).toMatchObject({ status: "scored", value: 0 });
      // 합친 값에 전면 해제가 남아 있어도 그 맥락이 정한 방식이 전면 해제가 아니면 안전장치가 있다
      const readOnly = codexSafety({ approval: "never", sandbox: "danger-full-access", permissions: "other", fullAccess: false });
      expect(codexS2({ projects: [codexProject("/work/a", { safety: readOnly })] }).S2).toMatchObject({ status: "scored", value: 1 });
    });
    it("신뢰하지 않은 프로젝트와 신뢰 기록이 없는 프로젝트의 맥락은 보지 않는다", () => {
      const untrusted = codexProject("/work/a", { trust: "untrusted", configStatus: null, safety: NEVER_FULL });
      const unknown = codexProject("/work/b", { trust: null, configStatus: null, safety: null });
      expect(codexS2({ projects: [untrusted, unknown] }).S2).toMatchObject({ status: "scored", value: 1 });
    });
    it("사용자 config.toml이나 신뢰한 프로젝트의 .codex/config.toml을 읽지 못했으면(풀리지 않는 것도) Codex만 빼고 남은 도구로 잰다", () => {
      for (const config of ["unreadable", "unparsable"] as const) {
        const result = mergedSetupRules([tool({ settings: mode("other") }), codexTool({ config })]);
        expect(result.S2).toEqual({ status: "scored", value: 1, evidence: { guarded: 1, tools: 1, unreadTools: 1 } });
        expect(result.safeguards).toEqual([
          { tool: "claude-code", guardHook: false, permissionChecks: true },
          { tool: "codex", guardHook: null, permissionChecks: null },
        ]);
      }
      const broken = codexProject("/work/a", { configStatus: "unparsable", safety: null });
      expect(mergedSetupRules([tool({ settings: BYPASS }), codexTool({ projects: [broken] })]).S2).toEqual({ status: "scored", value: 0, evidence: { guarded: 0, tools: 1, unreadTools: 1 } });
      // 신뢰하지 않은 프로젝트의 설정은 Codex가 쓰지 않는다. 없는 설정은 읽지 못한 것이 아니다
      expect(codexS2({ projects: [codexProject("/work/a", { trust: "untrusted", configStatus: null, safety: null })] }).S2).toMatchObject({ status: "scored", value: 1 });
      expect(codexS2({ config: "missing" }).S2).toMatchObject({ status: "scored", value: 1 });
    });
    it("한 도구만 읽지 못해 빠지면 근거에 그 수가 남고, 모든 도구를 읽지 못했으면 unreadable이다", () => {
      const claudeUnread = mergedSetupRules([tool({ settings: mode(null, null, "unparsable") }), codexTool()]);
      expect(claudeUnread.S2).toEqual({ status: "scored", value: 1, evidence: { guarded: 1, tools: 1, unreadTools: 1 } });
      const both = mergedSetupRules([tool({ settings: mode(null, null, "unparsable") }), codexTool({ config: "unreadable" })]);
      expect(both.S2).toEqual({ status: "unmeasured", reason: "unreadable", evidence: { guarded: null, tools: 0, unreadTools: 2 } });
    });
  });
});

describe("highestMainVersion", () => {
  const versions = (...list: (string | null)[]) => list.map((version) => summary({ version }));
  it("주 세션의 버전 가운데 숫자로 견주어 가장 높은 것이다. 읽는 차례와 상관없다", () => {
    expect(highestMainVersion(versions("2.1.250", "2.1.300"))).toBe("2.1.300");
    expect(highestMainVersion(versions("2.1.300", "2.1.250"))).toBe("2.1.300");
    expect(highestMainVersion(versions("2.1.99", "2.1.257"))).toBe("2.1.257");
  });
  it("버전을 읽지 못한 세션과 하위 세션은 뺀다. 남는 것이 없으면 null이다", () => {
    expect(highestMainVersion([...versions(null, "next", "2.1.300"), summary({ kind: "sub", version: "9.0.0" })])).toBe("2.1.300");
    expect(highestMainVersion([...versions(null, "2.1"), summary({ kind: "sub", version: "2.1.300" })])).toBeNull();
    expect(highestMainVersion([])).toBeNull();
  });
});

describe("S3 설정이 깨지지 않았다", () => {
  /** 사용자의 문제는 위치를 경로에서 만들고, 그 밖의 주인은 위치가 없다 */
  const problem = (kind: SetupProblem["kind"], path: string, input: { owner?: SetupProblem["owner"]; realPath?: string | null } = {}): SetupProblem => {
    const base = { kind, path, realPath: input.realPath === undefined ? path : input.realPath };
    return input.owner === undefined || input.owner === "user" ? { ...base, owner: "user", place: `~/${path.split("/").slice(-2).join("/")}` } : { ...base, owner: input.owner, place: null };
  };
  it("사용자가 직접 고치는 셋팅의 문제만 센다", () => {
    const problems = [
      problem("unparsable", "/home/u/.claude/settings.json"),
      problem("unparsable", "/work/a/.mcp.json"),
      problem("noFrontmatter", "/home/u/.claude/skills/x"),
      problem("danglingLink", "/home/u/.claude/skills/gone", { realPath: null }),
      problem("unparsable", "/etc/claude-code/managed-settings.json", { owner: "managed" }),
      problem("noFrontmatter", "/home/u/.claude/plugins/cache/p/skills/y", { owner: "plugin" }),
      problem("unparsable", "/home/u/.claude.json", { owner: "tool" }),
    ];
    expect(mergedSetupRules([tool({ problems })]).S3).toEqual({ status: "scored", value: 4, evidence: { danglingLinks: 1, noFrontmatter: 1, problems: 4, unparsable: 2 } });
  });
  it("센 문제의 목록은 도구의 차례, 그 안에서는 스캐너의 차례이고 같은 실제 파일은 처음 본 것 하나다. 위치는 문제의 위치 그대로다", () => {
    const claude = tool({ problems: [problem("unparsable", "/work/a/.mcp.json"), problem("noFrontmatter", "/home/u/.claude/skills/x", { realPath: "/shared/x" }), problem("noFrontmatter", "/home/u/.claude/plugins/p/skills/y", { owner: "plugin" })] });
    const codex = codexTool({ problems: [problem("noFrontmatter", "/home/u/.codex/skills/x", { realPath: "/shared/x" }), problem("unparsable", "/home/u/.codex/config.toml")] });
    expect(mergedSetupRules([claude, codex]).setupProblems).toEqual([
      { tool: "claude-code", kind: "unparsable", place: "~/a/.mcp.json" },
      { tool: "claude-code", kind: "noFrontmatter", place: "~/skills/x" },
      { tool: "codex", kind: "unparsable", place: "~/.codex/config.toml" },
    ]);
    expect(mergedSetupRules([claude, codex]).S3).toMatchObject({ value: 3, evidence: { problems: 3 } });
  });
  it("같은 실제 파일이나 폴더는 한 번만 센다", () => {
    const linked = [problem("noFrontmatter", "/home/u/.claude/skills/x", { realPath: "/shared/x" }), problem("noFrontmatter", "/work/a/.claude/skills/x", { realPath: "/shared/x" })];
    expect(mergedSetupRules([tool({ problems: linked })]).S3).toMatchObject({ status: "scored", value: 1 });
    const twoTools = [tool({ problems: [problem("unparsable", "/work/a/.mcp.json")] }), codexTool({ problems: [problem("unparsable", "/work/a/.mcp.json")] })];
    expect(mergedSetupRules(twoTools).S3).toMatchObject({ status: "scored", value: 1 });
  });
  it("문제가 없어도 잰다. 셋팅을 읽은 도구가 점수에 없으면 문제가 없다고 말할 수 없어 기록 없음이다(0.5.0, 웹 채팅만 있는 점검)", () => {
    expect(mergedSetupRules([tool()]).S3).toEqual({ status: "scored", value: 0, evidence: { danglingLinks: 0, noFrontmatter: 0, problems: 0, unparsable: 0 } });
    expect(mergedSetupRules([]).S3).toEqual({ status: "unmeasured", reason: "no_data", evidence: { danglingLinks: 0, noFrontmatter: 0, problems: 0, unparsable: 0 } });
  });
});

describe("S5 MCP 연결이 안정적이다", () => {
  const session = (mcpConnectionFailure: boolean, input: SummaryInput = {}): SummaryInput => ({ days: { [D]: { responses: 1, mcpConnectionFailure } }, ...input });
  const SESSIONS = [session(true), session(false), session(false), session(false), session(true, { kind: "sub" })];
  /** 세션의 작업 폴더를 그 셋팅의 프로젝트에 이어, 지금 켜 둔 서버의 실패를 센다 */
  const failures = (subject: ToolSetup) => failedConnections(subject, (cwd) => (subject.tool === "claude-code" ? (subject.setup.projects.find((item) => item.normRoot === cwd) ?? null) : null));
  const ruleOf = (subject: ToolSetup) => setupToolRules(subject, failures(subject)).S5;
  const s5 = (setup: Partial<ClaudeSetupFacts>, options: ToolOptions = {}) => ruleOf(tool(setup, { sessions: SESSIONS, ...options }));
  const SERVER = { mcpServers: [mcpServer("db")] };

  it("점수 구간에 응답이 있는 주 세션 가운데 연결 실패가 있었던 세션의 몫이다", () => {
    expect(s5(SERVER)).toEqual({ status: "scored", value: 0.25, evidence: { enabledServers: 1, failedSessions: 1, leftOutSessions: 0, mainSessions: 4 } });
  });
  it("켜져 있는 서버가 하나도 없으면 지난 연결 실패가 있어도 not_applicable이다", () => {
    expect(s5({})).toEqual({ status: "unmeasured", reason: "not_applicable", evidence: { enabledServers: 0, failedSessions: 1, leftOutSessions: 0, mainSessions: 4 } });
    expect(s5({ mcpServers: [mcpServer("db", { enabled: false })] })).toMatchObject({ status: "unmeasured", reason: "not_applicable" });
  });
  it("정체가 같은 서버 사실 둘은 켜진 서버 하나로 센다", () => {
    // 스캐너가 같은 플러그인을 두 길로 찾으면 그 서버의 사실이 둘 온다
    const twin = (enabled: boolean) => mcpServer("db", { scope: "plugin", pluginId: "r@skills-dir", enabled });
    expect(s5({ mcpServers: [twin(true), twin(true)] })).toMatchObject({ status: "scored", evidence: { enabledServers: 1 } });
    expect(s5({ mcpServers: [twin(true), twin(false), mcpServer("mail")] })).toMatchObject({ status: "scored", evidence: { enabledServers: 2 } });
    // 정체가 없는 서버는 견줄 수 없으므로 사실마다 센다
    const remote = () => mcpServer("claude.ai Mail", { scope: "claude-ai", definitionHash: null });
    expect(s5({ mcpServers: [remote(), remote()] })).toMatchObject({ status: "scored", evidence: { enabledServers: 2 } });
  });
  it("범위를 가리지 않고 켜져 있는 서버를 모두 본다. 정의가 PC에 없는 연결도 서버다", () => {
    expect(s5({ mcpServers: [mcpServer("claude.ai Mail", { scope: "claude-ai", definitionHash: null })] })).toMatchObject({ status: "scored", value: 0.25 });
    expect(s5({ mcpServers: [mcpServer("db", { enabled: false }), mcpServer("p", { scope: "plugin", pluginId: "p@m" })] })).toMatchObject({ status: "scored", evidence: { enabledServers: 1 } });
  });
  it.each([
    ["~/.claude.json이 풀리지 않는다", { claudeJson: "unparsable" }],
    ["~/.claude.json을 열지 못한다", { claudeJson: "unreadable" }],
    ["프로젝트의 .mcp.json을 읽지 못한다", { projects: [project("/work/a", { mcpJsonStatus: "unparsable" })] }],
    ["플러그인의 설치 기록 파일을 읽지 못한다", { pluginsFile: "unreadable" }],
    ["켜져 있는 플러그인의 구성을 모른다", { plugins: [plugin("p@m", { compositionKnown: false })] }],
    ["켜져 있는 플러그인의 MCP 정의를 읽지 못한다", { plugins: [plugin("p@m", { mcpUnreadable: true })] }],
    ["설정에 켜 둔 플러그인이 설치 기록에 없다", { pluginsWithoutInstall: ["p@m"] }],
    // 스킬 폴더에 둔 플러그인은 설정에 열쇠가 없어도 켜지고 MCP 서버를 넣을 수 있다. 그 폴더의 목록을 읽지 못하면 그런 플러그인을 찾지 못한 것이다
    ["사용자 스킬 폴더의 목록을 읽지 못한다", { unreadableSkillPlaces: { user: true, projects: [], plugins: [] } }],
    ["프로젝트 스킬 폴더의 목록을 읽지 못한다", { unreadableSkillPlaces: { user: false, projects: ["/work/a"], plugins: [] } }],
  ] as [string, Partial<ClaudeSetupFacts>][])("서버를 찾는 곳을 읽지 못했다: %s", (_name, setup) => {
    // 보이는 켜진 서버가 없으면 없다고 할 수 없다. 보이는 켜진 서버가 하나라도 있으면 잰다
    expect(s5(setup)).toEqual({ status: "unmeasured", reason: "unreadable", evidence: { enabledServers: null, failedSessions: 1, leftOutSessions: 0, mainSessions: 4 } });
    expect(s5({ ...setup, ...SERVER })).toMatchObject({ status: "scored", value: 0.25 });
  });
  it("없는 파일과 꺼 둔 플러그인은 읽지 못한 곳이 아니다", () => {
    const setup: Partial<ClaudeSetupFacts> = {
      claudeJson: "missing",
      pluginsFile: "missing",
      projects: [project("/work/a")],
      plugins: [plugin("off@m", { enabled: false, compositionKnown: false, mcpUnreadable: true })],
    };
    expect(s5(setup)).toMatchObject({ status: "unmeasured", reason: "not_applicable" });
  });
  it("플러그인 안의 스킬을 찾는 폴더를 읽지 못한 것은 서버를 찾는 곳을 읽지 못한 것이 아니다", () => {
    const setup: Partial<ClaudeSetupFacts> = { plugins: [plugin("p@m")], unreadableSkillPlaces: { user: false, projects: [], plugins: ["p@m"] } };
    expect(s5(setup)).toMatchObject({ status: "unmeasured", reason: "not_applicable" });
  });
  it.each([
    ["사용자 설정", { settings: mode(null, null, "unparsable") }],
    ["관리 정책 파일", { settings: { ...mode(null), managedParts: [{ path: "/etc/claude-code/managed-settings.json", status: "unreadable" }] } }],
    ["프로젝트 설정", { projects: [project("/work/a", { hasSettings: true, settingsStatus: "unreadable" })] }],
    ["로컬 설정", { projects: [project("/work/a", { hasLocalSettings: true, localSettingsStatus: "unparsable" })] }],
  ] as [string, Partial<ClaudeSetupFacts>][])("켜짐을 정하는 설정 파일을 읽지 못했으면 켜진 서버가 보여도 unreadable이다: %s", (_name, setup) => {
    expect(s5({ ...setup, ...SERVER })).toEqual({ status: "unmeasured", reason: "unreadable", evidence: { enabledServers: null, failedSessions: 1, leftOutSessions: 0, mainSessions: 4 } });
  });
  it("켜져 있는 서버는 있는데 점수 구간에 응답이 있는 주 세션이 없으면 no_data다", () => {
    expect(s5(SERVER, { sessions: [session(true, { kind: "sub" })] })).toEqual({ status: "unmeasured", reason: "no_data", evidence: { enabledServers: 1, failedSessions: 0, leftOutSessions: 0, mainSessions: 0 } });
  });
  it("Codex는 연결 실패를 기록하지 않아 unsupported다(관측 범위)", () => {
    expect(ruleOf(codexTool({ mcpServers: [mcpServer("db")] }, { sessions: [session(true)] }))).toMatchObject({ status: "unmeasured", reason: "unsupported" });
  });
  it("관측 범위가 있다면 Codex의 켜짐과 서버를 정하는 곳은 사용자 config.toml과 신뢰한 프로젝트의 .codex/config.toml이다", () => {
    const measured: ToolCoverage = { ...CODEX_COVERAGE, mcpFailuresAndHooks: "measured" };
    const db = [mcpServer("db")];
    expect(ruleOf(codexTool({ config: "unparsable", mcpServers: db }, { coverage: measured, sessions: [session(true)] }))).toMatchObject({ status: "unmeasured", reason: "unreadable" });
    expect(ruleOf(codexTool({ projects: [codexProject("/work/a", { configStatus: "unreadable", safety: null })] }, { coverage: measured, sessions: [session(true)] }))).toMatchObject({ status: "unmeasured", reason: "unreadable" });
    expect(ruleOf(codexTool({ mcpServers: db }, { coverage: measured, sessions: [session(true)] }))).toMatchObject({ status: "scored", value: 1 });
    expect(ruleOf(codexTool({}, { coverage: measured, sessions: [session(true)] }))).toMatchObject({ status: "unmeasured", reason: "not_applicable" });
  });
  it("연결 실패를 못 보는 도구는 unsupported이고, 그것이 다른 까닭보다 앞선다", () => {
    const blind: ToolCoverage = { ...CLAUDE_COVERAGE, mcpFailuresAndHooks: "unsupported" };
    expect(s5({ settings: mode(null, null, "unparsable") }, { coverage: blind })).toEqual({ status: "unmeasured", reason: "unsupported", evidence: { enabledServers: null, failedSessions: null, leftOutSessions: null, mainSessions: null } });
  });

  describe("지난 연결 실패는 지금 켜 둔 서버의 것만 센다(짝 17차)", () => {
    const [A, B, NOWHERE] = ["/work/a", "/work/b", { outside: false, except: [] }];
    const failed = (cwd: string | null, ...names: string[]): SummaryInput => session(true, { cwd, days: { [D]: { responses: 1, mcpConnectionFailure: true, mcpFailedServers: Object.fromEntries(names.map((name) => [name, 1])) } } });
    /** 센 세션의 수, 뺀 세션의 수, 센 서버와 그 세션의 수 */
    const counted = (setup: Partial<ClaudeSetupFacts>, sessions: SummaryInput[]) => {
      const found = failures(tool({ projects: [project(A), project(B)], ...setup }, { sessions }));
      return [found.sessions, found.leftOut, found.servers.map((server) => `${server.name} ${server.sessions}`)];
    };

    it("지웠거나 꺼 둔 서버만 실패한 세션은 빼고 그 수를 근거에 남긴다. 어느 서버인지 남지 않은 실패는 센다", () => {
      const db = mcpServer("db");
      const sessions = [failed(A, "db"), failed(A, "old"), failed(A, "db", "old"), failed(A)];
      expect(counted({ mcpServers: [db, mcpServer("old")] }, sessions)).toEqual([4, 0, ["db 2", "old 2"]]);
      expect(counted({ mcpServers: [db] }, sessions)).toEqual([3, 1, ["db 2"]]);
      expect(counted({ mcpServers: [db, mcpServer("old", { enabled: false })] }, sessions)).toEqual([3, 1, ["db 2"]]);
      expect(s5({ mcpServers: [db] }, { sessions: [failed(A, "old"), failed(A, "old"), failed(A, "db"), session(false)] })).toEqual({ status: "scored", value: 0.25, evidence: { enabledServers: 1, failedSessions: 1, leftOutSessions: 2, mainSessions: 4 } });
    });

    it("그 세션의 프로젝트에서 켜져 있는지로 본다. 권한 규칙이 도구를 막은 곳도 연결은 하므로 센다", () => {
      const sessions = [failed(A, "db"), failed(B, "db"), failed(null, "db")];
      // /mcp에서 끄면 그 프로젝트에서만 꺼진다
      expect(counted({ mcpServers: [mcpServer("db", { enabledPlaces: { outside: true, except: [A] } })] }, sessions)).toEqual([2, 1, ["db 2"]]);
      expect(counted({ mcpServers: [mcpServer("db", { scope: "local", projectRoot: A })] }, sessions)).toEqual([1, 2, ["db 1"]]);
      expect(counted({ mcpServers: [mcpServer("db", { enabledPlaces: NOWHERE, connectPlaces: EVERYWHERE })] }, sessions)).toEqual([3, 0, ["db 3"]]);
      expect(counted({ mcpServers: [mcpServer("db", { enabledPlaces: NOWHERE, connectPlaces: { outside: true, except: [A] } })] }, sessions)).toEqual([2, 1, ["db 2"]]);
      // 같은 이름의 서버를 두 곳에 두었으면 하나라도 켜진 곳에서 센다
      expect(counted({ mcpServers: [mcpServer("db", { enabled: false }), mcpServer("db", { scope: "project", projectRoot: B })] }, sessions)).toEqual([1, 2, ["db 1"]]);
    });

    /** 플러그인의 서버. 매니페스트의 이름은 name이고, 마켓 항목의 이름(entry)으로 남은 지난 기록도 이 서버의 것이다 */
    const inPlugin = (name: string, entry = name, input: Partial<McpFact> = {}) => mcpServer("db", { scope: "plugin", pluginId: `${entry}@m`, registeredName: `plugin:${name}:db`, recordNames: [...new Set([entry, name])].flatMap((one) => [`plugin:${one}:db`, `plugin_${one}_db`]), ...input });

    it("설정에 등록된 이름으로 견준다. 도구 이름에 적히는 꼴이나 플러그인 안의 이름과는 맞추지 않는다", () => {
      expect(counted({ mcpServers: [inPlugin("pa")] }, [failed(A, "plugin:pa:db"), failed(A, "db"), failed(A, "plugin_pa_db")])).toEqual([1, 2, ["plugin:pa:db 1"]]);
      expect(counted({ mcpServers: [mcpServer("my.server", { recordNames: ["my.server", "my_server"] })] }, [failed(A, "my.server"), failed(A, "my_server")])).toEqual([1, 1, ["my.server 1"]]);
    });

    it("플러그인의 이름이 바뀐 서버의 실패는 지금 등록하는 이름 하나로 모은다. 옛 이름으로는 찾을 수도 막을 수도 없다(짝 18차)", () => {
      const renamed = inPlugin("pa", "old-pa");
      expect(counted({ mcpServers: [renamed] }, [failed(A, "plugin:old-pa:db"), failed(A, "plugin:old-pa:db"), failed(A, "plugin:pa:db")])).toEqual([3, 0, ["plugin:pa:db 3"]]);
      // 한 세션에 두 이름이 남아도 서버 하나가 실패한 세션 하나다
      expect(counted({ mcpServers: [renamed] }, [failed(A, "plugin:old-pa:db", "plugin:pa:db")])).toEqual([1, 0, ["plugin:pa:db 1"]]);
      // 옛 이름을 지금 이름으로 쓰는 다른 플러그인이 켜져 있으면 그 플러그인의 것이다. 놓인 차례와 상관없다
      for (const mcpServers of [[renamed, inPlugin("old-pa")], [inPlugin("old-pa"), renamed]]) expect(counted({ mcpServers }, [failed(A, "plugin:old-pa:db")])).toEqual([1, 0, ["plugin:old-pa:db 1"]]);
      // 그 플러그인을 껐으면 옛 이름을 가진 서버의 것이다
      expect(counted({ mcpServers: [inPlugin("old-pa", "old-pa", { enabled: false }), renamed] }, [failed(A, "plugin:old-pa:db")])).toEqual([1, 0, ["plugin:pa:db 1"]]);
    });

    it.each([
      ["~/.claude.json", { claudeJson: "unreadable" }, ["old A", "old B"]],
      ["풀리지 않는 ~/.claude.json", { claudeJson: "unparsable" }, ["old A", "old B"]],
      ["a의 .mcp.json", { projects: [project(A, { mcpJsonStatus: "unreadable" }), project(B)] }, ["old A"]],
      ["플러그인의 설치 기록", { pluginsFile: "unreadable" }, ["plugin:pa:db A", "plugin:pa:db B"]],
      ["켜 둔 플러그인의 구성", { plugins: [plugin("pa@m", { compositionKnown: false })] }, ["plugin:pa:db A", "plugin:pa:db B"]],
      ["켜 둔 플러그인의 서버 정의", { plugins: [plugin("pa@m", { mcpUnreadable: true })] }, ["plugin:pa:db A", "plugin:pa:db B"]],
      ["꺼 둔 플러그인의 서버 정의", { plugins: [plugin("pa@m", { enabled: false, mcpUnreadable: true })] }, []],
      ["설치 기록에 없는 플러그인", { pluginsWithoutInstall: ["pa@m"] }, ["plugin:pa:db A", "plugin:pa:db B"]],
      ["구성을 읽지 못한 다른 플러그인", { plugins: [plugin("pb@m", { compositionKnown: false, mcpUnreadable: true })] }, []],
      ["구성을 읽지 못했고 매니페스트의 이름이 같은 플러그인", { plugins: [plugin("pb@m", { name: "pa", mcpUnreadable: true })] }, ["plugin:pa:db A", "plugin:pa:db B"]],
      ["구성을 읽지 못했고 마켓 항목의 이름이 같은 플러그인", { plugins: [plugin("pa@m", { name: "pb", entryName: "pa", mcpUnreadable: true })] }, ["plugin:pa:db A", "plugin:pa:db B"]],
      ["매니페스트도 읽지 못해 이름을 모르는 플러그인", { plugins: [plugin("pb@m", { manifest: "unparsable", mcpUnreadable: true })] }, ["plugin:pa:db A", "plugin:pa:db B"]],
      ["설치 기록에 없는 다른 플러그인", { pluginsWithoutInstall: ["pa2@m", "xpa@m"] }, []],
      ["사용자 스킬 폴더", { unreadableSkillPlaces: { user: true, projects: [], plugins: [] } }, ["plugin:pa:db A", "plugin:pa:db B"]],
      ["a의 스킬 폴더", { unreadableSkillPlaces: { user: false, projects: [A], plugins: [] } }, ["plugin:pa:db A"]],
      ["플러그인 안의 스킬 폴더", { unreadableSkillPlaces: { user: false, projects: [], plugins: ["pa@m"] } }, []],
      ["a가 묶일 본 저장소", { projects: [project(A, { rootUnread: "/work/a/.git" }), project(B)] }, ["old A", "plugin:pa:db A"]],
      // 설정 파일은 서버를 켤 뿐 정의하지 않는다. 정의가 보이지 않는 서버는 지운 것이 확실하다. 플러그인은 설치 기록 없이 설정에만 있을 수 있다
      ["사용자 설정", { settings: mode(null, null, "unreadable") }, ["plugin:pa:db A", "plugin:pa:db B"]],
      ["관리 정책", { settings: { ...mode(null), managedParts: [{ path: "/etc/x.json", status: "unparsable" }] } }, ["plugin:pa:db A", "plugin:pa:db B"]],
      ["a의 프로젝트 설정", { projects: [project(A, { settingsStatus: "unreadable" }), project(B)] }, ["plugin:pa:db A"]],
      ["a의 로컬 설정", { projects: [project(A, { localSettingsStatus: "unparsable" }), project(B)] }, ["plugin:pa:db A"]],
    ] as [string, Partial<ClaudeSetupFacts>, string[]][])("서버를 찾거나 켜는 곳을 읽지 못했으면 지웠는지 가릴 수 없어 센다. 그 곳이 정하는 서버와 프로젝트에서만이다: %s", (_name, setup, expected) => {
      const found = ["old", "plugin:pa:db"].flatMap((name) => [A, B].filter((root) => counted({ mcpServers: [mcpServer("db")], ...setup }, [failed(root, name)])[0] === 1).map((root) => `${name} ${root === A ? "A" : "B"}`));
      expect(found).toEqual(expected);
    });

    describe("설정을 읽지 못했으면 꺼진 것으로 보이는 서버는 실은 켜져 있을 수 있어 센다(짝 18차)", () => {
      const locked = { projects: [project(A, { localSettingsStatus: "unreadable" }), project(B)] };
      /** 그 이름의 실패를 세는 프로젝트. NOWHERE의 세션은 작업 폴더를 모른다 */
      const where = (name: string, setup: Partial<ClaudeSetupFacts>) => ([["A", A], ["B", B], ["밖", null]] as const).filter(([, cwd]) => counted({ mcpServers: [mcpServer("db")], ...setup }, [failed(cwd, name)])[0] === 1).map(([label]) => label);

      it("정의가 보이는 서버만이고, 읽지 못한 설정이 듣는 프로젝트에서만이다", () => {
        const off = (input: Partial<McpFact> = {}) => ({ mcpServers: [mcpServer("db"), mcpServer("old", { enabled: false, enabledPlaces: NOWHERE, ...input })] });
        expect(where("old", off())).toEqual([]);
        expect(where("old", { ...off(), ...locked })).toEqual(["A"]);
        expect(where("old", { ...off(), settings: mode(null, null, "unreadable") })).toEqual(["A", "B", "밖"]);
        // 다른 프로젝트에 적은 서버는 이 프로젝트의 것이 아니다
        expect(where("old", { ...off({ scope: "project", projectRoot: B }), ...locked })).toEqual([]);
        expect(where("old", { ...off({ scope: "project", projectRoot: A }), ...locked })).toEqual(["A"]);
        // 이름이 같은 플러그인 안의 서버는 이 이름으로 등록되지 않는다
        expect(where("old", { ...off({ scope: "plugin", pluginId: "pa@m", registeredName: "plugin:pa:old" }), ...locked })).toEqual([]);
      });
    });

    describe("이름으로 막은 서버는 다른 파일을 읽지 못해도 켜져 있지 않다(짝 18차)", () => {
      const GMAIL = "claude.ai Gmail";
      /** 두 프로젝트와 바깥의 막은 이름이 같다 */
      const blocked = (input: Partial<McpBlocks>): Partial<ClaudeSetupFacts> => ({ mcpBlocks: [null, A, B].map((projectRoot) => mcpBlocks({ projectRoot, ...input })) });
      const sessionsOf = (name: string, setup: Partial<ClaudeSetupFacts>): unknown => counted({ mcpServers: [mcpServer("db")], ...setup }, [failed(A, name)])[0];
      const UNREAD: [string, Partial<ClaudeSetupFacts>][] = [
        ["a의 .mcp.json", { projects: [project(A, { mcpJsonStatus: "unreadable" }), project(B)] }],
        ["a가 묶일 본 저장소", { projects: [project(A, { rootUnread: "/work/a/.git" }), project(B)] }],
        ["~/.claude.json", { claudeJson: "unreadable" }],
        ["사용자 설정", { settings: mode(null, null, "unreadable"), mcpServers: [mcpServer("db"), mcpServer("old", { enabled: false })] }],
      ];

      it.each(UNREAD)("막는 목록에 이름을 적은 서버: %s", (_name, setup) => {
        expect([sessionsOf("old", setup), sessionsOf("old", { ...setup, ...blocked({ denied: ["old"] }) }), sessionsOf("old", { ...setup, ...blocked({ denied: ["other"] }) })]).toEqual([1, 0, 1]);
      });
      it("claude.ai 연결을 모두 껐으면 그 연결만 빠진다. 연결은 .mcp.json에서 오지 않는다", () => {
        const [mcpJson, , claudeJson] = UNREAD.map(([, setup]) => setup) as [Partial<ClaudeSetupFacts>, Partial<ClaudeSetupFacts>, Partial<ClaudeSetupFacts>];
        expect([sessionsOf(GMAIL, claudeJson), sessionsOf(GMAIL, { ...claudeJson, ...blocked({ connectorsOff: true }) }), sessionsOf("old", { ...claudeJson, ...blocked({ connectorsOff: true }) })]).toEqual([1, 0, 1]);
        expect([sessionsOf(GMAIL, mcpJson), sessionsOf("old", mcpJson)]).toEqual([0, 1]);
      });
      it("허용 목록 밖의 이름은 설정을 모두 읽었을 때만 막힌 것이 확실하다. 다른 설정이 목록을 넓힐 수 있다", () => {
        const [mcpJson, , claudeJson, settings] = UNREAD.map(([, setup]) => setup) as Partial<ClaudeSetupFacts>[];
        for (const setup of [mcpJson!, claudeJson!]) expect([sessionsOf("old", { ...setup, ...blocked({ allowedNames: ["db"] }) }), sessionsOf("old", { ...setup, ...blocked({ allowedNames: ["db", "old"] }) })]).toEqual([0, 1]);
        expect(sessionsOf("old", { ...settings!, ...blocked({ allowedNames: ["db"] }) })).toBe(1);
        // 플러그인의 서버는 허용 목록에 이름으로 적을 수 없다
        expect([sessionsOf("plugin:pa:db", { pluginsFile: "unreadable" }), sessionsOf("plugin:pa:db", { pluginsFile: "unreadable", ...blocked({ allowedNames: ["db"] }) })]).toEqual([1, 0]);
      });
      it(".mcp.json에서 거절한 이름은 그 파일이나 설정을 읽지 못해도 거기서 오지 않는다. 다른 파일은 그대로 본다", () => {
        const [mcpJson, , claudeJson] = UNREAD.map(([, setup]) => setup) as Partial<ClaudeSetupFacts>[];
        const rejected = blocked({ rejected: ["old"] });
        expect([sessionsOf("old", { ...mcpJson!, ...rejected }), sessionsOf("old", { ...claudeJson!, ...rejected })]).toEqual([0, 1]);
        const inFile = { mcpServers: [mcpServer("db"), mcpServer("old", { scope: "project", projectRoot: A, enabled: false, enabledPlaces: NOWHERE })], projects: [project(A, { settingsStatus: "unreadable" }), project(B)] };
        expect([sessionsOf("old", inFile), sessionsOf("old", { ...inFile, ...rejected })]).toEqual([1, 0]);
      });
      it("프로젝트마다의 막은 이름은 그 프로젝트에서만 듣고, 셋팅을 읽지 않은 프로젝트에서는 바깥의 것을 본다", () => {
        const setup = { claudeJson: "unreadable" as const, mcpBlocks: [mcpBlocks(), mcpBlocks({ projectRoot: A, denied: ["old"] })] };
        const at = (cwd: string | null) => counted({ mcpServers: [mcpServer("db")], ...setup }, [failed(cwd, "old")])[0];
        expect([at(A), at(B), at(null)]).toEqual([0, 1, 1]);
        const outside = { ...setup, mcpBlocks: [mcpBlocks({ denied: ["old"] }), mcpBlocks({ projectRoot: A })] };
        expect([A, B, null].map((cwd) => counted({ mcpServers: [mcpServer("db")], ...outside }, [failed(cwd, "old")])[0])).toEqual([1, 0, 0]);
      });
    });
  });
});
