// 정비 항목이 함께 끄는 것을 모든 프로젝트의 셋팅에서 다시 세는 것과, 다 세지 못한 까닭을 셋팅 사실로 시험한다(설계 16.2 「영향 범위」)
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ClaudeSetupFacts, CodexSetupFacts } from "../../src/scan/types.ts";
import { countEverywhere, uncounted } from "../../src/tune/impact.ts";
import type { TuneItem } from "../../src/tune/items.ts";
import type { Seen, ToolPath } from "../../src/tune/still-on.ts";
import { codexFacts, codexProject, facts, HOME, mcpServer, plugin, project, skill } from "../helpers/facts.ts";

const JSON_FILE = "/home/u/.claude.json";
const seen = (claude: Partial<ClaudeSetupFacts> = {}, codex: Partial<CodexSetupFacts> = {}, unplaced: ToolPath[] = []): Seen => ({ facts: { claude: facts(claude), codex: codexFacts(codex) }, claudeJson: JSON_FILE, unplaced });
const item = (unit: TuneItem["unit"], target: string, impact: TuneItem["impact"]): TuneItem => ({ id: `${unit}:${target}`, unit, target, impact }) as TuneItem;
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
    expect(countEverywhere([A1, A2, A3, A4], wide).map(({ impact }) => impact)).toEqual([
      { unit: "A1", skills: { user: 1, project: 2, plugin: 0 } },
      { unit: "A2", skills: 3 },
      { unit: "A3", sameName: { local: 1, project: 1, claudeAi: 0 } },
      { unit: "A4", projects: 2 },
    ]);
  });
});

describe("다 세지 못한 까닭", () => {
  const root = "/work/a";
  const folder = `${root}/.claude/skills/odd`;
  const CASES: [string, Seen, string, string[]][] = [
    ["전역 파일", seen({ claudeJson: "unparsable" }), JSON_FILE, ["A1", "A3"]],
    ["어느 작업 폴더의 것인지 모르는 기록", seen({}, {}, [{ tool: "gemini", path: "/r/one" }]), "/r/one", ["A1", "A3"]],
    ["같은 파일을 두 까닭으로", seen({ claudeJson: "unparsable" }, {}, [{ tool: "claude-code", path: JSON_FILE }]), JSON_FILE, ["A1", "A3"]],
    ["떼어 낸 작업 사본이 본 저장소를 가리키는 파일", seen({ projects: [project(root, { rootUnread: `${root}/.git` })] }), `${root}/.git`, ["A1", "A3"]],
    ["스킬 폴더", seen({ projects: [project(root)], unreadableSkillPlaces: { user: false, projects: [root], plugins: [] } }), join(root, ".claude", "skills"), ["A1"]],
    ["읽지 못한 SKILL.md", seen({ skills: [skill("odd", { scope: "project", projectRoot: root, path: folder, readable: false })] }), join(folder, "SKILL.md"), ["A1"]],
    ["이름을 정할 수 없는 SKILL.md", seen({ skills: [skill("odd", { scope: "project", projectRoot: root, path: folder, nameUnreadable: true })] }), join(folder, "SKILL.md"), ["A1"]],
    ["프로젝트 설정", seen({ projects: [project(root, { settingsStatus: "unreadable" })] }), join(root, ".claude", "settings.json"), ["A3"]],
    [".mcp.json", seen({ projects: [project(root, { mcpJsonStatus: "unparsable" })] }), join(root, ".mcp.json"), ["A3"]],
    ["신뢰한 프로젝트의 Codex 설정", seen({}, { projects: [codexProject(root, { configStatus: "unparsable" })] }), join(root, ".codex", "config.toml"), ["A4"]],
    ["플러그인의 매니페스트와 설치 기록", seen({ pluginsFile: "unparsable", plugins: [plugin("p@skills-dir", { manifest: "unreadable" })] }), "", []],
    ["플러그인의 SKILL.md", seen({ skills: [{ readable: false }, { nameUnreadable: true }].map((more) => skill("p:odd", { scope: "plugin", pluginId: "p@m", ...more })) }), "", []],
  ];
  it.each(CASES)("%s", (_, unread, path, units) => {
    for (const one of [A1, A2, A3, A4]) expect(uncounted([one], unread), one.unit).toEqual(units.includes(one.unit) ? [path] : []);
    expect(uncounted([A1, A2, A3, A4], unread)).toEqual(path === "" ? [] : [path]);
  });
});
