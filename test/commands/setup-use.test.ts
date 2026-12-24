// 엿새 쓴 서버·스킬·지침이 점검 끝(S6의 사용일, 끌 후보, S1·F3)까지 이어지는지 실제 파일로 시험한다. 제미나이 CLI에서 지금 꺼 둔 것과 Claude Code의 권한 규칙이 막은 서버의 지난 사용은 셋팅을 쓴 날이 아니고, Codex의 옛 방식 기록에서 쓴 서버는 끄라고 하지 않는다(짝 16차)
import { rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gatherCheckupInput, type CheckupInputOptions } from "../../src/commands/checkup-input.ts";
import { evaluate } from "../../src/core/evaluate.ts";
import { NO_SELF } from "../../src/core/installs/candidates.ts";
import { assistant, attachment, toolResult, toolUse, user } from "../helpers/claude-lines.ts";
import { NEAR_GUIDE } from "../helpers/facts.ts";
import { linkDir, makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

/** 지금 다른 프로그램이 쥐고 있어 읽지 못하는 파일과 폴더 */
const busy = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const unlessBusy = <T extends (path: never, ...rest: never[]) => unknown>(call: T) =>
    ((path: string, ...rest: never[]) => (busy.paths.includes(path) ? Promise.reject(Object.assign(new Error("EBUSY"), { code: "EBUSY" })) : call(path as never, ...rest))) as unknown as T;
  return { ...real, readFile: unlessBusy(real.readFile), readdir: unlessBusy(real.readdir) };
});

const DATES = ["2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09"];
let root: string;
let home: string;
let a: string;
let b: string;
/** 점검이 쓰는 캐시 폴더. null이면 캐시 없이 읽는다 */
let cache: string | null;

beforeEach(async () => {
  busy.paths = [];
  cache = null;
  root = await makeTemp();
  home = join(root, "home");
  a = join(root, "work", "a");
  b = join(root, "work", "b");
  for (const dir of [a, b]) await put(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
});
afterEach(async () => removeTemp(root));

const json = (value: unknown): string => JSON.stringify(value);
async function record(path: string, lines: readonly string[], date: string): Promise<void> {
  await put(path, `${lines.join("\n")}\n`);
  await utimes(path, new Date(`${date}T02:00:00Z`), new Date(`${date}T02:00:00Z`));
}
async function checkup(installs: CheckupInputOptions["state"]["installs"] = null) {
  const gathered = await gatherCheckupInput({
    env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(root, "none", "settings.json"), GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(root, "none", "defaults.json") },
    homedir: home, tmpdir: join(root, "os-tmp"), platform: process.platform, clock: { nowMs: Date.parse("2026-11-12T03:00:00Z"), timeZone: "Asia/Seoul" },
    cacheDir: cache, rescan: false, state: { salt: "5a".repeat(32), installs }, self: NO_SELF, managedDir: join(root, "managed"),
  });
  const result = evaluate(gathered.input);
  return { ...gathered, result, s6: result.findings.find((finding) => finding.ruleId === "S6")! };
}

