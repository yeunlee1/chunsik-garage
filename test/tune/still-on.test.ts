// 정비로 끈 대상이 아직 켜져 있는지(stillOn)를 셋팅 사실로 보는 판단을 시험한다. 단위마다 켜진 곳, 그것을 숨길 수 있는 읽지 못한 것, 상관없는 것을 모두 본다(설계 16.7)
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ClaudeSetupFacts, CodexSetupFacts } from "../../src/scan/types.ts";
import { stillOn, type Seen, type ToolPath } from "../../src/tune/still-on.ts";
import { CODEX_HOME, codexFacts, codexProject, facts, HOME, mcpServer, plugin, project, skill } from "../helpers/facts.ts";

const JSON_FILE = "/home/u/.claude.json";
const seen = (claude: Partial<ClaudeSetupFacts> = {}, codex: Partial<CodexSetupFacts> = {}, unplaced: ToolPath[] = []): Seen => ({ facts: { claude: facts(claude), codex: codexFacts(codex) }, claudeJson: JSON_FILE, unplaced });
const A1 = { unit: "A1", target: "idle" } as const;
const A2 = { unit: "A2", target: "p@m" } as const;
const A3 = { unit: "A3", target: "db" } as const;
const A4 = { unit: "A4", target: "db" } as const;
const ON = { on: true, unread: [] };
const OFF = { on: false, unread: [] };
const claudeUnknown = (...paths: string[]) => ({ on: null, unread: paths.map((path) => ({ tool: "claude-code", path })) });
const codexUnknown = (...paths: string[]) => ({ on: null, unread: paths.map((path) => ({ tool: "codex", path })) });

describe("켜진 곳", () => {
  it("스킬은 같은 이름이 하나라도 켜져 있으면, 플러그인은 그 설치 ID가 켜져 있으면 켜진 것이다. 이름이 다른 것은 상관없다", () => {
    expect(stillOn(A1, true, seen({ skills: [skill("idle", { enabled: false }), skill("idle", { scope: "project", projectRoot: "/work/a", path: "/work/a/.claude/skills/idle" })] }))).toEqual(ON);
    expect(stillOn(A1, true, seen({ skills: [skill("idle", { enabled: false }), skill("other"), skill("p:idle", { scope: "plugin", pluginId: "p@m" })] }))).toEqual(OFF);
    expect(stillOn(A2, true, seen({ plugins: [plugin("p@m")] }))).toEqual(ON);
    expect(stillOn(A2, true, seen({ plugins: [plugin("p@m", { enabled: false }), plugin("p@other")] }))).toEqual(OFF);
    // 지운 것은 켜져 있지 않다
    expect([A1, A2, A3, A4].map((item) => stillOn(item, true, seen()))).toEqual([OFF, OFF, OFF, OFF]);
  });

  it("Codex 서버는 사용자 층에서 꺼도 신뢰한 프로젝트 층이 다시 켜면 켜진 것이다. 이름이 다른 서버와 Claude Code의 서버는 상관없다", () => {
    const user = mcpServer("db", { enabled: false });
    expect(stillOn(A4, true, seen({}, { mcpServers: [user, mcpServer("db", { scope: "project", projectRoot: "/work/a" })] }))).toEqual(ON);
    expect(stillOn(A4, true, seen({ mcpServers: [mcpServer("db")] }, { mcpServers: [user, mcpServer("other")] }))).toEqual(OFF);
  });

  it("막은 서버는 그 이름이 막는 목록에 남아 있으면 꺼진 것이다. 남아 있지 않으면 같은 이름의 서버를 보고, 이름으로 막히지 않는 플러그인의 서버는 보지 않는다", () => {
    const unread: Partial<ClaudeSetupFacts> = { claudeJson: "unparsable", settings: { ...facts().settings, managedParts: [{ path: "/etc/managed.json", status: "unreadable" }] } };
    expect(stillOn(A3, true, seen({ mcpServers: [mcpServer("db")] }))).toEqual(OFF);
    expect(stillOn(A3, true, seen(unread, {}, [{ tool: "gemini", path: "/g/tmp" }]))).toEqual(OFF);
    for (const kept of [false, null]) {
      expect(stillOn(A3, kept, seen({ mcpServers: [mcpServer("db", { enabled: false }), mcpServer("db", { scope: "local", projectRoot: "/work/a" })] }))).toEqual(ON);
      expect(stillOn(A3, kept, seen({ mcpServers: [mcpServer("db", { scope: "plugin", pluginId: "p@m" }), mcpServer("other")] }))).toEqual(OFF);
      expect(stillOn(A3, kept, seen(unread))).toEqual(claudeUnknown("/etc/managed.json", JSON_FILE));
    }
  });
});

