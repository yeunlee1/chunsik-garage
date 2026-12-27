// 셋팅 단계의 재료를 하나씩 시험한다. 사용자가 맞춘 도구를 쓴 날의 주인 가리기, S6, 지침 사실, 안전장치, 관문 효율, CLI 사용일(규칙 2.0.0, 짝 3·4차)
import { describe, expect, it } from "vitest";
import { fnv1a64 } from "../../src/adapters/common/hash.ts";
import { hookFingerprint } from "../../src/adapters/common/hook-fingerprint.ts";
import { makeWindows } from "../../src/adapters/common/dates.ts";
import { CLAUDE_COVERAGE } from "../../src/adapters/claude/observation.ts";
import { CODEX_COVERAGE } from "../../src/adapters/codex/observation.ts";
import { GEMINI_COVERAGE } from "../../src/adapters/gemini/observation.ts";
import { geminiMcpServerCandidates } from "../../src/adapters/gemini/parser.ts";
import type { ToolSetup } from "../../src/core/metrics/setup.ts";
import { projectUsage, projectLookup } from "../../src/core/projects.ts";
import { unread } from "../../src/core/readability.ts";
import { cliDays, codexReadKey, codexReadKeys, codexSkillPlace, customUse, gateEfficiency, GEMINI_BUILTIN_SKILLS, instructionFacts, LEGACY_SHARED_HOOK, s6, safeguardFacts, stageOf, useObservationComplete, type StageFacts } from "../../src/core/stage.ts";
import { skillReadKeyText } from "../../src/adapters/codex/parser.ts";
import { stageConditionText } from "../../src/core/copy/next-grade.ts";
import { globalInstructionPresence } from "../../src/core/metrics/setup.ts";
import { toolTotals } from "../../src/core/totals.ts";
import type { InstructionSet } from "../../src/scan/instructions.ts";
import type { ClaudeSetupFacts, CodexSetupFacts, GeminiSetupFacts } from "../../src/scan/types.ts";
import { codexFacts, codexPlugin, codexProject, EVERYWHERE, facts, geminiFacts, geminiProject, hookOwner, instructionFile, instructions, instructionText, mcpServer, NEAR_GUIDE, onlyAt, plugin, project, SHORT_GUIDE, skill } from "../helpers/facts.ts";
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
const gemini = (setup: Partial<GeminiSetupFacts>, sessions: SummaryInput[] = []): { setup: ToolSetup; summaries: ReturnType<typeof summary>[] } => {
  const summaries = sessions.map((s) => summary({ tool: "gemini", ...s }));
  return { setup: { tool: "gemini", totals: toolTotals(summaries, windows, ["run_shell_command"]), coverage: GEMINI_COVERAGE, setup: geminiFacts(setup), highestVersion: null }, summaries };
};
const on = (date: string, cell: SummaryInput["days"] extends Record<string, infer D> | undefined ? D : never): SummaryInput => ({ days: { [date]: { responses: 1, ...cell } } });

describe("옛 공통 훅 명령", () => {
  it("상수는 그 명령의 지문과 같다", () => {
    expect(LEGACY_SHARED_HOOK).toBe(hookFingerprint('"${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.cmd" session-start'));
  });
});

