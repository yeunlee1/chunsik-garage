// 설치된 플러그인 읽기를 시험한다. 매니페스트와 마켓 항목을 합친 유효 구성, 유효 이름, 알아보지 못한 것, 기대는 플러그인, 훅·MCP 정의, 구성을 모르는 플러그인(설계 10 「플러그인의 구성」, 16.2 A2)
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizePath } from "../../src/adapters/claude/locate.ts";
import { mcpMapOf, readPluginInstall, readSkillsDirPlugins, scanPlugins } from "../../src/scan/plugins.ts";
import { scanSkillPath } from "../../src/scan/skills.ts";
import { linkDir, makeTemp, put, removeTemp, seal } from "../helpers/temp-fs.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, readdir: vi.fn(real.readdir), readFile: vi.fn(real.readFile), stat: vi.fn(real.stat), readlink: vi.fn(real.readlink), lstat: vi.fn(real.lstat), realpath: vi.fn(real.realpath) };
});
const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

let home: string;
let root: string;
beforeEach(async () => {
  root = await makeTemp();
  home = join(root, ".claude");
});
afterEach(async () => {
  vi.mocked(fsp.readdir).mockImplementation(actual.readdir as never);
  vi.mocked(fsp.readlink).mockImplementation(actual.readlink as never);
  await removeTemp(root);
});

const json = (value: unknown): string => JSON.stringify(value);
const writeInstalled = async (plugins: Record<string, unknown[]>): Promise<void> => put(join(home, "plugins", "installed_plugins.json"), json({ version: 2, plugins }));
/** 마켓 하나의 목록 파일과 known_marketplaces.json을 쓴다. source는 마켓을 더한 방식이고 metadata는 목록 파일에 함께 적는다 */
const writeMarket = async (market: string, entries: Record<string, unknown>[], source = "github", metadata?: object): Promise<void> => {
  const location = join(root, "markets", market);
  await put(join(location, ".claude-plugin", "marketplace.json"), json({ name: market, metadata, plugins: entries }));
  const knownPath = join(home, "plugins", "known_marketplaces.json");
  let known: Record<string, unknown> = {};
  try {
    known = JSON.parse(await actual.readFile(knownPath, "utf8")) as Record<string, unknown>;
  } catch {
    known = {};
  }
  known[market] = { source: { source }, installLocation: location };
  await put(knownPath, json(known));
};
const entry = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ name, source: `./${name}`, description: "d", ...extra });