describe("Gemini CLI에서 지금 꺼 둔 것", () => {
  const gemini = (...parts: string[]): string => join(home, ".gemini", ...parts);
  /** 날마다 한 세션에서 docs 서버와 Notes 스킬을 썼다. 앞의 days일은 a, 나머지는 b에서 일했다. 하루 걸러 옛 꼴(메시지 목록이 든 JSON 한 덩어리)로 적는다 */
  async function use(days: number): Promise<void> {
    for (const [index, date] of DATES.entries()) {
      const name = index < days ? "a" : "b";
      const call = (id: string, tool: string, args: Record<string, unknown>) => ({ id, name: tool, args, status: "success", timestamp: `${date}T01:00:04.000Z`, result: [] });
      const lines = [
        { sessionId: `g-${date}`, projectHash: name, startTime: `${date}T01:00:00.000Z`, lastUpdated: `${date}T01:01:00.000Z`, kind: "main" },
        { id: "u1", timestamp: `${date}T01:00:01.000Z`, type: "user", content: [{ text: "고쳐 줘" }] },
        { id: "g1", timestamp: `${date}T01:00:05.000Z`, type: "gemini", content: "", model: "gemini-3-pro", tokens: { input: 100, output: 5, cached: 40, thoughts: 0, tool: 0, total: 105 }, toolCalls: [call("t1", "mcp_docs_lookup", {}), call("t2", "activate_skill", { name: "Notes" })] },
      ];
      await put(gemini("tmp", name, ".project_root"), name === "a" ? a : b);
      const [meta, ...messages] = lines;
      const old = index % 2 === 1;
      await record(gemini("tmp", name, "chats", `session-${date}T01-00-${name}.${old ? "json" : "jsonl"}`), old ? [json({ ...meta, messages })] : lines.map(json), date);
    }
  }
  const settings = (extra: Record<string, unknown> = {}) => put(gemini("settings.json"), json({ mcpServers: { docs: { command: "docs" } }, ...extra }));
  const inside = (project: string, value: unknown) => put(join(project, ".gemini", "settings.json"), json(value));
  const trust = (rules: Record<string, string>) => put(gemini("trustedFolders.json"), json(rules));
  /** S6이 센 서버와 스킬의 사용일. 재지 못했으면 까닭 */
  const days = async (): Promise<unknown> => {
    const { s6 } = await checkup();
    const { mcpDays, skillDays } = s6.evidence as { mcpDays: number; skillDays: number };
    return s6.status === "scored" ? [mcpDays, skillDays] : s6.reason;
  };

  it("명령이나 설정으로 끈 서버와 스킬은 세지 않고, 한 프로젝트에서만 끈 것은 거기서 쓴 날만 뺀다", async () => {
    await use(4);
    await settings();
    expect(await days()).toEqual([6, 6]);

    // 사용자가 명령으로 끔
    await put(gemini("mcp-server-enablement.json"), json({ docs: { enabled: false } }));
    expect(await days()).toEqual([0, 6]);
    await put(gemini("mcp-server-enablement.json"), json({}));
    expect(await days()).toEqual([6, 6]);

    // 사용자 설정의 차단은 프로젝트의 다른 차단 목록이 지우지 못한다
    await trust({ [a]: "TRUST_FOLDER", [b]: "TRUST_FOLDER" });
    await settings({ mcp: { excluded: ["docs"] }, skills: { disabled: ["notes"] } });
    await inside(a, { mcp: { excluded: ["other"] } });
    expect(await days()).toEqual([0, 0]);

    // 프로젝트 a에서만 끔
    await settings();
    await inside(a, { mcp: { excluded: ["docs"] }, skills: { disabled: ["Notes"] } });
    expect(await days()).toEqual([2, 2]);
    await inside(a, { skills: { enabled: false } });
    expect(await days()).toEqual([6, 2]);
  });

  it("신뢰하지 않는다고 정한 폴더에서는 서버에 연결하지 않아 거기서 쓴 날을 뺀다. 신뢰를 정하지 않은 폴더의 날은 그대로다", async () => {
    await use(4);
    await settings();
    await trust({ [b]: "TRUST_FOLDER" });
    expect(await days()).toEqual([6, 6]);
    await trust({ [a]: "DO_NOT_TRUST", [b]: "TRUST_FOLDER" });
    expect(await days()).toEqual([2, 6]);
    await settings({ security: { folderTrust: { enabled: false } } });
    expect(await days()).toEqual([6, 6]);
  });

  it("명령으로 끈 서버의 목록이 풀리지 않으면 센 날에 꺼 둔 서버의 날이 섞였을 수 있어 S6을 재지 않는다", async () => {
    await use(6);
    await settings();
    await put(gemini("mcp-server-enablement.json"), "{ 깨진 글");
    expect(await days()).toBe("incomplete");
  });

  it("어느 프로젝트의 기록인지 읽지 못한 날은 그 프로젝트가 꺼 둔 것의 날일 수 있어 S6의 만점을 확정하지 않고 단계에도 넣지 않는다. 캐시를 써도 같다", async () => {
    await use(6);
    await settings();
    await trust({ [a]: "TRUST_FOLDER", [b]: "TRUST_FOLDER" });
    await inside(a, { mcp: { excluded: ["docs"] }, skills: { disabled: ["Notes"] } });
    cache = join(root, "cache");
    expect(await days()).toEqual([0, 0]);
    busy.paths = [gemini("tmp", "a", ".project_root")];
    for (const [dir, fromCache] of [[cache, 3], [null, 0]] as const) {
      cache = dir;
      expect(await days()).toBe("incomplete");
      const { collected, result } = await checkup();
      expect(collected.gemini.read.fromCache).toBe(fromCache);
      expect(result.stage.facts).toMatchObject({ useComplete: false, setupDays: 0, steadyKinds: 0 });
    }
  });

  it("프로젝트 폴더를 적지 않던 옛 기록 폴더의 날은 읽지 못해서 모르는 것이 아니라, 다른 폴더를 읽지 못해도 그대로 센다", async () => {
    await use(6);
    await settings();
    await rm(gemini("tmp", "a", ".project_root"));
    expect(await days()).toEqual([6, 6]);
    await put(gemini("tmp", "other", "chats", "session-2026-11-09T01-00-other.jsonl"), "{}\n");
    busy.paths = [gemini("tmp", "other", "chats")];
    expect(await days()).toEqual([6, 6]);
    expect((await checkup()).result.stage.facts).toMatchObject({ useComplete: false, setupDays: 6, steadyKinds: 2 });
  });

  it("모두 끈 설정 파일이 잠긴 동안에도 전에 쓴 날로 S6이나 단계가 오르지 않는다", async () => {
    await use(6);
    await settings({ mcp: { excluded: ["docs"] }, skills: { enabled: false } });
    const stage = async () => (await checkup()).result.stage.stage;
    const open = [await days(), await stage()];
    expect(open).toEqual([[0, 0], 0]);
    busy.paths = [gemini("settings.json")];
    expect([await days(), await stage()]).toEqual(["incomplete", 0]);
  });

  const s1 = async () => {
    const { status, value, reason } = (await checkup()).result.findings.find((finding) => finding.ruleId === "S1")! as { status: string; value?: number; reason?: string };
    return status === "scored" ? value : reason;
  };

  it("일한 프로젝트의 설정이 모두 정한 이름의 전역 지침이 있으면 S1을 채운다. 프로젝트의 설정과 전역 지침 폴더를 읽지 못하면 없다고 하지 않는다", async () => {
    await use(4);
    await settings();
    await trust({ [a]: "TRUST_FOLDER", [b]: "TRUST_FOLDER" });
    await put(gemini("AGENTS.md"), Array.from({ length: 40 }, (_, index) => `rule${index}`).join(" "));
    await inside(a, { context: { fileName: "AGENTS.md" } });
    expect(await s1()).toBe(0);
    await inside(b, { context: { fileName: "AGENTS.md" } });
    expect(await s1()).toBe(1);
    // 이름을 모르면 전역 지침 폴더에 있는 글을 모두 본다. 그 폴더의 목록도 읽지 못하면 무엇이 있는지 모른다
    busy.paths = [join(a, ".gemini", "settings.json"), join(b, ".gemini", "settings.json"), gemini()];
    expect(await s1()).toBe("unreadable");
  });

  it("일한 프로젝트가 다른 이름을 정해 프로젝트 밖의 전역 지침이 실리지 않으면 S1을 채우지 않는다. 그 설정·신뢰·작업 폴더를 읽지 못하는 동안에도 채워지지 않고, 어디서나 실리는 GEMINI.md는 그대로다(짝 17차)", async () => {
    await use(6);
    await settings({ context: { fileName: "ON.md" } });
    await trust({ [a]: "TRUST_FOLDER" });
    await put(gemini("ON.md"), NEAR_GUIDE);
    expect(await s1()).toBe(1);
    await inside(a, { context: { fileName: "OFF.md" } });
    expect(await s1()).toBe(0);
    const places = [join(a, ".gemini", "settings.json"), gemini("trustedFolders.json"), gemini("tmp", "a", ".project_root")];
    for (const path of places) {
      busy.paths = [path];
      expect([path, await s1()]).toEqual([path, "unreadable"]);
    }
    await put(gemini("GEMINI.md"), Array.from({ length: 40 }, (_, index) => `rule${index}`).join(" "));
    for (const path of [null, ...places]) {
      busy.paths = path === null ? [] : [path];
      expect([path, await s1()]).toEqual([path, 1]);
    }
  });
});

