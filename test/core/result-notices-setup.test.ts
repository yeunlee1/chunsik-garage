// 셋팅 쪽 알림(읽지 못한 셋팅, 세지 않은 플러그인, 점수에 세지 않는 플러그인 안의 문제, 지금 PC에 없는 프로젝트)과 실행 입력 알림(상태 파일이 깨짐, AQ 보류), 알림 전체의 차례를 시험한다(설계 10, 11.3, 11.4, 12.2, 18.1, 20.1)
import { describe, expect, it } from "vitest";
import { evaluate, type ToolInput } from "../../src/core/evaluate.ts";
import { NOTICE_KINDS, setupNotices } from "../../src/core/result/notices.ts";
import { codexPlugin, codexProject, facts, geminiProject, HOME, instructions, plugin, project, skill } from "../helpers/facts.ts";
import { claudeTool, codexTool, evaluationInput, type ClaudeToolInput } from "../helpers/evaluation.ts";
import { cliTool, type LadderUser } from "../helpers/ladder.ts";

const enough = Array.from({ length: 3 }, (_, index) => ({ days: { [`2026-11-1${index}`]: { responses: 3, humanRequests: 10 } } }));
const noticesOf = (tool: ClaudeToolInput, run = { stateBroken: false }) => {
  const input = evaluationInput([claudeTool({ sessions: enough, ...tool })]);
  return setupNotices(input, evaluate(input), run);
};

describe("설정 속 비밀값 알림(0.2.0)", () => {
  it("도구마다 그대로 적힌 비밀값의 자리를 알리고, 없으면 알리지 않는다", () => {
    const places = [
      { scope: "settings" as const, server: null, projectRoot: null, field: "env" as const, key: "ANTHROPIC_API_KEY" },
      { scope: "user" as const, server: "ctx", projectRoot: null, field: "env" as const, key: "API_TOKEN" },
    ];
    const input = evaluationInput([claudeTool({ sessions: enough, setup: { secrets: places } }), codexTool({ sessions: enough, setup: { secrets: [] } })]);
    const notices = setupNotices(input, evaluate(input), { stateBroken: false }).filter((notice) => notice.kind === "credentials_in_config");
    expect(notices).toEqual([{ kind: "credentials_in_config", tool: "claude-code", places }]);
  });

  it("알림 차례에서 상태 파일을 새로 만들었다는 알림 바로 다음이다", () => {
    // 0.5.0에서 그 사이에 웹 채팅 내보내기 목록이 깨졌다는 알림이 들었다
    expect(NOTICE_KINDS.indexOf("credentials_in_config")).toBe(NOTICE_KINDS.indexOf("web_exports_reset") + 1);
    expect(NOTICE_KINDS.indexOf("web_exports_reset")).toBe(NOTICE_KINDS.indexOf("state_reset") + 1);
  });
});

