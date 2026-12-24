// 같은 MCP 서버를 여러 곳에 적었을 때 어느 것이 실리는지와, 쓸지 아직 답하지 않은 프로젝트 서버가 실렸는지를 시험한다. 장면은 실제 Claude Code 2.1.356으로 확인한 것과 같다(설계 10, 11.3 S5·E6, 짝 18차)
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizePath } from "../../src/adapters/claude/locate.ts";
import { isOnIn } from "../../src/core/projects.ts";
import { scanClaudeSetup } from "../../src/scan/claude.ts";
import type { ClaudeSetupFacts } from "../../src/scan/types.ts";
import { makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

let root: string;
beforeEach(async () => {
  root = await makeTemp();
});
afterEach(async () => removeTemp(root));

type Servers = Record<string, object>;
interface Setup {
  /** 사용자 설정, a의 프로젝트 설정과 로컬 설정, 관리 정책 */
  user?: object;
  project?: object;
  local?: object;
  managed?: object;
  /** 사용자 범위, a의 로컬 범위, 두 프로젝트의 .mcp.json에 적은 서버 */
  servers?: Servers;
  localServers?: Servers;
  mcpJson?: Servers;
  /** a의 .claude.json 칸 */
  entry?: object;
  /** 사용자 범위로 설치한 플러그인(마켓 m)마다의 서버. 켜는 것은 설정에 적는다 */
  plugins?: Record<string, Servers>;
  /** 스킬 폴더에 둔 플러그인. 자리(뿌리부터)마다 매니페스트의 이름과 서버 */
  folders?: Record<string, [name: string, servers: Servers]>;
  /** 작업 폴더(뿌리부터)마다 기록에 나온 서버의 이름 */
  seen?: Record<string, string[]>;
}

const json = (value: unknown): string => JSON.stringify(value);

async function scan(setup: Setup): Promise<ClaudeSetupFacts> {
  const at = (...parts: string[]) => join(root, ...parts);
  const entries = Object.entries(setup.plugins ?? {});
  await put(at("home", ".claude", "settings.json"), json(setup.user ?? {}));
  await put(at("a", ".claude", "settings.json"), json(setup.project ?? {}));
  await put(at("a", ".claude", "settings.local.json"), json(setup.local ?? {}));
  await put(at("managed", "managed-settings.json"), json(setup.managed ?? {}));
  await put(at("home", ".claude.json"), json({ mcpServers: setup.servers ?? {}, projects: { [at("a").replace(/\\/g, "/")]: { mcpServers: setup.localServers ?? {}, ...setup.entry } } }));
  for (const name of ["a", "b"]) {
    await put(at(name, ".git", "HEAD"), "ref: refs/heads/main\n");
    await put(at(name, ".mcp.json"), json({ mcpServers: setup.mcpJson ?? {} }));
  }
  for (const cwd of Object.keys(setup.seen ?? {})) await put(at(cwd, "x.txt"), "x");
  const installOf = (name: string) => at("home", ".claude", "plugins", "cache", "m", name, "1.0.0");
  for (const [name, servers] of entries) await put(join(installOf(name), ".mcp.json"), json({ mcpServers: servers }));
  for (const place of ["home", "a"]) await rm(at(place, ".claude", "skills"), { recursive: true, force: true });
  for (const [place, [name, mcpServers]] of Object.entries(setup.folders ?? {})) {
    await put(at(place, ".claude-plugin", "plugin.json"), json({ name }));
    await put(at(place, ".mcp.json"), json({ mcpServers }));
  }
  await put(at("home", ".claude", "plugins", "installed_plugins.json"), json({ version: 2, plugins: Object.fromEntries(entries.map(([name]) => [`${name}@m`, [{ scope: "user", installPath: installOf(name), version: "1.0.0" }]])) }));
  await put(at("market", ".claude-plugin", "marketplace.json"), json({ name: "m", plugins: entries.map(([name]) => ({ name, source: `./${name}` })) }));
  await put(at("home", ".claude", "plugins", "known_marketplaces.json"), json({ m: { source: { source: "github" }, installLocation: at("market") } }));
  return scanClaudeSetup({
    env: {},
    homedir: at("home"),
    tmpdir: at("os-tmp"),
    platform: process.platform,
    cwds: [at("a"), at("b"), ...Object.keys(setup.seen ?? {}).map((cwd) => at(cwd))],
    claudeAiNames: [],
    seenServers: Object.entries(setup.seen ?? {}).map(([cwd, names]) => ({ cwd: at(cwd), names })),
    salt: "5a".repeat(32),
    managedDir: at("managed"),
  });
}

/** 서버마다 켜진 곳. 서버는 범위와 이름(플러그인 서버는 등록 이름), 곳은 프로젝트 밖(밖)과 두 프로젝트(a, b)다 */
async function onIn(setup: Setup): Promise<Record<string, string>> {
  const facts = await scan(setup);
  const where = [["밖", null], ["a", normalizePath(join(root, "a"))], ["b", normalizePath(join(root, "b"))]] as const;
  return Object.fromEntries(
    facts.mcpServers.map((server) => {
      const seat = server.scope === "project" ? `project ${server.projectRoot!.split("/").at(-1)}` : server.scope;
      return [server.registeredName ?? `${seat} ${server.name}`, where.filter(([, project]) => isOnIn(server.enabledPlaces, project)).map(([name]) => name).join(" ")];
    }),
  );
}

const http = (url: string, rest: object = {}) => ({ type: "http", url, ...rest });
const DOCS = "https://docs.example.com/mcp";
const on = (...names: string[]) => ({ enabledPlugins: Object.fromEntries(names.map((name) => [`${name}@m`, true])) });
const named = (...names: string[]) => names.map((serverName) => ({ serverName }));
const [ALL, NONE] = ["밖 a b", ""];

describe("직접 적은 서버와 플러그인의 서버가 같은 곳을 가리키면 직접 적은 것만 싣는다", () => {
  const plugins = { guide: { docs: http(DOCS), tool: { command: "npx", args: ["-y", "tool"] } } };
  const guide = { "plugin:guide:docs": ALL, "plugin:guide:tool": ALL };

  it("주소가 같거나 명령과 인자가 같으면 이름이 달라도 같은 서버다. 겹치지 않는 플러그인 서버는 그대로다", async () => {
    expect(await onIn({ user: on("guide"), plugins })).toEqual(guide);
    expect(await onIn({ user: on("guide"), plugins, servers: { mine: { type: "sse", url: "https://DOCS.example.com/mcp/" } } })).toEqual({ ...guide, "user mine": ALL, "plugin:guide:docs": NONE });
    expect(await onIn({ user: on("guide"), plugins, servers: { mine: { command: "npx", args: ["-y", "tool"], env: { A: "1" } } } })).toEqual({ ...guide, "user mine": ALL, "plugin:guide:tool": NONE });
    expect(await onIn({ user: on("guide"), plugins, servers: { docs: http(`${DOCS}/v2`), tool: { command: "npx", args: ["tool"] } } })).toEqual({ ...guide, "user docs": ALL, "user tool": ALL });
  });

  it("그 직접 적은 서버가 실리는 곳에서만이다", async () => {
    expect(await onIn({ user: on("guide"), plugins, localServers: { mine: http(DOCS) } })).toEqual({ ...guide, "local mine": "a", "plugin:guide:docs": "밖 b" });
    const mcpJson = { mine: http(DOCS) };
    const inBoth = { "project a mine": NONE, "project b mine": NONE };
    expect(await onIn({ user: on("guide"), plugins, mcpJson })).toEqual({ ...guide, ...inBoth });
    expect(await onIn({ user: on("guide"), plugins, mcpJson, project: { enabledMcpjsonServers: ["mine"] } })).toEqual({ ...guide, ...inBoth, "project a mine": "a", "plugin:guide:docs": "밖 b" });
  });

  it("직접 적은 서버를 끄거나 막은 곳과, 도구가 그 정의를 잇지 않을 때는 플러그인의 것을 싣는다. 권한 규칙이 도구만 막은 서버는 자리를 지킨다", async () => {
    const servers = { mine: http(DOCS) };
    expect(await onIn({ user: on("guide"), plugins, servers, entry: { disabledMcpServers: ["mine"] } })).toEqual({ ...guide, "user mine": "밖 b", "plugin:guide:docs": "a" });
    expect(await onIn({ user: { ...on("guide"), deniedMcpServers: named("mine") }, plugins, servers })).toEqual({ ...guide, "user mine": NONE });
    expect(await onIn({ user: on("guide"), plugins, servers: { mine: { url: DOCS } } })).toEqual({ ...guide, "user mine": NONE });
    expect(await onIn({ user: { ...on("guide"), permissions: { deny: ["mcp__mine"] } }, plugins, servers })).toEqual({ ...guide, "user mine": NONE, "plugin:guide:docs": NONE });
  });

  it("플러그인 서버를 이름으로 막는 것은 플러그인의 것만 막는다. 주소로 막으면 둘 다 막힌다", async () => {
    const servers = { mine: http(DOCS) };
    expect(await onIn({ user: { ...on("guide"), deniedMcpServers: named("plugin:guide:docs") }, plugins, servers })).toEqual({ ...guide, "user mine": ALL, "plugin:guide:docs": NONE });
    expect(await onIn({ user: { ...on("guide"), deniedMcpServers: [{ serverUrl: "https://docs.example.com/*" }] }, plugins, servers })).toEqual({ ...guide, "user mine": NONE, "plugin:guide:docs": NONE });
  });
});

describe("플러그인끼리 주소가 같으면 먼저 켠 플러그인의 것 하나만 싣는다", () => {
  const same = { alpha: { x: http(DOCS) }, beta: { y: http(`${DOCS}/`) }, gamma: { z: http(DOCS) } };
  const [alpha, beta, gamma] = ["plugin:alpha:x", "plugin:beta:y", "plugin:gamma:z"] as const;
  const only = (places: Partial<Record<typeof alpha | typeof beta | typeof gamma, string>>) => ({ [alpha]: NONE, [beta]: NONE, [gamma]: NONE, ...places });

  it("차례는 설치한 차례나 이름 차례가 아니라 enabledPlugins에 적힌 차례다", async () => {
    expect(await onIn({ user: on("alpha", "beta", "gamma"), plugins: same })).toEqual(only({ [alpha]: ALL }));
    expect(await onIn({ user: on("gamma", "beta", "alpha"), plugins: same })).toEqual(only({ [gamma]: ALL }));
  });

  it("여러 설정에 적었으면 사용자, 프로젝트, 로컬 차례로 이어 붙인 열쇠의 차례다. 끈 채로 먼저 적은 자리도 나중에 켜면 그 자리다", async () => {
    expect(await onIn({ user: on("beta"), project: on("alpha"), plugins: same })).toEqual(only({ [beta]: ALL }));
    expect(await onIn({ project: on("gamma"), local: on("beta"), plugins: same })).toEqual(only({ [gamma]: "a" }));
    expect(await onIn({ user: { enabledPlugins: { "beta@m": false, "alpha@m": true } }, project: on("beta"), plugins: same })).toEqual(only({ [alpha]: "밖 b", [beta]: "a" }));
  });

  it("관리 정책만 켠 플러그인은 그 뒤다", async () => {
    expect(await onIn({ user: on("beta"), managed: on("alpha"), plugins: same })).toEqual(only({ [beta]: ALL }));
    expect(await onIn({ managed: on("gamma", "alpha"), plugins: same })).toEqual(only({ [gamma]: ALL }));
  });

  it("껐거나 막은 서버는 자리를 차지하지 않고, 직접 적은 같은 서버가 있으면 아무것도 싣지 않는다", async () => {
    expect(await onIn({ user: { enabledPlugins: { "alpha@m": false, "beta@m": true, "gamma@m": true } }, plugins: same })).toEqual(only({ [beta]: ALL }));
    expect(await onIn({ user: { ...on("alpha", "beta"), deniedMcpServers: named(alpha) }, plugins: same })).toEqual(only({ [beta]: ALL }));
    expect(await onIn({ user: on("alpha", "beta"), plugins: same, entry: { disabledMcpServers: [alpha] } })).toEqual(only({ [alpha]: "밖 b", [beta]: "a" }));
    expect(await onIn({ user: on("alpha", "beta"), plugins: same, servers: { mine: http(DOCS) } })).toEqual({ ...only({}), "user mine": ALL });
  });

  it("스킬 폴더에 둔 플러그인은 설정에 적은 자리와 상관없이 그 뒤다. 거기서는 사용자 폴더, 프로젝트 폴더, 폴더 이름의 차례다", async () => {
    const servers = { s: http(DOCS) };
    const mine = (folder: string, name = folder) => ({ [`home/.claude/skills/${folder}`]: [name, servers] as [string, Servers] });
    const ours = (folder: string) => ({ [`a/.claude/skills/${folder}`]: [folder, servers] as [string, Servers] });
    /** 스킬 폴더의 플러그인을 켜고 끈 값 */
    const keys = (values: Record<string, boolean>) => Object.fromEntries(Object.entries(values).map(([name, value]) => [`${name}@skills-dir`, value]));
    /** 어디선가 이어지는 서버의 플러그인과 그곳 */
    const linked = async (setup: Setup) => Object.fromEntries(Object.entries(await onIn(setup)).filter(([, places]) => places !== NONE).map(([name, places]) => [name.split(":")[1], places]));
    const market = { beta: servers };
    expect(await linked({ user: on("beta"), plugins: market, folders: { ...mine("aa"), ...mine("zz") } })).toEqual({ beta: ALL });
    expect(await linked({ user: { enabledPlugins: { ...keys({ aa: true }), "beta@m": true } }, plugins: market, folders: mine("aa") })).toEqual({ beta: ALL });
    expect(await linked({ user: { enabledPlugins: keys({ aa: true }) }, project: on("beta"), plugins: market, folders: mine("aa") })).toEqual({ beta: "a", aa: "밖 b" });
    expect(await linked({ user: { enabledPlugins: keys({ zz: true, aa: true }) }, folders: { ...mine("aa"), ...mine("zz") } })).toEqual({ aa: ALL });
    expect(await linked({ user: { enabledPlugins: keys({ aa: false }) }, folders: { ...mine("aa"), ...mine("zz") } })).toEqual({ zz: ALL });
    expect(await linked({ user: { enabledPlugins: keys({ aa: true, zz: true }) }, folders: { ...ours("aa"), ...mine("zz") } })).toEqual({ zz: ALL });
    expect(await linked({ user: { enabledPlugins: keys({ zz: false }) }, folders: { ...ours("aa"), ...mine("zz") } })).toEqual({ aa: "a" });
    // 매니페스트의 이름이 아니라 폴더의 이름 차례다
    expect(await linked({ folders: { ...mine("aa", "late"), ...mine("zz", "early") } })).toEqual({ late: ALL });
  });

  it("명령이 같은 플러그인 서버는 모두 싣는다", async () => {
    const command = { command: "npx", args: ["tool"] };
    expect(await onIn({ user: on("alpha", "beta"), plugins: { alpha: { x: command }, beta: { y: command } } })).toEqual({ [alpha]: ALL, [beta]: ALL });
  });
});

describe("이름이 같은 서버를 여러 범위에 적었으면 로컬, 프로젝트, 사용자 차례로 앞선 하나만 싣는다", () => {
  const servers = { docs: { command: "user" } };
  const mcpJson = { docs: { command: "project" } };
  const localServers = { docs: { command: "local" } };
  const approved = { project: { enableAllProjectMcpServers: true } };

  it("앞선 범위의 것이 실리는 프로젝트에서만 가린다", async () => {
    expect(await onIn({ servers, localServers })).toEqual({ "user docs": "밖 b", "local docs": "a" });
    expect(await onIn({ servers, mcpJson, ...approved })).toEqual({ "user docs": "밖 b", "project a docs": "a", "project b docs": NONE });
    expect(await onIn({ servers, mcpJson, localServers, ...approved })).toEqual({ "user docs": "밖 b", "local docs": "a", "project a docs": NONE, "project b docs": NONE });
  });

  it("거절했거나 아직 답하지 않은 프로젝트 서버는 가리지 않는다", async () => {
    const both = { "user docs": ALL, "project a docs": NONE, "project b docs": NONE };
    expect(await onIn({ servers, mcpJson })).toEqual(both);
    expect(await onIn({ servers, mcpJson, project: { enableAllProjectMcpServers: true, disabledMcpjsonServers: ["docs"] } })).toEqual(both);
  });

  it("앞선 것이 막혔거나 주소가 비었어도 뒤의 것이 대신하지 않는다", async () => {
    expect(await onIn({ servers, localServers, user: { deniedMcpServers: [{ serverCommand: ["local"] }] } })).toEqual({ "user docs": "밖 b", "local docs": NONE });
    expect(await onIn({ servers, localServers: { docs: { type: "http", url: "" } } })).toEqual({ "user docs": "밖 b", "local docs": NONE });
  });

  it("이름이 다르면 명령이나 주소가 같아도 모두 싣는다", async () => {
    expect(await onIn({ servers: { one: http(DOCS), two: http(DOCS), three: { command: "x" } }, localServers: { four: { command: "x" } } })).toEqual({ "user one": ALL, "user two": ALL, "user three": ALL, "local four": "a" });
  });
});

describe("쓸지 아직 답하지 않은 프로젝트 서버", () => {
  const mcpJson = { docs: { command: "docs" }, "my.server": { command: "mine" } };
  const off = { "project a docs": NONE, "project b docs": NONE, "project a my.server": NONE, "project b my.server": NONE };

  it("그 프로젝트의 세션 기록에 이름이 나왔으면 실린 것이다. 묻지 못하는 실행(-p, SDK)과 권한 우회로 띄운 세션이 이렇게 싣는다", async () => {
    expect(await onIn({ mcpJson })).toEqual(off);
    expect(await onIn({ mcpJson, seen: { a: ["docs"] } })).toEqual({ ...off, "project a docs": "a" });
    // 하위 폴더에서 연 세션도 그 프로젝트의 것이고, 도구 이름에 적히는 꼴로 남은 것도 그 서버다
    expect(await onIn({ mcpJson, seen: { "b/sub": ["my_server", "other"] } })).toEqual({ ...off, "project b my.server": "b" });
  });

  it("거절한 서버는 지난 기록에 나왔어도 싣지 않는다. 막은 서버도 같다", async () => {
    expect(await onIn({ mcpJson, entry: { disabledMcpjsonServers: ["docs"] }, seen: { a: ["docs"], b: ["docs"] } })).toEqual({ ...off, "project b docs": "b" });
    expect(await onIn({ mcpJson, user: { deniedMcpServers: named("docs") }, seen: { a: ["docs"], b: ["docs"] } })).toEqual(off);
  });

  it("그 이름이 이미 싣고 있는 다른 서버의 것일 수 있으면 기록으로 말하지 않는다. 그 서버를 껐으면 프로젝트 서버의 것이다", async () => {
    const servers = { docs: { command: "user-docs" } };
    expect(await onIn({ mcpJson, servers, seen: { a: ["docs"] } })).toEqual({ ...off, "user docs": ALL });
    expect(await onIn({ mcpJson, servers, user: { deniedMcpServers: [{ serverCommand: ["user-docs"] }] }, seen: { a: ["docs"] } })).toEqual({ ...off, "user docs": NONE, "project a docs": "a" });
    // a에만 적은 로컬 서버는 b의 기록과 상관없다
    expect(await onIn({ mcpJson, localServers: { docs: { command: "local-docs" } }, seen: { a: ["docs"], b: ["docs"] } })).toEqual({ ...off, "local docs": "a", "project b docs": "b" });
    expect(await onIn({ mcpJson, servers: { my_server: { command: "x" } }, seen: { b: ["my_server"] } })).toEqual({ ...off, "user my_server": ALL });
  });

  it("권한 우회로 시작하고 그 확인창도 받아들였으면 기록이 없어도 싣는다", async () => {
    const bypass = { permissions: { defaultMode: "bypassPermissions" } };
    expect(await onIn({ mcpJson, user: bypass })).toEqual(off);
    expect(await onIn({ mcpJson, user: { ...bypass, skipDangerousModePermissionPrompt: true }, local: { disabledMcpjsonServers: ["my.server"] } })).toEqual({ "project a docs": "a", "project b docs": "b", "project a my.server": NONE, "project b my.server": "b" });
    // a의 설정이 다른 모드를 정했으면 거기서는 묻는다
    expect(await onIn({ mcpJson, user: { ...bypass, skipDangerousModePermissionPrompt: true }, project: { permissions: { defaultMode: "plan" } } })).toEqual({ ...off, "project b docs": "b", "project b my.server": "b" });
  });
});

describe("이름으로 막은 서버(mcpBlocks)", () => {
  it("프로젝트 밖과 셋팅을 읽은 프로젝트마다, 그곳에서 듣는 층의 것을 합쳐 낸다", async () => {
    const facts = await scan({
      user: { deniedMcpServers: named("old"), disableClaudeAiConnectors: true },
      project: { disabledMcpjsonServers: ["wiki"], allowedMcpServers: named("docs") },
      entry: { disabledMcpServers: ["claude.ai Gmail"] },
    });
    const outside = { projectRoot: null, denied: ["old"], rejected: [], connectorsOff: true, allowedNames: null };
    expect(facts.mcpBlocks).toEqual([
      outside,
      { ...outside, projectRoot: normalizePath(join(root, "a")), denied: ["claude.ai Gmail", "old"], rejected: ["wiki"], allowedNames: ["docs"] },
      { ...outside, projectRoot: normalizePath(join(root, "b")) },
    ]);
  });
});