describe("Claude Code의 권한 규칙이 도구를 모두 막은 서버", () => {
  /** 날마다 한 세션에서 docs 서버를 불렀다. 앞의 나흘은 a, 나머지는 b에서 일했다. idle 서버는 부르지 않았다 */
  async function use(): Promise<void> {
    for (const [index, date] of DATES.entries()) {
      const cwd = index < 4 ? a : b;
      const at = (second: number): string => `${date}T01:00:0${second}.000Z`;
      const lines = [
        user({ at: at(0), content: "고쳐 줘", origin: "human", extra: { cwd } }),
        assistant({ id: `m${index}`, at: at(1), cwd, stop: "tool_use", usage: { input: 100, cacheRead: 40, output: 5 }, content: [toolUse(`t${index}`, "mcp__docs__get")] }),
        user({ at: at(2), content: [toolResult(`t${index}`)], extra: { cwd } }),
      ];
      await record(join(home, ".claude", "projects", index < 4 ? "a" : "b", `00000000-0000-4000-8000-00000000000${index}.jsonl`), lines, date);
    }
    await put(join(home, ".claude.json"), json({ mcpServers: { docs: { command: "docs" }, idle: { command: "idle" } } }));
  }
  const settings = (value: unknown) => put(join(home, ".claude", "settings.json"), json(value));
  const inA = (file: string, value: unknown) => put(join(a, ".claude", file), json(value));
  const deny = (...rules: string[]) => ({ permissions: { deny: rules } });
  /** S6이 센 서버의 사용일, 단계가 센 날, 끌 후보 */
  const seen = async () => {
    const { facts } = await checkup();
    const { result, s6 } = await checkup(facts.claude.mcpServers.map((server) => ({ key: server.installKey!, firstSeen: "2026-09-01", appeared: false })));
    return [(s6.evidence as { mcpDays: number }).mcpDays, result.stage.facts.setupDays, result.candidates.map((candidate) => candidate.id)];
  };

  it("사용자 설정에서 막으면 쓴 날이 없고, 한 프로젝트에서만 막으면 거기서 쓴 날만 뺀다. 도구 하나만 막은 서버의 날은 그대로다", async () => {
    await use();
    const candidates = ["A3:claude-code:idle"];
    await settings({});
    expect(await seen()).toEqual([6, 6, candidates]);
    await settings(deny("mcp__docs__write", "Bash(rm *)"));
    expect(await seen()).toEqual([6, 6, candidates]);
    for (const rule of ["mcp__docs", "mcp__docs__*", "mcp__*"]) {
      await settings(deny(rule));
      expect([rule, ...(await seen())]).toEqual([rule, 0, 0, candidates]);
    }
    await settings({});
    for (const file of ["settings.json", "settings.local.json"]) {
      await inA(file, deny("mcp__docs"));
      expect([file, ...(await seen())]).toEqual([file, 2, 2, candidates]);
      await inA(file, {});
    }
  });
});