describe("사용자가 맞춘 도구를 쓴 날", () => {
  it("슬래시 입력과 실패한 호출의 귀속만으로는 성공을 확인할 수 없다", () => {
    const sessions = [
      on("2026-11-09", { skillSignals: { helper: { slash: 1 } } }),
      on("2026-11-10", { skillSignals: { helper: { attribution: 1, tool: 1 } } }),
      on("2026-11-11", { skillSignals: { helper: { attribution: 1 } }, skillSuccesses: { helper: 1 } }),
      on("2026-11-12", { skillSignals: { helper: { injected: 1 } } }),
    ];
    expect(customUse([claude({ skills: [skill("helper")] }, sessions)], windows, SELF).days.skills).toEqual(["2026-11-11", "2026-11-12"]);
  });
  it("claude.ai 연결은 기록에서 만들어진 것이라 셋팅 증거로 세지 않는다. 설정 파일의 서버만 센다(짝 4차)", () => {
    const servers = [mcpServer("claude.ai Gmail", { scope: "claude-ai", recordNames: ["claude.ai Gmail", "claude_ai_Gmail"] }), mcpServer("ctx")];
    const use = customUse([claude({ mcpServers: servers }, [on("2026-11-10", { mcpSuccesses: { claude_ai_Gmail: 1 } }), on("2026-11-11", { mcpSuccesses: { ctx: 1 } })])], windows, SELF);
    expect(use.days.mcp).toEqual(["2026-11-11"]);
  });
  it("이 도구의 이름(aq)을 가진 스킬은 누가 깔았든 자기 것으로 보고 세지 않는다(정비 후보의 자기 가리기와 같은 기준). 남의 스킬은 센다", () => {
    const skills = [skill("aq", { scope: "plugin", pluginId: "chunsik-garage@chunsik-garage" }), skill("aq", { path: "/home/u/.claude/skills/aq-copy", realPath: "/home/u/.claude/skills/aq-copy" }), skill("helper")];
    const use = customUse([claude({ skills }, [on("2026-11-10", { skillSignals: { aq: { tool: 1 } }, skillSuccesses: { aq: 1 } }), on("2026-11-11", { skillSignals: { helper: { tool: 1 } }, skillSuccesses: { helper: 1 } })])], windows, SELF);
    expect(use.days.skills).toEqual(["2026-11-11"]);
  });
  it("Codex는 읽은 SKILL.md의 자리와 출력에 나온 머리말 표지의 짝을 깐 스킬의 자리·표지와 맞춘다. 이름만 같은 다른 자리, 다른 스킬의 머리말, 깔지 않은 이름은 세지 않는다(짝 5·7차)", () => {
    const skills = [skill("helper-skill", { path: "/home/u/.codex/skills/helper" }), skill("linked", { path: "/home/u/.codex/skills/linked", realPath: "/home/u/dev/kit/skills/linked" })];
    const key = (path: string, name: string) => codexReadKey(codexSkillPlace(path)!, name);
    const use = customUse(
      [
        codex({ skills }, [
          // 머리말 이름이 폴더 이름과 달라도 깐 스킬의 이름이면 그 스킬이다
          on("2026-11-10", { skillReads: { [key("C:/Users/u/.codex/skills/helper", "helper-skill")]: 1 } }),
          on("2026-11-11", { skillReads: { [key("/uninstalled/skills/helper", "helper")]: 2, [key("/home/u/.codex/skills/stranger", "stranger")]: 3, [key("/home/u/.codex/skills/helper", "other")]: 1 } }),
          on("2026-11-12", { skillReads: { [key("D:/dev/kit/skills/linked", "linked")]: 1 } }),
        ]),
      ],
      windows,
      SELF,
    );
    // 자리는 끝 셋만 견준다. 연결로 깐 스킬은 연결을 푼 실제 자리로 읽어도 그 스킬이다
    expect(use.days.skills).toEqual(["2026-11-10", "2026-11-12"]);
    expect([codexSkillPlace("/home/u/.codex/skills/helper"), codexSkillPlace("/home/u/.codex/skills/team/review"), codexSkillPlace("/home/u/.codex/helper"), codexSkillPlace("helper")]).toEqual([".codex/skills/helper", "skills/team/review", null, null]);
    expect(codexReadKey(".codex/skills/helper", "helper")).toBe(fnv1a64(skillReadKeyText(".codex/skills/helper", "helper")));
  });
  it("머리말 이름이 있는 Codex 스킬은 폴더 이름의 머리말을 그 스킬로 보지 않는다(짝 8차)", () => {
    const skills = [skill("release-notes", { path: "/home/u/.codex/skills/folder-alias" })];
    const key = (name: string) => codexReadKey(codexSkillPlace("/home/u/.codex/skills/folder-alias")!, name);
    const use = customUse([codex({ skills }, [on("2026-11-10", { skillReads: { [key("folder-alias")]: 1 } }), on("2026-11-11", { skillReads: { [key("release-notes")]: 1 } })])], windows, SELF);
    expect(use.days.skills).toEqual(["2026-11-11"]);
  });
  it("머리말의 표지를 모르는 Codex 스킬은 어떤 읽기와도 맞지 않는다. 이름이 없는 스킬의 표지는 설명 글의 지문이라 폴더 이름의 머리말과 맞지 않는다(짝 13차)", () => {
    const path = "/home/u/.codex/skills/reply";
    const keyOf = (mark: string) => codexReadKey(codexSkillPlace(path)!, mark);
    const keys = (headerMarks: { name: string; whole: string } | null) => codexReadKeys(skill("reply", { path, headerMarks }));
    // 이름이 있으면 설명까지 이은 표지의 열쇠도 그 스킬의 것이다(짝 14차)
    expect([keys(null), keys({ name: "|abc", whole: "|abc" }), keys({ name: "team:reply", whole: "team:reply|abc" })]).toEqual([[], [keyOf("|abc")], [keyOf("team:reply"), keyOf("team:reply|abc")]]);
  });
  it("Gemini CLI는 activate_skill 성공을 스킬 사용으로 센다. 내장 스킬과 이 도구의 스킬 이름은 빼고, 설치 목록은 보지 않는다(짝 5차)", () => {
    const sessions = [on("2026-11-10", { skillSignals: { "skill-creator": { tool: 1 } } }), on("2026-11-11", { skillSignals: { aq: { tool: 1 } } }), on("2026-11-12", { skillSignals: { "team-style": { tool: 1 } } })];
    const use = customUse([gemini({}, sessions)], windows, SELF);
    expect(use.days.skills).toEqual(["2026-11-12"]);
    expect(use.ambiguousSkillDays).toBe(1);
    expect(GEMINI_BUILTIN_SKILLS).toEqual(["antigravity-support", "skill-creator"]);
  });
  it("Gemini CLI에서 꺼 둔 스킬의 지난 사용은 세지 않는다. 프로젝트에서 끈 것은 그 프로젝트의 세션에서만 꺼져 있고, 이름은 대소문자를 가리지 않는다(짝 16차)", () => {
    const used = { skillSignals: { "Team-Style": { tool: 1 } } };
    const sessions: SummaryInput[] = [
      { cwd: "/work/a", ...on("2026-11-10", used) },
      { cwd: "/work/b", ...on("2026-11-11", used) },
      { cwd: null, ...on("2026-11-12", used) },
      { cwd: "/work/a", ...on("2026-11-08", { skillSignals: { aq: { tool: 1 } } }) },
    ];
    const lookup = (cwd: string | null) => (cwd === null ? null : project(cwd));
    const off = (names: string[], all = false) => ({ all, names });
    const use = (setup: Partial<GeminiSetupFacts>) => customUse([gemini(setup, sessions)], windows, SELF, lookup);
    const all = ["2026-11-10", "2026-11-11", "2026-11-12"];
    expect(use({}).days.skills).toEqual(all);
    expect(use({ skillsOff: off(["other"]) }).days.skills).toEqual(all);
    expect(use({ skillsOff: off(["team-style"]) }).days.skills).toEqual([]);
    expect(use({ skillsOff: off([], true) }).days.skills).toEqual([]);
    // 꺼 둔 이름이면 이 도구의 스킬 이름과 같아도 볼 것이 없다
    expect([use({}).ambiguousSkillDays, use({ skillsOff: off(["aq"]) }).ambiguousSkillDays]).toEqual([1, 0]);
    const inA = (skillsOff: ReturnType<typeof off> | null, outside = off([])) => use({ skillsOff: outside, projects: [geminiProject("/work/a", { skillsOff }), geminiProject("/work/b")] }).days.skills;
    expect(inA(null)).toEqual(all);
    expect(inA(off(["team-style"]))).toEqual(["2026-11-11", "2026-11-12"]);
    // 프로젝트의 값은 프로젝트 밖의 것까지 합친 것이다
    expect(inA(off([]), off([], true))).toEqual(["2026-11-10"]);
  });
  it("Gemini CLI의 서버 이름이 다른 서버 이름의 앞부분이면 더 긴 이름에 맞는 성공을 그 서버의 것으로 본다. 꺼 둔 서버도 보고, 다른 프로젝트의 서버는 보지 않는다", () => {
    const day = (date: string, ...tools: string[]): SummaryInput => {
      const mcpSuccesses: Record<string, number> = {};
      for (const name of tools) for (const server of geminiMcpServerCandidates(name)) mcpSuccesses[server] = (mcpSuccesses[server] ?? 0) + 1;
      return { cwd: "/work/a", days: { [date]: { responses: 1, mcpSuccesses } } };
    };
    const sessions = [day("2026-11-10", "mcp_team_local_lookup"), day("2026-11-11", "mcp_team_local_lookup", "mcp_team_search"), day("2026-11-12", "mcp_team_local_dev_lookup")];
    const lookup = (cwd: string | null) => (cwd === "/work/a" ? project("/work/a") : null);
    const use = (servers: ReturnType<typeof mcpServer>[], at: typeof lookup = lookup) => customUse([gemini({ mcpServers: servers }, sessions)], windows, SELF, at).days.mcp;
    const team = mcpServer("team");
    const off = (name: string, projectRoot: string | null = null) => mcpServer(name, { enabled: false, projectRoot, scope: projectRoot === null ? "user" : "project" });
    expect(use([team])).toEqual(["2026-11-10", "2026-11-11", "2026-11-12"]);
    expect(use([team, off("team_local")])).toEqual(["2026-11-11"]);
    // 긴 이름이 겹겹이 있어도 한 번만 뺀다
    expect(use([team, off("team_local"), off("team_local_dev")])).toEqual(["2026-11-11"]);
    expect(use([team, mcpServer("team_local")])).toEqual(["2026-11-10", "2026-11-11", "2026-11-12"]);
    expect(use([off("team"), mcpServer("team_local"), off("team_local_dev")])).toEqual(["2026-11-10", "2026-11-11"]);
    // 다른 프로젝트의 서버는 이 세션에서 켤 수 없었다. 어느 프로젝트인지 모르는 세션이면 그 서버의 것일 수 있다
    expect(use([team, off("team_local", "/work/b")])).toEqual(["2026-11-10", "2026-11-11", "2026-11-12"]);
    expect(use([team, off("team_local", "/work/b")], () => null)).toEqual(["2026-11-11"]);
    // 이름이 밑줄 자리에서 이어지지 않으면 다른 서버다
    expect(use([mcpServer("team"), off("teamwork")])).toEqual(["2026-11-10", "2026-11-11", "2026-11-12"]);
  });
  it("프로젝트 설정의 훅과 프로젝트 범위의 MCP 서버는 그 프로젝트의 세션에서만 사용자가 맞춘 것으로 센다(짝 5차)", () => {
    const fp = (command: string) => hookFingerprint(command)!;
    const hooks = { ...facts().hooks, commandOwners: [hookOwner("lint-a", { settings: onlyAt("/work/a") }), hookOwner("guard-all", { settings: EVERYWHERE })] };
    const servers = [mcpServer("db", { scope: "project", projectRoot: "/work/a" })];
    const cell = { responses: 1, hookSuccesses: { [fp("lint-a")]: 1 }, mcpSuccesses: { db: 1 } };
    const sessions: SummaryInput[] = [
      { cwd: "/work/a", days: { "2026-11-10": cell } },
      { cwd: "/work/b", days: { "2026-11-11": cell } },
      { cwd: "/work/b", days: { "2026-11-12": { responses: 1, hookSuccesses: { [fp("guard-all")]: 1 } } } },
    ];
    const roots: Record<string, string> = { "/work/a": "/work/a", "/work/b": "/work/b" };
    const lookup = (cwd: string | null) => (cwd !== null && cwd in roots ? project(roots[cwd]!) : null);
    const use = customUse([claude({ hooks, mcpServers: servers }, sessions)], windows, SELF, lookup);
    // 다른 프로젝트(b)에서 돈 같은 명령은 누가 둔 것인지 모른다. 사용자 설정의 명령은 어느 프로젝트에서든 사용자 것이다
    expect(use.days.hooks).toEqual(["2026-11-10", "2026-11-12"]);
    expect(use.unknownHookRuns).toBe(1);
    expect(use.days.mcp).toEqual(["2026-11-10"]);
  });
  it("몇 프로젝트에서만 켜진 플러그인의 훅은 그 프로젝트의 세션에서만 그 플러그인의 것이다(짝 6차)", () => {
    const fp = (command: string) => hookFingerprint(command)!;
    const hooks = { ...facts().hooks, commandOwners: [hookOwner("plugin-lint", { plugins: [{ id: "lint@m", places: onlyAt("/work/a") }] })] };
    const cell = { responses: 1, hookSuccesses: { [fp("plugin-lint")]: 1 } };
    const sessions: SummaryInput[] = [
      { cwd: "/work/a", days: { "2026-11-10": cell } },
      { cwd: "/work/b", days: { "2026-11-11": cell } },
    ];
    const lookup = (cwd: string | null) => (cwd === "/work/a" || cwd === "/work/b" ? project(cwd) : null);
    const use = customUse([claude({ hooks }, sessions)], windows, SELF, lookup);
    expect(use.days.hooks).toEqual(["2026-11-10"]);
    expect(use.unknownHookRuns).toBe(1);
  });
  it("전역에서 켰어도 그 프로젝트가 끈 플러그인의 훅은 그 프로젝트의 세션에서 그 플러그인의 것이 아니다(짝 7차)", () => {
    const fp = (command: string) => hookFingerprint(command)!;
    const hooks = { ...facts().hooks, commandOwners: [hookOwner("plugin-format", { plugins: [{ id: "fmt@m", places: { outside: true, except: ["/work/b"] } }] })] };
    const cell = { responses: 1, hookSuccesses: { [fp("plugin-format")]: 1 } };
    const sessions: SummaryInput[] = [
      { cwd: "/work/a", days: { "2026-11-10": cell } },
      { cwd: "/work/b", days: { "2026-11-11": cell } },
    ];
    const lookup = (cwd: string | null) => (cwd === "/work/a" || cwd === "/work/b" ? project(cwd) : null);
    const use = customUse([claude({ hooks }, sessions)], windows, SELF, lookup);
    expect(use.days.hooks).toEqual(["2026-11-10"]);
    expect(use.unknownHookRuns).toBe(1);
  });
  it("꺼 둔 MCP 서버는 지금 셋팅이 아니라 세지 않는다(짝 6차)", () => {
    const servers = [mcpServer("db", { enabled: false }), mcpServer("ctx")];
    const use = customUse([claude({ mcpServers: servers }, [on("2026-11-10", { mcpSuccesses: { db: 1 } }), on("2026-11-11", { mcpSuccesses: { ctx: 1 } })])], windows, SELF);
    expect(use.days.mcp).toEqual(["2026-11-11"]);
  });
  it("서버와 스킬은 세션의 프로젝트에서 지금 켜져 있는 것만 센다. 다른 프로젝트에서만 켠 것과 그 프로젝트가 끈 것은 세지 않고, 프로젝트를 모르는 세션은 프로젝트 밖의 켜짐으로 본다(짝 12차)", () => {
    const place = (name: string) => codexReadKey(codexSkillPlace(`/home/u/.codex/skills/${name}`)!, name);
    const used = (name: string) => ({ responses: 1, mcpSuccesses: { [name]: 1 }, skillReads: { [place(name)]: 1 }, skillSignals: { [name]: { injected: 1 } } });
    const sessions = (name: string): SummaryInput[] => ["/work/a", "/work/b", "/work/c", "/tmp/unknown"].map((cwd, index) => ({ cwd, days: { [`2026-11-0${index + 1}`]: used(name) } }));
    const lookup = (cwd: string | null) => (cwd?.startsWith("/work/") ? project(cwd) : null);
    const [A, B, C, UNKNOWN] = ["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04"];
    const days = (tool: typeof codex | typeof claude, enabledPlaces: { outside: boolean; except: string[] }, more: { scope?: "plugin" | "project"; projectRoot?: string } = {}) => {
      const enabled = enabledPlaces.outside || enabledPlaces.except.length > 0;
      const use = customUse([tool({ skills: [skill("db", { path: "/home/u/.codex/skills/db", enabled, enabledPlaces, ...more })], mcpServers: [mcpServer("db", { enabled, enabledPlaces, ...more })] }, sessions("db"))], windows, SELF, lookup);
      return [use.days.mcp, use.days.skills];
    };
    for (const tool of [codex, claude]) {
      expect(days(tool, { outside: true, except: [] })).toEqual([[A, B, C, UNKNOWN], [A, B, C, UNKNOWN]]);
      expect(days(tool, { outside: true, except: ["/work/a"] })).toEqual([[B, C, UNKNOWN], [B, C, UNKNOWN]]);
      expect(days(tool, { outside: false, except: ["/work/b"] })).toEqual([[B], [B]]);
      expect(days(tool, { outside: false, except: [] })).toEqual([[], []]);
    }
    for (const more of [{ scope: "plugin" }, { scope: "project", projectRoot: "/work/b" }] as const) {
      expect(days(codex, { outside: false, except: ["/work/b"] }, more)).toEqual([[B], [B]]);
      // Claude Code는 더해 연 폴더의 스킬과 그 폴더가 켠 플러그인도 싣는다. 다른 프로젝트의 것이라고 빼지 않는다
      expect(days(claude, { outside: false, except: ["/work/b"] }, more)).toEqual([[B], [A, B, C, UNKNOWN]]);
    }
    expect(days(claude, { outside: true, except: ["/work/a"] }, { scope: "plugin" })).toEqual([[B, C, UNKNOWN], [B, C, UNKNOWN]]);
  });
  it("이름을 모르는 Codex 스킬은 폴더 이름으로 쓴 날을 만들지 않는다. Claude Code의 폴더 이름은 스킬을 부르는 이름이라 그대로 센다(짝 12차)", () => {
    const key = codexReadKey(codexSkillPlace("/home/u/.codex/skills/reply")!, "reply");
    const days = (input: Parameters<typeof skill>[1]) => {
      const skills = [skill("reply", { path: "/home/u/.codex/skills/reply", ...input })];
      const cell = on("2026-11-10", { skillReads: { [key]: 1 }, skillSignals: { reply: { injected: 1 } } });
      return [codex, claude].map((tool) => customUse([tool({ skills }, [cell])], windows, SELF).days.skills.length);
    };
    expect([days({}), days({ readable: false }), days({ nameUnreadable: true })]).toEqual([[1, 1], [0, 1], [0, 1]]);
  });
  it("하위 세션은 띄운 세션의 프로젝트로 본다. 하위 폴더나 따로 뗀 작업 폴더에서 돌아도 같고, 부모 기록이 없으면 자기 작업 폴더로 본다(짝 13차)", () => {
    const fp = hookFingerprint("lint-a")!;
    const setup = { hooks: { ...facts().hooks, commandOwners: [hookOwner("lint-a", { settings: onlyAt("/work/a") })] }, mcpServers: [mcpServer("db", { scope: "project", projectRoot: "/work/a" })], skills: [skill("reply", { enabledPlaces: { outside: true, except: ["/work/a"] } })] };
    const lookup = (cwd: string | null) => (cwd === "/work/a" || cwd === "/work/b" ? project(cwd) : null);
    const cell = { responses: 1, hookSuccesses: { [fp]: 1 }, mcpSuccesses: { db: 1 }, skillSignals: { reply: { injected: 1 } } };
    const days = (parent: SummaryInput[], sub: SummaryInput) => {
      const use = customUse([claude(setup, [...parent, { kind: "sub", sessionId: "child", parentSessionId: "main", days: { "2026-11-10": cell }, ...sub }])], windows, SELF, lookup);
      return [use.days.hooks.length, use.days.mcp.length, use.days.skills.length];
    };
    const main = (cwd: string | null): SummaryInput => ({ sessionId: "main", cwd, days: { "2026-11-09": { responses: 1 } } });
    for (const cwd of ["/work/a", "/work/a/packages/one", "/work/a/.claude/worktrees/x", "/work/b", null]) expect(days([main("/work/a")], { cwd })).toEqual([1, 1, 0]);
    // 다른 프로젝트에서 띄웠으면 이 프로젝트의 폴더에서 돌아도 그 셋팅이 아니다
    expect(days([main("/work/b")], { cwd: "/work/a" })).toEqual([0, 0, 1]);
    // 프로젝트 밖(홈 폴더 같은 곳)에서 띄웠으면 하위 세션도 프로젝트 밖이다
    expect(days([main("/home/u")], { cwd: "/work/a" })).toEqual([0, 0, 1]);
    // 부모의 기록이나 작업 폴더를 모르면 자기 작업 폴더로 본다
    expect([days([], { cwd: "/work/a" }), days([], { cwd: "/work/a/packages/one" }), days([main(null)], { cwd: "/work/a" })]).toEqual([[1, 1, 0], [0, 0, 1], [1, 1, 0]]);
    // 하위 세션이 띄운 하위 세션(Codex)은 맨 위 부모까지 올라간다. 고리가 있어도 멈춘다
    expect(days([main("/work/a"), { kind: "sub", sessionId: "middle", parentSessionId: "main", cwd: "/elsewhere", days: {} }], { parentSessionId: "middle", cwd: "/elsewhere" })).toEqual([1, 1, 0]);
    expect(days([{ kind: "sub", sessionId: "loop", parentSessionId: "child", cwd: "/work/a", days: {} }], { parentSessionId: "loop", cwd: "/elsewhere" })).toEqual([1, 1, 0]);
  });
  it("확실한 날만 세라고 하면, 자기도 띄운 세션도 작업 폴더를 모르는 세션의 날을 뺀다. 프로젝트가 아닌 폴더는 아는 것이다(짝 16차)", () => {
    const cell = (date: string) => on(date, { mcpSuccesses: { db: 1 } });
    const summaries: SummaryInput[] = [
      { cwd: null, ...cell("2026-11-07") },
      { cwd: "/home/u", ...cell("2026-11-08") },
      { sessionId: "main", cwd: "/work/a", ...on("2026-11-09", {}) },
      { kind: "sub", sessionId: "child", parentSessionId: "main", cwd: null, ...cell("2026-11-10") },
    ];
    const days = (lost?: typeof unread) => customUse([claude({ mcpServers: [mcpServer("db")] }, summaries)], windows, SELF, () => null, lost).days.mcp;
    expect([days(), days(unread)]).toEqual([["2026-11-07", "2026-11-08", "2026-11-10"], ["2026-11-08", "2026-11-10"]]);
  });
  it("점수 구간 밖의 날은 세지 않는다", () => {
    const use = customUse([claude({ mcpServers: [mcpServer("ctx")] }, [on("2026-10-01", { mcpSuccesses: { ctx: 1 } })])], windows, SELF);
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
    // 확실한 날만으로 만점이 아니면 확정하지 않는다. 다 읽었으면 확실한 날을 따로 보지 않는다(짝 13차)
    expect(s6(1, use({ mcp: 12 }), false, use({ mcp: 11 }))).toMatchObject({ status: "unmeasured", reason: "incomplete", evidence: { mcpDays: 12 } });
    expect(s6(1, use({ mcp: 12, skills: 2 }), false, use({ mcp: 12 }))).toMatchObject({ status: "scored", value: 2, evidence: { skillDays: 2 } });
    expect(s6(1, use({ mcp: 2 }), true, use({}))).toMatchObject({ status: "scored", value: 1 });
  });
});

