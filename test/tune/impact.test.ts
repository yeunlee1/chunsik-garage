// 정비 항목이 함께 끄는 것을 모든 프로젝트의 셋팅에서 다시 보는 것과, 다 보지 못한 까닭을 셋팅 사실로 시험한다(설계 16.2 「영향 범위」)
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ClaudeSetupFacts, CodexSetupFacts } from "../../src/scan/types.ts";
import { seeEverywhere, uncounted } from "../../src/tune/impact.ts";
import type { TuneItem } from "../../src/tune/items.ts";
import type { Seen, ToolPath } from "../../src/tune/still-on.ts";
import { codexFacts, codexProject, facts, HOME, mcpServer, plugin, project, skill } from "../helpers/facts.ts";

const JSON_FILE = "/home/u/.claude.json";
const seen = (claude: Partial<ClaudeSetupFacts> = {}, codex: Partial<CodexSetupFacts> = {}, unplaced: ToolPath[] = []): Seen => ({ facts: { claude: facts(claude), codex: codexFacts(codex) }, claudeJson: JSON_FILE, unplaced });
const item = (unit: TuneItem["unit"], target: string, impact: TuneItem["impact"]): TuneItem => ({ id: `${unit}:${target}`, unit, target, impact, blocked: null }) as TuneItem;
const A1 = item("A1", "idle", { unit: "A1", skills: { user: 1, project: 0, plugin: 0 } });
const A2 = item("A2", "p@m", { unit: "A2", skills: 3 });
const A3 = item("A3", "db", { unit: "A3", sameName: { local: 0, project: 0, claudeAi: 0 } });
const A4 = item("A4", "db", { unit: "A4", projects: 0 });

describe("함께 꺼지는 것의 수", () => {
  it("스킬은 그 이름의 위치가 있는 묶음의 위치를, 서버는 같은 이름으로 켜진 다른 범위의 것을 그 도구에서만 센다. 플러그인에 든 스킬의 수는 그대로 둔다", () => {
    const at = (root: string, name: string, more = {}) => skill(name, { scope: "project", projectRoot: root, path: `${root}/.claude/skills/${name}`, ...more });
    const local = (root: string, more = {}) => mcpServer("db", { scope: "local", projectRoot: root, ...more });
    const wide = seen(
      {
        skills: [skill("idle"), at("/work/a", "idle", { enabled: false }), at("/work/b", "other"), at("/work/c", "linked", { realPath: `${HOME}/skills/idle` }), skill("p:x", { scope: "plugin", pluginId: "p@m" })],
        mcpServers: [mcpServer("db"), local("/work/a"), local("/work/b", { enabled: false }), mcpServer("db", { scope: "project", projectRoot: "/work/a" }), mcpServer("db", { scope: "plugin", pluginId: "p@m" })],
      },
      { mcpServers: [mcpServer("db"), mcpServer("db", { scope: "project", projectRoot: "/work/a" }), mcpServer("db", { scope: "project", projectRoot: "/work/b" }), mcpServer("other", { scope: "project", projectRoot: "/work/c" })] },
    );
    expect(seeEverywhere([A1, A2, A3, A4], wide).map(({ impact }) => impact)).toEqual([
      { unit: "A1", skills: { user: 1, project: 2, plugin: 0 } },
      { unit: "A2", skills: 3 },
      { unit: "A3", sameName: { local: 1, project: 1, claudeAi: 0 } },
      { unit: "A4", projects: 2 },
    ]);
  });
});

describe("다른 플러그인까지 영향을 받는 플러그인", () => {
  const own = plugin("p@m");
  const other = (id: string, more = {}) => plugin(id, { scopes: ["project"], projectRoots: ["/work/b"], installPath: "/work/b/x", ...more });
  const blocks = (plugins: ClaudeSetupFacts["plugins"], blocked: TuneItem["blocked"] = null) => seeEverywhere([A1, { ...A2, blocked }, A3, A4], seen({ plugins })).map((one) => one.blocked);

  it("설치 ID가 같거나 이것에 기대는 켜진 플러그인이 어느 프로젝트에든 있으면 막는다. 꺼 둔 것에 기대는 것과 이름이 다른 것은 상관없다", () => {
    expect(blocks([own])).toEqual([null, null, null, null]);
    for (const tied of [other("p@m"), other("p@m", { enabled: false }), other("q@m", { dependencies: ["x", "p"] })]) expect(blocks([own, tied])).toEqual([null, "tied-elsewhere", null, null]);
    expect(blocks([own, other("q@m"), other("r@m", { enabled: false, dependencies: ["p"] }), other("s@m", { dependencies: null })])).toEqual([null, null, null, null]);
    // 사용자의 것이 이제 없으면 끌 것도 없다
    expect(blocks([other("p@m"), other("q@m", { dependencies: ["p"] })])).toEqual([null, null, null, null]);
  });

  it("직접 끄라고 하는 다른 까닭보다 먼저 알린다. 이미 꺼 둔 것이면 다시 켠 곳을 먼저 알린다", () => {
    expect(blocks([own, other("p@m")], "unverified-version")[1]).toBe("tied-elsewhere");
    expect(blocks([own, other("p@m")], "on-elsewhere")[1]).toBe("on-elsewhere");
    expect(blocks([own], "unverified-version")[1]).toBe("unverified-version");
  });
});