describe("Claude Code의 지난 MCP 연결 실패(짝 17차)", () => {
  /** 날마다 한 세션에서 old 서버의 연결이 실패했다. 앞의 나흘은 a, 나머지는 b에서 일했다 */
  async function use(): Promise<void> {
    for (const [index, date] of DATES.entries()) {
      const cwd = index < 4 ? a : b;
      const lines = [
        user({ at: `${date}T01:00:00.000Z`, content: "고쳐 줘", origin: "human", extra: { cwd } }),
        attachment(`${date}T01:00:01.000Z`, { type: "deferred_tools_delta", failedMcpServers: [{ name: "old", error: "spawn ENOENT" }] }),
        assistant({ id: `m${index}`, at: `${date}T01:00:02.000Z`, cwd, stop: "end_turn", usage: { input: 100, cacheRead: 40, output: 5 } }),
      ];
      await record(join(home, ".claude", "projects", index < 4 ? "a" : "b", `00000000-0000-4000-8000-00000000000${index}.jsonl`), lines, date);
    }
  }
  const claudeJson = (names: readonly string[], projects: Record<string, object> = {}) => put(join(home, ".claude.json"), json({ mcpServers: Object.fromEntries(names.map((name) => [name, { command: name }])), projects }));
  /** S5의 값(재지 못했으면 까닭), 센 세션, 뺀 세션, 고칠 서버 */
  const seen = async () => {
    const { result } = await checkup();
    const { value, reason, tools } = result.findings.find((finding) => finding.ruleId === "S5")!;
    const { failedSessions, leftOutSessions } = tools.find((item) => item.tool === "claude-code")!.evidence;
    return [value ?? reason, failedSessions, leftOutSessions, result.tools.find((item) => item.tool === "claude-code")!.failedServers];
  };

  it("지우거나 끈 서버의 지난 실패로 깎지 않고 고칠 것으로 들지도 않는다. 서버를 찾는 파일을 읽지 못하는 동안에는 그대로 센다", async () => {
    await use();
    const all = [1, 6, 0, [{ name: "old", sessions: 6 }]];
    await claudeJson(["docs", "old"]);
    expect(await seen()).toEqual(all);
    await claudeJson(["docs"]);
    expect(await seen()).toEqual([0, 0, 6, []]);
    // /mcp에서 끄면 그 프로젝트에서만 꺼진다
    await claudeJson(["docs", "old"], { [a.replace(/\\/g, "/")]: { disabledMcpServers: ["old"] } });
    expect(await seen()).toEqual([2 / 6, 2, 4, [{ name: "old", sessions: 2 }]]);
    // 다른 켜진 서버(b의 .mcp.json)가 보여 재는 동안에 ~/.claude.json이나 b의 .mcp.json을 읽지 못한다
    await claudeJson(["docs"]);
    await put(join(b, ".mcp.json"), json({ mcpServers: { pj: { command: "pj" } } }));
    await put(join(home, ".claude", "settings.json"), json({ enableAllProjectMcpServers: true }));
    expect(await seen()).toEqual([0, 0, 6, []]);
    busy.paths = [join(home, ".claude.json")];
    expect(await seen()).toEqual(all);
    busy.paths = [join(b, ".mcp.json")];
    expect(await seen()).toEqual([2 / 6, 2, 4, [{ name: "old", sessions: 2 }]]);
    // 그 이름을 설정에서 막았거나 .mcp.json의 것으로 쓰지 않기로 했으면 b의 .mcp.json에 무엇이 적혔든 이어지지 않는다(짝 18차)
    for (const off of [{ deniedMcpServers: [{ serverName: "old" }] }, { disabledMcpjsonServers: ["old"] }]) {
      await put(join(home, ".claude", "settings.json"), json({ enableAllProjectMcpServers: true, ...off }));
      expect([off, await seen()]).toEqual([off, [0, 0, 6, []]]);
    }
  });
});