describe("셋팅 쪽 알림의 Codex 몫(설계 「5단계 4부 계획 전 결정」 5번)", () => {
  const codexNoticesOf = (setup: NonNullable<Parameters<typeof codexTool>[0]>["setup"], projects = [project("/work/a")]) => {
    const input = evaluationInput([claudeTool({ sessions: enough, setup: { projects } }), codexTool({ sessions: enough, setup })]);
    return setupNotices(input, evaluate(input), { stateBroken: false }).filter((notice) => "tool" in notice && notice.tool === "codex");
  };

  it("빠진 것이 없으면 알림이 없다", () => {
    expect(codexNoticesOf({})).toEqual([]);
  });

  it("읽지 못한 사용자 config.toml, 신뢰한 프로젝트의 설정, 스킬 폴더, 지침, SKILL.md를 나눠 알린다. 프로젝트의 대상은 그 프로젝트의 경로다", () => {
    const notices = codexNoticesOf(
      {
        config: "unparsable",
        projects: [codexProject("/work/a", { configStatus: "unreadable" }), codexProject("/work/b", { trust: "untrusted", configStatus: null })],
        unreadableDirs: ["/h/.agents/skills/deep"],
        globalInstructions: instructions({ unreadable: ["/h/.codex/AGENTS.md"] }),
        skills: [skill("odd", { readable: false, path: "/h/.agents/skills/odd" }), skill("block", { nameUnreadable: true, path: "/h/.agents/skills/block" })],
      },
      [project("/work/a"), project("/work/b")],
    );
    expect(notices).toEqual([
      { kind: "setup_unreadable", tool: "codex", what: "codex_config", targets: [] },
      { kind: "setup_unreadable", tool: "codex", what: "codex_project_config", targets: ["/work/a"] },
      { kind: "setup_unreadable", tool: "codex", what: "skill_dirs", targets: ["/h/.agents/skills/deep"] },
      { kind: "setup_unreadable", tool: "codex", what: "instructions", targets: ["/h/.codex/AGENTS.md"] },
      { kind: "setup_unreadable", tool: "codex", what: "skill_files", targets: ["/h/.agents/skills/odd"] },
      { kind: "setup_unreadable", tool: "codex", what: "skill_names", targets: ["/h/.agents/skills/block"] },
    ]);
  });

  it("구성을 모르는 켜진 플러그인, 스킬 폴더를 읽지 못한 켜진 플러그인, MCP 정의를 읽지 못한 플러그인을 알린다. 설정으로 켜지 않은 것은 세지 않는다", () => {
    const notices = codexNoticesOf({
      plugins: [
        codexPlugin("agent@m", { enabled: false, compositionKnown: false }),
        codexPlugin("broken@m", { mcpUnreadable: true }),
        codexPlugin("skills@m"),
        codexPlugin("off@m", { configured: false, enabled: false, compositionKnown: false }),
      ],
      unreadableSkillPlaces: { user: false, projects: [], plugins: ["skills@m", "off@m"] },
    });
    expect(notices).toEqual([
      { kind: "plugins_uncounted", tool: "codex", why: "composition_unknown", plugins: ["agent@m"] },
      { kind: "plugins_uncounted", tool: "codex", why: "skills_unreadable", plugins: ["skills@m"] },
      { kind: "plugins_uncounted", tool: "codex", why: "mcp_unreadable", plugins: ["broken@m"] },
    ]);
  });

  it("Codex 플러그인 안의 문제는 점수에 세지 않는 문제로 알린다. 사용자가 고치는 문제는 S3이 센다", () => {
    const notices = codexNoticesOf({
      problems: [
        { kind: "noFrontmatter", owner: "plugin", path: "/h/.codex/plugins/cache/m/p/1.0.0/skills/x", realPath: null, place: null },
        { kind: "danglingLink", owner: "user", path: "/h/.agents/skills/y", realPath: null, place: "~/.agents/skills/y" },
      ],
    });
    expect(notices).toEqual([{ kind: "setup_problems_unscored", tool: "codex", problems: [{ kind: "noFrontmatter", path: "/h/.codex/plugins/cache/m/p/1.0.0/skills/x" }] }]);
  });
});

describe("셋팅 쪽 알림의 제미나이 CLI 몫", () => {
  it("읽지 못한 설정, 신뢰 규칙, 명령으로 끈 서버의 목록, 지침을 차례로 알린다. 프로젝트에서만 실리는 전역 지침도 든다(짝 16차)", () => {
    const base = cliTool({ tool: "gemini", days: 14 }, ["/work/a"]);
    const setup = {
      settings: "unparsable",
      folderTrust: true,
      trustedFolders: "unreadable",
      mcpEnablement: "unparsable",
      globalInstructions: instructions({ unreadable: ["/h/.gemini/GEMINI.md"] }),
      projects: [geminiProject("/work/a", { settingsStatus: "unreadable", safety: null, instructions: instructions({ unreadable: ["/work/a/GEMINI.md"] }), globalInstructions: instructions({ unreadable: ["/h/.gemini/AGENTS.md", "/h/.gemini/GEMINI.md"] }) })],
    };
    const input = evaluationInput([{ ...base, setup: { ...base.setup, ...setup } } as ToolInput], { projects: [project("/work/a")] });
    const notices = setupNotices(input, evaluate(input), { stateBroken: false }).filter((notice) => notice.kind === "setup_unreadable");
    expect(notices.map((notice) => [notice.what, notice.targets])).toEqual([
      ["user_settings", []],
      ["project_settings", ["/work/a"]],
      ["gemini_trusted_folders", []],
      ["gemini_mcp_enablement", []],
      ["instructions", ["/h/.gemini/AGENTS.md", "/h/.gemini/GEMINI.md", "/work/a/GEMINI.md"]],
    ]);
  });
});