describe("지침 사실", () => {
  const usageOf = (tools: ToolSetup[], roots: string[]) => projectUsage(tools, projectLookup(roots.map((root) => project(root)), Object.fromEntries(roots.map((root) => [root, root]))));
  it("전역 지침과 같은 실제 파일인 프로젝트 지침은 프로젝트 지침이 아니다(짝 3차의 Codex 사례)", () => {
    const global = instructions({ files: [instructionFile("/home/u/.claude/CLAUDE.md", { bytes: 300, contentBytes: 300, realPath: "/store/guide.md" })] });
    const same = instructions({ files: [instructionFile("/work/a/CLAUDE.md", { bytes: 300, contentBytes: 300, realPath: "/store/guide.md", sameAsGlobal: false })] });
    const tool = claude({ globalInstructions: global, projects: [project("/work/a", { instructions: same })] }, [{ cwd: "/work/a", days: { "2026-11-10": { responses: 1 } } }]).setup;
    expect(instructionFacts([tool], usageOf([tool], ["/work/a"]))).toEqual({ global: "present", project: "absent", any: "present" });
  });
  it("프로젝트 지침도 공백을 뺀 글이 200바이트 이상이어야 하고, 읽지 못한 것만 있으면 모름이다", () => {
    const small = instructions({ files: [instructionFile("/work/a/CLAUDE.md", { bytes: 150, contentBytes: 150 })] });
    const unread = instructions({ unreadable: ["/work/b/CLAUDE.md"] });
    const tool = claude({ projects: [project("/work/a", { instructions: small }), project("/work/b", { instructions: unread })] }, [{ cwd: "/work/a", days: { "2026-11-10": { responses: 1 } } }, { cwd: "/work/b", days: { "2026-11-11": { responses: 1 } } }]).setup;
    expect(instructionFacts([tool], usageOf([tool], ["/work/a", "/work/b"]))).toEqual({ global: "absent", project: "unknown", any: "unknown" });
  });
  it("전역 지침을 다 읽지 못했으면 프로젝트의 글이 그것을 옮겨 적은 것일 수 있어 프로젝트 지침은 모름이다. 어떻게 나눠도 기준을 넘을 만큼 많은 글이면 어느 쪽이든 지침은 있다(짝 14·15차)", () => {
    const guide = (path: string, bytes = 400) => instructionFile(path, { bytes, contentBytes: bytes });
    const factsOf = (globalInstructions: ReturnType<typeof instructions>, projectFiles = [guide("/work/a/CLAUDE.md")], others: ToolSetup[] = []) => {
      const tool = claude({ globalInstructions, projects: [project("/work/a", { instructions: instructions({ files: projectFiles }) })] }, [{ cwd: "/work/a", days: { "2026-11-10": { responses: 1 } } }]).setup;
      return instructionFacts([tool, ...others], usageOf([tool, ...others], ["/work/a"]));
    };
    const unread = instructions({ unreadable: ["/home/u/.claude/CLAUDE.md"] });
    expect(factsOf(unread)).toEqual({ global: "unknown", project: "unknown", any: "present" });
    expect(factsOf(instructions({ files: [guide("/home/u/.claude/CLAUDE.md")], unreadableDirs: ["/home/u/.claude/rules"] }))).toEqual({ global: "present", project: "unknown", any: "present" });
    expect(factsOf(unread, [])).toEqual({ global: "unknown", project: "absent", any: "unknown" });
    expect(factsOf(instructions())).toEqual({ global: "absent", project: "present", any: "present" });
    // 전역 91바이트를 옮겨 적고 전용 글 112바이트를 더한 파일은 읽으면 어느 쪽도 지침이 아니다. 못 읽었다고 지침이 있다고 하지 않는다(짝 15차)
    expect([199, 200, 203, 399].map((bytes) => factsOf(unread, [guide("/work/a/CLAUDE.md", bytes)]).any)).toEqual(["unknown", "unknown", "unknown", "unknown"]);
    expect(factsOf(instructions(), [guide("/work/a/CLAUDE.md", 200)])).toEqual({ global: "absent", project: "present", any: "present" });
    // 함께 실리는 것은 그 도구의 전역 지침뿐이다. 다른 도구의 것을 못 읽었다고 더 많은 글을 바라지 않는다(짝 17차)
    const codex = { ...claude({ globalInstructions: instructions({ unreadable: ["/home/u/.codex/AGENTS.md"] }) }).setup, tool: "codex" } as unknown as ToolSetup;
    expect([399, 400].map((bytes) => factsOf(unread, [guide("/work/a/CLAUDE.md", bytes)], [codex]).any)).toEqual(["unknown", "present"]);
    expect([199, 200].map((bytes) => factsOf(instructions(), [guide("/work/a/CLAUDE.md", bytes)], [codex]))).toEqual([
      { global: "unknown", project: "absent", any: "unknown" },
      { global: "unknown", project: "unknown", any: "present" },
    ]);
    expect(factsOf(instructions(), [guide("/work/a/CLAUDE.md", 400)], [codex]).any).toBe("present");
    // 읽은 전역 지침에도 나오는 낱말은 이어진 글이 같을 때만 옮겨 적은 것이다. 다 읽은 프로젝트의 낱말은 모두 센다
    const known = Array.from({ length: 20 }, (_, i) => `known-${i + 10}`);
    const fresh = Array.from({ length: 40 }, (_, i) => `fresh-${i + 10}`);
    const partly = instructions({ files: [instructionText("/home/u/.claude/CLAUDE.md", known.join(" "))], unreadable: ["/home/u/.claude/rules/a.md"] });
    const mixed = instructionText("/work/a/CLAUDE.md", [...known.flatMap((word, i) => [word, fresh[i]!]), ...fresh.slice(20)].join(" "));
    expect(mixed.contentBytes).toBe(480);
    expect(factsOf(partly, [mixed])).toEqual({ global: "unknown", project: "unknown", any: "present" });
  });
  it("읽지 못한 지침이 있으면 한 파일 안에 되풀이한 글은 한 번만 센다. 짧은 전역 지침을 되풀이해 옮겨 적은 글이면 어느 쪽도 지침이 아니다(짝 16차)", () => {
    const at = (globalInstructions: ReturnType<typeof instructions>, projectInstructions: ReturnType<typeof instructions>) => {
      const tool = claude({ globalInstructions, projects: [project("/work/a", { instructions: projectInstructions })] }, [{ cwd: "/work/a", days: { "2026-11-10": { responses: 1 } } }]).setup;
      return instructionFacts([tool], usageOf([tool], ["/work/a"]));
    };
    const main = instructionText("/home/u/.claude/CLAUDE.md", SHORT_GUIDE);
    const copied = instructionText("/work/a/CLAUDE.md", ["주문 코드를", "환불 코드를", "정산 코드를"].map((head) => `${head} ${SHORT_GUIDE}`).join("\n"));
    const inProject = instructions({ files: [copied] });
    const locked = instructions({ unreadable: [main.path] });
    expect([main.contentBytes, copied.contentBytes]).toEqual([133, 444]);
    expect(at(instructions({ files: [main] }), inProject)).toEqual({ global: "absent", project: "absent", any: "absent" });
    expect(at(locked, inProject)).toEqual({ global: "unknown", project: "unknown", any: "unknown" });
    // 전역 지침이 아예 없으면 되풀이한 글도 프로젝트 지침이다
    expect(at(instructions(), inProject)).toEqual({ global: "absent", project: "present", any: "present" });
    // 프로젝트의 지침 가운데 읽지 못한 것이 있을 때도 같다
    expect(at(instructions(), instructions({ files: [copied], unreadable: ["/work/a/.claude/CLAUDE.md"] }))).toEqual({ global: "absent", project: "unknown", any: "unknown" });
    // 읽지 못한 것보다 앞선 파일의 글은 그것을 옮겨 적은 것이 아니다(짝 17차)
    const rule = { unreadable: ["/work/a/.claude/rules/ui.md"], settled: 1 };
    expect(at(instructions(), instructions({ files: [copied], ...rule }))).toEqual({ global: "absent", project: "present", any: "present" });
    expect(at(instructions({ files: [copied], ...rule }), instructions())).toEqual({ global: "present", project: "absent", any: "present" });
    // 전역 지침을 읽지 못했으면 앞선 파일의 글도 그것을 옮겨 적은 것일 수 있다
    expect(at(locked, instructions({ files: [copied], ...rule }))).toEqual({ global: "unknown", project: "unknown", any: "unknown" });
  });
  it("제미나이에서 프로젝트 설정이 더한 이름의 전역 지침은 그 프로젝트에서 일했을 때 지침이 있는 것이다. 전역 지침이 있다는 것은 일한 프로젝트마다 실릴 때만이다(짝 16차)", () => {
    const own = instructions({ files: [instructionFile("/home/u/.gemini/AGENTS.md", { bytes: 300, contentBytes: 300 })] });
    const seen = (inside: (ReturnType<typeof instructions> | null)[], worked = inside.map((_, index) => `/work/${index}`), globalInstructions = instructions()) => {
      const tool = gemini({ globalInstructions, projects: inside.map((set, index) => geminiProject(`/work/${index}`, { globalInstructions: set })) }, worked.map((cwd) => ({ cwd, days: { "2026-11-10": { responses: 1 } } }))).setup;
      return instructionFacts([tool], usageOf([tool], worked));
    };
    expect(seen([own])).toEqual({ global: "present", project: "absent", any: "present" });
    expect(seen([own, null])).toEqual({ global: "absent", project: "absent", any: "present" });
    expect(seen([own, null], ["/work/1"])).toEqual({ global: "absent", project: "absent", any: "absent" });
    expect(seen([instructions({ loading: "more" }), null])).toEqual({ global: "absent", project: "absent", any: "unknown" });
    // 프로젝트가 다른 이름을 정해 프로젝트 밖의 전역 지침이 실리지 않으면 지침이 없는 것이다. 그런지 모르면 모름이고, 그것이 모자라면 실리든 말든 없다(짝 17차)
    expect(seen([instructions()], undefined, own)).toEqual({ global: "absent", project: "absent", any: "absent" });
    expect(seen([instructions(), null], undefined, own)).toEqual({ global: "present", project: "absent", any: "present" });
    expect(seen([instructions({ loading: "some" })], undefined, own)).toEqual({ global: "unknown", project: "absent", any: "unknown" });
    expect(seen([instructions({ loading: "some" })])).toEqual({ global: "absent", project: "absent", any: "absent" });
    // 그 프로젝트에서 실리는 전역 지침을 다 읽지 못하면, 프로젝트의 글이 그것을 옮겨 적은 것인지 모른다
    const written = (globalInstructions: ReturnType<typeof instructions> | null) => {
      const tool = gemini({ projects: [geminiProject("/work/a", { globalInstructions, instructions: instructions({ files: [instructionFile("/work/a/GEMINI.md", { bytes: 300, contentBytes: 300 })] }) })] }, [{ cwd: "/work/a", days: { "2026-11-10": { responses: 1 } } }]).setup;
      return instructionFacts([tool], usageOf([tool], ["/work/a"]));
    };
    expect(written(null)).toEqual({ global: "absent", project: "present", any: "present" });
    expect(written(instructions({ loading: "more" }))).toEqual({ global: "unknown", project: "unknown", any: "unknown" });
    expect(written(instructions({ loading: "some" }))).toEqual({ global: "absent", project: "present", any: "present" });
  });
  it("Claude Code의 프로젝트 설정이 전역 지침을 뺐으면 거기서 일한 것은 지침이 있는 것이 아니다. 뺐는지 모르면 모름이다(짝 17차)", () => {
    const outside = instructions({ files: [instructionFile("/home/u/.claude/CLAUDE.md", { bytes: 300, contentBytes: 300 })] });
    const seen = (inside: (ReturnType<typeof instructions> | null)[], globalInstructions = outside) => {
      const roots = inside.map((_, index) => `/work/${index}`);
      const tool = claude({ globalInstructions, projects: inside.map((set, index) => project(roots[index]!, { globalInstructions: set })) }, roots.map((cwd) => ({ cwd, days: { "2026-11-10": { responses: 1 } } }))).setup;
      return instructionFacts([tool], usageOf([tool], roots));
    };
    expect(seen([null])).toEqual({ global: "present", project: "absent", any: "present" });
    expect(seen([instructions()])).toEqual({ global: "absent", project: "absent", any: "absent" });
    expect(seen([instructions(), null])).toEqual({ global: "present", project: "absent", any: "present" });
    expect(seen([instructions({ loading: "some" })])).toEqual({ global: "unknown", project: "absent", any: "unknown" });
    expect(seen([null], { ...outside, loading: "unknown" })).toEqual({ global: "unknown", project: "absent", any: "unknown" });
  });
  it("일한 곳의 지침은 거기서 함께 실리는 전역 지침과만 견준다. 뺀 전역 지침이나 다른 도구의 짧은 전역 지침을 옮겨 적은 글은 전용 글은 아니어도 거기서 실리는 지침이다(짝 17차)", () => {
    const work = [{ cwd: "/work/a", days: { "2026-11-10": { responses: 1 } } }];
    const main = instructions({ files: [instructionText("/home/u/.claude/CLAUDE.md", NEAR_GUIDE)] });
    const copy = instructions({ files: [instructionText("/work/a/CLAUDE.md", NEAR_GUIDE)] });
    const at = (outside: InstructionSet, inside: InstructionSet | null, guides = copy, others: ToolSetup[] = []) => {
      const tool = claude({ globalInstructions: outside, projects: [project("/work/a", { globalInstructions: inside, instructions: guides })] }, work).setup;
      return instructionFacts([tool, ...others], usageOf([tool, ...others], ["/work/a"]));
    };
    const locked = instructions({ unreadable: [main.files[0]!.path] });
    expect(at(main, instructions())).toEqual({ global: "absent", project: "absent", any: "present" });
    expect(at(locked, instructions())).toEqual({ global: "absent", project: "unknown", any: "present" });
    // 함께 실리면 옮겨 적은 글이고, 그것을 읽지 못하면 모른다
    expect(at(locked, null)).toEqual({ global: "unknown", project: "unknown", any: "unknown" });
    // 어느 것이 실리는지만 모르면 프로젝트 밖의 것이 함께 실릴 수 있어 그것까지 뺀 글만 확실하다
    const short = instructions({ files: [instructionText("/home/u/.gemini/ON.md", SHORT_GUIDE)] });
    const more = (extra: string) => instructions({ loading: "more", files: [instructionText("/work/a/GEMINI.md", `${SHORT_GUIDE}\n${extra}`)] });
    const fresh = (count: number) => Array.from({ length: count }, (_, i) => `fresh-${i + 10}`).join(" ");
    expect([10, 24, 25].map((count) => at(short, instructions({ loading: "some" }), more(fresh(count))).any)).toEqual(["unknown", "unknown", "present"]);
    // 다른 도구의 전역 지침은 여기에 실리지 않는다
    const codex = { ...claude({ globalInstructions: instructions({ files: [instructionText("/home/u/.codex/AGENTS.md", SHORT_GUIDE)] }) }).setup, tool: "codex" } as unknown as ToolSetup;
    const mostly = instructions({ files: [instructionText("/work/a/CLAUDE.md", `${SHORT_GUIDE}\n${fresh(10)}`)] });
    expect(at(instructions(), null, mostly, [codex])).toEqual({ global: "absent", project: "absent", any: "present" });
    expect(at(short, null, mostly)).toEqual({ global: "absent", project: "absent", any: "absent" });
    // 견줄 것은 프로젝트마다 다르다. a가 전역 지침을 뺐어도 b에서는 옮겨 적은 글이다
    const both = claude({ globalInstructions: short, projects: [project("/work/a", { globalInstructions: instructions() }), project("/work/b", { instructions: mostly })] }, [...work, { ...work[0]!, cwd: "/work/b" }]).setup;
    expect(instructionFacts([both], usageOf([both], ["/work/a", "/work/b"])).any).toBe("absent");
  });
  it("어느 지침을 싣는지 정하는 설정을 읽지 못했으면, 확실히 실리는 글이 기준을 넘을 때만 있고 모자라면 모름이다. 실리는지 모르는 글은 아무리 많아도 모름이다(짝 15차)", () => {
    const seen = (loading: "known" | "more" | "unknown", bytes: number, where: "global" | "project") => {
      const set = instructions({ loading, files: [instructionFile("/x/GEMINI.md", { bytes, contentBytes: bytes })] });
      const tool = claude(where === "global" ? { globalInstructions: set, projects: [project("/work/a")] } : { projects: [project("/work/a", { instructions: set })] }, [{ cwd: "/work/a", days: { "2026-11-10": { responses: 1 } } }]).setup;
      return instructionFacts([tool], usageOf([tool], ["/work/a"]));
    };
    expect([seen("known", 200, "project"), seen("known", 199, "project")]).toEqual([{ global: "absent", project: "present", any: "present" }, { global: "absent", project: "absent", any: "absent" }]);
    expect([seen("more", 200, "project"), seen("more", 199, "project")]).toEqual([{ global: "absent", project: "present", any: "present" }, { global: "absent", project: "unknown", any: "unknown" }]);
    expect(seen("unknown", 5000, "project")).toEqual({ global: "absent", project: "unknown", any: "unknown" });
    expect([seen("more", 200, "global"), seen("more", 199, "global")]).toEqual([{ global: "present", project: "absent", any: "present" }, { global: "unknown", project: "absent", any: "unknown" }]);
  });
});