describe("scanPlugins", () => {
  it("설치 기록이 없거나 풀리지 않으면 플러그인이 없다", async () => {
    expect(await scanPlugins(home)).toEqual({ file: "missing", plugins: [], locked: [] });
    await put(join(home, "plugins", "installed_plugins.json"), "{");
    expect((await scanPlugins(home)).file).toBe("unparsable");
  });

  it("구성 요소를 기본 자리와 매니페스트로 알아보고, 나머지 뿌리 항목은 알아보지 못한 것이다", async () => {
    const p1 = join(root, "cache", "m", "p1", "1.0.0");
    await put(join(p1, ".claude-plugin", "plugin.json"), json({ name: "p1", version: "1.0.0", author: { name: "a" }, dependencies: ["p2@m", { name: "p3", version: "~1" }] }));
    await put(join(p1, "skills", "s1", "SKILL.md"), "---\nname: s1\n---\n");
    await put(join(p1, "hooks", "hooks.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "x" }] }] } }));
    await put(join(p1, ".mcp.json"), json({ mcpServers: { db: { command: "srv" }, broken: "nope" } }));
    await put(join(p1, "tool.json"), "{}");
    await put(join(p1, "README.md"), "x");
    await put(join(p1, ".orphaned_at"), "x");
    const p2 = join(root, "cache", "m", "p2", "2.0.0");
    await put(join(p2, "skills", "only", "SKILL.md"), "---\nname: only\n---\n");
    await put(join(p2, "LICENSE"), "MIT");
    await writeMarket("m", [entry("p1"), entry("p2"), entry("gone")]);
    await writeInstalled({
      "p2@m": [{ scope: "user", installPath: p2, version: "2.0.0" }],
      "p1@m": [{ scope: "user", installPath: p1, version: "1.0.0" }],
      "gone@m": [{ scope: "project", installPath: join(root, "missing"), projectPath: join(root, "proj") }],
    });
    const scan = await scanPlugins(home);
    expect(scan.plugins.map((p) => p.id)).toEqual(["gone@m", "p1@m", "p2@m"]);
    const [gone, one, two] = scan.plugins;
    expect(gone).toMatchObject({ exists: false, compositionKnown: false, dependencies: null, scopes: ["project"], name: "gone", hooksUnreadable: true });
    expect(one).toMatchObject({ name: "p1", manifest: "ok", marketplaceEntry: "ok", compositionKnown: true, components: ["hooks", "mcpServers", "skills"], unknownEntries: ["tool.json"], dependencies: ["p2", "p3"] });
    expect(one!.mcpServers.map((s) => [s.name, s.definition !== null])).toEqual([
      ["db", true],
      ["broken", false],
    ]);
    // 매니페스트가 없어도 구성을 아는 플러그인이다(마켓 항목이 매니페스트 노릇을 한다)
    expect(two).toMatchObject({ manifest: "missing", compositionKnown: true, components: ["skills"], unknownEntries: [], dependencies: [] });
  });

  it("매니페스트가 가리키는 폴더는 알아보지 못한 것이 아니고, 인라인 훅과 MCP 정의도 읽는다", async () => {
    const p = join(root, "p");
    await put(
      join(p, ".claude-plugin", "plugin.json"),
      json({ name: "p", defaultEnabled: false, skills: "./extra-skills/", commands: ["./cmds/a.md"], hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "y" }] }] }, mcpServers: { inline: { url: "https://e.example/mcp" } }, experimental: { themes: "./my-themes/" } }),
    );
    await put(join(p, "extra-skills", "x", "SKILL.md"), "---\nname: x\n---\n");
    await put(join(p, "cmds", "a.md"), "x");
    await put(join(p, "my-themes", "t.json"), "{}");
    await put(join(p, "workflows", "w.js"), "x");
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin).toMatchObject({ unknownEntries: [], components: ["commands", "hooks", "mcpServers", "skills", "themes", "workflows"] });
    expect(plugin!.skillRoots).toEqual([join(p, "skills"), join(p, "extra-skills")]);
    expect(plugin!.mcpServers.map((s) => s.name)).toEqual(["inline"]);
  });

  it("훅 파일이 풀리지 않으면 훅을 읽지 못했다고 적는다. 구성은 안다", async () => {
    const p = join(root, "p");
    await put(join(p, "hooks", "hooks.json"), "{");
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    expect((await scanPlugins(home)).plugins[0]).toMatchObject({ compositionKnown: true, hooksUnreadable: true, components: ["hooks"] });
  });

  it("매니페스트가 있는데 풀리지 않으면 구성을 모르는 플러그인이다. 구성과 스킬을 보지 않는다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), "{");
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    expect((await scanPlugins(home)).plugins[0]).toMatchObject({ manifest: "unparsable", compositionKnown: false, dependencies: null, components: [], skillRoots: [], hooksUnreadable: true, mcpUnreadable: true });
  });

  it("뿌리에 바로 놓인 SKILL.md와 소개도 구성 요소도 아닌 매니페스트 열쇠, 상속된 이름의 뿌리 항목은 알아보지 못한 것이다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", description: "d", keywords: ["k"], futureThing: true, experimental: { themes: "./t/", gadgets: "./g/" } }));
    await put(join(p, "SKILL.md"), "---\nname: single\n---\n");
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    await put(join(p, "constructor"), "x");
    await put(join(p, "toString"), "x");
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin!.unknownEntries).toEqual(["SKILL.md", "constructor", "manifest:experimental.gadgets", "manifest:futureThing", "toString"]);
    expect(plugin!.components).toEqual(["skills", "themes"]);
    expect(plugin!.components.every((c) => typeof c === "string")).toBe(true);
  });

  it("유효 이름은 plugin.json의 name이고, 설치·켜짐의 이름은 마켓 항목의 이름이다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "runtime-name" }));
    await put(join(p, "skills", "one", "SKILL.md"), "---\nname: one\n---\n");
    await writeMarket("demo", [entry("store-alias")]);
    await writeInstalled({ "store-alias@demo": [{ scope: "user", installPath: p }] });
    expect((await scanPlugins(home)).plugins[0]).toMatchObject({ id: "store-alias@demo", entryName: "store-alias", name: "runtime-name" });
  });

  it("plugin.json이 없으면 마켓 항목이 매니페스트다. 구성 요소와 알아보지 못한 열쇠를 거기서 읽는다", async () => {
    const p = join(root, "p");
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    await writeMarket("m", [entry("p", { category: "dev", lspServers: { ts: { command: "tsls" } }, mcpServers: { live: { command: "srv" } }, dependencies: ["helper@other"], gizmo: 1 })]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin).toMatchObject({ manifest: "missing", compositionKnown: true, components: ["lspServers", "mcpServers", "skills"], dependencies: ["helper"], unknownEntries: ["entry:gizmo"] });
    expect(plugin!.mcpServers.map((s) => s.name)).toEqual(["live"]);
  });

  it("plugin.json이 있으면 마켓 항목의 skills·hooks 같은 구성 요소가 더해진다. strict가 거짓이면 뜨지 않는 조합이라 구성을 모른다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p" }));
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    await put(join(p, "more", "extra", "SKILL.md"), "---\nname: extra\n---\n");
    await writeMarket("m", [entry("p", { skills: ["./more/extra"], hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard" }] }] }, dependencies: ["dep"] })]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin).toMatchObject({ compositionKnown: true, components: ["hooks", "skills"], dependencies: ["dep"], unknownEntries: [] });
    expect(plugin!.skillRoots).toEqual([join(p, "skills"), join(p, "more", "extra")]);
    await writeMarket("m", [entry("p", { strict: false, skills: ["./more/extra"] })]);
    expect((await scanPlugins(home)).plugins[0]).toMatchObject({ compositionKnown: false });
  });

  it("마켓 항목을 읽지 못하면(마켓 목록이 없음, 그 이름의 항목이 없음) 구성을 모르는 플러그인이다", async () => {
    const p = join(root, "p");
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    expect((await scanPlugins(home)).plugins[0]).toMatchObject({ marketplaceEntry: "missing", compositionKnown: false });
    await writeMarket("m", [entry("other")]);
    expect((await scanPlugins(home)).plugins[0]).toMatchObject({ marketplaceEntry: "missing", compositionKnown: false });
  });

  it("설정에 값이 없을 때 켜지는지: 마켓에서 설치한 것은 무엇을 적었든 꺼짐이고, 스킬 폴더에 둔 것은 매니페스트가 끄지 않으면 켜짐이다(짝 18차 뒤)", async () => {
    await writeMarket("m", [entry("p", { defaultEnabled: true })]);
    const byDefault = async (id: string, manifest: object) => {
      const p = join(root, id);
      await put(join(p, ".claude-plugin", "plugin.json"), json(manifest));
      await writeInstalled({ [id]: [{ scope: "user", installPath: p }] });
      return (await scanPlugins(home)).plugins[0]!.defaultEnabled;
    };
    for (const defaultEnabled of [true, false, undefined]) expect(await byDefault("p@m", { name: "p", defaultEnabled })).toBe(false);
    const fromFolder = async (text: string) => {
      const p = join(root, "folder");
      await put(join(p, ".claude-plugin", "plugin.json"), text);
      return (await readPluginInstall({ id: "p@skills-dir", installPath: p, records: [] }, { file: "missing", markets: new Map() })).defaultEnabled;
    };
    expect([await fromFolder(json({ name: "p" })), await fromFolder(json({ name: "p", defaultEnabled: true })), await fromFolder(json({ name: "p", defaultEnabled: false })), await fromFolder("{")]).toEqual([true, true, false, true]);
  });

  it("같은 id·같은 설치 위치의 기록은 범위를 합쳐 하나로 본다. 기록의 차례는 따로 남기고, 나머지는 차례와 상관없이 같다", async () => {
    const p = join(root, "p");
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }, { scope: "project", installPath: p, projectPath: join(root, "proj") }] });
    const a = await scanPlugins(home);
    await writeInstalled({ "p@m": [{ scope: "project", installPath: p, projectPath: join(root, "proj") }, { scope: "user", installPath: p }] });
    const b = await scanPlugins(home);
    expect(a.plugins).toHaveLength(1);
    expect(a.plugins[0]!.scopes).toEqual(["project", "user"]);
    const [user, project] = [{ scope: "user", projectPath: null }, { scope: "project", projectPath: normalizePath(join(root, "proj")) }];
    expect([a, b].map(({ plugins }) => plugins[0]!.records)).toEqual([[{ order: 0, ...user }, { order: 1, ...project }], [{ order: 0, ...project }, { order: 1, ...user }]]);
    const rest = ({ plugins }: typeof a): string => JSON.stringify(plugins.map((plugin) => ({ ...plugin, records: [] })));
    expect(rest(a)).toBe(rest(b));
  });

  it("뿌리의 문서(.md, SKILL.md 제외)와 보조 폴더 일곱(대소문자를 가리지 않음)은 소개 쪽이다. 꼴이 다르면 알아보지 못한 것이다", async () => {
    const p = join(root, "p");
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    for (const doc of ["AGENTS.md", "CLAUDE.md", "CODE_OF_CONDUCT.md", "notes.MD"]) await put(join(p, doc), "x");
    for (const dir of ["Docs", "tests", "test", "examples", "assets", "images", "scripts"]) await put(join(p, dir, "f.txt"), "x");
    // 다른 도구가 읽는 설정 파일, 이름을 모르는 폴더, 뿌리의 스킬 파일, 소개 이름으로 시작하는 폴더, .md로 끝나는 폴더
    await put(join(p, "gemini-extension.json"), "{}");
    await put(join(p, "tools", "f.txt"), "x");
    await put(join(p, "skill.md"), "---\nname: root\n---\n");
    await put(join(p, "readme-dir", "f.txt"), "x");
    await put(join(p, "guide.md", "f.txt"), "x");
    // 보조 폴더의 이름이지만 파일이다
    const q = join(root, "q");
    await put(join(q, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    await put(join(q, "scripts"), "x");
    await writeMarket("m", [entry("p"), entry("q")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }], "q@m": [{ scope: "user", installPath: q }] });
    const [plugin, other] = (await scanPlugins(home)).plugins;
    expect(plugin!.unknownEntries).toEqual(["gemini-extension.json", "guide.md", "readme-dir", "skill.md", "tools"]);
    expect(other!.unknownEntries).toEqual(["scripts"]);
  });

  it("매니페스트에 name이 없거나 글자가 아니거나 비었으면 풀리지 않는 매니페스트다. 구성을 모른다", async () => {
    const p = join(root, "p");
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    for (const manifest of [{ description: "d" }, { name: 3 }, { name: "" }]) {
      await put(join(p, ".claude-plugin", "plugin.json"), json(manifest));
      expect((await scanPlugins(home)).plugins[0]).toMatchObject({ manifest: "unparsable", compositionKnown: false, name: "p" });
    }
  });

  it("마켓의 installLocation이 파일이면 그 파일이 마켓 파일이다", async () => {
    const p = join(root, "p");
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    const file = join(root, "markets", "url-market.json");
    await put(file, json({ name: "u", plugins: [entry("p")] }));
    await put(join(home, "plugins", "known_marketplaces.json"), json({ u: { source: { source: "url" }, installLocation: file } }));
    await writeInstalled({ "p@u": [{ scope: "user", installPath: p }] });
    expect((await scanPlugins(home)).plugins[0]).toMatchObject({ marketplaceEntry: "ok", compositionKnown: true });
  });

  it("마켓 항목의 source가 마켓의 뿌리이고 skills를 적었으면 기본 skills/는 찾지 않는다. 뿌리가 아니면 더한다", async () => {
    const p = join(root, "p");
    await put(join(p, "skills", "other", "SKILL.md"), "---\nname: other\n---\n");
    await put(join(p, "a", "SKILL.md"), "---\nname: a\n---\n");
    await put(join(p, "b", "one", "SKILL.md"), "---\nname: one\n---\n");
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    for (const source of [".", "./"]) {
      await writeMarket("m", [{ name: "p", source, skills: ["./a", "./b"] }]);
      expect((await scanPlugins(home)).plugins[0]!.skillRoots).toEqual([join(p, "a"), join(p, "b")]);
    }
    await writeMarket("m", [{ name: "p", source: "./p", skills: ["./a"] }]);
    expect((await scanPlugins(home)).plugins[0]!.skillRoots).toEqual([join(p, "skills"), join(p, "a")]);
  });

  it("skills가 플러그인 뿌리 자신을 가리키면 스킬 경로로 보지 않고 알아보지 못한 것으로 둔다", async () => {
    const p = join(root, "p");
    await put(join(p, "SKILL.md"), "---\nname: root\n---\n");
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    for (const skills of [".", "./", ["./", "./skills"]]) {
      await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", skills }));
      const [plugin] = (await scanPlugins(home)).plugins;
      expect(plugin!.skillRoots).toEqual([join(p, "skills")]);
      expect(plugin!.unknownEntries).toEqual(["SKILL.md", "manifest:skills=."]);
    }
  });

  it("마켓 항목의 hooks를 경로로 적었으면 훅이 든 플러그인이지만 그 훅은 돌지 않는다. 읽지 못한 것이 아니다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p" }));
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    await put(join(p, "more-hooks.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "g" }] }] } }));
    await writeMarket("m", [entry("p", { hooks: "./more-hooks.json" })]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin).toMatchObject({ compositionKnown: true, hooksUnreadable: false, components: ["hooks", "skills"], unknownEntries: [] });
    expect(JSON.stringify(plugin!.hookEvents)).toBe("[{}]");
  });

  it("plugin.json이 있어도 마켓 항목의 모르는 열쇠는 알아보지 못한 것이다. 항목의 mcpServers·userConfig는 듣지 않으므로 세지 않는다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p" }));
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    await writeMarket("m", [entry("p", { category: "dev", gizmo: 1, mcpServers: { live: { command: "srv" } }, userConfig: { k: {} } })]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin).toMatchObject({ components: ["skills"], unknownEntries: ["entry:gizmo"] });
    expect(plugin!.mcpServers).toEqual([]);
  });

  it("설치 ID가 @builtin으로 끝나는 것은 플러그인으로 세지 않는다", async () => {
    const p = join(root, "p");
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }], "tool-thing@builtin": [{ scope: "user", installPath: join(root, "builtin") }] });
    expect((await scanPlugins(home)).plugins.map((x) => x.id)).toEqual(["p@m"]);
  });

  it("스킬 폴더에 둔 플러그인(@skills-dir)은 마켓 항목 없이 매니페스트와 폴더로 구성을 안다. 뿌리의 SKILL.md는 알아보지 못한 것이다", async () => {
    const p = join(root, "skills", "tool-folder");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "my-tool" }));
    await put(join(p, "SKILL.md"), "---\nname: my-tool\n---\n");
    await put(join(p, "skills", "inner", "SKILL.md"), "---\nname: inner\n---\n");
    const [plugin] = await readSkillsDirPlugins([{ path: p, scope: "user", projectRoot: null }]);
    expect(plugin).toMatchObject({ id: "my-tool@skills-dir", entryName: "my-tool", name: "my-tool", marketplace: "skills-dir", marketplaceEntry: "none", compositionKnown: true, scopes: ["user"], projectPaths: [], unknownEntries: ["SKILL.md"], components: ["skills"], defaultEnabled: true });
  });

  it("스킬 폴더에 둔 플러그인의 매니페스트가 풀리지 않거나 name이 없으면 구성을 모르고 이름은 폴더 이름이다", async () => {
    const p = join(root, "skills", "broken-tool");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ description: "d" }));
    const [plugin] = await readSkillsDirPlugins([{ path: p, scope: "project", projectRoot: "/proj" }]);
    expect(plugin).toMatchObject({ id: "broken-tool@skills-dir", manifest: "unparsable", compositionKnown: false, scopes: ["project"], projectPaths: ["/proj"] });
  });

  it("MCP 서버는 기본 .mcp.json 다음에 매니페스트의 선언을 적은 차례대로 읽고 같은 이름은 나중 것이 그 자리에서 통째로 대신한다. 목록에 경로와 인라인을 섞을 수 있고 주소는 읽지 못한다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", mcpServers: ["./servers.json", { extra: { command: "e" }, db: { command: "inline-db" } }, "https://example.com/tools.mcpb"] }));
    await put(join(p, ".mcp.json"), json({ mcpServers: { keep: { command: "k" }, db: { command: "default-db", env: { K: "1" } } } }));
    await put(join(p, "servers.json"), json({ mcpServers: { db: { command: "file-db" } } }));
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin!.mcpServers.map((s) => [s.name, s.definition])).toEqual([
      ["keep", { command: "k" }],
      ["db", { command: "inline-db" }],
      ["extra", { command: "e" }],
    ]);
    expect(plugin!.mcpUnreadable).toBe(true);
    expect(plugin!.unknownEntries).toEqual([]);
  });

  it("같은 MCP 파일을 두 번 선언하면 나중 자리에서 다시 대신한다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", mcpServers: ["./a.json", "./b.json", "./a.json"] }));
    await put(join(p, "a.json"), json({ mcpServers: { db: { command: "from-a" } } }));
    await put(join(p, "b.json"), json({ mcpServers: { db: { command: "from-b" } } }));
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    expect((await scanPlugins(home)).plugins[0]!.mcpServers).toEqual([{ name: "db", definition: { command: "from-a" } }]);
  });

  it("매니페스트의 hooks 목록은 경로와 인라인 묶음을 섞을 수 있고, 기본 hooks/hooks.json 뒤에 차례대로 더해진다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", hooks: ["./extra-hooks.json", { PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "inline" }] }] }] }));
    await put(join(p, "hooks", "hooks.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "default" }] }] } }));
    await put(join(p, "extra-hooks.json"), json({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "file" }] }] } }));
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const [plugin] = (await scanPlugins(home)).plugins;
    const events = plugin!.hookEvents[0] as Record<string, { matcher?: string }[]>;
    expect(events.PreToolUse!.map((g) => g.matcher)).toEqual(["Bash", "Write"]);
    expect(Object.keys(events).sort()).toEqual(["PreToolUse", "SessionStart"]);
    expect(plugin).toMatchObject({ hooksUnreadable: false, unknownEntries: [] });
  });

  it("skills가 플러그인 뿌리를 가리키는 링크여도 뿌리 자신으로 보고 스킬 경로에서 뺀다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", skills: ["./alias"] }));
    await put(join(p, "SKILL.md"), "---\nname: root\n---\n");
    await linkDir(p, join(p, "alias"));
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin!.skillRoots).toEqual([join(p, "skills")]);
    expect(plugin!.unknownEntries).toEqual(["SKILL.md", "manifest:skills=."]);
  });

  it("기본 skills/가 플러그인 뿌리를 가리키는 링크면 훑지 않고 알아보지 못한 것(skills=.)으로 둔다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p" }));
    await put(join(p, "SKILL.md"), "---\nname: root\n---\n");
    await linkDir(p, join(p, "skills"));
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin!.skillRoots).toEqual([]);
    expect(plugin!.unknownEntries).toEqual(["SKILL.md", "skills=."]);
  });

  it("매니페스트가 기본 훅 파일을 다시 가리켜도 그 파일은 한 번만 읽는다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", hooks: "./hooks/hooks.json" }));
    await put(join(p, "hooks", "hooks.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "x" }] }] } }));
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const [plugin] = (await scanPlugins(home)).plugins;
    expect((plugin!.hookEvents[0] as Record<string, unknown[]>).PreToolUse).toHaveLength(1);
  });

  it("매니페스트가 선언한 훅·MCP 파일이 없으면 그 종류를 읽지 못한 것이다. 기본 파일이 없는 것은 정상이다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", hooks: "./missing-hooks.json", mcpServers: "./missing-mcp.json" }));
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    expect((await scanPlugins(home)).plugins[0]).toMatchObject({ hooksUnreadable: true, mcpUnreadable: true, mcpServers: [] });
    // 기본 파일을 다시 가리켰는데 그 파일도 없다(먼저 기본 파일로 읽었어도 선언한 것은 없다고 알린다)
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", hooks: "./hooks/hooks.json", mcpServers: "./.mcp.json" }));
    expect((await scanPlugins(home)).plugins[0]).toMatchObject({ hooksUnreadable: true, mcpUnreadable: true });
    // 선언하지 않았고 기본 파일도 없다
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p" }));
    expect((await scanPlugins(home)).plugins[0]).toMatchObject({ hooksUnreadable: false, mcpUnreadable: false });
  });

  it("훅 파일에 hooks 감싸개가 없거나 처리기 하나라도 형식에 맞지 않으면 그 파일의 훅은 하나도 넣지 않고 읽지 못한 것이다", async () => {
    const p = join(root, "p");
    const guard = { matcher: "Bash", hooks: [{ type: "command", command: "g" }] };
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", hooks: "./extra.json" }));
    await put(join(p, "hooks", "hooks.json"), json({ PreToolUse: [guard] }));
    await put(join(p, "extra.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "g" }, { type: "command" }] }] } }));
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin).toMatchObject({ compositionKnown: true, hooksUnreadable: true, components: ["hooks"] });
    expect(JSON.stringify(plugin!.hookEvents)).toBe("[{}]");
  });

  it("매니페스트와 마켓 항목의 인라인 훅은 감싸개 없는 사건 묶음이다. 감싸개를 씌우면 읽지 못한 것이고 그 묶음은 넣지 않는다", async () => {
    const p = join(root, "p");
    const map = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "g" }] }] };
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", hooks: { hooks: map } }));
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    let [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin!.hooksUnreadable).toBe(true);
    expect(JSON.stringify(plugin!.hookEvents)).toBe("[{}]");
    // 매니페스트의 인라인은 맞고 마켓 항목의 것에 감싸개를 씌웠다. 항목의 것은 사건을 대신하지 못한다
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", hooks: map }));
    await writeMarket("m", [entry("p", { hooks: { hooks: map } })]);
    [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin!.hooksUnreadable).toBe(true);
    expect(JSON.stringify(plugin!.hookEvents)).toBe(JSON.stringify([map]));
  });

  it("선언한 구성 요소 경로가 플러그인 뿌리 밖으로 풀리면 도구가 버리므로 읽지 않는다. 훅·MCP는 읽지 못한 것, 스킬 경로는 알아보지 못한 것(skills=..)이다", async () => {
    const p = join(root, "p");
    // 이름이 뿌리 이름으로 시작하는 옆 폴더(p-shared)도 밖이다
    const outside = join(root, "p-shared");
    await put(join(outside, "hooks.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "g" }] }] } }));
    await put(join(outside, "mcp.json"), json({ mcpServers: { far: { command: "f" } } }));
    await put(join(outside, "skills", "far", "SKILL.md"), "---\nname: far\n---\n");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", hooks: "./../p-shared/hooks.json", mcpServers: "./../p-shared/mcp.json", skills: "./../p-shared/skills" }));
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const check = async (): Promise<void> => {
      const [plugin] = (await scanPlugins(home)).plugins;
      expect(plugin).toMatchObject({ hooksUnreadable: true, mcpUnreadable: true, mcpServers: [], skillRoots: [join(p, "skills")] });
      expect(JSON.stringify(plugin!.hookEvents)).toBe("[{}]");
      expect(plugin!.unknownEntries).toContain("manifest:skills=..");
    };
    await check();
    // 뿌리 안의 링크가 밖을 가리켜도 밖이다
    await linkDir(outside, join(p, "linked"));
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", hooks: "./linked/hooks.json", mcpServers: "./linked/mcp.json", skills: "./linked/skills" }));
    await check();
    // 밖을 가리키는 스킬 경로는 없어도 알아보지 못한 것이다. 안쪽의 없는 경로는 밖이 아니다
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", skills: "./../gone" }));
    let [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin).toMatchObject({ hooksUnreadable: false, mcpUnreadable: false, skillRoots: [join(p, "skills")] });
    expect(plugin!.unknownEntries).toContain("manifest:skills=..");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", skills: "./nope" }));
    [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin!.skillRoots).toEqual([join(p, "skills"), join(p, "nope")]);
    expect(plugin!.unknownEntries).not.toContain("manifest:skills=..");
  });

  it("기본 hooks/hooks.json도 플러그인 뿌리 밖으로 풀리면 도구가 건너뛰므로 읽지 않고 읽지 못한 것이다. 매니페스트가 같은 경로를 다시 적어도 같다", async () => {
    const p = join(root, "p");
    const outside = join(root, "dotfiles");
    await put(join(outside, "hooks.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "g" }] }] } }));
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p" }));
    await linkDir(outside, join(p, "hooks"));
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    let [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin).toMatchObject({ hooksUnreadable: true, components: ["hooks"] });
    expect(JSON.stringify(plugin!.hookEvents)).toBe("[{}]");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", hooks: "./hooks/hooks.json" }));
    [plugin] = (await scanPlugins(home)).plugins;
    expect(plugin!.hooksUnreadable).toBe(true);
    expect(JSON.stringify(plugin!.hookEvents)).toBe("[{}]");
    // 기본 .mcp.json의 자리도 같다. 매니페스트에 적은 서버는 싣는다
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", mcpServers: { db: { command: "d" } } }));
    expect((await scanPlugins(home)).plugins[0]).toMatchObject({ mcpUnreadable: false, mcpServers: [{ name: "db" }] });
    await linkDir(outside, join(p, ".mcp.json"));
    expect((await scanPlugins(home)).plugins[0]).toMatchObject({ mcpUnreadable: true, serversLocked: false, mcpServers: [{ name: "db" }] });
  });

  it("선언한 경로에 .. 부분이 있어도 플러그인 안으로 풀리면 훅과 스킬은 읽는다. MCP 파일은 도구가 읽지 않으므로 앞의 정의를 덮지 않는다", async () => {
    const p = join(root, "p");
    await put(join(p, ".mcp.json"), json({ mcpServers: { db: { command: "default-db" } } }));
    await put(join(p, "x.json"), json({ mcpServers: { db: { command: "file-db" } } }));
    await put(join(p, "sub", "keep.txt"), "x");
    await put(join(p, "h.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "g" }] }] } }));
    await put(join(p, "extra", "one", "SKILL.md"), "---\nname: one\n---\n");
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const scan = async (manifest: Record<string, unknown>) => {
      await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", ...manifest }));
      return (await scanPlugins(home)).plugins[0]!;
    };
    expect(await scan({ mcpServers: "./sub/../x.json" })).toMatchObject({ mcpUnreadable: true, mcpServers: [{ name: "db", definition: { command: "default-db" } }] });
    const hooked = await scan({ hooks: "./sub/../h.json" });
    expect(hooked.hooksUnreadable).toBe(false);
    expect(Object.keys(hooked.hookEvents[0] as object)).toEqual(["PreToolUse"]);
    expect(await scan({ skills: "./sub/../extra" })).toMatchObject({ skillRoots: [join(p, "skills"), join(p, "extra")] });
    // 이름에 ..이 든 폴더(a..b)는 .. 부분이 아니다
    await put(join(p, "a..b", "y.json"), json({ mcpServers: { more: { command: "m" } } }));
    const ok = await scan({ mcpServers: ["./x.json", "./a..b/y.json"], hooks: "./h.json", skills: "./extra" });
    expect(ok).toMatchObject({ mcpUnreadable: false, hooksUnreadable: false, skillRoots: [join(p, "skills"), join(p, "extra")] });
    expect(ok.mcpServers).toEqual([
      { name: "db", definition: { command: "file-db" } },
      { name: "more", definition: { command: "m" } },
    ]);
  });

  /** 도구의 검증에 걸리는 선언. 열쇠마다 한 꼴 이상, 꼴마다 한 열쇠 이상을 Claude Code 2.1.356에서 확인했다(짝 20차 뒤) */
  const REJECTED: readonly object[] = [
    ...["skills", "commands", "agents", "workflows", "outputStyles", "hooks", "mcpServers", "lspServers"].flatMap((key) => ["more", "", ".\\more", "../more", "/more", "C:/more", null, 5, ["./more", "more"], [true]].map((value) => ({ [key]: value }))),
    { hooks: "." },
    { mcpServers: "." },
    { commands: "." },
    ...["https://example.com/x.json", "https://example.com/x.mcpb?y=1", "https://example.com/X.MCPB"].map((url) => ({ mcpServers: url })),
    // 서버 묶음의 주소는 mcpServers에만 적는다
    ...["skills", "commands", "agents", "hooks", "lspServers"].map((key) => ({ [key]: "https://example.com/x.mcpb" })),
    { experimental: { themes: "more" } },
    { experimental: { monitors: ["more"] } },
    { version: 1 },
    { version: null },
  ];

  it("매니페스트의 선언 하나라도 꼴이 틀리면 도구가 플러그인을 통째로 싣지 않는다. 풀리지 않는 매니페스트와 같다", async () => {
    const p = join(root, "p");
    await put(join(p, ".mcp.json"), json({ mcpServers: { db: { command: "d" } } }));
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    const scan = async (more: object) => {
      await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p", ...more }));
      const { manifest, compositionKnown, mcpServers } = (await scanPlugins(home)).plugins[0]!;
      return [manifest, compositionKnown, mcpServers.map(({ name }) => name).join()];
    };
    for (const more of REJECTED) expect([more, await scan(more)]).toEqual([more, ["unparsable", false, ""]]);
    for (const more of [
      { skills: "." },
      { skills: "./" },
      { skills: [] },
      { skills: "./missing", commands: { x: { source: "./x.md" } }, agents: ["./a.md"], workflows: "./w", outputStyles: "./o", lspServers: { go: { command: "gopls" } }, experimental: { themes: "./t", monitors: [{ name: "m" }] } },
      { mcpServers: "https://example.com/x.mcpb" },
      { mcpServers: ["./missing.json", "http://example.com/x.dxt"] },
      { version: "" },
      { keywords: "x", author: "me", description: 5, gizmo: 1 },
    ]) expect([more, await scan(more)]).toEqual([more, ["ok", true, "db"]]);
  });

  it("마켓 항목의 선언이 틀리면 그 항목만 버린다. 다른 항목은 그대로다", async () => {
    const [p, q] = [join(root, "p"), join(root, "q")];
    for (const at of [p, q]) await put(join(at, ".claude-plugin", "plugin.json"), json({ name: "x" }));
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }], "q@m": [{ scope: "user", installPath: q }] });
    for (const more of REJECTED) {
      await writeMarket("m", [entry("p", more as Record<string, unknown>), entry("q")]);
      expect([more, (await scanPlugins(home)).plugins.map(({ marketplaceEntry, compositionKnown }) => [marketplaceEntry, compositionKnown])]).toEqual([more, [["missing", false], ["ok", true]]]);
    }
  });

  it("known_marketplaces.json이 풀리지 않거나 모양이 틀리면 마켓 항목을 읽지 못한 것이다. 파일이 없으면 없는 것이다", async () => {
    const p = join(root, "p");
    await put(join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    expect((await scanPlugins(home)).plugins[0]!.marketplaceEntry).toBe("missing");
    for (const broken of ["{", "[]"]) {
      await put(join(home, "plugins", "known_marketplaces.json"), broken);
      expect((await scanPlugins(home)).plugins[0]).toMatchObject({ marketplaceEntry: "unreadable", compositionKnown: false });
    }
  });

  it("뿌리의 목록을 읽지 못하면 구성을 모르는 플러그인이다", async () => {
    const p = join(root, "p");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "p" }));
    await writeMarket("m", [entry("p")]);
    await writeInstalled({ "p@m": [{ scope: "user", installPath: p }] });
    vi.mocked(fsp.readdir).mockImplementation((async (path: unknown, ...rest: unknown[]) => {
      if (String(path) === p) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return (actual.readdir as (...args: unknown[]) => unknown)(path, ...rest);
    }) as never);
    expect((await scanPlugins(home)).plugins[0]).toMatchObject({ exists: true, compositionKnown: false, unknownEntries: [] });
  });
});

