// 셋팅으로 재는 상황 적합 규칙 넷(F3, F4, F5, F6)을 시험한다. 대상과 주로 쓴 도구, 견주는 것을 읽지 못했을 때, 남는 사본의 점수(설계 11.3 「상황 적합」, 11.4 「규칙마다의 이유」)
import { describe, expect, it } from "vitest";
import { CLAUDE_COVERAGE } from "../../src/adapters/claude/observation.ts";
import { CODEX_COVERAGE } from "../../src/adapters/codex/observation.ts";
import { GEMINI_COVERAGE } from "../../src/adapters/gemini/observation.ts";
import { makeWindows } from "../../src/adapters/common/dates.ts";
import { fitToolRules, mergedFitRules, projectsToName } from "../../src/core/metrics/fit.ts";
import type { ToolSetup } from "../../src/core/metrics/setup.ts";
import { projectLookup, projectUsage } from "../../src/core/projects.ts";
import { toolTotals } from "../../src/core/totals.ts";
import type { ClaudeSetupFacts, CodexProjectFact, CodexSetupFacts, GeminiSetupFacts, ProjectFact } from "../../src/scan/types.ts";
import { codexFacts, codexProject, facts, geminiFacts, geminiProject, instructionFile, instructions, instructionText, NEAR_GUIDE, project, SHORT_GUIDE, skill } from "../helpers/facts.ts";
import { summary, type SummaryInput } from "../helpers/summaries.ts";

const windows = makeWindows(Date.UTC(2026, 10, 13, 3, 0), "Asia/Seoul");
/** 세션 count개를 서로 다른 날(2026-11-10부터 하루씩 거꾸로, from일 뒤에서 시작)에 하나씩 둔다. F3은 세션 수가 아니라 날 수로 센다(규칙 2.0.0) */
const dayOf = (offset: number): string => new Date(Date.UTC(2026, 10, 10 - offset)).toISOString().slice(0, 10);
const at = (cwd: string, count = 1, from = 0): SummaryInput[] => Array.from({ length: count }, (_, i) => ({ cwd, days: { [dayOf(from + i)]: { responses: 1 } } }));
/** 세션 하나가 days개의 서로 다른 날에 걸친다 */
const spanning = (cwd: string, days: number, from = 0): SummaryInput => ({ cwd, days: Object.fromEntries(Array.from({ length: days }, (_, i) => [dayOf(from + i), { responses: 1 }])) });
/** 같은 날 세션 count개 */
const sameDay = (cwd: string, count: number, offset = 0): SummaryInput[] => Array.from({ length: count }, () => ({ cwd, days: { [dayOf(offset)]: { responses: 1 } } }));
const tool = (setup: Partial<ClaudeSetupFacts> = {}, sessions: SummaryInput[] = []): ToolSetup => ({
  tool: "claude-code",
  totals: toolTotals(sessions.map((s) => summary(s)), windows, ["Bash"]),
  coverage: CLAUDE_COVERAGE,
  setup: facts(setup),
  highestVersion: "2.1.300",
});
const codexTool = (setup: Partial<CodexSetupFacts> = {}, sessions: SummaryInput[] = []): ToolSetup => ({
  tool: "codex",
  totals: toolTotals(sessions.map((s) => summary(s)), windows, ["shell"]),
  coverage: CODEX_COVERAGE,
  setup: codexFacts(setup),
  highestVersion: "0.166.0",
});
const geminiTool = (setup: Partial<GeminiSetupFacts> = {}, sessions: SummaryInput[] = []): ToolSetup => ({
  tool: "gemini",
  totals: toolTotals(sessions.map((s) => summary(s)), windows, ["run_shell_command"]),
  coverage: GEMINI_COVERAGE,
  setup: geminiFacts(setup),
  highestVersion: null,
});
/** 주는 프로젝트 목록으로 잰다. 세션의 작업 폴더는 이미 정규화한 꼴로 적는다 */
const mergedWith = (projects: ProjectFact[], ...tools: ToolSetup[]) => {
  const normalized = Object.fromEntries(projects.flatMap((p) => p.cwds.map((cwd) => [cwd, cwd])));
  return mergedFitRules(tools, projectUsage(tools, projectLookup(projects, normalized)), projects);
};
/** 프로젝트 목록은 Claude Code 도구의 것이다 */
const merged = (...tools: ToolSetup[]) => {
  const claude = tools.find((item) => item.tool === "claude-code");
  return mergedWith(claude?.tool === "claude-code" ? claude.setup.projects : [], ...tools);
};
/** 내용이 있는 Codex 프로젝트 지침(AGENTS.md)이 있는 신뢰한 프로젝트 */
const codexGuide = (root: string, lineHashes: string[] = [], input: Partial<CodexProjectFact> = {}): CodexProjectFact => codexProject(root, { instructions: written(root + "/AGENTS.md", lineHashes), ...input });
const written = (path: string, lineHashes: string[] = []) => instructions({ files: [instructionFile(path)], lineHashes });
const withGuide = (root: string, input: Partial<ProjectFact> = {}): ProjectFact => project(root, { instructions: written(`${root}/CLAUDE.md`), ...input });