describe("안전장치, 관문 효율, CLI 사용일", () => {
  it("안전장치는 도구마다 확인돼야 한다. 정하지 못한 도구가 있으면 모름이다", () => {
    expect(safeguardFacts([{ tool: "claude-code", guardHook: false, permissionChecks: true }])).toEqual({ confirmed: true, unknown: false });
    expect(safeguardFacts([{ tool: "claude-code", guardHook: false, permissionChecks: true }, { tool: "codex", guardHook: null, permissionChecks: null }])).toEqual({ confirmed: false, unknown: true });
    expect(safeguardFacts([])).toEqual({ confirmed: false, unknown: false });
  });
  it("관문 효율은 도구를 합친 표본으로 낸다. 셸 밖 결과가 50개 미만이어도 표본 수와 효율을 함께 낸다", () => {
    const tool = (results: number, errors: number, cacheRead: number) => claude({}, [{ days: { "2026-11-10": { responses: 1, tokens: { input: 100 - cacheRead, cacheRead }, tools: { Read: { calls: results, results, errors } } } } }]).setup;
    expect(gateEfficiency([tool(36, 0, 95), tool(36, 0, 95)])).toMatchObject({ value: 100, results: 72 });
    expect(gateEfficiency([tool(24, 0, 95), tool(24, 0, 95)])).toMatchObject({ value: 100, results: 48 });
  });
  it("CLI 사용일은 주 세션에 응답이 있었던 날이다. 하위 세션만 있던 날은 넣지 않는다", () => {
    const tool = claude({}, [{ kind: "main", days: { "2026-11-10": { responses: 1 } } }, { kind: "sub", sessionId: "child", parentSessionId: "s", days: { "2026-11-11": { responses: 5 } } }]).setup;
    expect(cliDays([tool])).toBe(1);
  });
});

