// 같은 MCP 서버를 여러 곳에 적었을 때 어느 것이 실리는지와, 쓸지 아직 답하지 않은 프로젝트 서버가 실렸는지를 시험한다. 장면은 실제 Claude Code 2.1.356으로 확인한 것과 같다(설계 10, 11.3 S5·E6, 짝 18차)
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizePath } from "../../src/adapters/claude/locate.ts";
import { isOnIn } from "../../src/core/projects.ts";
import { scanClaudeSetup } from "../../src/scan/claude.ts";
import type { ClaudeSetupFacts, McpFact } from "../../src/scan/types.ts";
import { makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

/** 점검하는 동안 열리지 않는 파일과 폴더 */
const busy = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const unlessBusy = <T extends (path: never, ...rest: never[]) => unknown>(call: T) =>
    ((path: string, ...rest: never[]) => (busy.paths.includes(path) ? Promise.reject(Object.assign(new Error("EBUSY"), { code: "EBUSY" })) : call(path as never, ...rest))) as unknown as T;
  return { ...real, readFile: unlessBusy(real.readFile), readdir: unlessBusy(real.readdir) };
});

let root: string;
beforeEach(async () => {
  busy.paths = [];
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
  /** 플러그인마다 매니페스트에 적은 서버. plugins의 것은 그 플러그인의 .mcp.json에 적는다 */
  manifests?: Record<string, Servers>;
  /** 플러그인마다의 설치 기록. 적지 않으면 사용자 범위로 깐 1.0.0 하나다 */
  installs?: Record<string, [scope: string, project: "a" | "b" | null, version: string][]>;
  /** 더 놓을 파일. 자리(뿌리부터)마다의 글 */
  files?: Record<string, string>;
  /** 스킬 폴더에 둔 플러그인. 자리(뿌리부터)마다 매니페스트의 이름과 서버 */
  folders?: Record<string, [name: string, servers: Servers]>;
  /** 작업 폴더(뿌리부터)마다 기록에 나온 서버의 이름 */
  seen?: Record<string, string[]>;
  /** 점검하는 동안 열리지 않는 파일이나 폴더(뿌리부터) */
  locked?: string[];
  /** a의 .mcp.json이 풀리지 않는다 */
  brokenMcpJson?: boolean;
  /** ~/.claude.json이 풀리지 않는다 */
  brokenClaudeJson?: boolean;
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
  const installOf = (name: string, version = "1.0.0") => at("home", ".claude", "plugins", "cache", "m", name, version);
  for (const [name, servers] of entries) await put(join(installOf(name), ".mcp.json"), json({ mcpServers: servers }));
  for (const [name, mcpServers] of Object.entries(setup.manifests ?? {})) await put(join(installOf(name), ".claude-plugin", "plugin.json"), json({ name, mcpServers }));
  for (const place of ["home", "a"]) await rm(at(place, ".claude", "skills"), { recursive: true, force: true });
  for (const [place, [name, mcpServers]] of Object.entries(setup.folders ?? {})) {
    await put(at(place, ".claude-plugin", "plugin.json"), json({ name }));
    await put(at(place, ".mcp.json"), json({ mcpServers }));
  }
  await put(at("home", ".claude", "plugins", "installed_plugins.json"), json({ version: 2, plugins: Object.fromEntries(entries.map(([name]) => [`${name}@m`, (setup.installs?.[name] ?? [["user", null, "1.0.0"]]).map(([scope, project, version]) => ({ scope, projectPath: project === null ? undefined : at(project), installPath: installOf(name, version), version }))])) }));
  await put(at("market", ".claude-plugin", "marketplace.json"), json({ name: "m", plugins: entries.map(([name]) => ({ name, source: `./${name}` })) }));
  await put(at("home", ".claude", "plugins", "known_marketplaces.json"), json({ m: { source: { source: "github" }, installLocation: at("market") } }));
  for (const [path, text] of Object.entries(setup.files ?? {})) await put(at(path), text);
  if (setup.brokenMcpJson) await put(at("a", ".mcp.json"), "{");
  if (setup.brokenClaudeJson) await put(at("home", ".claude.json"), "{");
  busy.paths = (setup.locked ?? []).map((path) => at(path));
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
const placesOf = (facts: ClaudeSetupFacts, places: (server: McpFact) => McpFact["enabledPlaces"]): Record<string, string> => {
  const where = [["밖", null], ["a", normalizePath(join(root, "a"))], ["b", normalizePath(join(root, "b"))]] as const;
  return Object.fromEntries(
    facts.mcpServers.map((server) => {
      const seat = server.scope === "project" ? `project ${server.projectRoot!.split("/").at(-1)}` : server.scope;
      return [server.registeredName ?? `${seat} ${server.name}`, where.filter(([, project]) => isOnIn(places(server), project)).map(([name]) => name).join(" ")];
    }),
  );
};
const onIn = async (setup: Setup): Promise<Record<string, string>> => placesOf(await scan(setup), (server) => server.enabledPlaces);
/** 서버마다 쓴 날을 세는 곳과 실패를 세는 곳. 둘이 같으면 하나만 적는다 */
async function bothIn(setup: Setup): Promise<Record<string, string | [use: string, failures: string]>> {
  const facts = await scan(setup);
  const [use, failures] = [placesOf(facts, (server) => server.enabledPlaces), placesOf(facts, (server) => server.connectPlaces ?? server.enabledPlaces)];
  return Object.fromEntries(Object.keys(use).map((name) => [name, use[name] === failures[name] ? use[name]! : [use[name]!, failures[name]!]]));
}

const http = (url: string, rest: object = {}) => ({ type: "http", url, ...rest });
const DOCS = "https://docs.example.com/mcp";
const on = (...names: string[]) => ({ enabledPlugins: Object.fromEntries(names.map((name) => [`${name}@m`, true])) });
const named = (...names: string[]) => names.map((serverName) => ({ serverName }));
/** 플러그인마다 다르게 풀리는 자리가 든 서버 */
const OWN = { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] };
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

  it("사용자 범위의 서버를 이름으로 막으면 대신 이어질 플러그인 서버를 함께 적는다. 막아도 이어질 것이 없으면 적지 않는다", async () => {
    const standIns = async (setup: Setup) => Object.fromEntries((await scan(setup)).mcpServers.flatMap(({ scope, name, standIns: names }) => (names === undefined ? [] : [[`${scope} ${name}`, names]])));
    const servers = { mine: http(DOCS), runner: { command: "npx", args: ["-y", "tool"] }, alone: { command: "other" } };
    expect(await standIns({ user: on("guide"), plugins, servers })).toEqual({ "user mine": ["plugin:guide:docs"], "user runner": ["plugin:guide:tool"] });
    // 두 플러그인에 들었으면 앞의 것까지 막았을 때 이어질 것도 적는다. 꺼 두었거나 막은 것은 적지 않는다
    const two = { plugins: { ...plugins, copy: { docs: http(DOCS), wiki: http(`${DOCS}/wiki`) } }, servers: { mine: http(DOCS) } };
    expect(await standIns({ user: on("copy", "guide"), ...two })).toEqual({ "user mine": ["plugin:copy:docs", "plugin:guide:docs"] });
    expect(await standIns({ user: on("guide"), project: on("copy"), ...two })).toEqual({ "user mine": ["plugin:copy:docs", "plugin:guide:docs"] });
    expect(await standIns({ user: { ...on("copy", "guide"), deniedMcpServers: named("plugin:copy:docs") }, ...two })).toEqual({ "user mine": ["plugin:guide:docs"] });
    for (const [why, setup] of [
      ["이름이 다른 직접 적은 서버가 같은 곳을 가리킨다", { user: on("guide"), servers: { mine: http(DOCS), again: http(DOCS) } }],
      ["플러그인의 서버도 막아 두었다", { user: { ...on("guide"), deniedMcpServers: named("plugin:guide:docs") }, servers: { mine: http(DOCS) } }],
      ["플러그인을 끄고 있다", { user: {}, servers: { mine: http(DOCS) } }],
      ["이미 막은 서버라 플러그인의 것이 이어지고 있다", { user: { ...on("guide"), deniedMcpServers: named("mine") }, servers: { mine: http(DOCS) } }],
      ["로컬 범위의 서버다", { user: on("guide"), localServers: { mine: http(DOCS) } }],
      ["어디에 닿는지 모르는 정의끼리다", { user: on("guide"), plugins: { guide: { docs: { command: "tool", args: [1] } } }, servers: { mine: { command: "other", args: [2] } } }],
    ] as const) expect([why, await standIns({ plugins, ...setup })]).toEqual([why, {}]);
  });

  it("이름으로 막으면 이름이 같은 다른 범위의 서버도 막히므로, 그것까지 없을 때 이어질 것을 적는다", async () => {
    // 플러그인은 a에서만 켜고, a에는 이름과 주소가 같은 로컬 서버도 있다
    const [mine] = (await scan({ user: {}, project: on("guide"), plugins, servers: { mine: http(DOCS) }, localServers: { mine: http(DOCS) } })).mcpServers.filter(({ scope }) => scope === "user");
    expect(mine).toMatchObject({ name: "mine", standIns: ["plugin:guide:docs"] });
    // 로컬 서버의 주소가 다르면 거기에 가려진 플러그인 서버도 이어진다. 그 프로젝트의 사용자 서버는 실리지 않으므로 대신할 것이 없다
    const wiki = http(`${DOCS}/wiki`);
    const [other] = (await scan({ user: {}, project: on("guide"), plugins: { guide: { docs: http(DOCS), wiki } }, servers: { mine: http(DOCS) }, localServers: { mine: wiki } })).mcpServers.filter(({ scope }) => scope === "user");
    expect(other).toMatchObject({ name: "mine", standIns: ["plugin:guide:wiki"] });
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

describe("플러그인끼리 같은 서버면 먼저 켠 플러그인의 것 하나만 싣는다", () => {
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

  it("명령으로 띄우는 서버는 명령과 인자에 환경 변수까지 같을 때만 같은 서버다. 플러그인마다 다르게 풀리는 자리가 들었으면 다른 플러그인의 것과 같지 않다", async () => {
    const tool = (rest: object = {}) => ({ command: "npx", args: ["tool"], ...rest });
    const team = http("https://docs.example.com/${user_config.team}/mcp");
    for (const [why, x, y, second] of [
      ["정의가 같다", tool(), tool(), NONE],
      ["빈 환경 변수와 방식의 표기만 다르다", tool(), tool({ env: {}, type: "stdio" }), NONE],
      ["환경 변수의 차례만 다르다", tool({ env: { A: "1", B: "2" } }), tool({ env: { B: "2", A: "1" } }), NONE],
      ["환경 변수가 다르다", tool({ env: { A: "1" } }), tool({ env: { A: "2" } }), ALL],
      ["하나에만 환경 변수가 있다", tool(), tool({ env: { A: "1" } }), ALL],
      ["인자에 플러그인의 폴더가 들었다", OWN, OWN, ALL],
      ["환경 변수에 플러그인의 폴더가 들었다", tool({ env: { D: "${CLAUDE_PLUGIN_DATA}" } }), tool({ env: { D: "${CLAUDE_PLUGIN_DATA}" } }), ALL],
      ["주소에 플러그인의 설정값이 들었다", team, team, ALL],
      ["주소가 같고 머리말만 다르다", http(DOCS), http(DOCS, { headers: { A: "${user_config.token}" } }), NONE],
      ["어디에 닿는지 모르는 정의다", { command: "npx", args: [1] }, { command: "npx", args: [1] }, ALL],
    ] as const) expect([why, await onIn({ user: on("alpha", "beta"), plugins: { alpha: { x }, beta: { y } } })]).toEqual([why, { [alpha]: ALL, [beta]: second }]);
  });

  it("한 플러그인이 같은 서버를 여러 이름으로 적었으면 파일에 먼저 적은 이름 하나만 싣는다(짝 19차)", async () => {
    const rest = { "plugin:guide:other": ALL, "plugin:guide:own": ALL, "plugin:guide:again": NONE };
    for (const [first, second] of [["zeta", "alpha"], ["alpha", "zeta"]] as const) {
      const guide = { [first]: http(DOCS), [second]: http(`${DOCS}/`), other: http(`${DOCS}?team=1`), own: OWN, again: OWN };
      expect(await onIn({ user: on("guide"), plugins: { guide } })).toEqual({ [`plugin:guide:${first}`]: ALL, [`plugin:guide:${second}`]: NONE, ...rest });
      // 먼저 적은 것을 이름으로 막았으면 다음 것이다
      expect(await onIn({ user: { ...on("guide"), deniedMcpServers: named(`plugin:guide:${first}`) }, plugins: { guide } })).toEqual({ [`plugin:guide:${first}`]: NONE, [`plugin:guide:${second}`]: ALL, ...rest });
    }
  });
});

describe("앞선 서버를 적은 파일을 지금 열지 못하면, 쓴 날은 확실히 실리는 서버만 세고 실패는 실릴 수 있는 서버까지 센다(짝 19차)", () => {
  const plugins = { guide: { docs: http(DOCS), tool: { command: "npx", args: ["-y", "tool"] } } };
  const [docs, tool] = ["plugin:guide:docs", "plugin:guide:tool"];
  const all = { enableAllProjectMcpServers: true };
  const cache = (name: string, file: string) => `home/.claude/plugins/cache/m/${name}/1.0.0/${file}`;

  it("프로젝트의 .mcp.json: 그 프로젝트의 플러그인 서버와, 이름이 같은 프로젝트 서버를 쓰기로 한 사용자 서버가 확실하지 않다", async () => {
    const setup = { user: { ...on("guide"), ...all }, plugins, servers: { mine: { command: "mine" }, free: { command: "free" } }, project: { disabledMcpjsonServers: ["free"] }, mcpJson: { mine: http(DOCS) } };
    const project = { "project a mine": "a", "project b mine": "b" };
    expect(await bothIn(setup)).toEqual({ ...project, "user mine": "밖", "user free": ALL, [docs]: "밖", [tool]: ALL });
    const { "project a mine": _, ...rest } = project;
    expect(await bothIn({ ...setup, locked: ["a/.mcp.json"] })).toEqual({ ...rest, "user mine": ["밖", "밖 a"], "user free": ALL, [docs]: ["밖", "밖 a"], [tool]: ["밖 b", ALL] });
    // 로컬 서버는 프로젝트 서버보다 앞서므로 이름이 같아도 확실하다
    expect(await bothIn({ ...setup, localServers: { mine: { command: "local" } }, locked: ["a/.mcp.json"] })).toMatchObject({ "local mine": "a", "user mine": "밖" });
    // 아직 답하지 않은 프로젝트 서버는 이름이 같은 사용자 서버를 가리지 않는다
    expect(await bothIn({ ...setup, user: on("guide"), locked: ["a/.mcp.json"] })).toEqual({ "project b mine": NONE, "user mine": ALL, "user free": ALL, [docs]: ["밖 b", ALL], [tool]: ["밖 b", ALL] });
  });

  it("풀리지 않는 .mcp.json의 서버는 도구도 싣지 않으므로 확실하다. 직접 적은 서버가 확실히 앞서면 플러그인의 것은 실패도 세지 않는다", async () => {
    const setup = { user: { ...on("guide"), ...all }, plugins };
    expect(await bothIn({ ...setup, brokenMcpJson: true })).toEqual({ [docs]: ALL, [tool]: ALL });
    expect(await bothIn({ ...setup, locked: ["a/.mcp.json"] })).toEqual({ [docs]: ["밖 b", ALL], [tool]: ["밖 b", ALL] });
    const servers = { mine: http(DOCS) };
    expect(await bothIn({ user: on("guide"), plugins, servers, locked: ["a/.mcp.json"] })).toEqual({ "user mine": ALL, [docs]: NONE, [tool]: ["밖 b", ALL] });
  });

  it("이름이 같은 프로젝트 서버가 대신할 수 있으면 사용자 서버에 가려진 플러그인 서버의 실패는 센다", async () => {
    const setup = { user: { ...on("guide"), ...all }, plugins, servers: { mine: http(DOCS) }, mcpJson: { mine: http(`${DOCS}/v2`) } };
    expect(await bothIn(setup)).toEqual({ "project a mine": "a", "project b mine": "b", "user mine": "밖", [docs]: "a b", [tool]: ALL });
    expect(await bothIn({ ...setup, locked: ["a/.mcp.json"] })).toEqual({ "project b mine": "b", "user mine": ["밖", "밖 a"], [docs]: ["b", "a b"], [tool]: ["밖 b", ALL] });
  });

  it("~/.claude.json: 그 프로젝트에서 껐을 수 있어, 무엇에 가려졌든 플러그인 서버의 실패를 센다", async () => {
    const setup = { user: { ...on("guide"), ...all }, plugins, mcpJson: { mine: http(DOCS) } };
    const project = { "project a mine": "a", "project b mine": "b", [tool]: ALL };
    expect(await bothIn(setup)).toEqual({ ...project, [docs]: "밖" });
    expect(await bothIn({ ...setup, locked: ["home/.claude.json"] })).toEqual({ ...project, [docs]: ["밖", ALL] });
    expect(await bothIn({ ...setup, brokenClaudeJson: true })).toEqual({ ...project, [docs]: ["밖", ALL] });
    expect(await bothIn({ ...setup, user: { ...setup.user, deniedMcpServers: named(docs) }, locked: ["home/.claude.json"] })).toEqual({ ...project, [docs]: NONE });
  });

  it("앞선 플러그인의 정의: 뒤에 오는 플러그인의 서버가 확실하지 않다. 다른 플러그인의 것과 같을 수 없는 서버는 확실하다", async () => {
    const [wiki, own] = ["plugin:other:wiki", "plugin:guide:own"];
    const setup = { user: on("other", "guide"), plugins: { guide: { ...plugins.guide, own: OWN }, other: { wiki: http(`${DOCS}/wiki`) } } };
    const sure = { [docs]: ALL, [tool]: ALL, [own]: ALL };
    expect(await bothIn(setup)).toEqual({ ...sure, [wiki]: ALL });
    const locked = { ...setup, locked: [cache("other", ".mcp.json")] };
    expect(await bothIn(locked)).toEqual({ ...sure, [docs]: [NONE, ALL], [tool]: [NONE, ALL] });
    expect(await bothIn({ ...locked, user: on("guide", "other") })).toEqual(sure);
    // 꺼 둔 플러그인은 앞서지 않는다. 한 프로젝트에서만 켰으면 거기서만이다
    expect(await bothIn({ ...locked, user: { enabledPlugins: { "other@m": false, "guide@m": true } } })).toEqual(sure);
    expect(await bothIn({ ...locked, user: { enabledPlugins: { "other@m": false, "guide@m": true } }, project: on("other") })).toEqual({ ...sure, [docs]: ["밖 b", ALL], [tool]: ["밖 b", ALL] });
  });

  it("그 플러그인의 서버 파일: 앞서 적은 같은 서버가 거기에 있을 수 있어 그 플러그인의 서버가 모두 확실하지 않다(짝 20차)", async () => {
    const [late, own, wiki] = ["plugin:guide:late", "plugin:guide:own", "plugin:other:wiki"];
    const setup = { user: on("guide", "other"), plugins: { guide: { docs: http(DOCS) }, other: { wiki: OWN } }, manifests: { guide: { late: http(DOCS), own: OWN } } };
    expect(await bothIn(setup)).toEqual({ [docs]: ALL, [late]: NONE, [own]: ALL, [wiki]: ALL });
    expect(await bothIn({ ...setup, locked: [cache("guide", ".mcp.json")] })).toEqual({ [late]: [NONE, ALL], [own]: [NONE, ALL], [wiki]: ALL });
  });

  it("그 정의를 덮을 수 있는 다른 파일: 다 보지 못한 플러그인의 서버는 뒤에 오는 같은 서버를 확실히 가리지 않는다(짝 20차)", async () => {
    // other의 first는 매니페스트가 가리키는 파일에서 다른 주소로 바뀐다. 그 파일이 잠기면 기본 파일의 옛 정의만 보인다
    const setup = { user: on("other", "guide"), plugins: { guide: { docs: http(DOCS) }, other: { first: http(DOCS) } }, files: { [cache("other", ".claude-plugin/plugin.json")]: json({ name: "other", mcpServers: "./more.json" }), [cache("other", "more.json")]: json({ mcpServers: { first: http(`${DOCS}/v2`) } }) } };
    const first = "plugin:other:first";
    expect(await bothIn(setup)).toEqual({ [first]: ALL, [docs]: ALL });
    expect(await bothIn({ ...setup, locked: [cache("other", "more.json")] })).toEqual({ [first]: [NONE, ALL], [docs]: [NONE, ALL] });
    // 뒤에 오는 플러그인의 파일이면 앞의 것이 확실히 가린다
    expect(await bothIn({ ...setup, user: on("guide", "other"), locked: [cache("other", "more.json")] })).toEqual({ [docs]: ALL, [first]: NONE });
  });

  it("설치 기록이나 사용자 스킬 폴더의 목록: 거기에 있을 플러그인 뒤에 오는 것이 확실하지 않다", async () => {
    const servers = { s: http(DOCS) };
    const setup = { user: on("guide"), plugins, folders: { "a/.claude/skills/ours": ["ours", servers] as [string, Servers], "home/.claude/skills/mine": ["mine", { t: http(`${DOCS}/t`) }] as [string, Servers] } };
    expect(await bothIn(setup)).toEqual({ [docs]: ALL, [tool]: ALL, "plugin:mine:t": ALL, "plugin:ours:s": NONE });
    expect(await bothIn({ ...setup, locked: ["home/.claude/plugins/installed_plugins.json"] })).toEqual({ "plugin:mine:t": [NONE, ALL], "plugin:ours:s": [NONE, "a"] });
    expect(await bothIn({ ...setup, user: {}, locked: ["home/.claude/plugins/installed_plugins.json"] })).toEqual({ "plugin:mine:t": ALL, "plugin:ours:s": "a" });
    expect(await bothIn({ ...setup, user: {}, locked: ["home/.claude/skills"] })).toEqual({ [docs]: NONE, [tool]: NONE, "plugin:ours:s": [NONE, "a"] });
  });
});

describe("같은 플러그인의 설치 기록이 여럿이면 한 곳에서는 하나만 싣는다(짝 20차)", () => {
  /** 사본마다 버전과 이름이 같은 서버, 스킬, 훅을 둔다 */
  const files = (...versions: string[]) =>
    Object.fromEntries(
      versions.flatMap((version) => {
        const at = `home/.claude/plugins/cache/m/guide/${version}`;
        return [
          [`${at}/.mcp.json`, json({ mcpServers: { [version]: { command: version } } })],
          [`${at}/skills/${version}/SKILL.md`, `---\nname: ${version}\n---\n`],
          [`${at}/hooks/hooks.json`, json({ hooks: { Stop: [{ hooks: [{ type: "command", command: `node check-${version}.mjs` }] }] } })],
        ];
      }),
    );
  /** 버전마다 실리는 곳. 서버와 스킬과 훅의 답이 같은지 함께 본다 */
  const loads = async (installs: [string, "a" | "b" | null, string][], more: Setup = {}): Promise<Record<string, string>> => {
    const facts = await scan({ user: on("guide"), plugins: { guide: {} }, files: files("1.0.0", "2.0.0"), ...more, installs: { guide: installs } });
    const servers = Object.fromEntries(Object.entries(placesOf(facts, (server) => server.enabledPlaces)).map(([name, places]) => [name.split(":")[2], places]));
    const where = [["밖", null], ["a", normalizePath(join(root, "a"))], ["b", normalizePath(join(root, "b"))]] as const;
    const named = (places: McpFact["enabledPlaces"]) => where.filter(([, project]) => isOnIn(places, project)).map(([name]) => name).join(" ");
    expect(Object.fromEntries(facts.skills.map(({ name, enabledPlaces }) => [name.split(":")[1], named(enabledPlaces)]))).toEqual(servers);
    const hooks = facts.hooks.commandOwners.flatMap(({ plugins }) => plugins.map(({ places }) => named(places)));
    expect(hooks.sort()).toEqual(Object.values(servers).filter((places) => places !== NONE).sort());
    return servers;
  };

  it("범위가 좁은 것이 아니라 기록 파일에 먼저 적힌 것이다. 프로젝트와 로컬 범위의 기록은 그 프로젝트에만 맞는다", async () => {
    for (const [installs, places] of [
      [[["user", null, "2.0.0"], ["project", "a", "1.0.0"]], { "1.0.0": NONE, "2.0.0": ALL }],
      [[["project", "a", "1.0.0"], ["user", null, "2.0.0"]], { "1.0.0": "a", "2.0.0": "밖 b" }],
      [[["local", "a", "1.0.0"], ["user", null, "2.0.0"]], { "1.0.0": "a", "2.0.0": "밖 b" }],
      [[["project", "a", "1.0.0"], ["local", "a", "2.0.0"]], { "1.0.0": "a", "2.0.0": NONE }],
      [[["project", "a", "1.0.0"], ["project", "b", "2.0.0"]], { "1.0.0": "a", "2.0.0": "b" }],
      [[["managed", null, "1.0.0"], ["user", null, "2.0.0"]], { "1.0.0": ALL, "2.0.0": NONE }],
      [[["user", null, "2.0.0"], ["user", null, "1.0.0"]], { "1.0.0": NONE, "2.0.0": ALL }],
      // 같은 사본을 두 번 적었으면 앞선 자리로 본다
      [[["project", "a", "1.0.0"], ["user", null, "2.0.0"], ["user", null, "1.0.0"]], { "1.0.0": "a", "2.0.0": "밖 b" }],
    ] as [[string, "a" | "b" | null, string][], Record<string, string>][]) expect([installs, await loads(installs)]).toEqual([installs, places]);
  });

  it("켠 곳이 그 프로젝트뿐이어도 같다", async () => {
    const only = { user: {}, project: on("guide") };
    expect(await loads([["user", null, "2.0.0"], ["project", "a", "1.0.0"]], only)).toEqual({ "1.0.0": NONE, "2.0.0": "a" });
    expect(await loads([["project", "a", "1.0.0"], ["user", null, "2.0.0"]], only)).toEqual({ "1.0.0": "a", "2.0.0": NONE });
  });

  it("사본의 폴더가 없거나 비었으면 다음 기록이다. 폴더는 있는데 매니페스트가 풀리지 않으면 아무것도 싣지 않는다", async () => {
    const installs: [string, "a" | "b" | null, string][] = [["user", null, "2.0.0"], ["project", "a", "1.0.0"]];
    expect(await loads(installs, { files: files("1.0.0") })).toEqual({ "1.0.0": "a" });
    await mkdir(join(root, "home/.claude/plugins/cache/m/guide/2.0.0"));
    expect(await loads(installs, { files: files("1.0.0") })).toEqual({ "1.0.0": "a" });
    const broken = { ...files("1.0.0"), "home/.claude/plugins/cache/m/guide/2.0.0/.claude-plugin/plugin.json": "{" };
    expect(await loads(installs, { files: broken })).toEqual({ "1.0.0": NONE });
  });

  it("스킬 폴더에 둔 플러그인도 이름이 같으면 하나만 싣는다. 사용자 폴더가 프로젝트보다, 이름이 앞선 폴더가 먼저다", async () => {
    const same = (place: string, server: string): Record<string, [string, Servers]> => ({ [place]: ["same", { [server]: { command: server } }] });
    const [first, second] = ["plugin:same:first", "plugin:same:second"];
    expect(await onIn({ folders: { ...same("a/.claude/skills/aa", "second"), ...same("home/.claude/skills/zz", "first") } })).toEqual({ [first]: ALL, [second]: NONE });
    expect(await onIn({ folders: { ...same("home/.claude/skills/bb", "second"), ...same("home/.claude/skills/aa", "first") } })).toEqual({ [first]: ALL, [second]: NONE });
    expect(await onIn({ folders: { ...same("a/.claude/skills/bb", "second"), ...same("a/.claude/skills/aa", "first") } })).toEqual({ [first]: "a", [second]: NONE });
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