describe("Claude Code가 지금 잇는 서버(짝 18·19차)", () => {
  const settings = (value: unknown) => put(join(home, ".claude", "settings.json"), json(value));
  const userServers = (mcpServers: Record<string, object>) => put(join(home, ".claude.json"), json({ mcpServers }));
  /** 날마다 한 세션에서 tool을 부르고 failed의 연결이 실패했다. 앞의 나흘은 a, 나머지는 b에서 일했다 */
  async function use(tool: string, failed: string): Promise<void> {
    for (const [index, date] of DATES.entries()) {
      const cwd = index < 4 ? a : b;
      const at = (second: number): string => `${date}T01:00:0${second}.000Z`;
      const lines = [
        user({ at: at(0), content: "고쳐 줘", origin: "human", extra: { cwd } }),
        attachment(at(1), { type: "deferred_tools_delta", failedMcpServers: [{ name: failed, error: "spawn ENOENT" }] }),
        assistant({ id: `m${index}`, at: at(2), cwd, stop: "tool_use", usage: { input: 100, cacheRead: 40, output: 5 }, content: [toolUse(`t${index}`, tool)] }),
        user({ at: at(3), content: [toolResult(`t${index}`)], extra: { cwd } }),
      ];
      await record(join(home, ".claude", "projects", index < 4 ? "a" : "b", `00000000-0000-4000-8000-00000000000${index}.jsonl`), lines, date);
    }
  }
  const DOCS = { type: "http", url: "https://docs.example.com/mcp" };
  /** 이 PC의 폴더로 더한 마켓 work의 플러그인 guide. 매니페스트의 이름은 name이고, records는 설치 기록이다 */
  async function plugin(name: string, mcpServers: Record<string, object> = { docs: DOCS }, records: object[] = [{ scope: "user", installPath: join(root, "market", "guide") }]): Promise<void> {
    const [market, plugins] = [join(root, "market"), join(home, ".claude", "plugins")];
    await put(join(market, ".claude-plugin", "marketplace.json"), json({ name: "work", plugins: [{ name: "guide", source: "./guide" }] }));
    await put(join(market, "guide", ".claude-plugin", "plugin.json"), json({ name }));
    await put(join(market, "guide", ".mcp.json"), json({ mcpServers }));
    await put(join(plugins, "known_marketplaces.json"), json({ work: { source: { source: "directory" }, installLocation: market } }));
    await put(join(plugins, "installed_plugins.json"), json({ version: 2, plugins: { "guide@work": records } }));
  }
  /** 켜진 서버의 수, S6이 센 서버의 사용일, 단계가 센 날, S5가 센 세션, 고칠 서버의 이름 */
  const seen = async () => {
    const { facts, result, s6 } = await checkup();
    const s5 = result.findings.find((finding) => finding.ruleId === "S5")!.tools.find((item) => item.tool === "claude-code")!;
    const failed = result.tools.find((item) => item.tool === "claude-code")!.failedServers.map(({ name }) => name);
    return [facts.claude.mcpServers.filter((server) => server.enabled).length, (s6.evidence as { mcpDays: number }).mcpDays, result.stage.facts.setupDays, s5.evidence.failedSessions ?? s5.reason, failed];
  };

  it("쓸지 답하지 않은 프로젝트 서버(.mcp.json)도 권한 우회로 띄우거나 묻지 못하는 실행에서 실렸으면 센다. 쓰지 않기로 한 서버는 세지 않는다", async () => {
    await use("mcp__docs__get", "fail");
    for (const project of [a, b]) await put(join(project, ".mcp.json"), json({ mcpServers: { docs: { command: "docs" }, fail: { command: "fail" } } }));
    const bypass = { permissions: { defaultMode: "bypassPermissions" }, skipDangerousModePermissionPrompt: true };
    const all = [4, 6, 6, 6, ["fail"]];
    for (const value of [bypass, {}, { enableAllProjectMcpServers: true }]) {
      await settings(value);
      expect([value, await seen()]).toEqual([value, all]);
    }
    await settings({ ...bypass, disabledMcpjsonServers: ["fail"] });
    expect(await seen()).toEqual([2, 6, 6, 0, []]);
    await settings({ ...bypass, disabledMcpjsonServers: ["docs"] });
    expect(await seen()).toEqual([2, 0, 0, 6, ["fail"]]);
  });

  it("플러그인의 서버와 같은 곳을 가리키는 서버를 직접 적었으면 직접 적은 것만 이어진다. 플러그인을 끈 것과 같게 센다", async () => {
    await use("mcp__plugin_guide_docs__get", "plugin:guide:docs");
    await plugin("guide");
    const [on, off] = [{ enabledPlugins: { "guide@work": true } }, { enabledPlugins: { "guide@work": false } }];
    const other = { type: "http", url: "https://other.example.com/mcp" };
    await userServers({ mine: other });
    await settings(on);
    expect(await seen()).toEqual([2, 6, 6, 6, ["plugin:guide:docs"]]);
    await settings(off);
    const alone = [1, 0, 0, 0, []];
    expect(await seen()).toEqual(alone);
    await settings(on);
    await userServers({ mine: { type: "http", url: `${DOCS.url}/` } });
    expect(await seen()).toEqual(alone);
    // 한 프로젝트에만 적었으면 거기서만 대신한다
    await userServers({ mine: other });
    await put(join(a, ".mcp.json"), json({ mcpServers: { ours: DOCS } }));
    await settings({ ...on, enabledMcpjsonServers: ["ours"] });
    expect(await seen()).toEqual([3, 2, 2, 2, ["plugin:guide:docs"]]);
  });

  it("플러그인의 이름이 바뀌었으면 옛 이름으로 남은 실패도 지금 이름의 서버를 고치라고 한다", async () => {
    await use("mcp__plugin_guide_docs__get", "plugin:guide:docs");
    await userServers({ other: { command: "other" } });
    await plugin("actual");
    const on = { enabledPlugins: { "guide@work": true } };
    await settings(on);
    expect(await seen()).toEqual([2, 6, 6, 6, ["plugin:actual:docs"]]);
    await settings({ ...on, deniedMcpServers: [{ serverName: "plugin:guide:docs" }] });
    expect(await seen()).toEqual([2, 6, 6, 6, ["plugin:actual:docs"]]);
    await settings({ ...on, deniedMcpServers: [{ serverName: "plugin:actual:docs" }] });
    expect(await seen()).toEqual([1, 0, 0, 0, []]);
  });

  it("한 플러그인이 같은 주소를 두 이름으로 적었으면 파일에 먼저 적은 이름의 서버다(짝 19차)", async () => {
    await use("mcp__plugin_guide_zulu__get", "plugin:guide:zulu");
    await userServers({ other: { command: "other" } });
    await settings({ enabledPlugins: { "guide@work": true } });
    await plugin("guide", { zulu: DOCS, alpha: DOCS });
    expect(await seen()).toEqual([2, 6, 6, 6, ["plugin:guide:zulu"]]);
    await plugin("guide", { alpha: DOCS, zulu: DOCS });
    expect(await seen()).toEqual([2, 0, 0, 0, []]);
  });

  it("이 PC의 폴더로 더한 마켓의 플러그인은 설치 기록이 없거나 다른 프로젝트에만 있어도, 켠 곳에서 쓴 날과 실패를 센다(짝 19차)", async () => {
    await use("mcp__plugin_guide_docs__get", "plugin:guide:docs");
    await userServers({ other: { command: "other" } });
    const on = json({ enabledPlugins: { "guide@work": true } });
    for (const records of [[], [{ scope: "project", projectPath: b, installPath: join(root, "copy") }]]) {
      await plugin("guide", { docs: DOCS }, records);
      await rm(join(a, ".claude"), { recursive: true, force: true });
      await settings({});
      expect(await seen()).toEqual([1, 0, 0, 0, []]);
      await put(join(a, ".claude", "settings.json"), on);
      expect(await seen()).toEqual([2, 4, 4, 4, ["plugin:guide:docs"]]);
      await settings(JSON.parse(on));
      expect(await seen()).toEqual([2, 6, 6, 6, ["plugin:guide:docs"]]);
    }
  });

  it("플러그인의 서버를 대신하는 서버가 적힌 파일을 지금 열지 못해도 단계가 오르지 않고, 이어지고 있을 수 있는 서버의 실패가 사라지지 않는다(짝 19차)", async () => {
    await use("mcp__plugin_guide_docs__get", "plugin:guide:docs");
    await plugin("guide");
    const on = { enabledPlugins: { "guide@work": true }, enableAllProjectMcpServers: true };
    const team = (mine: object) => Promise.all([a, b].map((project) => put(join(project, ".mcp.json"), json({ mcpServers: { mine } }))));
    const name = ["plugin:guide:docs"];
    await settings(on);
    // 팀의 서버가 플러그인의 것을 대신한다. a의 파일을 열지 못하면 a에서는 어느 쪽인지 모른다
    await team(DOCS);
    expect(await seen()).toEqual([3, 0, 0, 0, []]);
    busy.paths = [join(a, ".mcp.json")];
    expect(await seen()).toEqual([2, 0, 0, 4, name]);
    busy.paths = [];
    // 그 서버를 두 프로젝트에서 껐으면 플러그인의 것이 이어진다. 껐다고 적은 파일을 열지 못해도 실패는 남는다
    const off = { disabledMcpServers: ["mine"] };
    await put(join(home, ".claude.json"), json({ projects: Object.fromEntries([a, b].map((project) => [project.replace(/\\/g, "/"), off])) }));
    expect(await seen()).toEqual([1, 6, 6, 6, name]);
    busy.paths = [join(home, ".claude.json")];
    expect(await seen()).toEqual([3, 0, 0, 6, name]);
    busy.paths = [];
    // 이름이 같은 팀의 서버가 개인 서버를 대신해 플러그인의 것도 이어진다
    await userServers({ mine: DOCS });
    await team({ type: "http", url: `${DOCS.url}/v2` });
    expect(await seen()).toEqual([4, 6, 6, 6, name]);
    busy.paths = [join(a, ".mcp.json")];
    expect(await seen()).toEqual([3, 2, 2, 6, name]);
  });
});