describe("단계", () => {
  const FULL: StageFacts = { instructions: { global: "present", project: "present", any: "present" }, steadyKinds: 2, setupDays: 20, useComplete: true, cliDays: 20, cliRequests: 400, gateResults: 200, gateEfficiency: 95, gateEfficiencyMissing: [], gateIntensity: 90, safeguardsConfirmed: true, safeguardsUnknown: false, allAxesMeasured: true };
  it("각 수치 조건과 실제 천장이 모든 경계에서 일치한다", () => {
    for (const [key, id, full] of [
      ["setupDays", "setup_days", 12], ["cliDays", "cli_days", 12], ["cliRequests", "cli_requests", 100],
      ["gateResults", "results", 50], ["gateEfficiency", "efficiency", 70], ["gateIntensity", "intensity", 60],
    ] as const) {
      let previous = 0;
      for (let value = key === "setupDays" ? 2 : 0; value <= full + 1; value++) {
        const result = stageOf({ ...FULL, [key]: value });
        expect(result.ceiling).toBeGreaterThanOrEqual(previous);
        previous = result.ceiling;
        for (const [stage, target] of [[3, 80], [4, 90]] as const) {
          const condition = result.conditions[stage].find((item) => item.id === id)!;
          expect(result.ceiling >= target).toBe(value >= condition.need!);
          expect(condition.met).toBe(result.ceiling >= target);
        }
      }
      expect(stageOf({ ...FULL, [key]: full }).ceiling).toBe(100);
      expect(stageOf({ ...FULL, [key]: full - 1 }).ceiling).toBeLessThan(100);
    }
  });
  it("앞 단계의 조건을 모두 채워야 다음 단계다", () => {
    expect([
      stageOf({ ...FULL, instructions: { global: "absent", project: "absent", any: "absent" }, steadyKinds: 0 }).stage,
      stageOf({ ...FULL, steadyKinds: 0 }).stage,
      stageOf({ ...FULL, cliDays: 6 }).stage,
      stageOf({ ...FULL, setupDays: 8 }).stage,
      stageOf(FULL).stage,
      // 3단계 조건이 모자라면 4단계 조건을 다 채워도 2단계다
      stageOf({ ...FULL, gateEfficiency: null }).stage,
    ]).toEqual([0, 1, 2, 3, 4, 2]);
  });
  it("모르는 것은 채운 것이 아니라 모름으로 적는다", () => {
    const result = stageOf({ ...FULL, instructions: { global: "unknown", project: "absent", any: "unknown" }, steadyKinds: 0 });
    expect(result.stage).toBe(0);
    expect(result.conditions[1]).toEqual([{ id: "instructions_or_tool", met: false, unknown: true, current: null, need: null }]);
    // 프로젝트의 글이 읽지 못한 전역 지침을 옮겨 적은 것일 수 있을 때. 지침이 있다는 단계까지는 그대로이고 4단계의 조건만 모름이다(짝 14차)
    const copied = stageOf({ ...FULL, instructions: { global: "present", project: "unknown", any: "present" } });
    expect(copied.stage).toBe(3);
    expect(copied.conditions[4].filter((condition) => !condition.met).map((condition) => stageConditionText(condition, "ko"))).toEqual(["전역 지침과 프로젝트 지침 파일, 설정 파일을 모두 읽을 수 있게 하기"]);
  });
  it("쓴 날을 다 보지 못했으면 못 채운 셋팅 사용 조건은 0이 아니라 찾은 만큼만 센 모름이다. 채운 조건과 다른 조건은 그대로다(짝 5차)", () => {
    const partial = stageOf({ ...FULL, steadyKinds: 0, setupDays: 3, useComplete: false });
    expect(partial.stage).toBe(1);
    expect(partial.conditions[2][1]).toEqual({ id: "steady_tool", met: false, unknown: true, partial: true, current: 0, need: 1 });
    expect(partial.conditions[4][2]).toEqual({ id: "setup_days", met: false, unknown: true, partial: true, current: 3, need: 9 });
    expect(stageOf({ ...FULL, useComplete: false }).conditions[2][1]).toEqual({ id: "steady_tool", met: true, unknown: false, current: 2, need: 1 });
    const none = stageOf({ ...FULL, instructions: { global: "absent", project: "absent", any: "absent" }, steadyKinds: 0, useComplete: false });
    expect(none.conditions[1]).toEqual([{ id: "instructions_or_tool", met: false, unknown: true, partial: true, current: null, need: null }]);
    expect(stageConditionText(none.conditions[1][0]!, "ko")).toBe("지침 파일을 만들거나, 직접 맞춘 도구를 이틀 이상 쓰기(기록이나 설정을 다 읽지 못해 쓴 날을 다 세지 못함)");
  });
  it("관문 효율을 모르면 무엇이 모자란지(토큰 기록, 셸 밖 결과) 조건에 싣는다(짝 5차)", () => {
    const cache = stageOf({ ...FULL, gateEfficiency: null, gateEfficiencyMissing: ["cache"] }).conditions[3][0]!;
    expect(cache).toEqual({ id: "efficiency", met: false, unknown: true, current: null, need: 51, missing: ["cache"] });
    expect(stageConditionText(cache, "ko")).toBe("관문 효율을 낼 기록 쌓기(토큰 기록이 있는 응답)");
    expect(stageConditionText({ ...cache, missing: ["cache", "results"] }, "en")).toBe("build up records for the gate efficiency (responses with token records, non-shell tool results)");
    expect(stageOf(FULL).conditions[3][0]).toEqual({ id: "efficiency", met: true, unknown: false, current: 95, need: 51 });
  });
});