describe("F3 일한 프로젝트에 지침이 있다", () => {
  it("전역 지침을 옮겨 적은 곳은 프로젝트 지침으로 세지 않는다. 사본에 글자나 줄을 더하거나 낱말을 드문드문 바꾸면 바꾼 만큼만 센다", () => {
    const line = "Run the tests before committing. ".repeat(8);
    const short = Array.from({ length: 24 }, (_, index) => `Test file ${index + 1}`).join("\n");
    const long = "Read the whole file before you change it, keep every public name as it is, and tell the user which checks you ran and which ones you could not run on this computer today, with the exact command, its output, and the reason for each one that you left out of the report you send them.";
    const share = (global: string, text: string): number | null => {
      const projects = [project("/work/a", { instructions: instructions({ files: [instructionText("/work/a/CLAUDE.md", text)] }) })];
      const measured = merged(tool({ projects, globalInstructions: instructions({ files: [instructionText("/home/u/.claude/CLAUDE.md", global)] }) }, at("/work/a", 3))).F3;
      return measured.status === "scored" ? measured.value : null;
    };
    expect(share(line, line)).toBe(0);
    expect(share(line, "x")).toBe(1 / 200);
    expect(share(line, `${line}x`)).toBe(1 / 200);
    expect(share(line, `x\n${line}`)).toBe(1 / 200);
    expect(share(short, `${short}\nx`)).toBe(1 / 200);
    // 한 문장을 통째로 옮기고 낱말 하나를 바꾸면 그 낱말만 남는다
    expect(share(long, long.replace("public", "exported"))).toBe("exported".length / 200);
    // 전역 지침에 없는 글을 200바이트 넘게 쓰면 옮겨 적은 글이 함께 있어도 만점이다
    expect(share(line, `${line}\n${long}`)).toBe(1);
    // 다른 도구의 전역 지침을 옮긴 것도 같다
    const projects = [project("/work/a", { instructions: instructions({ files: [instructionText("/work/a/CLAUDE.md", `${long} x`)] }) })];
    const codex = codexTool({ globalInstructions: instructions({ files: [instructionText("/home/u/.codex/AGENTS.md", long)] }) }, at("/work/b"));
    expect(merged(tool({ projects }, at("/work/a", 3)), codex).F3).toMatchObject({ value: 1 / 200 });
  });

  it("프로젝트 지침의 충족도를 일한 날 수로 평균한다", () => {
    const projects = [withGuide("/work/a"), project("/work/b"), withGuide("/work/c"), project("/work/rare")];
    const result = merged(tool({ projects }, [...at("/work/a", 3), ...at("/work/b", 4), ...at("/work/c", 5), ...at("/work/rare", 2)]));
    expect(result.F3).toEqual({ status: "scored", value: 8 / 14, evidence: { targets: 4, withInstructions: 2, unreadTargets: 0 } });
    expect(result.missingInstructions).toEqual([{ normRoot: "/work/b", name: "b", tools: ["claude-code"], days: 4 }, { normRoot: "/work/rare", name: "rare", tools: ["claude-code"], days: 2 }]);
  });
  it("지침이 없는 프로젝트에는 폴더 이름을 함께 싣는다. 정규화하기 전 뿌리의 마지막 이름이라 대소문자가 그대로다", () => {
    const mixed = project("C:/Work/MyApp", { normRoot: "c:/work/myapp", cwds: ["c:/work/myapp"] });
    const result = merged(tool({ projects: [mixed] }, at("c:/work/myapp", 3)));
    expect(result.missingInstructions).toEqual([{ normRoot: "c:/work/myapp", name: "MyApp", tools: ["claude-code"], days: 3 }]);
  });
  it("대상은 깃 저장소 뿌리이거나, 깃이 아니어도 프로젝트 지침이나 설정이 이미 있는 폴더다", () => {
    const projects = [
      project("/work/plain", { kind: "folder" }),
      project("/work/has-settings", { kind: "folder", hasSettings: true, settingsStatus: "ok" }),
      project("/work/has-local", { kind: "folder", hasLocalSettings: true, localSettingsStatus: "ok" }),
      withGuide("/work/has-guide", { kind: "folder" }),
      project("/work/unread-guide", { kind: "folder", instructions: instructions({ unreadable: ["/work/unread-guide/CLAUDE.md"] }) }),
    ];
    const sessions = projects.flatMap((p) => at(p.normRoot, 3));
    const result = merged(tool({ projects }, sessions));
    // 지침 파일을 읽지 못한 폴더는 프로젝트로 다루되, 지침이 없는지 모르므로 대상에서 빼고 따로 센다(규칙 2.0.0, 짝 4차)
    expect(result.F3).toMatchObject({ status: "scored", value: 1 / 3, evidence: { targets: 3, withInstructions: 1, unreadTargets: 1 } });
    expect(result.missingInstructions.map((m) => m.normRoot)).toEqual(["/work/has-local", "/work/has-settings"]);
  });
  it("프로젝트로 보지 않는 폴더와 지금 PC에 없는 작업 폴더는 대상에서 뺀다", () => {
    const projects = [withGuide("/home/u", { excluded: true }), project("/work/gone", { exists: false, kind: "folder" }), withGuide("/work/a")];
    expect(merged(tool({ projects }, [...at("/home/u", 9), ...at("/work/gone", 9), ...at("/work/a", 3)])).F3).toMatchObject({ status: "scored", value: 1, evidence: { targets: 1 } });
  });
  it("대상 프로젝트가 없으면 not_applicable이다. 대상이 모두 지침을 읽지 못한 것이면 unreadable이다", () => {
    const projects = [project("/work/a")];
    expect(merged(tool({ projects }, [])).F3).toEqual({ status: "unmeasured", reason: "not_applicable", evidence: { targets: 0, withInstructions: 0, unreadTargets: 0 } });
    const unread = [project("/work/a", { instructions: instructions({ unreadable: ["/work/a/CLAUDE.md"] }) })];
    expect(merged(tool({ projects: unread }, at("/work/a", 3))).F3).toEqual({ status: "unmeasured", reason: "unreadable", evidence: { targets: 0, withInstructions: 0, unreadTargets: 1 } });
    expect(merged().F3).toMatchObject({ status: "unmeasured", reason: "not_applicable" });
  });
  it("전역 지침을 다 읽지 못했으면 프로젝트의 글이 그것을 옮겨 적은 것인지 가릴 수 없어 글이 있는 날을 뺀다. 뺀 날이 더 많으면 재지 않는다(짝 14차)", () => {
    const projects = [withGuide("/work/a"), project("/work/b")];
    const sessions = [...at("/work/a", 3), ...at("/work/b", 1)];
    const file = instructions({ unreadable: ["/home/u/.claude/CLAUDE.md"] });
    const folder = instructions({ files: [instructionFile("/home/u/.claude/CLAUDE.md")], unreadableDirs: ["/home/u/.claude/rules"] });
    const unread = { F3: { status: "unmeasured", reason: "unreadable", evidence: { targets: 0, withInstructions: 0, unreadTargets: 2 } }, missingInstructions: [] };
    expect(merged(tool({ projects }, sessions))).toMatchObject({ F3: { status: "scored", value: 3 / 4 }, missingInstructions: [{ normRoot: "/work/b" }] });
    for (const globalInstructions of [file, folder]) expect(merged(tool({ projects, globalInstructions }, sessions))).toMatchObject(unread);
    // 다른 도구의 전역 지침을 옮겨 적은 글일 수도 있다
    const codexUnread = instructions({ unreadable: ["/home/u/.codex/AGENTS.md"] });
    expect(merged(tool({ projects }, sessions), codexTool({ globalInstructions: codexUnread }))).toMatchObject(unread);
    // 지침 없이 일한 날이 절반은 되면 그날만으로 잰다. 뺀 프로젝트는 읽지 못한 것으로 센다
    const measured = (guided: number, blank: number) => merged(tool({ projects, globalInstructions: file }, [...at("/work/a", guided), ...at("/work/b", blank)]));
    expect(measured(3, 3)).toMatchObject({ F3: { status: "scored", value: 0, evidence: { targets: 1, withInstructions: 0, unreadTargets: 1 } }, missingInstructions: [{ normRoot: "/work/b", days: 3 }] });
    expect(measured(4, 3)).toMatchObject(unread);
    // 한 프로젝트에서도 도구마다 가른다. Codex의 글은 읽지 못한 전역 지침을 옮겨 적은 것일 수 있고, Claude Code의 지침은 없는 것이 확실하다
    const both = merged(tool({ projects: [project("/work/a")] }, at("/work/a", 3)), codexTool({ globalInstructions: codexUnread, projects: [codexGuide("/work/a")] }, at("/work/a", 3)));
    expect(both).toMatchObject({ F3: { status: "scored", value: 0, evidence: { targets: 1, withInstructions: 0, unreadTargets: 0 } }, missingInstructions: [{ normRoot: "/work/a", tools: ["claude-code"], days: 3 }] });
  });
  it("전역 지침을 읽지 못했어도 모두 전용 글로 쳐서 0점이면 0점이 확실하다. 글이 아예 없어도 같다. 점수만 확실하므로 충족한 프로젝트나 분량을 말하지 않는다(짝 14·15차)", () => {
    const globalInstructions = instructions({ unreadable: ["/home/u/.claude/CLAUDE.md"] });
    const share = (bytes: number) => merged(tool({ projects: [bytes === 0 ? project("/work/a") : project("/work/a", { instructions: instructions({ files: [instructionFile("/work/a/CLAUDE.md", { bytes, contentBytes: bytes })] }) })], globalInstructions }, at("/work/a", 3)));
    for (const bytes of [0, 6, 40]) expect(share(bytes), String(bytes)).toMatchObject({ F3: { status: "scored", value: 0, evidence: { targets: 1, withInstructions: 0, unreadTargets: 0 } }, missingInstructions: [{ normRoot: "/work/a" }] });
    // 0점보다 높을 수 있으면 얼마인지 모른다
    expect(share(41)).toMatchObject({ F3: { status: "unmeasured", reason: "unreadable" }, missingInstructions: [] });
    // 기준을 넘는 글은 옮겨 적은 것일 수 있어 충족했다고도 모자라다고도 하지 않는다. 모자란 글과 없는 곳만 판단한다(짝 15차)
    const small = project("/work/c", { instructions: instructions({ files: [instructionFile("/work/c/CLAUDE.md", { bytes: 40, contentBytes: 40 })] }) });
    const mixed = (guided: number, blank: number, short: number) => merged(tool({ projects: [withGuide("/work/a"), project("/work/b"), small], globalInstructions }, [...at("/work/a", guided), ...at("/work/b", blank), ...at("/work/c", short)]));
    expect(mixed(3, 12, 0)).toMatchObject({ F3: { status: "scored", value: 0, evidence: { targets: 1, withInstructions: 0, unreadTargets: 1 } }, missingInstructions: [{ normRoot: "/work/b", days: 12 }] });
    expect(mixed(1, 5, 1)).toMatchObject({ F3: { status: "scored", value: 0, evidence: { targets: 2, withInstructions: 0, unreadTargets: 1 } }, missingInstructions: [{ normRoot: "/work/b" }, { normRoot: "/work/c" }] });
  });
  it("프로젝트의 지침을 읽지 못한 날도 남은 날보다 많으면 재지 않는다. 남은 날만으로 전체를 말하게 된다(짝 15차)", () => {
    const projects = [project("/work/a", { instructions: instructions({ unreadable: ["/work/a/CLAUDE.md"] }) }), withGuide("/work/b"), project("/work/c")];
    const measure = (unread: number, guided: number, blank: number) => merged(tool({ projects }, [...at("/work/a", unread), ...at("/work/b", guided), ...at("/work/c", blank)]));
    expect(measure(4, 1, 3)).toMatchObject({ F3: { status: "scored", value: 1 / 4, evidence: { targets: 2, withInstructions: 1, unreadTargets: 1 } }, missingInstructions: [{ normRoot: "/work/c" }] });
    expect(measure(5, 1, 3)).toMatchObject({ F3: { status: "unmeasured", reason: "unreadable", evidence: { targets: 0, withInstructions: 0, unreadTargets: 3 } }, missingInstructions: [] });
    // 전역 지침도 읽지 못했으면 두 까닭으로 뺀 날을 함께 센다. 0점이 확실한지도 모르는 날을 모두 채운 것으로 쳐서 본다
    const globalInstructions = instructions({ unreadable: ["/home/u/.claude/CLAUDE.md"] });
    const both = (unread: number, guided: number, blank: number) => merged(tool({ projects, globalInstructions }, [...at("/work/a", unread), ...at("/work/b", guided), ...at("/work/c", blank)])).F3;
    expect(both(2, 1, 3)).toMatchObject({ status: "scored", value: 0, evidence: { targets: 1, unreadTargets: 2 } });
    expect(both(2, 2, 3)).toMatchObject({ status: "unmeasured", reason: "unreadable" });
    expect(both(3, 0, 2)).toMatchObject({ status: "unmeasured", reason: "unreadable" });
    expect(both(1, 1, 8)).toMatchObject({ status: "scored", value: 0, evidence: { targets: 1, unreadTargets: 2 } });
  });
  it("어느 지침을 싣는지 정하는 설정을 읽지 못한 프로젝트의 날은 뺀다. 확실히 실리는 글이 기준을 넘으면 그대로 센다(짝 15차)", () => {
    const set = (loading: "known" | "more" | "unknown", bytes: number) => instructions({ loading, files: bytes === 0 ? [] : [instructionFile("/work/a/AGENTS.md", { bytes, contentBytes: bytes })] });
    const list = [project("/work/a"), project("/work/b")];
    const measure = (loading: "known" | "more" | "unknown", bytes: number, projects = list) => {
      const codex = codexTool({ projects: [codexProject("/work/a", { instructions: set(loading, bytes) }), codexProject("/work/b")] }, [...at("/work/a", 3), ...at("/work/b", 3)]);
      return mergedWith(projects, codex).F3;
    };
    expect([measure("known", 200), measure("known", 100), measure("known", 0)]).toMatchObject([{ value: 1 / 2 }, { value: 1 / 4 }, { value: 0 }]);
    expect(measure("more", 200)).toMatchObject({ value: 1 / 2, evidence: { targets: 2, unreadTargets: 0 } });
    const without = { status: "scored", value: 0, evidence: { targets: 1, withInstructions: 0, unreadTargets: 1 } };
    for (const [loading, bytes] of [["more", 199], ["more", 0], ["unknown", 500], ["unknown", 0]] as const) expect(measure(loading, bytes), `${loading} ${bytes}`).toMatchObject(without);
    // 설정을 읽지 못한 것만으로 깃이 아닌 폴더를 프로젝트로 다루지는 않는다. 지침 파일이 보이면 다룬다
    const folder = [project("/work/a", { kind: "folder" }), project("/work/b")];
    expect(measure("unknown", 0, folder)).toMatchObject({ evidence: { targets: 1, unreadTargets: 0 } });
    expect(measure("unknown", 500, folder)).toMatchObject({ evidence: { targets: 1, unreadTargets: 1 } });
  });
  it("프로젝트 지침 가운데 읽지 못한 것이 있으면 한 파일 안에 되풀이한 글도 한 번만 센다(짝 16차)", () => {
    const measure = (input: Parameters<typeof instructions>[0]) => merged(tool({ projects: [project("/work/a", { instructions: instructions(input) })] }, at("/work/a", 3))).F3;
    const main = instructionText("/work/a/CLAUDE.md", SHORT_GUIDE);
    const rule = instructionText("/work/a/.claude/rules/b.md", [SHORT_GUIDE, SHORT_GUIDE, SHORT_GUIDE].join("\n"));
    expect(measure({ files: [main, rule] })).toMatchObject({ status: "scored", value: 133 / 200 });
    expect(measure({ files: [rule], unreadable: [main.path] })).toMatchObject({ status: "unmeasured", reason: "unreadable" });
    expect(measure({ files: [rule] })).toMatchObject({ status: "scored", value: 1 });
  });
  it("프로젝트 지침 가운데 읽지 못한 것보다 앞선 파일의 분량은 그대로 센다(짝 17차)", () => {
    const main = instructionText("/work/a/.claude/CLAUDE.md", NEAR_GUIDE);
    const measure = (input: Parameters<typeof instructions>[0], globalInstructions = instructions()) => merged(tool({ projects: [project("/work/a", { instructions: instructions(input) })], globalInstructions }, at("/work/a", 3))).F3;
    const rule = "/work/a/.claude/rules/ui.md";
    expect(measure({ files: [main] })).toMatchObject({ status: "scored", value: 1 });
    expect(measure({ files: [main], unreadable: [rule], settled: 1 })).toMatchObject({ status: "scored", value: 1, evidence: { targets: 1, withInstructions: 1, unreadTargets: 0 } });
    expect(measure({ files: [main], unreadable: [rule], settled: 0 })).toMatchObject({ status: "unmeasured", reason: "unreadable" });
    // 전역 지침을 다 읽지 못했으면 앞선 파일의 글도 그것을 옮겨 적은 것일 수 있다
    expect(measure({ files: [main], unreadable: [rule], settled: 1 }, instructions({ unreadableDirs: ["/home/u/.claude/rules"] }))).toMatchObject({ status: "unmeasured", reason: "unreadable" });
    // 전역 지침과 같은 파일은 앞에 있어도 세지 않는다
    expect(measure({ files: [{ ...main, sameAsGlobal: true }], unreadable: [rule], settled: 1 })).toMatchObject({ status: "unmeasured", reason: "unreadable" });
  });
  it("읽지 못한 것 뒤의 파일에서는 전역 지침이나 앞선 파일에 있는 낱말을 확인된 분량에 넣지 않는다. 읽지 못한 파일이 그 낱말의 앞뒤를 나눠 옮겨 적었을 수 있다(짝 17차)", () => {
    const long = (index: number) => `${"규칙".repeat(7)}${index}`;
    const each = (count: number, line: (index: number) => string) => Array.from({ length: count }, (_, index) => line(index)).join(" ");
    /** 긴 낱말로 끝나는 네 낱말. 읽지 못한 파일은 여기에 짧은 낱말 셋을 잇고, 뒤의 파일은 긴 낱말부터 그 셋까지를 옮겨 적었다 */
    const first = (count: number) => each(count, (index) => `가${index} 나${index} 다${index} ${long(index)}`);
    const locked = (count: number) => instructionText("/work/a/.claude/rules/a.md", each(count, (index) => `가${index} 나${index} 다${index} ${long(index)} b${index} c${index} d${index}`));
    const copied = (count: number) => instructionText("/work/a/.claude/rules/b.md", each(count, (index) => `${long(index)} b${index} c${index} d${index}`));
    const measure = (input: Parameters<typeof instructions>[0], global: string | null) =>
      merged(tool({ projects: [project("/work/a", { instructions: instructions(input) })], globalInstructions: instructions({ files: global === null ? [] : [instructionText("/home/u/.claude/CLAUDE.md", global)] }) }, at("/work/a", 3))).F3;
    const unknown = { status: "unmeasured", reason: "unreadable" };
    // 다 읽으면 전역 지침과 겹치지 않는 것은 짧은 낱말 열다섯뿐이다
    expect(copied(5).contentBytes).toBeGreaterThanOrEqual(200);
    expect(measure({ files: [locked(5), copied(5)] }, first(5))).toMatchObject({ status: "scored", value: 30 / 200 });
    expect(measure({ files: [copied(5)], unreadable: [locked(5).path] }, first(5))).toMatchObject(unknown);
    // 앞선 파일의 낱말도 같다
    const main = instructionText("/work/a/CLAUDE.md", first(2));
    expect(main.contentBytes + copied(2).contentBytes).toBeGreaterThanOrEqual(200);
    expect(measure({ files: [main, locked(2), copied(2)] }, null)).toMatchObject({ status: "scored", value: (main.contentBytes + 12) / 200 });
    expect(measure({ files: [main, copied(2)], unreadable: [locked(2).path], settled: 1 }, null)).toMatchObject(unknown);
  });
  it("제미나이에서 프로젝트 설정이 더한 이름의 전역 지침을 옮겨 적은 글도 프로젝트 지침이 아니다. 한 프로젝트의 것이라도 읽지 못하면 어느 글이 옮겨 적은 것인지 가릴 수 없다(짝 16차)", () => {
    const text = Array.from({ length: 40 }, (_, index) => `rule${index}`).join(" ");
    const guide = (path: string) => instructions({ files: [instructionText(path, text)] });
    const list = [project("/work/a"), project("/work/b")];
    const measure = (globalInstructions: ReturnType<typeof instructions> | null) =>
      mergedWith(list, geminiTool({ projects: [geminiProject("/work/a", { globalInstructions }), geminiProject("/work/b", { instructions: guide("/work/b/GEMINI.md") })] }, at("/work/b", 3))).F3;
    expect(measure(null)).toMatchObject({ status: "scored", value: 1 });
    expect(measure(guide("/home/u/.gemini/AGENTS.md"))).toMatchObject({ status: "scored", value: 0 });
    expect(measure(instructions({ loading: "more" }))).toMatchObject({ status: "unmeasured", reason: "unreadable" });
    // 어느 것이 실리는지만 모르면 글은 모두 읽은 것이다(짝 17차)
    expect(measure(instructions({ loading: "some" }))).toMatchObject({ status: "scored", value: 1 });
  });
  it("Claude Code의 지침을 빼는 설정(claudeMdExcludes)을 읽지 못해도 전역 지침의 글은 모두 읽은 것이다. 다른 도구의 프로젝트 지침은 그대로 잰다(짝 17차)", () => {
    const outside = instructions({ files: [instructionText("/home/u/.claude/CLAUDE.md", NEAR_GUIDE)], loading: "unknown" });
    const claude = tool({ globalInstructions: outside, projects: [project("/work/a", { instructions: instructions({ files: [instructionFile("/work/a/CLAUDE.md")], loading: "unknown" }) }), project("/work/b")] }, at("/work/a", 1));
    const measure = (text: string) => merged(claude, codexTool({ projects: [codexProject("/work/b", { instructions: instructions({ files: [instructionText("/work/b/AGENTS.md", text)] }) })] }, at("/work/b", 3))).F3;
    const evidence = { targets: 1, unreadTargets: 1 };
    expect(measure(Array.from({ length: 40 }, (_, index) => `rule${index}`).join(" "))).toMatchObject({ status: "scored", value: 1, evidence });
    expect(measure(NEAR_GUIDE)).toMatchObject({ status: "scored", value: 0, evidence });
  });
  it("짧은 지침은 분량만큼 센다. 빈 파일은 세지 않고, 읽지 못한 파일뿐인 프로젝트는 모름이라 대상에서 뺀다", () => {
    const empty = instructions({ files: [instructionFile("/work/a/CLAUDE.md", { bytes: 3, hasContent: false })] });
    const unreadable = instructions({ unreadable: ["/work/b/CLAUDE.md"] });
    const mixed = instructions({ files: [instructionFile("/work/c/CLAUDE.md", { hasContent: false }), instructionFile("/work/c/.claude/rules/x.md", { bytes: 12 })] });
    const projects = [project("/work/a", { instructions: empty }), project("/work/b", { instructions: unreadable }), project("/work/c", { instructions: mixed })];
    const result = merged(tool({ projects }, projects.flatMap((p) => at(p.normRoot, 3))));
    expect(result.F3).toMatchObject({ status: "scored", value: 0.03, evidence: { targets: 2, withInstructions: 0, unreadTargets: 1 } });
    expect(result.missingInstructions.map((m) => m.normRoot)).toEqual(["/work/a", "/work/c"]);
  });
  it("모자란 프로젝트는 지침 없이 많이 일한 차례로 싣는다. 지침이 있는 도구로 일한 날은 세지 않는다", () => {
    const projects = [project("/work/a-once"), withGuide("/work/both"), project("/work/z-main")];
    const claude = tool({ projects }, [...at("/work/a-once", 1), ...at("/work/both", 9), ...at("/work/z-main", 9)]);
    const codex = codexTool({ projects: [codexProject("/work/both"), codexProject("/work/z-main")] }, [...at("/work/both", 2), ...at("/work/z-main", 2)]);
    // both는 Claude Code 지침이 충분하고 Codex로 이틀만 지침 없이 일했다. z-main은 두 도구 모두 지침이 없고 겹친 날은 하루로 센다
    expect(merged(claude, codex).missingInstructions.map((m) => [m.name, m.tools, m.days])).toEqual([["z-main", ["claude-code", "codex"], 9], ["both", ["codex"], 2], ["a-once", ["claude-code"], 1]]);
  });
  it("이름은 사흘 이상 일한 것만 들고 나머지는 수로 알린다. 사흘 이상이 없으면 많이 쓴 셋을 들고, 만점이면 짧게 쓴 것은 알리지 않는다", () => {
    const lacking = (...days: number[]) => days.map((n, index) => ({ normRoot: `/w/${index}`, name: `p${index}`, tools: ["claude-code" as const], days: n }));
    const names = (missing: ReturnType<typeof lacking>, score: number | null) => {
      const { named, rest } = projectsToName(missing, score);
      return [named.map((p) => p.name), rest];
    };
    expect(names(lacking(24, 3, 2, 1, 1), 0)).toEqual([["p0", "p1"], 3]);
    expect(names(lacking(2, 2, 1, 1, 1), 0.4)).toEqual([["p0", "p1", "p2"], 2]);
    expect(names(lacking(1), 0.9)).toEqual([["p0"], 0]);
    expect(names(lacking(1, 1), 1)).toEqual([[], 0]);
    expect(names(lacking(5, 1), 1)).toEqual([["p0"], 0]);
    expect(names([], null)).toEqual([[], 0]);
  });
  it("전역 지침과 같은 파일은 프로젝트 전용 내용에서 뺀다", () => {
    const linked = instructions({ files: [instructionFile("/work/a/CLAUDE.md", { sameAsGlobal: true })] });
    expect(merged(tool({ projects: [project("/work/a", { instructions: linked })] }, at("/work/a", 3))).F3).toMatchObject({ status: "scored", value: 0 });
  });

  describe("대상과 주 사용 도구는 세션 수가 아니라 일한 날 수로 정한다(규칙 2.0.0)", () => {
    it("같은 날의 세션 다섯도 하루로 센다", () => {
      expect(merged(tool({ projects: [project("/work/a")] }, sameDay("/work/a", 5))).F3).toMatchObject({ status: "scored", value: 0, evidence: { targets: 1 } });
    });
    it("세션 하나로 사흘을 일해도 대상이다", () => {
      expect(merged(tool({ projects: [project("/work/a")] }, [spanning("/work/a", 3)])).F3).toMatchObject({ status: "scored", value: 0, evidence: { targets: 1 } });
    });
    it("같은 날과 다른 날에 여러 도구를 써도 대상 프로젝트는 하나다", () => {
      const claude = tool({ projects: [project("/work/a")] }, at("/work/a", 2));
      const codex = codexTool({ projects: [codexProject("/work/a")] }, at("/work/a", 2));
      expect(merged(claude, codex).F3).toMatchObject({ status: "scored", value: 0, evidence: { targets: 1 } });
      const apart = codexTool({ projects: [codexProject("/work/a")] }, at("/work/a", 1, 2));
      expect(merged(claude, apart).F3).toMatchObject({ status: "scored", evidence: { targets: 1 } });
    });
    it("세션 분할과 무관하게 사흘과 하루의 비율로 계산한다", () => {
      // 짝 2차의 반례. Claude Code는 지침을 두고 사흘을 세션 하나로, Codex는 지침 없이 하루에 세션 둘을 열었다
      const claude = tool({ projects: [withGuide("/work/a")] }, [spanning("/work/a", 3)]);
      const codex = codexTool({ projects: [codexProject("/work/a")] }, sameDay("/work/a", 2));
      expect(merged(claude, codex).F3).toMatchObject({ status: "scored", value: 3 / 4 });
      const split = tool({ projects: [withGuide("/work/a")] }, at("/work/a", 3));
      expect(merged(split, codex).F3).toMatchObject({ status: "scored", value: 3 / 4 });
    });
  });

  describe("지침은 그 프로젝트에서 주로 쓴 도구마다 본다", () => {
    const claudeOnly = (root: string) => [withGuide(root)];
    it("대상은 도구를 합쳐 세고, 그 프로젝트에서 사흘 이상 일한 도구마다 그 도구가 읽는 지침이 있어야 한다", () => {
      const claude = tool({ projects: claudeOnly("/work/a") }, at("/work/a", 3));
      const codex = codexTool({ projects: [codexProject("/work/a")] }, at("/work/a", 3));
      const result = merged(claude, codex);
      expect(result.F3).toMatchObject({ status: "scored", value: 0.5, evidence: { targets: 1, withInstructions: 0 } });
      expect(result.missingInstructions).toEqual([{ normRoot: "/work/a", name: "a", tools: ["codex"], days: 3 }]);
    });
    it("20일을 쓴 도구와 하루를 쓴 도구를 일수에 맞게 반영한다", () => {
      const claude = tool({ projects: claudeOnly("/work/a") }, at("/work/a", 20));
      const codex = codexTool({ projects: [codexProject("/work/a")] }, at("/work/a", 1));
      expect(merged(claude, codex).F3).toMatchObject({ status: "scored", value: 20 / 21 });
    });
    it("사흘 미만도 일수에 따라 가중하고 같은 일수면 같은 비중이다", () => {
      const more = merged(tool({ projects: claudeOnly("/work/a") }, at("/work/a", 2)), codexTool({ projects: [codexProject("/work/a")] }, at("/work/a", 1, 2)));
      expect(more.F3).toMatchObject({ status: "scored", value: 2 / 3 });
      const tie = merged(tool({ projects: claudeOnly("/work/a") }, at("/work/a", 2)), codexTool({ projects: [codexProject("/work/a")] }, at("/work/a", 2, 2)));
      expect(tie.F3).toMatchObject({ status: "scored", value: 0.5 });
      expect(tie.missingInstructions).toEqual([{ normRoot: "/work/a", name: "a", tools: ["codex"], days: 2 }]);
    });
    it("그 도구의 셋팅 사실에 그 프로젝트가 없으면 그 도구의 지침은 없는 것이다", () => {
      const result = merged(tool({ projects: claudeOnly("/work/a") }, at("/work/a", 3)), codexTool({ projects: [] }, at("/work/a", 3)));
      expect(result.missingInstructions).toEqual([{ normRoot: "/work/a", name: "a", tools: ["codex"], days: 3 }]);
    });
    it("Codex가 주로 쓴 도구이면 Codex가 읽는 프로젝트 지침을 본다. 읽지 않은 프로젝트의 것은 없는 것이다(설계 「5단계 3부 계획 전 결정」 7번)", () => {
      const claude = tool({ projects: claudeOnly("/work/a") }, at("/work/a", 3));
      expect(merged(claude, codexTool({ projects: [codexGuide("/work/a")] }, at("/work/a", 3))).F3).toMatchObject({ status: "scored", value: 1 });
      const unscanned = codexGuide("/work/a", [], { scanned: false });
      expect(merged(claude, codexTool({ projects: [unscanned] }, at("/work/a", 3))).missingInstructions).toEqual([{ normRoot: "/work/a", name: "a", tools: ["codex"], days: 3 }]);
      // 내용이 없는 지침 파일은 지침이 아니다
      const empty = codexProject("/work/a", { instructions: instructions({ files: [instructionFile("/work/a/AGENTS.md", { hasContent: false })] }) });
      expect(merged(claude, codexTool({ projects: [empty] }, at("/work/a", 3))).F3).toMatchObject({ status: "scored", value: 0.5 });
    });
    it("깃 저장소가 아닌 폴더는 Codex의 지침 파일이나 신뢰한 프로젝트의 .codex/config.toml이 있어도 프로젝트로 다룬다", () => {
      const folder = [project("/work/f", { kind: "folder" })];
      const codexOnly = (input: Partial<CodexProjectFact>) => mergedWith(folder, codexTool({ projects: [codexProject("/work/f", input)] }, at("/work/f", 3)));
      expect(codexOnly({ configStatus: "missing" }).F3).toMatchObject({ status: "unmeasured", reason: "not_applicable" });
      for (const configStatus of ["ok", "unparsable", "unreadable"] as const) expect(codexOnly({ configStatus }).F3).toMatchObject({ status: "scored", value: 0, evidence: { targets: 1 } });
      // 지침 파일을 읽지 못한 폴더도 프로젝트로 다루지만, 지침이 없는지는 모르므로 0이 아니라 unreadable이다(규칙 2.0.0)
      expect(codexOnly({ configStatus: null, trust: "untrusted", instructions: instructions({ unreadable: ["/work/f/AGENTS.md"] }) }).F3).toMatchObject({ status: "unmeasured", reason: "unreadable", evidence: { unreadTargets: 1 } });
    });
  });
});

