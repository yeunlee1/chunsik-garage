// 엿새 쓴 서버와 스킬이 점검 끝(S6의 사용일, 끌 후보)까지 이어지는지 실제 파일로 시험한다. 제미나이 CLI에서 지금 꺼 둔 것과 Claude Code의 권한 규칙이 막은 서버의 지난 사용은 셋팅을 쓴 날이 아니고, Codex의 옛 방식 기록에서 쓴 서버는 끄라고 하지 않는다(짝 16차)
import { rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gatherCheckupInput, type CheckupInputOptions } from "../../src/commands/checkup-input.ts";
import { evaluate } from "../../src/core/evaluate.ts";
import { NO_SELF } from "../../src/core/installs/candidates.ts";
import { assistant, attachment, toolResult, toolUse, user } from "../helpers/claude-lines.ts";
import { makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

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

  it("일한 프로젝트의 설정이 모두 정한 이름의 전역 지침이 있으면 S1을 채운다. 프로젝트의 설정과 전역 지침 폴더를 읽지 못하면 없다고 하지 않는다", async () => {
    await use(4);
    await settings();
    await trust({ [a]: "TRUST_FOLDER", [b]: "TRUST_FOLDER" });
    await put(gemini("AGENTS.md"), Array.from({ length: 40 }, (_, index) => `rule${index}`).join(" "));
    const s1 = async () => {
      const { status, value, reason } = (await checkup()).result.findings.find((finding) => finding.ruleId === "S1")! as { status: string; value?: number; reason?: string };
      return status === "scored" ? value : reason;
    };
    await inside(a, { context: { fileName: "AGENTS.md" } });
    expect(await s1()).toBe(0);
    await inside(b, { context: { fileName: "AGENTS.md" } });
    expect(await s1()).toBe(1);
    // 이름을 모르면 전역 지침 폴더에 있는 글을 모두 본다. 그 폴더의 목록도 읽지 못하면 무엇이 있는지 모른다
    busy.paths = [join(a, ".gemini", "settings.json"), join(b, ".gemini", "settings.json"), gemini()];
    expect(await s1()).toBe("unreadable");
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