describe("셋팅을 다 읽지 못했을 때 알림과 S6이 같은 자리를 본다(13차)", () => {
  const places = (input: { user?: boolean; projects?: string[]; plugins?: string[] }) => ({ unreadableDirs: ["/somewhere"], unreadableSkillPlaces: { user: false, projects: [], plugins: [], ...input } });
  const [locked, nameless] = [{ skills: [skill("x", { readable: false })] }, { skills: [skill("x", { nameUnreadable: true })] }];
  /** 도구, 까닭, 셋팅, 쓴 날의 관측. seen은 다 보았고, missed는 놓친 날이 있을 수 있고, switch는 켜고 끄는 파일을 읽지 못해 꺼 둔 것의 날도 셌을 수 있다 */
  const casesWith = (bad: "unparsable" | "unreadable"): ["claude-code" | "codex" | "gemini", string, object, "seen" | "missed" | "switch"][] => [
    ["claude-code", "멀쩡함", {}, "seen"],
    ["claude-code", ".claude.json", { claudeJson: bad }, "switch"],
    ["claude-code", "사용자 설정", { settings: { ...facts().settings, user: bad } }, "switch"],
    ["claude-code", "관리 정책", { settings: { ...facts().settings, managedParts: [{ path: "/etc/x.json", status: bad }] } }, "switch"],
    ["claude-code", "프로젝트 설정", { projects: [project("/work/a", { settingsStatus: bad })] }, "switch"],
    ["claude-code", "로컬 설정", { projects: [project("/work/a", { localSettingsStatus: bad })] }, "switch"],
    ["claude-code", ".mcp.json", { projects: [project("/work/a", { mcpJsonStatus: bad })] }, "missed"],
    ["claude-code", "플러그인 설치 기록", { pluginsFile: bad }, "missed"],
    ["claude-code", "훅을 적은 설정", { hooks: { ...facts().hooks, unreadableSettings: ["/work/a/.claude/settings.json"] } }, "missed"],
    ["claude-code", "사용자 스킬 폴더", places({ user: true }), "missed"],
    ["claude-code", "프로젝트 스킬 폴더", places({ projects: ["/work/a"] }), "missed"],
    ["claude-code", "읽지 못한 SKILL.md", locked, "missed"],
    ["claude-code", "이름을 모르는 스킬", nameless, "missed"],
    ["claude-code", "플러그인의 구성", { plugins: [plugin("p@m", { compositionKnown: false })] }, "missed"],
    ["claude-code", "플러그인의 MCP 정의", { plugins: [plugin("p@m", { mcpUnreadable: true })] }, "missed"],
    ["claude-code", "플러그인의 훅", { plugins: [plugin("p@m", { hooksUnreadable: true })] }, "missed"],
    ["claude-code", "플러그인의 스킬 폴더", { plugins: [plugin("p@m")], ...places({ plugins: ["p@m"] }), unreadableDirs: [] }, "missed"],
    // 켜 두었는데 깔려 있지 않은 플러그인은 실리지 않아 쓸 수 없고, 지침은 쓴 날과 상관없다. 알리지만 쓴 날은 다 보았다
    ["claude-code", "깔려 있지 않은 플러그인", { pluginsWithoutInstall: ["p@m"] }, "seen"],
    ["claude-code", "지침", { globalInstructions: instructions({ unreadable: ["/x"] }) }, "seen"],
    ["codex", "멀쩡함", {}, "seen"],
    ["codex", "config.toml", { config: bad }, "switch"],
    ["codex", "프로젝트 config.toml", { projects: [codexProject("/work/a", { configStatus: bad })] }, "switch"],
    ["codex", "사용자 스킬 폴더", places({ user: true }), "missed"],
    ["codex", "프로젝트 스킬 폴더", places({ projects: ["/work/a"] }), "missed"],
    ["codex", "읽지 못한 SKILL.md", locked, "missed"],
    ["codex", "이름을 모르는 스킬", nameless, "missed"],
    ["codex", "플러그인의 구성", { plugins: [codexPlugin("p@m", { enabled: false, compositionKnown: false })] }, "missed"],
    ["codex", "플러그인의 MCP 정의", { plugins: [codexPlugin("p@m", { mcpUnreadable: true })] }, "missed"],
    ["codex", "플러그인의 스킬 폴더", { plugins: [codexPlugin("p@m")], ...places({ plugins: ["p@m"] }), unreadableDirs: [] }, "missed"],
    ["gemini", "멀쩡함", {}, "seen"],
    ["gemini", "사용자 설정", { settings: bad }, "switch"],
    ["gemini", "시스템 설정", { managedParts: [{ path: "/etc/x.json", status: bad }] }, "switch"],
    ["gemini", "프로젝트 설정", { projects: [geminiProject("/work/a", { settingsStatus: bad, safety: null })] }, "switch"],
    ["gemini", "신뢰 규칙", { folderTrust: true, trustedFolders: bad }, "switch"],
    ["gemini", "명령으로 끈 서버", { mcpEnablement: bad }, "switch"],
    ["gemini", "프로젝트에서 실리는 전역 지침", { projects: [geminiProject("/work/a", { globalInstructions: instructions({ unreadable: ["/x"] }) })] }, "seen"],
  ];
  const s6Of = (tools: ToolInput[]) => {
    const input = evaluationInput(tools, { projects: [project("/work/a")] });
    const evaluation = evaluate(input);
    const told = setupNotices(input, evaluation, { stateBroken: false }).filter((notice) => (notice.kind === "setup_unreadable" && notice.what !== "instructions") || (notice.kind === "plugins_uncounted" && notice.why !== "not_installed"));
    const found = evaluation.findings.find((finding) => finding.ruleId === "S6")!;
    return [found.status === "unmeasured" ? found.reason : found.value, told.length > 0];
  };
  const tool = (name: "claude-code" | "codex" | "gemini", mcpDays: number, setup: object = {}) => {
    const base = cliTool({ tool: name, days: 14, mcpDays }, ["/work/a"]);
    return { ...base, setup: { ...base.setup, ...setup } } as ToolInput;
  };
  it.each(casesWith("unparsable"))("%s: %s", (name, _why, setup, seen) => {
    expect(s6Of([tool(name, 0, setup)])).toEqual(seen === "seen" ? [0, false] : ["incomplete", true]);
    // 찾은 날만으로 만점이면 그대로 낸다. 켜고 끄는 파일을 읽지 못했으면 찾은 날이 꺼 둔 것의 날일 수 있어 그것으로는 만점이 아니다
    expect(s6Of([tool(name, 14, setup)])).toEqual(seen === "seen" ? [2, false] : [seen === "missed" ? 2 : "incomplete", true]);
  });

  it("켜고 끄는 파일을 읽지 못한 도구가 있어도 다른 도구의 확실한 날만으로 만점이면 그대로 낸다", () => {
    const broken = tool("gemini", 14, { managedParts: [{ path: "/etc/x.json", status: "unparsable" }] });
    expect([s6Of([tool("codex", 14), broken]), s6Of([tool("codex", 11), broken]), s6Of([tool("codex", 0), broken])]).toEqual([[2, true], ["incomplete", true], ["incomplete", true]]);
  });

  /** 단계에 넣은 셋팅을 쓴 날과 꾸준히 쓴 종류 */
  const stageDays = (tools: ToolInput[]) => {
    const { facts } = evaluate(evaluationInput(tools, { projects: [project("/work/a"), project("/work/b")] })).stage;
    return [facts.setupDays, facts.steadyKinds];
  };
  it("켜고 끄는 파일을 지금 열지 못한 곳의 날은 꺼 둔 것의 날일 수 있어 단계를 열지 않는다. 풀리지 않는 파일이나 놓친 날이 있을 뿐인 파일이면 찾은 날을 그대로 센다(짝 16차)", () => {
    for (const [name, why, setup, seen] of casesWith("unreadable")) expect(stageDays([tool(name, 14, setup)]), `${name} ${why}`).toEqual(seen === "switch" ? [0, 0] : [14, 1]);
    for (const [name, why, setup] of casesWith("unparsable")) expect(stageDays([tool(name, 14, setup)]), `${name} ${why}`).toEqual([14, 1]);
  });

  it("켜고 끄는 파일을 열지 못했으면 그 파일이 정하는 종류의 날만 뺀다. 서버만 정하는 파일(.claude.json, 제미나이의 명령으로 끈 서버 목록)이면 훅과 스킬을 쓴 날은 S6과 단계에 그대로 든다(짝 17차)", () => {
    const onlyServers = new Set([".claude.json", "명령으로 끈 서버"]);
    /** S6의 값이나 까닭, 알림이 있는지, 단계가 센 날과 종류 */
    const seen = (name: "claude-code" | "codex" | "gemini", used: Pick<LadderUser, "hookDays" | "skillDays" | "mcpDays">, setup: object) => {
      const base = cliTool({ tool: name, days: 14, ...used }, ["/work/a"]);
      const tools = [{ ...base, setup: { ...base.setup, ...setup } } as ToolInput];
      return [...s6Of(tools), ...stageDays(tools)];
    };
    const switches = casesWith("unreadable").filter(([, , , kind]) => kind === "switch");
    expect(switches).toHaveLength(12);
    for (const [name, why, setup] of switches) {
      const servers = onlyServers.has(why);
      expect(seen(name, { skillDays: 13 }, setup), `${name} ${why} 스킬`).toEqual(servers ? [2, true, 13, 1] : ["incomplete", true, 0, 0]);
      expect(seen(name, { skillDays: 5, mcpDays: 14 }, setup), `${name} ${why} 스킬과 서버`).toEqual(servers ? ["incomplete", true, 5, 1] : ["incomplete", true, 0, 0]);
      // 훅은 Claude Code에서만 본다
      if (name === "claude-code") expect(seen(name, { hookDays: 13 }, setup), `${name} ${why} 훅`).toEqual(servers ? [2, true, 13, 1] : ["incomplete", true, 0, 0]);
    }
    // 풀리지 않는 파일이면 단계는 찾은 날을 모두 세고, S6의 만점은 확실한 종류의 날만으로 확인한다
    expect(seen("claude-code", { skillDays: 5, mcpDays: 14 }, { claudeJson: "unparsable" })).toEqual(["incomplete", true, 14, 2]);
    expect(seen("claude-code", { skillDays: 13, mcpDays: 14 }, { claudeJson: "unparsable" })).toEqual([2, true, 14, 2]);
  });

  it("작업 폴더를 읽지 못한 세션의 날은 읽지 못한 것이 있을 때 뺀다. 작업 폴더를 적지 않던 옛 제미나이 기록의 날은 그때도 센다. 다 읽었으면 모두 프로젝트 밖의 셋팅으로 쓴 날이다(짝 16차)", () => {
    const missed = { "claude-code": { projects: [project("/work/b", { settingsStatus: "unreadable" })] }, codex: { projects: [codexProject("/work/b", { configStatus: "unreadable" })] }, gemini: { projects: [geminiProject("/work/b", { settingsStatus: "unreadable", safety: null })] } };
    const seen = (name: "claude-code" | "codex" | "gemini", setup: object, more: object = {}) => {
      const input = tool(name, 14, setup);
      const tools = [{ ...input, summaries: input.summaries.map((item) => ({ ...item, cwd: null, ...more })) } as ToolInput];
      return [name, ...s6Of(tools), ...stageDays(tools)];
    };
    for (const name of ["claude-code", "codex", "gemini"] as const) expect(seen(name, {})).toEqual([name, 2, false, 14, 1]);
    for (const name of ["claude-code", "codex"] as const) expect(seen(name, missed[name])).toEqual([name, "incomplete", true, 0, 0]);
    expect(seen("gemini", missed.gemini, { cwdUnread: true })).toEqual(["gemini", "incomplete", true, 0, 0]);
    expect(seen("gemini", missed.gemini)).toEqual(["gemini", 2, true, 14, 1]);
  });

  it("한 프로젝트의 파일을 열지 못했으면 그 프로젝트의 날만 빼고, 다른 프로젝트의 날은 S6과 단계에 그대로 든다(짝 16차)", () => {
    const other = { "claude-code": { projects: [project("/work/a"), project("/work/b", { localSettingsStatus: "unreadable" })] }, codex: { projects: [codexProject("/work/b", { configStatus: "unreadable" })] }, gemini: { projects: [geminiProject("/work/b", { settingsStatus: "unreadable", safety: null })] } } as const;
    for (const name of ["claude-code", "codex", "gemini"] as const) {
      const input = [tool(name, 14, other[name])];
      expect([name, ...s6Of(input), ...stageDays(input)]).toEqual([name, 2, true, 14, 1]);
    }
  });
});