describe("다 보지 못한 까닭", () => {
  const root = "/work/a";
  const folder = `${root}/.claude/skills/odd`;
  const manifest = join(folder, ".claude-plugin", "plugin.json");
  const unknown = { compositionKnown: false, dependencies: null, installPath: folder } as const;
  const CASES: [string, Seen, string, string[]][] = [
    ["전역 파일", seen({ claudeJson: "unparsable" }), JSON_FILE, ["A1", "A2", "A3"]],
    ["어느 작업 폴더의 것인지 모르는 기록", seen({}, {}, [{ tool: "gemini", path: "/r/one" }]), "/r/one", ["A1", "A2", "A3"]],
    ["같은 파일을 두 까닭으로", seen({ claudeJson: "unparsable" }, {}, [{ tool: "claude-code", path: JSON_FILE }]), JSON_FILE, ["A1", "A2", "A3"]],
    ["떼어 낸 작업 사본이 본 저장소를 가리키는 파일", seen({ projects: [project(root, { rootUnread: `${root}/.git` })] }), `${root}/.git`, ["A1", "A2", "A3"]],
    ["스킬 폴더", seen({ projects: [project(root)], unreadableSkillPlaces: { user: false, projects: [root], plugins: [] } }), join(root, ".claude", "skills"), ["A1", "A2"]],
    ["읽지 못한 SKILL.md", seen({ skills: [skill("odd", { scope: "project", projectRoot: root, path: folder, readable: false })] }), join(folder, "SKILL.md"), ["A1", "A2"]],
    ["이름을 정할 수 없는 SKILL.md", seen({ skills: [skill("odd", { scope: "project", projectRoot: root, path: folder, nameUnreadable: true })] }), join(folder, "SKILL.md"), ["A1"]],
    ["프로젝트 설정", seen({ projects: [project(root, { settingsStatus: "unreadable" })] }), join(root, ".claude", "settings.json"), ["A2", "A3"]],
    [".mcp.json", seen({ projects: [project(root, { mcpJsonStatus: "unparsable" })] }), join(root, ".mcp.json"), ["A3"]],
    ["신뢰한 프로젝트의 Codex 설정", seen({}, { projects: [codexProject(root, { configStatus: "unparsable" })] }), join(root, ".codex", "config.toml"), ["A4"]],
    // 이름과 기대는 것이 매니페스트에 있다. 구성을 모르는 켜진 플러그인은 기대는지도 모른다
    ["스킬 폴더에 둔 플러그인의 매니페스트", seen({ plugins: [plugin("odd@skills-dir", { ...unknown, manifest: "unreadable" })] }), manifest, ["A2"]],
    // 이름을 몰라 설치 ID가 같을 수 있다. 꺼 두었다는 것도 폴더의 이름으로 본 것이다
    ["꺼 둔 것으로 보이는 스킬 폴더 플러그인의 매니페스트", seen({ plugins: [plugin("odd@skills-dir", { ...unknown, enabled: false, manifest: "unreadable" })] }), manifest, ["A2"]],
    ["설치한 플러그인의 매니페스트", seen({ plugins: [plugin("odd@m", { ...unknown, manifest: "unparsable" })] }), manifest, ["A2"]],
    ["놓인 곳을 찾지 못한 플러그인", seen({ plugins: [plugin("odd@m", { ...unknown, exists: false, manifest: "missing" })] }), folder, ["A2"]],
    ["꺼 둔 플러그인의 구성", seen({ plugins: [plugin("odd@m", { ...unknown, enabled: false, manifest: "missing" })] }), "", []],
    // 설치 기록은 한 곳에 있어, 읽지 못하면 처음부터 후보가 없다
    ["플러그인의 설치 기록", seen({ pluginsFile: "unparsable" }), "", []],
    ["플러그인의 SKILL.md", seen({ skills: [{ readable: false }, { nameUnreadable: true }].map((more) => skill("p:odd", { scope: "plugin", pluginId: "p@m", ...more })) }), "", []],
  ];
  it.each(CASES)("%s", (_, unread, path, units) => {
    for (const one of [A1, A2, A3, A4]) expect(uncounted([one], unread), one.unit).toEqual(units.includes(one.unit) ? [path] : []);
    expect(uncounted([A1, A2, A3, A4], unread)).toEqual(path === "" ? [] : [path]);
  });
});