describe("Claude Code의 지침", () => {
  /** 날마다 a에서 한 번 시켰다 */
  async function use(): Promise<void> {
    for (const [index, date] of DATES.entries()) {
      const lines = [
        user({ at: `${date}T01:00:00.000Z`, content: "고쳐 줘", origin: "human", extra: { cwd: a } }),
        assistant({ id: `m${index}`, at: `${date}T01:00:01.000Z`, cwd: a, stop: "end_turn", usage: { input: 100, cacheRead: 40, output: 5 } }),
      ];
      await record(join(home, ".claude", "projects", "a", `00000000-0000-4000-8000-00000000000${index}.jsonl`), lines, date);
    }
  }
  /** S1과 F3의 값(재지 못했으면 까닭), 단계가 본 전역·프로젝트·어느 쪽이든의 지침 */
  const seen = async () => {
    const { result } = await checkup();
    const { global, project, any } = result.stage.facts.instructions;
    return [...["S1", "F3"].map((id) => result.findings.find((finding) => finding.ruleId === id)!).map(({ value, reason }) => value ?? reason), [global, project, any]];
  };

  it("지금 읽지 못하는 규칙 파일보다 먼저 읽은 지침은 분량이 확실하다(짝 17차)", async () => {
    await use();
    const guides = { project: [join(a, "CLAUDE.md"), join(a, ".claude", "rules", "ui.md")], global: [join(home, ".claude", "CLAUDE.md"), join(home, ".claude", "rules", "ui.md")] };
    const rule = "버튼은 읽기 쉽게 둡니다.";
    await put(guides.project[0]!, NEAR_GUIDE);
    await put(guides.project[1]!, rule);
    expect(await seen()).toEqual([0, 1, ["absent", "present", "present"]]);
    busy.paths = [guides.project[1]!];
    expect(await seen()).toEqual([0, 1, ["absent", "present", "present"]]);
    // 규칙 파일이 넉넉해도 먼저 읽는 지침을 읽지 못하면, 그 글을 되풀이해 옮겨 적은 것일 수 있다
    await put(guides.project[0]!, rule);
    await put(guides.project[1]!, NEAR_GUIDE);
    busy.paths = [guides.project[0]!];
    expect(await seen()).toEqual([0, "unreadable", ["absent", "unknown", "unknown"]]);
    for (const path of guides.project) await rm(path);
    await put(guides.global[0]!, NEAR_GUIDE);
    await put(guides.global[1]!, rule);
    busy.paths = [];
    expect(await seen()).toEqual([1, 0, ["present", "absent", "present"]]);
    for (const path of [guides.global[1]!, join(home, ".claude", "rules")]) {
      busy.paths = [path];
      expect(await seen()).toEqual([1, 0, ["present", "absent", "present"]]);
    }
  });

  it("규칙 폴더 안에 연결한 폴더의 지침도 실린다. 프로젝트 밖을 가리키면 승인했을 때만이고, 승인했는지 읽지 못하는 동안에는 있는지 모른다(짝 18차)", async () => {
    await use();
    const approvals = (approved: boolean) => put(join(home, ".claude.json"), json({ projects: { [a.replace(/\\/g, "/")]: { hasClaudeMdExternalIncludesApproved: approved } } }));
    const project = [0, 1, ["absent", "present", "present"]];
    const none = [0, 0, ["absent", "absent", "absent"]];
    const link = join(a, ".claude", "rules", "team");
    for (const inside of [join(a, "doc", "rules"), join(root, "shared", "rules")]) await put(join(inside, "base.md"), NEAR_GUIDE);
    await linkDir(join(a, "doc", "rules"), link);
    expect(await seen()).toEqual(project);
    await rm(link, { recursive: true });
    await linkDir(join(root, "shared", "rules"), link);
    expect(await seen()).toEqual(none);
    await approvals(false);
    expect(await seen()).toEqual(none);
    await approvals(true);
    expect(await seen()).toEqual(project);
    // 승인했어도 맞는 파일을 정해 둔(paths) 바깥 규칙은 실리지 않는다(짝 19차)
    await put(join(root, "shared", "rules", "base.md"), `---\npaths:\n  - "src/**"\n---\n${NEAR_GUIDE}`);
    expect(await seen()).toEqual(none);
    await put(join(root, "shared", "rules", "base.md"), NEAR_GUIDE);
    for (const approved of [true, false]) {
      await approvals(approved);
      busy.paths = [join(home, ".claude.json")];
      expect([approved, await seen()]).toEqual([approved, [0, "unreadable", ["absent", "unknown", "unknown"]]]);
      busy.paths = [];
    }
    await rm(link, { recursive: true });
    // 전역 규칙 폴더의 연결은 어디를 가리켜도 승인을 묻지 않는다
    await linkDir(join(root, "shared", "rules"), join(home, ".claude", "rules", "team"));
    expect(await seen()).toEqual([1, 0, ["present", "absent", "present"]]);
  });

  it("설정이 뺀(claudeMdExcludes) 지침은 실리지 않는다. 그 설정을 읽지 못하는 동안에도 채워지지 않는다(짝 17차)", async () => {
    await use();
    const files = { user: join(home, ".claude", "settings.json"), local: join(a, ".claude", "settings.local.json"), global: join(home, ".claude", "CLAUDE.md"), project: join(a, "CLAUDE.md"), agents: join(a, "AGENTS.md") };
    const off = (...claudeMdExcludes: string[]) => json({ claudeMdExcludes });
    const none = ["absent", "absent", "absent"];
    await put(files.project, NEAR_GUIDE);
    for (const [where, pattern] of [["local", "**/a/CLAUDE.md"], ["user", files.project.replace(/\\/g, "/")]] as const) {
      await put(files[where], off(pattern));
      expect([where, await seen()]).toEqual([where, [0, 0, none]]);
      busy.paths = [files[where]];
      expect([where, await seen()]).toEqual([where, [0, "unreadable", ["absent", "unknown", "unknown"]]]);
      busy.paths = [];
      await rm(files[where]);
    }
    await put(files.local, off("**/b/CLAUDE.md"));
    expect(await seen()).toEqual([0, 1, ["absent", "present", "present"]]);
    // 뺀 CLAUDE.md는 없는 것과 같아 AGENTS.md가 대신 실린다
    await put(files.local, off("**/a/CLAUDE.md"));
    await put(files.agents, NEAR_GUIDE);
    expect(await seen()).toEqual([0, 1, ["absent", "present", "present"]]);
    // 일한 프로젝트의 설정이 전역 지침까지 뺐으면 전역 지침도 없다
    for (const path of [files.project, files.agents]) await rm(path);
    await put(files.global, NEAR_GUIDE);
    expect(await seen()).toEqual([1, 0, ["present", "absent", "present"]]);
    await put(files.local, off("**/.claude/CLAUDE.md"));
    expect(await seen()).toEqual([0, 0, none]);
    busy.paths = [files.local];
    expect(await seen()).toEqual(["unreadable", 0, ["unknown", "absent", "unknown"]]);
    // 뺀 전역 지침을 프로젝트에 옮겨 적었으면 그 프로젝트에만 쓴 글은 아니어도 거기서 실리는 지침은 있다. 그 전역 지침을 읽지 못하는 동안에도 같다
    await put(files.project, NEAR_GUIDE);
    busy.paths = [];
    expect(await seen()).toEqual([0, 0, ["absent", "absent", "present"]]);
    busy.paths = [files.global];
    expect(await seen()).toEqual([0, "unreadable", ["absent", "unknown", "present"]]);
  });
});