describe("셋팅 쪽 알림", () => {
  it("빠진 것이 없으면 알림이 없다", () => {
    expect(noticesOf({})).toEqual([]);
  });

  it("있는데 읽지 못한 셋팅을 무엇인지에 따라 나눠 알린다. 대상은 글자 차례이고 같은 것은 한 번이다", () => {
    const notices = noticesOf({
      setup: {
        claudeJson: "unparsable",
        settings: { user: "unreadable", managedParts: [{ path: "/etc/managed/b.json", status: "unparsable" }, { path: "/etc/managed/a.json", status: "ok" }], defaultMode: { user: null, managed: null }, bypassDisabled: false },
        pluginsFile: "unreadable",
        unreadableDirs: [`${HOME}/skills`],
        globalInstructions: instructions({ unreadable: [`${HOME}/CLAUDE.md`], unreadableDirs: [`${HOME}/rules`] }),
        hooks: { guards: [], userDisableAll: false, managedDisableAll: false, managedAllowManagedOnly: false, unreadableSettings: ["/etc/managed/b.json"], commandOwners: [] },
        skills: [skill("locked", { readable: false }), skill("fine"), skill("block", { nameUnreadable: true })],
        projects: [project("/work/app", { settingsStatus: "unparsable", localSettingsStatus: "unreadable", mcpJsonStatus: "unparsable", instructions: instructions({ unreadable: ["/work/app/CLAUDE.md"] }) })],
      },
    });
    expect(notices).toEqual([
      { kind: "setup_unreadable", tool: "claude-code", what: "claude_json", targets: [] },
      { kind: "setup_unreadable", tool: "claude-code", what: "user_settings", targets: [] },
      { kind: "setup_unreadable", tool: "claude-code", what: "managed_settings", targets: ["/etc/managed/b.json"] },
      { kind: "setup_unreadable", tool: "claude-code", what: "project_settings", targets: ["/work/app"] },
      { kind: "setup_unreadable", tool: "claude-code", what: "local_settings", targets: ["/work/app"] },
      { kind: "setup_unreadable", tool: "claude-code", what: "mcp_json", targets: ["/work/app"] },
      { kind: "setup_unreadable", tool: "claude-code", what: "plugins_file", targets: [] },
      { kind: "setup_unreadable", tool: "claude-code", what: "skill_dirs", targets: [`${HOME}/skills`] },
      { kind: "setup_unreadable", tool: "claude-code", what: "instructions", targets: [`${HOME}/CLAUDE.md`, `${HOME}/rules`, "/work/app/CLAUDE.md"] },
      { kind: "setup_unreadable", tool: "claude-code", what: "hook_settings", targets: ["/etc/managed/b.json"] },
      { kind: "setup_unreadable", tool: "claude-code", what: "skill_files", targets: [`${HOME}/skills/locked`] },
      { kind: "setup_unreadable", tool: "claude-code", what: "skill_names", targets: [`${HOME}/skills/block`] },
    ]);
  });

  it("없는 파일은 읽지 못한 것이 아니다", () => {
    expect(noticesOf({ setup: { claudeJson: "missing", pluginsFile: "missing", projects: [project("/work/app", { settingsStatus: "missing", mcpJsonStatus: "missing" })] } })).toEqual([]);
  });

  it("켜져 있는데 세지 않은 플러그인을 까닭마다 알린다. 꺼진 플러그인은 알리지 않는다", () => {
    const notices = noticesOf({
      setup: {
        plugins: [
          plugin("unknown@m", { compositionKnown: false, hooksUnreadable: true, mcpUnreadable: true }),
          // 설치 기록은 있는데 놓인 곳이 지금 없는 플러그인도 구성을 모르는 켜진 플러그인이다. 2부는 이것으로 스킬 끄기와 서버 막기 후보를 막는다
          plugin("gone@m", { exists: false, compositionKnown: false, hooksUnreadable: true, mcpUnreadable: true }),
          plugin("off@m", { compositionKnown: false, enabled: false }),
          plugin("mcp@m", { mcpUnreadable: true }),
          plugin("hooks@m", { hooksUnreadable: true }),
          // 프로젝트 범위로 깔아 켠 것과 기본 켜짐으로 켠 것도 훅을 읽지 못하면 알린다. S2의 확인 훅을 찾는 목록에는 들지 않는다
          plugin("project-hooks@m", { hooksUnreadable: true, scopes: ["project"], projectRoots: ["/work/app"] }),
          plugin("skills@m"),
          plugin("off-skills@m", { enabled: false }),
          plugin("off-hooks@m", { enabled: false, hooksUnreadable: true }),
        ],
        pluginsWithoutInstall: ["ghost@m"],
        hooks: { guards: [], userDisableAll: false, managedDisableAll: false, managedAllowManagedOnly: false, unreadableSettings: [], commandOwners: [] },
        unreadableSkillPlaces: { user: false, projects: [], plugins: ["skills@m", "off-skills@m"] },
      },
    });
    expect(notices).toEqual([
      { kind: "plugins_uncounted", tool: "claude-code", why: "composition_unknown", plugins: ["gone@m", "unknown@m"] },
      { kind: "plugins_uncounted", tool: "claude-code", why: "not_installed", plugins: ["ghost@m"] },
      { kind: "plugins_uncounted", tool: "claude-code", why: "skills_unreadable", plugins: ["skills@m"] },
      { kind: "plugins_uncounted", tool: "claude-code", why: "mcp_unreadable", plugins: ["mcp@m"] },
      { kind: "plugins_uncounted", tool: "claude-code", why: "hooks_unreadable", plugins: ["hooks@m", "project-hooks@m"] },
    ]);
  });

  it("플러그인 안의 문제는 점수에 세지 않고 알린다. 도구가 쓰는 파일(.claude.json)의 문제는 읽지 못한 셋팅으로 이미 알려 겹쳐 싣지 않는다", () => {
    const notices = noticesOf({
      setup: {
        claudeJson: "unparsable",
        problems: [
          { kind: "unparsable", owner: "tool", path: `${HOME}/../.claude.json`, realPath: null, place: null },
          { kind: "noFrontmatter", owner: "plugin", path: "/p/b/skills/x", realPath: null, place: null },
          { kind: "danglingLink", owner: "plugin", path: "/p/a/skills/y", realPath: null, place: null },
          { kind: "noFrontmatter", owner: "user", path: `${HOME}/skills/z`, realPath: null, place: "~/.claude/skills/z" },
        ],
      },
    });
    expect(notices.filter((notice) => notice.kind === "setup_problems_unscored")).toEqual([
      { kind: "setup_problems_unscored", tool: "claude-code", problems: [{ kind: "danglingLink", path: "/p/a/skills/y" }, { kind: "noFrontmatter", path: "/p/b/skills/x" }] },
    ]);
  });

  it("작업 폴더가 지금 PC에 없는 프로젝트를 알린다. 프로젝트로 보지 않는 폴더는 알리지 않는다", () => {
    const notices = noticesOf({ setup: { projects: [project("/work/gone", { exists: false }), project("/work/here"), project("/home/u", { excluded: true, exists: true })] } });
    expect(notices).toEqual([{ kind: "projects_gone", projects: ["/work/gone"] }]);
  });
});