describe("설정에서 켠 플러그인이 어디에서 실리는지(짝 19차). 장면은 실제 Claude Code 2.1.356으로 확인한 것과 같다", () => {
  const ID = "guide@m";
  /** 플러그인 하나를 놓는다. 어디의 것인지는 서버 이름으로 가른다 */
  const plugin = (at: string, server: string, version?: string): Promise<void[]> =>
    Promise.all([put(join(at, ".claude-plugin", "plugin.json"), json({ name: "guide", version })), put(join(at, ".mcp.json"), json({ mcpServers: { [server]: { command: server } } }))]);
  const market = (...parts: string[]): string => join(root, "markets", "m", ...parts);
  const copy = (version: string): string => join(home, "plugins", "cache", "m", "guide", version);
  const record = (installPath: string, more: object = {}): Record<string, unknown[]> => ({ [ID]: [{ scope: "project", projectPath: join(root, "proj"), installPath, ...more }] });
  /** 켜 두었을 때 찾은 플러그인마다의 서버와 실리는 방식 */
  const found = async (): Promise<unknown[]> => (await scanPlugins(home, [ID])).plugins.map(({ mcpServers, reach }) => [mcpServers.map(({ name }) => name).join(), reach]);

  it("이 PC의 폴더나 파일로 더한 마켓의 플러그인은 설치 기록과 사본이 있어도 마켓 폴더의 원본이 켠 곳마다 실린다", async () => {
    await plugin(market("guide"), "source", "1.0.0");
    await plugin(copy("1.0.0"), "copy", "1.0.0");
    for (const source of ["directory", "file"]) {
      await writeMarket("m", [entry("guide")], source);
      await writeInstalled({});
      expect(await found()).toEqual([["source", "everywhere"]]);
      expect((await scanPlugins(home)).plugins).toEqual([]);
      await writeInstalled(record(copy("1.0.0")));
      expect(await found()).toEqual([["source", "everywhere"]]);
      const [known] = (await scanPlugins(home)).plugins;
      expect(known).toMatchObject({ id: ID, scopes: ["project"], installPath: market("guide"), compositionKnown: true });
      expect(known!.projectPaths).toHaveLength(1);
    }
    // 받아 온 마켓이면 기록의 사본이 기록의 범위에서만 실린다
    await writeMarket("m", [entry("guide")]);
    expect(await found()).toEqual([["copy", "recorded"]]);
  });

  it("비어 있는 사본은 없는 플러그인이고, 제자리에서 싣는 빈 원본은 마켓 항목에 적은 것이 실린다(짝 20차)", async () => {
    const inline = [entry("guide", { mcpServers: { inline: { command: "x" } } })];
    await fsp.mkdir(market("guide"), { recursive: true });
    await fsp.mkdir(copy("1.0.0"), { recursive: true });
    await writeInstalled(record(copy("1.0.0")));
    await writeMarket("m", inline);
    expect((await scanPlugins(home, [ID])).plugins).toMatchObject([{ exists: false, compositionKnown: false, mcpServers: [] }]);
    await writeMarket("m", inline, "directory");
    expect((await scanPlugins(home, [ID])).plugins).toMatchObject([{ exists: true, compositionKnown: true, mcpServers: [{ name: "inline" }], reach: "everywhere" }]);
    await fsp.rm(market("guide"), { recursive: true });
    expect((await scanPlugins(home, [ID])).plugins).toMatchObject([{ exists: false, compositionKnown: false, mcpServers: [] }]);
  });

  it("원본의 자리는 마켓의 뿌리에서 시작하고, 이름만 적었으면 pluginRoot에서 시작한다. 도구가 받지 않는 꼴이면 없다", async () => {
    await plugin(market(), "top");
    await plugin(market("guide"), "source");
    await plugin(market("plugins", "guide"), "inner");
    await plugin(market("plugins", "team", "guide"), "deep");
    await plugin(join(root, "markets", "guide"), "outside");
    for (const [source, pluginRoot, server] of [
      ["./guide", undefined, "source"],
      ["./guide/", undefined, "source"],
      ["./guide", "./plugins", "source"],
      ["guide", "./plugins", "inner"],
      ["guide", "plugins", "inner"],
      ["guide", "./", "source"],
      ["guide", ".", "source"],
      ["guide", "./plugins/", "inner"],
      ["guide", "plugins/team", "deep"],
      ["./", undefined, "top"],
      [".", undefined, "top"],
      ["guide", undefined, null],
      ["plugins/guide", "./", null],
      [".\\plugins\\guide", undefined, null],
      ["../guide", undefined, null],
      ["./../guide", undefined, null],
      ["..", "./plugins", null],
      ["..", "./plugins/team", null],
      ["", "./plugins", null],
      // pluginRoot는 마켓 안의 상대 경로만이다. 받지 않는 글이어도 ./로 시작하는 원본은 그대로 실린다
      ...["..", "./../guide/..", "plugins/../plugins", "plugins/./team", "plugins//team", ".\\plugins", "plugins\\team", "", "/", market("plugins"), market("plugins").replace(/\\/g, "/"), "//127.0.0.1/none", "\\\\127.0.0.1\\none"].flatMap(
        (outside) => [["guide", outside, null], ["./guide", outside, "source"]] as const,
      ),
      [{ source: "url", url: "https://example.com/guide.git" }, undefined, null],
    ] as const) {
      await writeMarket("m", [entry("guide", { source })], "directory", { pluginRoot });
      expect([source, pluginRoot, await found()]).toEqual([source, pluginRoot, server === null ? [] : [[server, "everywhere"]]]);
    }
  });

  it("마켓 안의 연결이 네트워크를 가리키면 그 원본을 열어 보지 않는다. 마켓이 스스로 네트워크에 있으면 그대로 읽는다", async () => {
    await plugin(join(root, "elsewhere"), "source", "2.0.0");
    await linkDir(join(root, "elsewhere"), market("guide"));
    await plugin(copy("1.0.0"), "copy", "1.0.0");
    vi.mocked(fsp.readlink).mockImplementation((async (path: string) => (path === market("guide") ? "\\\\server\\share\\guide" : actual.readlink(path))) as never);
    const opened = (): string[] => [fsp.readFile, fsp.readdir, fsp.stat].flatMap((call) => vi.mocked(call).mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith(market("guide"))));
    for (const source of ["directory", "github"]) {
      await writeMarket("m", [entry("guide", { version: "1.0.0" })], source);
      for (const call of [fsp.readFile, fsp.readdir, fsp.stat]) vi.mocked(call).mockClear();
      expect([source, await found(), opened()]).toEqual([source, [], []]);
    }
    vi.mocked(fsp.readlink).mockImplementation(actual.readlink as never);
    // 사용자가 네트워크에 둔 마켓이다. 이 PC의 폴더를 네트워크 꼴의 경로로 적는다
    const far = `${process.platform === "win32" ? "\\\\?\\" : "/"}${market()}`;
    await fsp.rm(market("guide"));
    await plugin(market("guide"), "source");
    await put(join(home, "plugins", "known_marketplaces.json"), json({ m: { source: { source: "directory", path: far }, installLocation: far } }));
    expect(await found()).toEqual([["source", "everywhere"]]);
  });

  it("로컬 마켓의 목록에서 빠졌으면 기록의 사본이 있어도 구성을 모르고, 원본이 없으면 없는 플러그인이다", async () => {
    await plugin(copy("1.0.0"), "copy", "1.0.0");
    await writeInstalled(record(copy("1.0.0")));
    await writeMarket("m", [], "directory");
    expect((await scanPlugins(home, [ID])).plugins).toMatchObject([{ compositionKnown: false, mcpServers: [] }]);
    await writeMarket("m", [entry("guide")], "directory");
    expect((await scanPlugins(home, [ID])).plugins).toMatchObject([{ exists: false, compositionKnown: false, mcpServers: [] }]);
  });

  it("원본이 연결이면 가리키는 곳이 마켓 안일 때만 실린다", async () => {
    await writeMarket("m", [entry("guide")], "directory");
    await plugin(join(root, "elsewhere"), "outside");
    await linkDir(join(root, "elsewhere"), market("guide"));
    expect((await scanPlugins(home, [ID])).plugins).toMatchObject([{ exists: false, compositionKnown: false, mcpServers: [] }]);
    await fsp.rm(market("guide"));
    await plugin(market("src", "guide"), "inside");
    await linkDir(market("src", "guide"), market("guide"));
    expect(await found()).toEqual([["inside", "everywhere"]]);
  });

  it("받아 온 마켓인데 설치 기록이 없으면 받아 둔 사본 가운데 버전이 맞는 것이다. 마켓 안의 매니페스트가 항목보다 먼저다", async () => {
    const set = async (extra: Record<string, unknown>, own: string | undefined, copies: string[]): Promise<void> => {
      await fsp.rm(join(home, "plugins", "cache"), { recursive: true, force: true });
      await writeMarket("m", [entry("guide", extra)]);
      await plugin(market("guide"), "clone", own);
      for (const version of copies) await plugin(copy(version), `copy ${version}`);
    };
    for (const [extra, own, copies, server] of [
      [{}, "1.0.0", ["1.0.0"], "copy 1.0.0"],
      [{}, "1.1.0", ["1.0.0", "1.1.0"], "copy 1.1.0"],
      [{}, "1.0.0", ["1.0.0", "1.1.0"], "copy 1.0.0"],
      [{}, "1.1.0", ["1.0.0"], null],
      [{ version: "1.2.0" }, undefined, ["1.0.0", "1.2.0"], "copy 1.2.0"],
      [{ version: "2.0.0" }, "1.0.0", ["1.0.0", "2.0.0"], "copy 1.0.0"],
      [{}, "1.0.0+b1", ["1.0.0-b1"], "copy 1.0.0-b1"],
      [{ version: "2.0.0" }, "", ["1.0.0", "2.0.0"], "copy 2.0.0"],
      // 버전도 커밋도 없으면 unknown이다. 이름이 다른 사본은 하나뿐이어도 싣지 않는다
      [{}, undefined, ["unknown", "1.0.0"], "copy unknown"],
      [{}, undefined, ["1.0.0"], null],
      [{ version: "" }, undefined, ["1.0.0"], null],
      // 사본이 없다
      [{}, "1.0.0", [], null],
    ] as const) {
      await set(extra, own, [...copies]);
      const want = server === null ? [] : [[server, "fetched"]];
      expect([extra, own, copies, await found()]).toEqual([extra, own, copies, want]);
    }
    // 원본이 없으면 항목의 버전이다
    await set({ version: "1.2.0" }, "1.0.0", ["1.0.0", "1.2.0"]);
    await fsp.rm(market("guide"), { recursive: true });
    expect(await found()).toEqual([["copy 1.2.0", "fetched"]]);
    // 받아 둔 마켓에 없는 플러그인이면 사본이 있어도 모른다. 켜 두지 않은 것도 찾지 않는다
    expect((await scanPlugins(home, ["other@m", "guide@none", "guide@builtin"])).plugins).toEqual([]);
    expect((await scanPlugins(home)).plugins).toEqual([]);
  });

  it("마켓 안의 플러그인에 버전이 없으면 사본의 이름은 마켓을 받은 커밋의 앞 12자다. 깃 기록이 .gcs-sha보다 먼저다(짝 20차)", async () => {
    const [head, other, stamp] = ["0123456789abcdef0123456789abcdef01234567", "ba9876543210fedcba9876543210fedcba987654", "cccccccccccccccccccccccccccccccccccccccc"];
    const [mine, old, stamped] = [head, other, stamp].map((commit) => commit.slice(0, 12)) as [string, string, string];
    await writeMarket("m", [entry("guide")]);
    await plugin(market("guide"), "clone");
    for (const [files, copies, picked] of [
      [{ ".git/HEAD": "ref: refs/heads/main\n", ".git/refs/heads/main": `${head}\n` }, [mine, "unknown", "1.0.0"], mine],
      [{ ".git/HEAD": "ref: refs/heads/main\n", ".git/packed-refs": `# pack-refs\n${other} refs/heads/main-old\n${head} refs/heads/main\n` }, [old, mine], mine],
      [{ ".git/HEAD": "ref: refs/heads/main\n", ".git/refs/heads/main": `${head}\n`, ".git/packed-refs": `${other} refs/heads/main\n` }, [old, mine], mine],
      [{ ".git/HEAD": `${head}\n` }, [old, mine], mine],
      [{ ".git/HEAD": `${head}\n` }, [old], null],
      [{ ".gcs-sha": stamp }, [stamped, "unknown"], stamped],
      [{ ".gcs-sha": stamp, ".git/HEAD": `${head}\n` }, [stamped, mine], mine],
      [{ ".gcs-sha": stamp, ".git/HEAD": "ref: refs/heads/none\n" }, [stamped, "unknown"], stamped],
      [{ ".gcs-sha": "not a commit" }, ["unknown"], "unknown"],
    ] as const) {
      for (const at of [market(".git"), market(".gcs-sha"), join(home, "plugins", "cache")]) await fsp.rm(at, { recursive: true, force: true });
      for (const [path, text] of Object.entries(files)) await put(market(path), text);
      for (const folder of copies) await plugin(copy(folder), `copy ${folder}`);
      expect([files, copies, await found()]).toEqual([files, copies, picked === null ? [] : [[`copy ${picked}`, "fetched"]]]);
    }
  });

  it("바깥에서 받는 플러그인은 항목의 버전, 고정해 둔 커밋이나 지문의 차례로 이름을 정한다. 둘 다 없으면 unknown, 그것도 없으면 하나 남은 사본이다(짝 20차)", async () => {
    const [commit, digest, url] = ["0123456789abcdef0123456789abcdef01234567", "89abcdef0123456789abcdef0123456789abcdef0123456789abcdef01234567", "https://example.com/x"];
    const short = commit.slice(0, 12);
    // plugins/guide의 sha256 앞 8자
    const place = "1ee96590";
    for (const source of ["github", "directory"]) {
      for (const [from, version, copies, picked] of [
        [{ source: "github", repo: "a/b", sha: commit }, "1.0.0", ["1.0.0", short], "1.0.0"],
        [{ source: "github", repo: "a/b", sha: commit }, undefined, ["1.0.0", short], short],
        [{ source: "github", repo: "a/b", sha: commit }, undefined, ["1.0.0"], null],
        [{ source: "url", url, sha: commit, path: "plugins/guide" }, undefined, [short, `${short}-${place}`], short],
        [{ source: "git-subdir", url, sha: commit, path: "plugins/guide" }, undefined, [short, `${short}-${place}`], `${short}-${place}`],
        [{ source: "git-subdir", url, sha: commit, path: "./plugins/guide/" }, undefined, [short, `${short}-${place}`], `${short}-${place}`],
        [{ source: "git-subdir", url, sha: commit, path: "plugins/guide" }, undefined, [short], null],
        [{ source: "archive", url, sha256: digest }, undefined, ["1.0.0", digest.slice(0, 12)], digest.slice(0, 12)],
        [{ source: "archive", url }, undefined, ["1.0.0"], null],
        [{ source: "archive", url }, "1.0.0", ["1.0.0"], "1.0.0"],
        [{ source: "command", command: "x" }, undefined, ["1.0.0"], null],
        [{ source: "command", command: "x" }, "1.0.0", ["1.0.0"], "1.0.0"],
        [{ source: "npm", package: "x", version: "1.0.0" }, undefined, ["1.0.0"], null],
        [{ source: "npm", package: "x", version: "1.0.0" }, undefined, ["1.0.0", "unknown"], "unknown"],
        [{ source: "npm", package: "x" }, undefined, ["1.0.0"], "1.0.0"],
        [{ source: "url", url }, undefined, ["1.0.0", "unknown"], "unknown"],
        [{ source: "url", url }, undefined, [short], short],
        [{ source: "url", url }, "", [short], short],
        [{ source: "url", url }, undefined, [short, "ba9876543210"], null],
        [{ source: "url", url }, undefined, [], null],
        [{ source: "git-subdir", url, path: "plugins/guide" }, undefined, [`ffffffffffff-${place}`], `ffffffffffff-${place}`],
        [{ source: "git-subdir", url, path: "plugins/guide" }, undefined, [short], null],
      ] as const) {
        await fsp.rm(join(home, "plugins", "cache"), { recursive: true, force: true });
        await writeMarket("m", [entry("guide", { source: from, version })], source);
        for (const folder of copies) await plugin(copy(folder), `copy ${folder}`);
        expect([source, from, version, copies, await found()]).toEqual([source, from, version, copies, picked === null ? [] : [[`copy ${picked}`, "fetched"]]]);
      }
    }
  });

  it("빈 폴더는 사본이 아니다. 버리려고 표시한 사본과 연결된 폴더는, 바깥에서 받는 것의 정해진 이름일 때만 싣는다(짝 20차)", async () => {
    const url = { source: "url", url: "https://example.com/x" };
    const empty = async (at: string) => void (await fsp.mkdir(at, { recursive: true }));
    const marked = async (at: string) => void (await plugin(at, "copy"), await put(join(at, ".orphaned_at"), "1"));
    const linked = async (at: string) => void (await plugin(join(root, "elsewhere"), "copy"), await linkDir(join(root, "elsewhere"), at));
    for (const [why, extra, folder, make, loads] of [
      ["마켓 안, 빈 폴더", { version: "1.0.0" }, "1.0.0", empty, false],
      ["마켓 안, 표시함", { version: "1.0.0" }, "1.0.0", marked, false],
      ["마켓 안, 연결", { version: "1.0.0" }, "1.0.0", linked, false],
      ["바깥의 정해진 이름, 빈 폴더", { source: url, version: "1.0.0" }, "1.0.0", empty, false],
      ["바깥의 정해진 이름, 표시함", { source: url, version: "1.0.0" }, "1.0.0", marked, true],
      ["바깥의 정해진 이름, 연결", { source: url, version: "1.0.0" }, "1.0.0", linked, true],
      ["바깥의 unknown, 표시함", { source: url }, "unknown", marked, true],
      ["바깥의 하나 남은 사본, 빈 폴더", { source: url }, "1.0.0", empty, false],
      ["바깥의 하나 남은 사본, 표시함", { source: url }, "1.0.0", marked, false],
      ["바깥의 하나 남은 사본, 연결", { source: url }, "1.0.0", linked, false],
    ] as const) {
      await fsp.rm(join(home, "plugins", "cache"), { recursive: true, force: true });
      await writeMarket("m", [entry("guide", extra)]);
      await make(copy(folder));
      expect([why, await found()]).toEqual([why, loads ? [["copy", "fetched"]] : []]);
    }
    // 싣지 않는 것은 세지도 않는다. 살아 있는 사본이 하나면 그것이다
    await writeMarket("m", [entry("guide", { source: url })]);
    await fsp.rm(join(home, "plugins", "cache"), { recursive: true, force: true });
    await Promise.all([empty(copy("a")), marked(copy("b")), linked(copy("c")), plugin(copy("d"), "live"), put(copy("note.txt"), "x")]);
    expect(await found()).toEqual([["live", "fetched"]]);
  });

  it("마켓 안의 원본이 마켓 밖을 가리키거나, 목록 파일 하나만 받은 마켓이면 사본도 싣지 않는다(짝 20차)", async () => {
    await writeMarket("m", [entry("guide", { version: "1.0.0" })]);
    await plugin(copy("1.0.0"), "copy", "1.0.0");
    expect(await found()).toEqual([["copy", "fetched"]]);
    await plugin(join(root, "elsewhere"), "outside", "1.0.0");
    await linkDir(join(root, "elsewhere"), market("guide"));
    expect(await found()).toEqual([]);
    const single = join(root, "markets", "one.json");
    const only = async (source: unknown): Promise<unknown[]> => {
      await put(single, json({ name: "m", plugins: [entry("guide", { version: "1.0.0", source })] }));
      await put(join(home, "plugins", "known_marketplaces.json"), json({ m: { source: { source: "url" }, installLocation: single } }));
      return found();
    };
    expect(await only("./guide")).toEqual([]);
    expect(await only({ source: "url", url: "https://example.com/x" })).toEqual([["copy", "fetched"]]);
  });

  it("사본의 이름을 정하는 파일을 지금 열지 못하면 남은 사본을 고르지 않고 찾지 못했다고 적는다(짝 20차)", async () => {
    const lost = { file: "missing", plugins: [], locked: [ID] };
    await writeMarket("m", [entry("guide")]);
    await plugin(market("guide"), "clone", "2.0.0");
    for (const version of ["1.0.0", "2.0.0", "unknown"]) await plugin(copy(version), `copy ${version}`);
    expect(await found()).toEqual([["copy 2.0.0", "fetched"]]);
    const whileLocked = async (file: string): Promise<unknown> => {
      const open = await seal(file);
      const scan = await scanPlugins(home, [ID]);
      await open();
      return scan;
    };
    expect(await whileLocked(market("guide", ".claude-plugin", "plugin.json"))).toEqual(lost);
    // 풀리지 않는 매니페스트는 버전이 없는 것이다
    await put(market("guide", ".claude-plugin", "plugin.json"), "{");
    await writeMarket("m", [entry("guide", { version: "1.0.0" })]);
    expect(await found()).toEqual([["copy 1.0.0", "fetched"]]);
    // 버전이 없으면 마켓의 커밋을 적은 파일이 정한다. 버전이 있으면 그 파일은 상관없다
    await put(market(".git", "HEAD"), "ref: refs/heads/main\n");
    await put(market(".git", "refs", "heads", "main"), "0123456789abcdef0123456789abcdef01234567\n");
    await put(market(".gcs-sha"), "x");
    const commitFiles = [market(".git", "HEAD"), market(".git", "refs", "heads", "main"), market(".gcs-sha")];
    for (const file of commitFiles) expect([file, await whileLocked(file)]).toMatchObject([file, { plugins: [{ installPath: copy("1.0.0") }], locked: [] }]);
    await writeMarket("m", [entry("guide")]);
    for (const file of commitFiles) expect([file, await whileLocked(file)]).toEqual([file, lost]);
    // 바깥에서 받는 것은 사본의 목록이 정한다
    await writeMarket("m", [entry("guide", { source: { source: "url", url: "https://example.com/x" } })]);
    await fsp.rm(copy("unknown"), { recursive: true });
    await fsp.rm(copy("1.0.0"), { recursive: true });
    expect(await found()).toEqual([["copy 2.0.0", "fetched"]]);
    vi.mocked(fsp.readdir).mockImplementation((async (path: string, ...rest: unknown[]) => {
      if (path === join(copy("x"), "..")) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      return (actual.readdir as (...args: unknown[]) => unknown)(path, ...rest);
    }) as never);
    expect(await scanPlugins(home, [ID])).toEqual(lost);
    // 이름이 정해진 사본의 폴더를 열지 못하면 그 사본은 있는 것이고, 구성을 모른다
    await writeMarket("m", [entry("guide", { version: "2.0.0" })]);
    await fsp.rm(market("guide"), { recursive: true });
    vi.mocked(fsp.readdir).mockImplementation((async (path: string, ...rest: unknown[]) => {
      if (path === copy("2.0.0")) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      return (actual.readdir as (...args: unknown[]) => unknown)(path, ...rest);
    }) as never);
    expect(await scanPlugins(home, [ID])).toMatchObject({ plugins: [{ installPath: copy("2.0.0"), exists: true, compositionKnown: false, serversLocked: true, reach: "fetched" }], locked: [] });
  });

  it("사본의 폴더 이름에서는 마켓과 플러그인 이름의 점도 붙임표로 바뀐다. 밑줄은 그대로다", async () => {
    const [id, folder] = ["my.plug_in@my.mar_ket", ["my-mar_ket", "my-plug_in"]] as const;
    await writeMarket("my.mar_ket", [entry("my.plug_in", { source: { source: "url", url: "https://example.com/x.git" } })]);
    await plugin(join(home, "plugins", "cache", "my.mar_ket", "my.plug_in", "1.0.0"), "as is");
    expect((await scanPlugins(home, [id])).plugins).toEqual([]);
    const at = join(home, "plugins", "cache", ...folder, "1.0.0");
    await plugin(at, "copy");
    expect((await scanPlugins(home, [id])).plugins).toMatchObject([{ id, entryName: "my.plug_in", marketplace: "my.mar_ket", installPath: at, reach: "fetched", compositionKnown: true }]);
  });

  it("기록이 하나라도 있으면 사본을 찾지 않는다. 기록 파일을 열지 못했으면 기록이 없다고 하지 않고 찾지 못했다고 적는다. 풀리지 않는 파일이면 도구도 사본을 싣지 않는다", async () => {
    await writeMarket("m", [entry("guide")]);
    await plugin(market("guide"), "clone", "1.1.0");
    for (const version of ["1.0.0", "1.1.0"]) await plugin(copy(version), `copy ${version}`);
    await writeInstalled(record(copy("1.0.0")));
    expect(await found()).toEqual([["copy 1.0.0", "recorded"]]);
    const open = await seal(join(home, "plugins", "installed_plugins.json"));
    expect(await scanPlugins(home, [ID])).toEqual({ file: "unreadable", plugins: [], locked: [ID] });
    // 로컬 마켓의 것은 기록과 상관없이 안다
    await writeMarket("m", [entry("guide")], "directory");
    expect(await scanPlugins(home, [ID])).toMatchObject({ file: "unreadable", plugins: [{ installPath: market("guide"), reach: "everywhere" }], locked: [] });
    await open();
    await writeMarket("m", [entry("guide")]);
    for (const body of ["{ 깨짐", "", "[]", '{"version":2}']) {
      await put(join(home, "plugins", "installed_plugins.json"), body);
      expect([body, await scanPlugins(home, [ID])]).toEqual([body, { file: "unparsable", plugins: [], locked: [] }]);
    }
  });

  it("마켓의 목록을 지금 열지 못하면 기록이 있는 것은 어디에서나 실릴 수 있는 것으로 두고, 없는 것은 찾지 못했다고 적는다. 풀리지 않는 목록의 것은 도구도 싣지 않는다", async () => {
    await writeMarket("m", [entry("guide")], "directory");
    await plugin(market("guide"), "source", "1.0.0");
    await plugin(copy("1.0.0"), "copy", "1.0.0");
    for (const file of [market(".claude-plugin", "marketplace.json"), join(home, "plugins", "known_marketplaces.json")]) {
      await writeInstalled(record(copy("1.0.0")));
      const open = await seal(file);
      expect(await scanPlugins(home, [ID])).toMatchObject({ plugins: [{ reach: "everywhere", compositionKnown: false, serversLocked: true }], locked: [] });
      await writeInstalled({});
      expect(await scanPlugins(home, [ID])).toEqual({ file: "ok", plugins: [], locked: [ID] });
      await open();
      expect(await scanPlugins(home, [ID])).toMatchObject({ plugins: [{ reach: "everywhere", compositionKnown: true, serversLocked: false }], locked: [] });
    }
    await put(market(".claude-plugin", "marketplace.json"), "{");
    expect(await scanPlugins(home, [ID])).toEqual({ file: "ok", plugins: [], locked: [] });
    // 받아 온 마켓의 것은 목록을 열지 못해도 기록의 범위에서만 실린다
    await writeMarket("m", [entry("guide")]);
    await writeInstalled(record(copy("1.0.0")));
    const open = await seal(market(".claude-plugin", "marketplace.json"));
    expect(await scanPlugins(home, [ID])).toMatchObject({ plugins: [{ installPath: copy("1.0.0"), reach: "recorded", serversLocked: true }], locked: [] });
    await open();
  });

  it("지금 열지 못한 파일 때문에 서버를 다 보지 못한 것(serversLocked)과, 풀리지 않아 도구도 싣지 않는 것을 가른다", async () => {
    await writeMarket("m", [entry("guide")], "directory");
    const at = market("guide");
    await plugin(at, "source");
    const one = async () => {
      const [{ serversLocked, mcpUnreadable } = { serversLocked: null, mcpUnreadable: null }] = (await scanPlugins(home, [ID])).plugins;
      return [serversLocked, mcpUnreadable];
    };
    expect(await one()).toEqual([false, false]);
    for (const file of [join(at, ".mcp.json"), join(at, ".claude-plugin", "plugin.json")]) {
      const open = await seal(file);
      expect([file, await one()]).toEqual([file, [true, true]]);
      await open();
      await put(file, "{");
      expect([file, await one()]).toEqual([file, [false, true]]);
      await plugin(at, "source");
    }
    vi.mocked(fsp.readdir).mockImplementation((async (path: string, ...rest: unknown[]) => {
      if (path === at) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      return (actual.readdir as (...args: unknown[]) => unknown)(path, ...rest);
    }) as never);
    expect(await one()).toEqual([true, true]);
  });
});