describe("Codex의 옛 방식 기록(공개 소스의 legacy)", () => {
  /** 날마다 한 세션에서 한 번 시키고 docs 서버를 불렀다. 사람 요청과 끝난 일을 적는 법만 두 방식이 다르다 */
  async function use(style: "legacy" | "paginated"): Promise<void> {
    for (const [index, date] of DATES.entries()) {
      const id = `019a0000-0000-7000-8000-00000000000${index}`;
      const line = (type: string, payload: Record<string, unknown>): string => json({ timestamp: `${date}T01:00:00Z`, type, payload });
      const usage = { input_tokens: 100, cached_input_tokens: 60, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 101 };
      const duration = { secs: 1, nanos: 0 };
      const done = (type: string, item: Record<string, unknown>): string => line("event_msg", { type: "item_completed", item: { type, id: `${type}-1`, ...item } });
      const lines = [
        line("session_meta", { id, cwd: a, thread_source: "user", ...(style === "legacy" ? { cli_version: "0.146.0" } : { cli_version: "0.166.0", history_mode: "paginated" }) }),
        style === "legacy" ? line("event_msg", { type: "user_message", message: "고쳐 줘", images: [] }) : done("UserMessage", { content: [] }),
        line("response_item", { type: "function_call", name: "lookup", call_id: "McpToolCall-1", arguments: "{}" }),
        style === "legacy"
          ? line("event_msg", { type: "mcp_tool_call_end", call_id: "McpToolCall-1", invocation: { server: "docs", tool: "lookup", arguments: {} }, duration, result: { Ok: { content: [], isError: false } } })
          : done("McpToolCall", { server: "docs", tool: "lookup", status: "completed", duration }),
        line("token_usage_record", { response_id: `r${index}`, usage, thread_token_usage: usage }),
      ];
      await record(join(home, ".codex", "sessions", ...date.split("-"), `rollout-${date}T10-00-00-${id}.jsonl`), lines, date);
    }
  }

  it("새 방식의 기록과 같은 요청·결과·사용일을 내고, 쓴 서버를 끌 후보로 내지 않는다", async () => {
    await put(join(home, ".codex", "config.toml"), '[mcp_servers.docs]\ncommand = "docs"\n[mcp_servers.idle]\ncommand = "idle"\n');
    const seen = async () => {
      const { facts } = await checkup();
      const installs = facts.codex.mcpServers.map((server) => ({ key: server.installKey!, firstSeen: "2026-09-01", appeared: false }));
      const { result, s6 } = await checkup(installs);
      const { totals } = result.tools.find((tool) => tool.tool === "codex")!;
      return {
        requests: totals.humanRequests,
        mcpDays: (s6.evidence as { mcpDays: number }).mcpDays,
        errorRate: result.findings.find((finding) => finding.ruleId === "E2")!.value,
        candidates: result.candidates.map((candidate) => candidate.id),
      };
    };
    await use("paginated");
    const paginated = await seen();
    expect(paginated).toEqual({ requests: 6, mcpDays: 6, errorRate: 0, candidates: ["A4:codex:idle"] });
    await use("legacy");
    expect(await seen()).toEqual(paginated);
  });
});