describe("실행 입력 알림과 차례", () => {
  it("상태 파일이 깨져 새로 시작했으면 알린다", () => {
    expect(noticesOf({}, { stateBroken: true })).toEqual([{ kind: "state_reset" }]);
  });

  it("AQ를 내지 않았으면 까닭과 함께 알린다", () => {
    const input = evaluationInput([claudeTool({ sessions: [{ days: { "2026-11-10": { responses: 1, humanRequests: 1 } } }] })]);
    expect(setupNotices(input, evaluate(input), { stateBroken: false })).toEqual([{ kind: "score_withheld", reasons: ["too_few_requests", "too_few_days"] }]);
  });

  it("알림의 차례는 점수에 닿는 것, 읽지 못한 것, 확인하지 못한 것이다", () => {
    expect(NOTICE_KINDS).toEqual([
      "score_withheld",
      "state_reset",
      "web_exports_reset",
      "credentials_in_config",
      "record_unreadable",
      "record_skipped",
      "record_partial",
      "web_export_missing",
      "web_export_unreadable",
      "web_export_partial",
      "observation_incomplete",
      "setup_unreadable",
      "plugins_uncounted",
      "setup_problems_unscored",
      "projects_gone",
      "web_export_until",
      "version_unverified",
      "weak_human_requests",
      "overlapping_responses",
      "unverified_inheritance",
      "id_fallbacks",
      "unclassified",
      "orphan_subsessions",
      "parent_record_missing",
      "merged_sessions",
      "unknown_mtime_sessions",
      "skipped_copies",
      "unnamed_files",
    ]);
  });
});