describe("쓴 날을 볼 수 있었는가(짝 5·6차)", () => {
  const seen = (complete = { skills: true, mcp: true }, summaries: ReturnType<typeof summary>[] = []) => ({ complete, summaries });
  it("기록 관측이 끝까지 되고 주인을 잇는 설정을 다 읽었어야 한다. Codex·Gemini CLI의 스킬 관측 표시는 보지 않는다", () => {
    expect(useObservationComplete(claude({}).setup, seen())).toBe(true);
    expect(useObservationComplete(claude({}).setup, seen({ skills: false, mcp: true }))).toBe(false);
    expect(useObservationComplete(claude({ hooks: { ...facts().hooks, unreadableSettings: ["/home/u/.claude/settings.json"] } }).setup, seen())).toBe(false);
    expect(useObservationComplete(claude({ unreadableSkillPlaces: { user: true, projects: [], plugins: [] } }).setup, seen())).toBe(false);
    expect(useObservationComplete(codex({}).setup, seen({ skills: false, mcp: true }))).toBe(true);
    expect(useObservationComplete(codex({ unreadableSkillPlaces: { user: false, projects: ["/work/a"], plugins: [] } }).setup, seen())).toBe(false);
    expect(useObservationComplete(codex({}).setup, seen({ skills: true, mcp: false }))).toBe(false);
  });
  it("서버·훅을 적는 설정 파일을 풀지 못했으면 볼 수 없었던 것이다. 없는 파일은 괜찮다(짝 6차)", () => {
    const ok = facts();
    expect(useObservationComplete(claude({ settings: { ...ok.settings, user: "unparsable" } }).setup, seen())).toBe(false);
    expect(useObservationComplete(claude({ claudeJson: "unreadable" }).setup, seen())).toBe(false);
    expect(useObservationComplete(claude({ projects: [project("/work/a", { mcpJsonStatus: "unparsable" })] }).setup, seen())).toBe(false);
    expect(useObservationComplete(claude({ settings: { ...ok.settings, user: "missing" } }).setup, seen())).toBe(true);
    expect(useObservationComplete(codex({ config: "unparsable" }).setup, seen())).toBe(false);
    expect(useObservationComplete(codex({ projects: [codexProject("/work/a", { configStatus: "unparsable" })] }).setup, seen())).toBe(false);
  });
  it("이름을 모르는 스킬(읽지 못한 SKILL.md, 정할 수 없는 이름)은 쓴 날을 이을 수 없다. 꺼 둔 스킬은 상관없다(짝 12차)", () => {
    for (const tool of [codex, claude]) {
      const complete = (input: Parameters<typeof skill>[1]) => useObservationComplete(tool({ skills: [skill("fine"), skill("reply", input)] }).setup, seen());
      expect([complete({}), complete({ readable: false }), complete({ nameUnreadable: true }), complete({ readable: false, enabled: false })]).toEqual([true, false, false, true]);
    }
  });
  it("켜진 플러그인의 구성, 훅, MCP 정의, 스킬 자리를 다 읽지 못했으면 볼 수 없었던 것이다. 꺼 둔 플러그인은 쓴 날을 세지 않아 상관없다(13차)", () => {
    const at = (tool: ToolSetup) => useObservationComplete(tool, seen());
    const inClaude = (input: Parameters<typeof plugin>[1], plugins: string[] = []) => at(claude({ plugins: [plugin("fine@m"), plugin("p@m", input)], unreadableSkillPlaces: { user: false, projects: [], plugins } }).setup);
    expect([inClaude({}), inClaude({}, ["p@m"]), inClaude({ enabled: false }, ["p@m"])]).toEqual([true, false, true]);
    for (const input of [{ compositionKnown: false }, { hooksUnreadable: true }, { mcpUnreadable: true }, { mcpUnreadable: true, scopes: ["project"], projectRoots: ["/work/a"] }]) {
      expect([input, inClaude(input), inClaude({ ...input, enabled: false })]).toEqual([input, false, true]);
    }
    const inCodex = (input: Parameters<typeof codexPlugin>[1], plugins: string[] = []) => at(codex({ plugins: [codexPlugin("fine@m"), codexPlugin("p@m", input)], unreadableSkillPlaces: { user: false, projects: [], plugins } }).setup);
    // Codex는 설정으로 켰는데 구성을 모르는 플러그인을 싣는지 모른다. 설정으로 켜지 않은 것은 싣지 않는다
    expect([inCodex({}), inCodex({ enabled: false, compositionKnown: false }), inCodex({ mcpUnreadable: true }), inCodex({}, ["p@m"])]).toEqual([true, false, false, false]);
    expect([inCodex({ configured: false, enabled: false, compositionKnown: false }), inCodex({ enabled: false, mcpUnreadable: true }), inCodex({ enabled: false }, ["p@m"])]).toEqual([true, true, true]);
  });
  it("Gemini CLI는 설정을 풀지 못했거나 너무 길어 버린 스킬 줄이 있으면 볼 수 없었던 것이다(짝 6차)", () => {
    const complete = (setup: Partial<GeminiSetupFacts>, input = seen()) => useObservationComplete(gemini({ folderTrust: true, trustedFolders: "ok", ...setup }).setup, input);
    const managed = (...statuses: ("ok" | "unparsable")[]) => ({ managedParts: statuses.map((status) => ({ path: "/etc/gemini-cli/settings.json", status })) });
    // 시스템 설정은 서버를 거르고 작업 폴더 신뢰를 정한다(13차)
    expect([complete(managed("ok")), complete(managed("ok", "unparsable"))]).toEqual([true, false]);
    const dropped = summary({ missing: { lines: 0, brokenLines: 0, tailFragments: 0, tooLongLines: 1, unconfirmedTypes: {}, tooLongSkillLines: 1, tooLongMcpLines: 0 } });
    expect([complete({}), complete({ settings: "unparsable" }), complete({}, seen(undefined, [dropped]))]).toEqual([true, false, false]);
    // 작업 폴더 신뢰가 켜져 있는데 신뢰 규칙 파일을 풀지 못하면 프로젝트 설정을 읽었는지 모른다(짝 7차). 신뢰가 꺼져 있으면 그 파일은 상관없다
    expect([complete({ trustedFolders: "unparsable" }), complete({ folderTrust: false, trustedFolders: "unparsable" }), complete({ trustedFolders: "missing" })]).toEqual([false, true, true]);
    // 명령으로 끈 서버를 적은 파일을 읽지 못하면 꺼 둔 서버의 날이 섞였을 수 있다(짝 16차)
    expect([complete({ mcpEnablement: "ok" }), complete({ mcpEnablement: "unparsable" }), complete({ mcpEnablement: "unreadable" })]).toEqual([true, false, false]);
  });
  it("Codex는 스킬 읽기의 출력 줄을 상한 때문에 버렸으면 볼 수 없었던 것이다(짝 7차)", () => {
    const dropped = summary({ tool: "codex", missing: { lines: 0, brokenLines: 0, tailFragments: 0, tooLongLines: 1, unconfirmedTypes: {}, tooLongSkillLines: 1, tooLongMcpLines: 0 } });
    expect(useObservationComplete(codex({}).setup, seen({ skills: false, mcp: true }, [dropped]))).toBe(false);
  });
});