describe("F4 전역과 프로젝트 지침이 겹치지 않는다", () => {
  const GLOBAL = written("/home/u/.claude/CLAUDE.md", ["g1", "g2", "g3", "g4"]);
  const withLines = (root: string, lineHashes: string[], input: Partial<ProjectFact> = {}) => project(root, { instructions: written(`${root}/CLAUDE.md`, lineHashes), ...input });

  it("전역 지침의 줄 가운데 프로젝트 지침에 다시 나오는 몫이고, 프로젝트 가운데 가장 큰 값이다", () => {
    const projects = [withLines("/work/a", ["g1", "x"]), withLines("/work/b", ["g1", "g2", "g3", "y"]), withLines("/work/c", [])];
    const result = merged(tool({ globalInstructions: GLOBAL, projects }));
    expect(result.F4).toEqual({ status: "scored", value: 0.75, evidence: { comparedProjects: 3, globalLines: 4, overlappingLines: 3 } });
    expect(result.worstOverlap).toEqual({ tool: "claude-code", normRoot: "/work/b", name: "b" });
  });
  it("가장 많이 겹치는 프로젝트에도 폴더 이름을 함께 싣는다", () => {
    const mixed = withLines("C:/Work/MyApp", ["g1"], { normRoot: "c:/work/myapp", cwds: ["c:/work/myapp"] });
    expect(merged(tool({ globalInstructions: GLOBAL, projects: [mixed] })).worstOverlap).toEqual({ tool: "claude-code", normRoot: "c:/work/myapp", name: "MyApp" });
  });
  it("세션을 세지 않는다. 점수 구간에 쓰지 않은 프로젝트의 지침도 견준다", () => {
    expect(merged(tool({ globalInstructions: GLOBAL, projects: [withLines("/work/idle", ["g1", "g2", "g3", "g4"])] })).F4).toMatchObject({ status: "scored", value: 1 });
  });
  it("지금 PC에 없는 작업 폴더, 프로젝트로 보지 않는 폴더, 견줄 지침이 없는 프로젝트는 뺀다", () => {
    const sameFile = instructions({ files: [instructionFile("/work/link/CLAUDE.md", { sameAsGlobal: true })] });
    const projects = [withLines("/work/a", ["g1"]), withLines("/home/u", ["g1", "g2", "g3"], { excluded: true }), project("/work/none"), project("/work/link", { instructions: sameFile }), project("/work/gone", { exists: false })];
    const result = merged(tool({ globalInstructions: GLOBAL, projects }));
    expect(result.F4).toEqual({ status: "scored", value: 0.25, evidence: { comparedProjects: 1, globalLines: 4, overlappingLines: 1 } });
  });
  it("가장 큰 값이 같은 프로젝트가 여럿이면 정규화한 뿌리가 앞선 것을 가리킨다", () => {
    const projects = [withLines("/work/b", ["g1", "g2"]), withLines("/work/a", ["g3", "g4"])];
    expect(merged(tool({ globalInstructions: GLOBAL, projects })).worstOverlap).toEqual({ tool: "claude-code", normRoot: "/work/a", name: "a" });
  });
  it("한쪽 지침이 없거나 전역 지침에 견줄 줄이 없으면 not_applicable이다", () => {
    const NA = { status: "unmeasured", reason: "not_applicable" };
    expect(merged(tool({ projects: [withLines("/work/a", ["g1"])] })).F4).toMatchObject(NA);
    expect(merged(tool({ globalInstructions: GLOBAL, projects: [project("/work/a")] })).F4).toMatchObject(NA);
    expect(merged(tool({ globalInstructions: GLOBAL })).F4).toMatchObject(NA);
    expect(merged(tool({ globalInstructions: written("/home/u/.claude/CLAUDE.md", []), projects: [withLines("/work/a", ["g1"])] })).F4).toMatchObject(NA);
    expect(merged(tool({ globalInstructions: GLOBAL })).F4).toEqual({ status: "unmeasured", reason: "not_applicable", evidence: { comparedProjects: 0, globalLines: 4, overlappingLines: 0 } });
    expect(merged().F4).toEqual({ status: "unmeasured", reason: "not_applicable", evidence: { comparedProjects: 0, globalLines: 0, overlappingLines: 0 } });
    expect(merged().worstOverlap).toBeNull();
  });
  it.each([
    ["전역 지침 파일", { globalInstructions: { ...GLOBAL, unreadable: ["/home/u/.claude/rules/x.md"] } }],
    ["전역 규칙 폴더의 목록", { globalInstructions: { ...GLOBAL, unreadableDirs: ["/home/u/.claude/rules"] } }],
    ["프로젝트 지침 파일", { globalInstructions: GLOBAL, projects: [withLines("/work/a", ["g1"]), project("/work/b", { instructions: instructions({ unreadable: ["/work/b/CLAUDE.md"] }) })] }],
    ["프로젝트 규칙 폴더의 목록", { globalInstructions: GLOBAL, projects: [withLines("/work/a", ["g1"], {}), project("/work/b", { instructions: instructions({ unreadableDirs: ["/work/b/.claude/rules"] }) })] }],
  ] as [string, Partial<ClaudeSetupFacts>][])("견주는 것을 하나라도 읽지 못하면 보이는 것이 있어도 unreadable이다: %s", (_name, setup) => {
    const result = merged(tool(setup));
    expect(result.F4).toEqual({ status: "unmeasured", reason: "unreadable", evidence: { comparedProjects: null, globalLines: null, overlappingLines: null } });
    expect(result.worstOverlap).toBeNull();
  });
  it("읽지 못한 것이 견줄 것이 없는 까닭보다 앞선다", () => {
    const setup = { projects: [project("/work/b", { instructions: instructions({ unreadable: ["/work/b/CLAUDE.md"] }) })] };
    expect(merged(tool(setup)).F4).toMatchObject({ status: "unmeasured", reason: "unreadable" });
  });
  it("도구가 여럿이면 도구마다 제 전역 지침과 제 프로젝트 지침을 견주어 가장 큰 값을 낸다", () => {
    const claude = tool({ globalInstructions: GLOBAL, projects: [withLines("/work/a", ["g1"])] });
    const codex = codexTool({ globalInstructions: written("/home/u/.codex/AGENTS.md", ["c1", "c2"]), projects: [codexGuide("/work/a", ["c1", "c2"])] });
    const result = merged(claude, codex);
    expect(result.F4).toEqual({ status: "scored", value: 1, evidence: { comparedProjects: 2, globalLines: 2, overlappingLines: 2 } });
    // Codex의 프로젝트 사실에는 이름이 없어 프로젝트 목록의 이름을 쓴다
    expect(result.worstOverlap).toEqual({ tool: "codex", normRoot: "/work/a", name: "a" });
    expect(merged(claude, codexTool()).F4).toMatchObject({ status: "scored", value: 0.25 });
  });
  it("Codex는 전역과 같은 파일도 견준다. 목록에 없는 Codex 프로젝트의 이름은 정규화한 뿌리다(설계 「5단계 3부 계획 전 결정」 8번)", () => {
    const global = written("/home/u/.codex/AGENTS.md", ["c1", "c2"]);
    const same = codexProject("/work/z", { instructions: instructions({ files: [instructionFile("/home/u/.codex/AGENTS.md")], lineHashes: ["c1"] }) });
    expect(mergedWith([], codexTool({ globalInstructions: global, projects: [same] }))).toMatchObject({ F4: { status: "scored", value: 0.5 }, worstOverlap: { tool: "codex", normRoot: "/work/z", name: "/work/z" } });
  });
  it("Claude Code의 프로젝트 설정이 전역 지침을 뺐으면 그 프로젝트에서는 겹칠 것이 없다(짝 17차)", () => {
    const measure = (globalInstructions: ReturnType<typeof instructions> | null) => merged(tool({ globalInstructions: GLOBAL, projects: [withLines("/work/a", ["g1", "g2"], { globalInstructions })] })).F4;
    expect(measure(null)).toMatchObject({ status: "scored", value: 0.5 });
    expect(measure(written("/home/u/.claude/rules/a.md", ["g1", "g3", "g4"]))).toMatchObject({ status: "scored", value: 1 / 3 });
    expect(measure(instructions())).toMatchObject({ status: "unmeasured", reason: "not_applicable" });
  });
  it("제미나이는 프로젝트마다 거기서 함께 실리는 전역 지침과 견준다(짝 16차)", () => {
    const outside = written("/home/u/.gemini/GEMINI.md", ["g1", "g2"]);
    const own = written("/home/u/.gemini/AGENTS.md", ["g1", "g2", "a1", "a2"]);
    const inProject = (root: string, lines: string[], globalInstructions: ReturnType<typeof instructions> | null) => geminiProject(root, { instructions: written(`${root}/GEMINI.md`, lines), globalInstructions });
    const measure = (globalInstructions: ReturnType<typeof instructions> | null) => mergedWith([], geminiTool({ globalInstructions: outside, projects: [inProject("/work/a", ["g1", "a1", "a2"], globalInstructions), inProject("/work/b", ["a1", "a2"], null)] }));
    expect(measure(null)).toMatchObject({ F4: { status: "scored", value: 1 / 2, evidence: { comparedProjects: 2, globalLines: 2, overlappingLines: 1 } }, worstOverlap: { normRoot: "/work/a" } });
    expect(measure(own)).toMatchObject({ F4: { status: "scored", value: 3 / 4, evidence: { comparedProjects: 2, globalLines: 4, overlappingLines: 3 } }, worstOverlap: { normRoot: "/work/a" } });
    expect(measure({ ...outside, loading: "more" })).toMatchObject({ F4: { status: "unmeasured", reason: "unreadable" }, worstOverlap: null });
    // 신뢰를 몰라 지침을 싣지 않는 폴더에서 전역 지침 가운데 어느 것이 실리는지 모르는 것은 견주는 데 상관없다(짝 17차)
    const maybe = mergedWith([], geminiTool({ globalInstructions: outside, projects: [geminiProject("/work/a", { globalInstructions: instructions({ loading: "some" }) }), inProject("/work/b", ["g1"], null)] }));
    expect(maybe).toMatchObject({ F4: { status: "scored", value: 1 / 2, evidence: { comparedProjects: 1, globalLines: 2, overlappingLines: 1 } }, worstOverlap: { normRoot: "/work/b" } });
    // 다른 프로젝트에서만 실리는 전역 지침의 줄은 겹친 것이 아니다
    const apart = mergedWith([], geminiTool({ globalInstructions: outside, projects: [inProject("/work/a", ["g1"], own), inProject("/work/b", ["a1", "a2"], null)] }));
    expect(apart).toMatchObject({ F4: { status: "scored", value: 1 / 4, evidence: { comparedProjects: 2, globalLines: 4, overlappingLines: 1 } }, worstOverlap: { normRoot: "/work/a" } });
    // 그 프로젝트에서 실리는 전역 지침이 없으면 견줄 것이 없다. 줄 수는 어느 묶음에 있든 한 번 센다
    expect(mergedWith([], geminiTool({ globalInstructions: outside, projects: [inProject("/work/a", ["g1"], instructions())] })).F4).toEqual({ status: "unmeasured", reason: "not_applicable", evidence: { comparedProjects: 0, globalLines: 2, overlappingLines: 0 } });
    expect(mergedWith([], geminiTool({ globalInstructions: outside, projects: [geminiProject("/work/a", { globalInstructions: own })] })).F4).toMatchObject({ reason: "not_applicable", evidence: { globalLines: 4 } });
  });
  it("Codex의 지침을 하나라도 읽지 못하면 Claude Code의 것이 다 보여도 unreadable이다", () => {
    const claude = tool({ globalInstructions: GLOBAL, projects: [withLines("/work/a", ["g1"])] });
    expect(merged(claude, codexTool({ globalInstructions: instructions({ unreadable: ["/home/u/.codex/AGENTS.md"] }) })).F4).toMatchObject({ status: "unmeasured", reason: "unreadable" });
    expect(merged(claude, codexTool({ projects: [codexProject("/work/a", { instructions: instructions({ unreadableDirs: ["/work/a"] }) })] })).F4).toMatchObject({ status: "unmeasured", reason: "unreadable" });
  });
});