describe("켜진 곳을 숨길 수 있는 읽지 못한 것", () => {
  const root = "/work/a";
  const userOff = { ...facts().settings, user: "unreadable" } as const;
  /** 읽지 못한 것 하나씩. 그 경로와, 켜진 곳을 숨길 수 있는 단위다 */
  const CASES: [string, Partial<ClaudeSetupFacts>, string, string[]][] = [
    ["프로젝트 설정", { projects: [project(root, { settingsStatus: "unparsable" })] }, join(root, ".claude", "settings.json"), ["A1", "A2", "A3"]],
    ["로컬 설정", { projects: [project(root, { localSettingsStatus: "unreadable" })] }, join(root, ".claude", "settings.local.json"), ["A1", "A2", "A3"]],
    ["사용자의 스킬 폴더", { unreadableSkillPlaces: { user: true, projects: [], plugins: [] } }, join(HOME, "skills"), ["A1"]],
    ["프로젝트의 스킬 폴더", { projects: [project("/Work/A", { normRoot: root })], unreadableSkillPlaces: { user: false, projects: [root], plugins: [] } }, join("/Work/A", ".claude", "skills"), ["A1"]],
    ["플러그인의 설치 기록", { pluginsFile: "unparsable" }, join(HOME, "plugins", "installed_plugins.json"), ["A2"]],
    // 서버의 정의와 함께 프로젝트의 목록이 들었다
    ["전역 파일", { claudeJson: "unparsable" }, JSON_FILE, ["A1", "A2", "A3"]],
    ["떼어 낸 작업 사본이 본 저장소를 가리키는 파일", { projects: [project(root, { rootUnread: `${root}/.git` })] }, `${root}/.git`, ["A1", "A2", "A3"]],
    ["프로젝트의 .mcp.json", { projects: [project(root, { mcpJsonStatus: "unreadable" })] }, join(root, ".mcp.json"), ["A3"]],
    ["사용자의 읽지 못한 SKILL.md", { skills: [skill("odd", { readable: false })] }, join(HOME, "skills", "odd", "SKILL.md"), ["A1"]],
    ["프로젝트의 이름을 정할 수 없는 SKILL.md", { skills: [skill("odd", { scope: "project", projectRoot: root, path: `${root}/.claude/skills/odd`, nameUnreadable: true })] }, join(root, ".claude", "skills", "odd", "SKILL.md"), ["A1"]],
    // 플러그인의 스킬은 이름 앞에 플러그인의 이름이 붙어 끈 스킬과 같은 이름일 수 없다
    ["플러그인의 읽지 못한 SKILL.md", { skills: [skill("p:odd", { scope: "plugin", pluginId: "p@m", readable: false })] }, "", []],
    ["플러그인의 이름을 정할 수 없는 SKILL.md", { skills: [skill("p:odd", { scope: "plugin", pluginId: "p@m", nameUnreadable: true })] }, "", []],
    ["플러그인의 스킬 폴더", { unreadableSkillPlaces: { user: false, projects: [], plugins: ["p@m"] } }, "", []],
    // 설치한 플러그인의 이름은 설치 기록에서 온다
    ["다른 플러그인의 매니페스트", { plugins: [plugin("q@m", { manifest: "unreadable" }), plugin("q-main@skills-dir", { manifest: "unparsable" })] }, "", []],
  ];
  it.each(CASES)("%s", (_, unread, path, units) => {
    for (const item of [A1, A2, A3]) {
      // 막은 서버는 막는 목록에서 빠졌을 때만 다른 곳을 본다
      const kept = item.unit !== "A3";
      expect(stillOn(item, kept, seen(unread)), item.unit).toEqual(units.includes(item.unit) ? claudeUnknown(path) : OFF);
      // 찾은 것은 그대로 켜진 것이다
      const found = { skills: [skill("idle"), ...(unread.skills ?? [])], plugins: [plugin("p@m"), ...(unread.plugins ?? [])], mcpServers: [mcpServer("db")] };
      expect(stillOn(item, kept, seen({ ...unread, ...found })), item.unit).toEqual(ON);
    }
    expect(stillOn(A4, true, seen(unread))).toEqual(OFF);
  });

  it("스킬 폴더에 둔 플러그인의 이름은 매니페스트에 있다. 스킬 폴더나 그 안의 매니페스트를 읽지 못했거나 폴더째 막혀 스킬인지도 모르면 모른다", () => {
    const item = { unit: "A2", target: "p@skills-dir" } as const;
    const folder = join(HOME, "skills", "p-main");
    expect(stillOn(item, true, seen({ unreadableSkillPlaces: { user: true, projects: [], plugins: [] } }))).toEqual(claudeUnknown(join(HOME, "skills")));
    for (const manifest of ["unparsable", "unreadable"] as const) {
      const named = plugin("p-main@skills-dir", { installPath: folder, manifest, compositionKnown: false });
      expect(stillOn(item, true, seen({ plugins: [named] }))).toEqual(claudeUnknown(join(folder, ".claude-plugin", "plugin.json")));
      expect(stillOn(item, true, seen({ plugins: [named, plugin("p@skills-dir")] }))).toEqual(ON);
    }
    expect(stillOn(item, true, seen({ skills: [skill("p-main", { path: folder, readable: false })] }))).toEqual(claudeUnknown(join(folder, "SKILL.md")));
    // 읽은 SKILL.md가 든 폴더는 플러그인이 아니다
    expect(stillOn(item, true, seen({ skills: [skill("p-main", { path: folder, nameUnreadable: true })], plugins: [plugin("q@skills-dir"), plugin("q@m", { manifest: "unreadable" })] }))).toEqual(OFF);
  });

  it("사용자 설정이나 관리 정책을 읽지 못하면 꺼 둔 것이 켜진 것으로 보이므로, 켜진 곳을 찾았어도 모른다. 숨길 수 있는 다른 것도 함께 낸다", () => {
    const on = { skills: [skill("idle")], plugins: [plugin("p@m")], mcpServers: [mcpServer("db")] };
    const more = { projects: [project(root, { settingsStatus: "unparsable" })] };
    for (const [item, kept] of [[A1, true], [A2, true], [A3, false]] as const) {
      expect(stillOn(item, kept, seen({ ...on, settings: userOff, ...more })), item.unit).toEqual(claudeUnknown(join(HOME, "settings.json"), join(root, ".claude", "settings.json")));
      expect(stillOn(item, kept, seen({ ...on, settings: { ...facts().settings, managedParts: [{ path: "/etc/managed.json", status: "unparsable" }] } })), item.unit).toEqual(claudeUnknown("/etc/managed.json"));
    }
    expect(stillOn(A4, true, seen({}, { config: "unparsable", mcpServers: [mcpServer("db")] }))).toEqual(codexUnknown(join(CODEX_HOME, "config.toml")));
  });

  it("작업 폴더를 모르는 기록이 있으면 어느 도구의 것이든 Claude Code의 것은 모른다. 찾은 것은 켜진 것이고, Codex의 서버는 기록과 상관없다", () => {
    for (const tool of ["claude-code", "codex", "gemini"] as const) {
      const unplaced = [{ tool, path: "/r/one" }, { tool, path: "/r/two" }];
      for (const [item, kept] of [[A1, true], [A2, true], [A3, false]] as const) expect(stillOn(item, kept, seen({}, {}, unplaced)), item.unit).toEqual({ on: null, unread: unplaced });
      expect(stillOn(A1, true, seen({ skills: [skill("idle")] }, {}, unplaced))).toEqual(ON);
      expect(stillOn(A4, true, seen({}, {}, unplaced))).toEqual(OFF);
    }
  });

  it("Codex의 서버는 신뢰한 프로젝트의 설정을 읽지 못하면 모른다. 신뢰하지 않은 프로젝트의 것은 Codex가 쓰지 않는다. 원래 경로를 모르는 프로젝트는 정규화한 경로로 낸다", () => {
    const projects = [codexProject(root, { configStatus: "unparsable" }), codexProject("/work/b", { configStatus: "unreadable" }), codexProject("/work/c", { trust: "untrusted", configStatus: "unparsable" }), codexProject("/work/d")];
    const known = { projects: [project("/Work/A", { normRoot: root })] };
    expect(stillOn(A4, true, seen(known, { projects }))).toEqual(codexUnknown(join("/Work/A", ".codex", "config.toml"), join("/work/b", ".codex", "config.toml")));
    expect(stillOn(A4, true, seen(known, { projects, mcpServers: [mcpServer("db")] }))).toEqual(ON);
    expect(stillOn(A1, true, seen(known, { projects }))).toEqual(OFF);
  });
});