/** 서로 다른 지침 글 셋. 공백을 뺀 크기는 앞의 둘이 저마다 200바이트에 못 미치고 더하면 넘으며, 셋째는 혼자서 넘는다 */
const GUIDE_A = "코드를 고친 뒤에는 늘 시험을 먼저 돌리고 통과한 결과를 눈으로 본 다음에 끝났다고 말한다. 실패하면 원인을 찾아 고친다.";
const GUIDE_B = "커밋은 한 가지 목적만 담고 제목은 한국어로 짧게 쓴다. 관련 없는 파일은 넣지 않으며 올리기 전에 바뀐 줄을 모두 읽는다.";
const GUIDE_C = "이 저장소는 결제 모듈이므로 금액은 정수로 다루고 환율 표는 매일 아침 새로 받는다. 화면 문구는 디자인 문서와 똑같이 맞추고, 시험 자료에는 실제 고객 이름과 카드 번호를 쓰지 않는다.";
const contentBytesOf = (text: string): number => instructionText("/guide.md", text).contentBytes;

describe("같은 지침을 여러 자리에서 읽어도 한 번이다(짝 5차)", () => {
  it("연결 폴더·하드 링크·복사로 같은 내용이 두 번 나와도 전역 지침의 크기는 한 번만 센다", () => {
    const presence = (...texts: string[]) => globalInstructionPresence(instructions({ files: texts.map((text, index) => instructionText(`/home/u/.claude/rules/${index}.md`, text)) }));
    expect(contentBytesOf(GUIDE_A)).toBeLessThan(200);
    expect(contentBytesOf(GUIDE_A) + contentBytesOf(GUIDE_B)).toBeGreaterThanOrEqual(200);
    expect(presence(GUIDE_A, GUIDE_A)).toBe("absent");
    // 조금 고친 사본을 더해도 고친 낱말만 는다
    expect(presence(GUIDE_A, `${GUIDE_A} 꼭`)).toBe("absent");
    expect(presence(GUIDE_A, GUIDE_B)).toBe("present");
  });
  it("전역 지침과 같은 내용을 프로젝트 자리에 두어도(하드 링크·복사) 프로젝트 지침이 아니다", () => {
    const global = instructions({ files: [instructionText("/home/u/.codex/AGENTS.md", `${GUIDE_A}\n${GUIDE_B}`)] });
    const facts = (text: string) => {
      const projectInstructions = instructions({ files: [instructionText("/work/a/AGENTS.md", text)] });
      const tool = codex({ globalInstructions: global, projects: [codexProject("/work/a", { instructions: projectInstructions })] }, [{ tool: "codex", cwd: "/work/a", days: { "2026-11-10": { responses: 1 } } }]);
      const usage = projectUsage([{ tool: "codex", totals: tool.setup.totals }], projectLookup([project("/work/a")], { "/work/a": "/work/a" }));
      return instructionFacts([tool.setup], usage).project;
    };
    expect(facts(`${GUIDE_A}\n${GUIDE_B}`)).toBe("absent");
    // 차례를 바꾸거나 낱말을 드문드문 바꾼 사본도 프로젝트 지침이 아니다
    expect(facts(`${GUIDE_B}\n\n${GUIDE_A.replace("시험을", "검사를")} x`)).toBe("absent");
    expect(contentBytesOf(GUIDE_C)).toBeGreaterThanOrEqual(200);
    expect(facts(`${GUIDE_A}\n${GUIDE_C}`)).toBe("present");
  });
});