describe("F5 같은 이름 스킬이 한 곳에만 있다", () => {
  const f5 = (setup: Partial<ClaudeSetupFacts>) => fitToolRules(tool(setup)).F5;
  const inProject = (name: string, root: string, input = {}) => skill(name, { scope: "project", projectRoot: root, path: `${root}/.claude/skills/${name}`, ...input });

  it("남는 사본의 점수 합을 스킬 종 수로 나눈다. 내용이 모두 같으면 하나에 1점, 다르면 2점이다", () => {
    const skills = [
      skill("same"),
      inProject("same", "/work/a"),
      inProject("same", "/work/b"),
      skill("differs"),
      inProject("differs", "/work/a", { contentHash: "other" }),
      skill("single"),
      inProject("only-project", "/work/a"),
    ];
    expect(f5({ skills })).toEqual({ status: "scored", value: 1, evidence: { differingCopies: 1, identicalCopies: 2, skillKinds: 4 } });
  });
  it("내용 지문을 만들지 못한 사본이 있으면 견줄 수 없으므로 2점으로 친다", () => {
    expect(f5({ skills: [skill("x"), inProject("x", "/work/a", { contentHash: null })] })).toMatchObject({ status: "scored", value: 2, evidence: { differingCopies: 1, identicalCopies: 0 } });
    expect(f5({ skills: [skill("x", { contentHash: null }), inProject("x", "/work/a", { contentHash: null })] })).toMatchObject({ status: "scored", value: 2 });
  });
  it("링크와 실제 경로가 같은 위치는 사본이 아니다. 종에는 든다", () => {
    const skills = [
      skill("linked"),
      inProject("linked", "/work/a", { isLink: true, realPath: "/home/u/.claude/skills/linked" }),
      skill("alias", { realPath: "/store/alias" }),
      inProject("alias", "/work/a", { realPath: "/store/alias" }),
      inProject("link-only", "/work/a", { isLink: true, realPath: "/store/link-only" }),
    ];
    expect(f5({ skills })).toEqual({ status: "scored", value: 0, evidence: { differingCopies: 0, identicalCopies: 0, skillKinds: 3 } });
  });
  it("플러그인이 넣은 스킬은 사본으로도 종으로도 세지 않는다", () => {
    const fromPlugin = skill("p:same", { scope: "plugin", pluginId: "p@m", path: "/home/u/.claude/plugins/cache/p/skills/same" });
    expect(f5({ skills: [skill("same"), fromPlugin, skill("same", { scope: "plugin", pluginId: "q@m", path: "/q/skills/same" })] })).toMatchObject({ status: "scored", value: 0, evidence: { skillKinds: 1 } });
    expect(f5({ skills: [fromPlugin] })).toMatchObject({ status: "unmeasured", reason: "not_applicable" });
  });
  it("꺼 둔 스킬도 놓여 있는 사본이다", () => {
    expect(f5({ skills: [skill("x", { enabled: false }), inProject("x", "/work/a")] })).toMatchObject({ status: "scored", value: 1 });
  });
  it("스킬 종 수가 0이면 not_applicable이다", () => {
    expect(f5({})).toEqual({ status: "unmeasured", reason: "not_applicable", evidence: { differingCopies: 0, identicalCopies: 0, skillKinds: 0 } });
  });
  it("사용자나 프로젝트의 스킬 폴더의 목록을 읽지 못했으면 보이는 스킬에 남는 사본이 없어도 unreadable이다", () => {
    const unread = { status: "unmeasured", reason: "unreadable", evidence: { differingCopies: null, identicalCopies: null, skillKinds: null } };
    expect(f5({ skills: [skill("x")], unreadableSkillPlaces: { user: false, projects: ["/work/a"], plugins: [] } })).toEqual(unread);
    expect(f5({ unreadableSkillPlaces: { user: true, projects: [], plugins: [] } })).toEqual(unread);
  });
  it("플러그인의 스킬을 찾는 폴더는 상관없다. 플러그인이 넣은 사본은 처음부터 세지 않는다", () => {
    expect(f5({ skills: [skill("x")], unreadableSkillPlaces: { user: false, projects: [], plugins: ["p@m"] } })).toMatchObject({ status: "scored", value: 0 });
  });
});