describe("플러그인 안의 연결은 도구가 여는 자리를 가리킬 때만 따라간다(짝 20차). 장면은 실제 Claude Code 2.1.356으로 확인한 것과 같다", () => {
  const DECLARED = { skills: "./more", hooks: "./conf/hooks.json", mcpServers: "./lib/servers.json" };
  const hook = (event: string): string => json({ hooks: { [event]: [{ hooks: [{ type: "command", command: "x" }] }] } });
  /** 구성 요소의 자리를 모두 채운 플러그인 */
  const fill = (at: string): Promise<void[]> =>
    Promise.all([
      put(join(at, ".claude-plugin", "plugin.json"), json({ name: "guide", ...DECLARED })),
      put(join(at, "hooks", "hooks.json"), hook("Stop")),
      put(join(at, "conf", "hooks.json"), hook("SubagentStop")),
      put(join(at, ".mcp.json"), json({ mcpServers: { own: { command: "own" } } })),
      put(join(at, "lib", "servers.json"), json({ mcpServers: { lib: { command: "lib" } } })),
      put(join(at, "skills", "go", "SKILL.md"), "---\nname: go\n---\n"),
      put(join(at, "more", "extra", "SKILL.md"), "---\nname: extra\n---\n"),
    ]);
  const FULL = { events: ["Stop", "SubagentStop"], servers: ["own", "lib"], skills: ["go", "extra"] };
  type Seen = typeof FULL;
  const without = (what: string): Seen => Object.fromEntries(Object.entries(FULL).map(([key, list]) => [key, list.filter((one) => one !== what)])) as Seen;
  /** 연결로 바꿀 자리마다, 도구가 버렸을 때 남는 것. 매니페스트를 버리면 플러그인이 실리지 않는다 */
  const PARTS = {
    ".claude-plugin": { events: [], servers: [], skills: [] },
    hooks: without("Stop"),
    skills: without("go"),
    "skills/go": without("go"),
    conf: without("SubagentStop"),
    lib: without("lib"),
    more: without("extra"),
  };
  const project = (...parts: string[]): string => join(root, "proj", ...parts);
  /** 플러그인을 두는 네 곳. at은 플러그인의 폴더, near는 도구가 함께 여는 폴더(마켓, 프로젝트)의 다른 곳이고 far는 그 밖이다 */
  const KINDS = {
    "로컬 마켓": { at: () => join(root, "markets", "m", "guide"), near: () => join(root, "markets", "m", "near") },
    "설치한 사본": { at: () => join(home, "plugins", "cache", "m", "guide", "1.0.0"), near: () => join(home, "plugins", "cache", "m", "guide", "near") },
    "사용자의 스킬 폴더": { at: () => join(home, "skills", "guide"), near: () => join(home, "skills", "near") },
    "프로젝트의 스킬 폴더": { at: () => project(".claude", "skills", "guide"), near: () => project("near") },
  };
  type Kind = keyof typeof KINDS;
  const read = async (kind: Kind) => {
    const at = KINDS[kind].at();
    if (kind === "사용자의 스킬 폴더") return (await readSkillsDirPlugins([{ path: at, scope: "user", projectRoot: null }]))[0]!;
    if (kind === "프로젝트의 스킬 폴더") return (await readSkillsDirPlugins([{ path: at, scope: "project", projectRoot: normalizePath(project()) }]))[0]!;
    await writeMarket("m", [entry("guide")], kind === "로컬 마켓" ? "directory" : "github");
    await writeInstalled({ "guide@m": [{ scope: "user", installPath: at }] });
    return (await scanPlugins(home)).plugins[0]!;
  };
  const seen = async (kind: Kind): Promise<Seen> => {
    const plugin = await read(kind);
    const skills: string[] = [];
    for (const path of plugin.skillRoots) skills.push(...(await scanSkillPath(path, plugin.opens)).skills.map(({ dirName }) => dirName));
    return { events: Object.keys((plugin.hookEvents[0] ?? {}) as object), servers: plugin.mcpServers.map(({ name }) => name), skills };
  };

  for (const kind of Object.keys(KINDS) as Kind[]) {
    it(`${kind}에 둔 플러그인`, async () => {
      const { at, near } = KINDS[kind];
      const targets = { own: join(at(), ".own"), near: near(), far: join(root, "far") };
      /** 그 자리의 연결이 가리켜도 되는 곳. 사용자의 스킬 폴더에 둔 것도 선언한 스킬 폴더만은 플러그인 안이어야 한다 */
      const allowed = (part: string): string[] => (kind === "설치한 사본" || (kind === "사용자의 스킬 폴더" && part === "more") ? ["own"] : kind === "사용자의 스킬 폴더" ? ["own", "near", "far"] : ["own", "near"]);
      await Promise.all([at(), ...Object.values(targets)].map(fill));
      expect(await seen(kind)).toEqual(FULL);
      for (const [part, left] of Object.entries(PARTS)) {
        for (const [where, target] of Object.entries(targets)) {
          await fsp.rm(join(at(), part), { recursive: true });
          await linkDir(join(target, part), join(at(), part));
          expect([part, where, await seen(kind)]).toEqual([part, where, allowed(part).includes(where) ? FULL : left]);
          await fsp.rm(join(at(), part));
          await fill(at());
        }
      }
      // 플러그인의 폴더 자체가 연결이다. 사본과 사용자의 스킬 폴더는 어디를 가리켜도 된다
      for (const [where, target] of [["near", targets.near], ["far", targets.far]] as const) {
        await fsp.rm(at(), { recursive: true });
        await linkDir(target, at());
        const loads = where === "near" || kind === "설치한 사본" || kind === "사용자의 스킬 폴더";
        expect([where, await seen(kind)]).toEqual([where, loads ? FULL : PARTS[".claude-plugin"]]);
        await fsp.rm(at());
        await fill(at());
      }
    });

    it(`${kind}에 둔 플러그인의 연결이 네트워크를 가리키면 따라가지 않는다`, async () => {
      const { at } = KINDS[kind];
      const far = join(root, "far");
      await fill(far);
      // 뿌리의 다른 항목은 소개 폴더인지 보려고 조회한다
      for (const [part, left] of [...Object.entries(PARTS), [".mcp.json", without("own")], ["docs", FULL]] as const) {
        await fill(at());
        await fsp.rm(join(at(), part), { recursive: true, force: true });
        await linkDir(join(far, part === "docs" ? "more" : part === ".mcp.json" ? "lib" : part), join(at(), part));
        vi.mocked(fsp.readlink).mockImplementation((async (path: string) => (normalizePath(path) === normalizePath(join(at(), part)) ? "\\\\server\\share\\x" : actual.readlink(path))) as never);
        const follows = [fsp.readFile, fsp.readdir, fsp.stat, fsp.realpath, fsp.lstat];
        for (const call of follows) vi.mocked(call).mockClear();
        const got = await seen(kind);
        // 연결 자체를 보는 것(lstat)만 한다
        const touched = follows.flatMap((call) => vi.mocked(call).mock.calls.map(([path]) => normalizePath(String(path))).filter((path) => path.startsWith(normalizePath(join(at(), part))) && !(call === fsp.lstat && path === normalizePath(join(at(), part)))));
        expect([part, got, [...new Set(touched)]]).toEqual([part, left, []]);
        vi.mocked(fsp.readlink).mockImplementation(actual.readlink as never);
        await fsp.rm(join(at(), part));
      }
    });
  }

  it("로컬 마켓의 목록이 든 폴더가 네트워크를 가리키면 열지 않고 읽지 못한 목록으로 둔다. 커밋을 적은 파일도 따라가지 않는다", async () => {
    const market = (...parts: string[]): string => join(root, "markets", "m", ...parts);
    const lead = (at: string) => vi.mocked(fsp.readlink).mockImplementation((async (path: string) => (path === at ? "\\\\server\\share\\x" : actual.readlink(path))) as never);
    await writeMarket("m", [entry("guide")], "directory");
    await fill(market("guide"));
    await fsp.rename(market(".claude-plugin"), join(root, "far"));
    await linkDir(join(root, "far"), market(".claude-plugin"));
    expect((await scanPlugins(home, ["guide@m"])).plugins).toMatchObject([{ installPath: market("guide"), compositionKnown: true }]);
    lead(market(".claude-plugin"));
    vi.mocked(fsp.readFile).mockClear();
    expect(await scanPlugins(home, ["guide@m"])).toMatchObject({ plugins: [], locked: ["guide@m"] });
    expect(vi.mocked(fsp.readFile).mock.calls.filter(([path]) => String(path).startsWith(market(".claude-plugin")))).toEqual([]);
    await fsp.rm(market(".claude-plugin"));
    await writeMarket("m", [entry("guide")]);
    await linkDir(join(root, "far"), market(".gcs-sha"));
    await fill(join(home, "plugins", "cache", "m", "guide", "unknown"));
    lead(market(".gcs-sha"));
    vi.mocked(fsp.readFile).mockClear();
    expect((await scanPlugins(home, ["guide@m"])).plugins).toMatchObject([{ reach: "fetched", compositionKnown: true }]);
    expect(vi.mocked(fsp.readFile).mock.calls.filter(([path]) => String(path).startsWith(market(".gcs-sha")))).toEqual([]);
  });
});

describe("mcpMapOf", () => {
  it("{ mcpServers: … }와 이름 묶음 그대로를 다 받는다", () => {
    expect(mcpMapOf({ mcpServers: { a: { command: "x" } } })!.map((e) => e.name)).toEqual(["a"]);
    expect(mcpMapOf({ b: { url: "u" } })!.map((e) => e.name)).toEqual(["b"]);
  });
  it("mcpServers 열쇠가 있는데 객체가 아니면 풀리지 않은 것이다. 가짜 서버를 만들지 않는다", () => {
    for (const bad of [{ mcpServers: [] }, { mcpServers: null }, { mcpServers: "x" }, "x", null]) expect(mcpMapOf(bad)).toBeNull();
  });
});