describe("F6 전역과 프로젝트 설정이 부딪히지 않는다", () => {
  const withSettings = (root: string, permissionConflicts: number, input: Partial<ProjectFact> = {}) => project(root, { hasSettings: true, settingsStatus: "ok", permissionConflicts, ...input });

  it("목록의 프로젝트마다 사용자 설정과 부딪히는 쌍의 수를 더한다", () => {
    const projects = [withSettings("/work/a", 2), withSettings("/work/b", 0), project("/work/c", { hasLocalSettings: true, localSettingsStatus: "ok", permissionConflicts: 1 }), project("/work/none")];
    expect(merged(tool({ projects })).F6).toEqual({ status: "scored", value: 3, evidence: { conflicts: 3, projectsWithSettings: 3 } });
  });
  it("목록의 프로젝트 어디에도 프로젝트 설정과 로컬 설정이 없으면 not_applicable이다", () => {
    const NA = { status: "unmeasured", reason: "not_applicable", evidence: { conflicts: 0, projectsWithSettings: 0 } };
    expect(merged(tool({ projects: [project("/work/a")] })).F6).toEqual(NA);
    expect(merged(tool()).F6).toEqual(NA);
    expect(merged().F6).toEqual(NA);
  });
  it("사용자 설정이 없어도 프로젝트 쪽 설정이 있으면 잰다. 부딪히는 쌍은 없다", () => {
    const settings = { ...facts().settings, user: "missing" as const };
    expect(merged(tool({ settings, projects: [withSettings("/work/a", 0)] })).F6).toMatchObject({ status: "scored", value: 0 });
  });
  it.each([
    ["사용자 설정이 풀리지 않는다", { settings: { ...facts().settings, user: "unparsable" }, projects: [withSettings("/work/a", 0)] }],
    ["사용자 설정을 열지 못한다", { settings: { ...facts().settings, user: "unreadable" } }],
    ["프로젝트 설정", { projects: [withSettings("/work/a", 1), withSettings("/work/b", 0, { settingsStatus: "unparsable" })] }],
    ["로컬 설정", { projects: [withSettings("/work/a", 1, { hasLocalSettings: true, localSettingsStatus: "unreadable" })] }],
  ] as [string, Partial<ClaudeSetupFacts>][])("견주는 설정 파일을 하나라도 읽지 못하면 unreadable이다: %s", (_name, setup) => {
    expect(merged(tool(setup)).F6).toEqual({ status: "unmeasured", reason: "unreadable", evidence: { conflicts: null, projectsWithSettings: null } });
  });
  it("관리 정책 파일은 처음부터 견주지 않는다. 읽지 못해도 잰다", () => {
    const settings = { ...facts().settings, managedParts: [{ path: "/etc/claude-code/managed-settings.json", status: "unreadable" as const }] };
    expect(merged(tool({ settings, projects: [withSettings("/work/a", 1)] })).F6).toMatchObject({ status: "scored", value: 1 });
  });
  it("Codex는 견줄 권한 규칙이 없어 Claude Code만 센다. Codex의 설정을 읽지 못해도 잰다(설계 「5단계 계획 전 결정」 5번)", () => {
    const claude = tool({ projects: [withSettings("/work/a", 2)] });
    expect(merged(claude, codexTool({ projects: [codexProject("/work/a", { configStatus: "ok" })] })).F6).toEqual({ status: "scored", value: 2, evidence: { conflicts: 2, projectsWithSettings: 1 } });
    expect(merged(claude, codexTool({ config: "unreadable" })).F6).toMatchObject({ status: "scored", value: 2 });
    expect(merged(codexTool({ config: "unreadable" })).F6).toEqual({ status: "unmeasured", reason: "not_applicable", evidence: { conflicts: 0, projectsWithSettings: 0 } });
  });
});
