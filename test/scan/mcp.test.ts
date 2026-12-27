// MCP 서버의 이름 꼴, .claude.json 읽기, 정의의 지문, 막음과 승인을 시험한다(설계 10, 11.3 E6, 19.1, 21.1)
import * as fsp from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeJsonPath } from "../../src/adapters/claude/locate.ts";
import { readClaudeJson } from "../../src/scan/claude-json.ts";
import { definitionHash, mcpAllowed, mcpConnects, mcpBlocks, mcpContext, mcpEndpoint, mcpToolsDenied, projectServerChoice, type McpContext } from "../../src/scan/mcp.ts";
import { callForm, mcpRecordNames, mcpToolForm, skillRecordNames, toolForm } from "../../src/scan/names.ts";
import { viewOf } from "../../src/scan/settings.ts";
import { assistant, parseLines, toolResult, toolUse, user } from "../helpers/claude-lines.ts";
import { makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

// .claude.json을 쓰는 도중에 읽힌 경우를 꾸미려고 readFile을 감싼다(기본은 진짜 readFile)
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, readFile: vi.fn(real.readFile) };
});

let root: string;
beforeEach(async () => {
  root = await makeTemp();
  vi.mocked(fsp.readFile).mockClear();
});
afterEach(async () => removeTemp(root));

describe("이름 꼴", () => {
  it("도구 이름 꼴은 영문자·숫자·_·- 밖의 글자를 _로 바꾼다", () => {
    expect(toolForm("claude.ai Gmail")).toBe("claude_ai_Gmail");
    expect(toolForm("my.server")).toBe("my_server");
    expect(toolForm("a-b_c9")).toBe("a-b_c9");
  });
  it("MCP 서버는 설정 이름과 도구 이름 꼴, 플러그인 서버는 귀속 꼴과 도구 이름 꼴이다", () => {
    expect(mcpRecordNames("context7", null)).toEqual(["context7"]);
    expect(mcpRecordNames("claude.ai Gmail", null)).toEqual(["claude.ai Gmail", "claude_ai_Gmail"]);
    expect(mcpRecordNames("db", "my-plugin")).toEqual(["plugin:my-plugin:db", "plugin_my-plugin_db"]);
  });
  it("호출의 서버 자리는 도구 이름 꼴의 첫 __ 앞까지다(1단계 요약과 같다)", () => {
    expect(callForm("reports__v2")).toBe("reports");
    expect(mcpRecordNames("reports__v2", null)).toEqual(["reports", "reports__v2"]);
    expect(callForm("a.b c")).toBe("a_b_c");
  });
  it("해석기가 도구 이름에서 떼어 남긴 서버 이름은 늘 그 설치의 이름 꼴에 든다. 이름이 _로 끝나면 그 _는 떨어져 나간다", () => {
    const recorded = (tool: string): string[] =>
      Object.keys(
        parseLines([
          assistant({ id: "m1", at: "2026-11-11T01:00:00Z", content: [toolUse("t1", tool)] }),
          user({ at: "2026-11-11T01:00:01Z", content: [toolResult("t1")] }),
        ]).days["2026-11-11"]!.mcpCalls,
      );
    const servers: [name: string, plugin: string | null, seen: string][] = [
      ["docs", null, "docs"],
      ["my.server", null, "my_server"],
      ["reports__v2", null, "reports"],
      ["srv_", null, "srv"],
      ["_x", null, "_x"],
      ["db", "my-plugin", "plugin_my-plugin_db"],
      ["db!", "p", "plugin_p_db"],
      ["db", "p_", "plugin_p"],
    ];
    for (const [name, plugin, seen] of servers) {
      expect([name, plugin, recorded(`mcp__${mcpToolForm(name, plugin)}__get`)]).toEqual([name, plugin, [seen]]);
      expect(mcpRecordNames(name, plugin)).toContain(seen);
    }
  });
  it("스킬은 폴더 이름과 머리말 이름이고 플러그인 스킬은 접두를 한 번만 붙인다", () => {
    expect(skillRecordNames("deploy-staging", "deploy", null)).toEqual(["deploy", "deploy-staging"]);
    expect(skillRecordNames("review", "fancy", "my-plugin")).toEqual(["my-plugin:fancy", "my-plugin:review"]);
    expect(skillRecordNames("review", "my-plugin:fancy", "my-plugin")).toEqual(["my-plugin:fancy", "my-plugin:review"]);
  });
});

describe(".claude.json", () => {
  it("CLAUDE_CONFIG_DIR가 있으면 그 폴더 안의 .claude.json이다", () => {
    expect(claudeJsonPath({ CLAUDE_CONFIG_DIR: join(root, "cfg") }, join(root, "home"))).toBe(join(resolve(root, "cfg"), ".claude.json"));
    expect(claudeJsonPath({}, join(root, "home"))).toBe(join(root, "home", ".claude.json"));
  });

  it("MCP 정의, 프로젝트마다의 승인·끄기, 사용 집계, claude.ai 이름만 읽는다", async () => {
    const path = join(root, ".claude.json");
    await put(
      path,
      JSON.stringify({
        oauthAccount: { emailAddress: "someone@example.com" },
        mcpServers: { ctx: { type: "stdio", command: "npx", args: ["ctx"], env: { TOKEN: "secret-value" } } },
        projects: {
          "C:/dev/app": { mcpServers: { local1: { command: "x" } }, enabledMcpjsonServers: ["p1"], disabledMcpjsonServers: [], disabledMcpServers: ["ctx"] },
          broken: "nope",
        },
        skillUsage: {
          a: { usageCount: 3, lastUsedAt: 1_700_000_000_000 },
          "p:b": { usageCount: 1, lastUsedAt: 1_700_000_100_000 },
          bad: { lastUsedAt: "x" },
          "no-time": { usageCount: 2 },
          "too-big": { lastUsedAt: 9_000_000_000_000_000 },
          "not-an-entry": 7,
        },
        pluginUsage: { "p@m": { usageCount: 1, lastUsedAt: 1_700_000_200_000, lastUsedNumStartups: 4 }, "q@m": { usageCount: 1 } },
        claudeAiMcpEverConnected: ["claude.ai Gmail", "claude.ai Gmail", 5],
      }),
    );
    const facts = await readClaudeJson(path);
    expect(facts.status).toBe("ok");
    expect(facts.userMcpServers.map((s) => s.name)).toEqual(["ctx"]);
    expect(facts.projects).toHaveLength(1);
    expect(facts.projects[0]).toMatchObject({ key: "C:/dev/app", enabledMcpjsonServers: ["p1"], disabledMcpServers: ["ctx"] });
    expect(facts.projects[0]!.mcpServers.map((s) => s.name)).toEqual(["local1"]);
    // 항목은 있는데 시각을 읽을 수 없으면(없다, 숫자가 아니다, 날짜가 나타낼 수 있는 범위 밖이다) 버리지 않고 null로 남긴다(설계 11.3 「30일의 경계」)
    expect({ ...facts.skillUsage }).toEqual({ a: 1_700_000_000_000, "p:b": 1_700_000_100_000, bad: null, "no-time": null, "too-big": null, "not-an-entry": null });
    expect({ ...facts.pluginUsage }).toEqual({ "p@m": 1_700_000_200_000, "q@m": null });
    expect(facts.claudeAiEverConnected).toEqual(["claude.ai Gmail"]);
    expect(JSON.stringify({ ...facts, userMcpServers: [], projects: [] })).not.toContain("someone@example.com");
  });

  it("없거나 객체가 아니면 비어 있다", async () => {
    expect((await readClaudeJson(join(root, "none.json"))).status).toBe("missing");
    await put(join(root, "arr.json"), "[]");
    expect((await readClaudeJson(join(root, "arr.json"))).status).toBe("unparsable");
  });

  it("쓰는 도중에 읽혀 풀리지 않았으면 한 번 더 읽고, 두 번째에 풀리면 문제도 알림도 없다(설계 21.1)", async () => {
    const path = join(root, ".claude.json");
    await put(path, JSON.stringify({ mcpServers: { a: { command: "x" } } }));
    vi.mocked(fsp.readFile).mockImplementationOnce((async () => '{"mcpServers": {') as never);
    const facts = await readClaudeJson(path);
    expect(facts.status).toBe("ok");
    expect(facts.userMcpServers.map((s) => s.name)).toEqual(["a"]);
    expect(vi.mocked(fsp.readFile)).toHaveBeenCalledTimes(2);
  });
});

describe("정의의 지문", () => {
  const salt = "ab".repeat(32);
  it("열쇠의 차례와 상관없이 같은 정의는 같은 지문이다", () => {
    expect(definitionHash(salt, { command: "npx", args: ["a"] })).toBe(definitionHash(salt, { args: ["a"], command: "npx" }));
  });
  it("주소의 질의 문자열만 달라도, 환경 변수의 값만 달라도 다른 설치다", () => {
    expect(definitionHash(salt, { url: "https://e.example/mcp?project=a" })).not.toBe(definitionHash(salt, { url: "https://e.example/mcp?project=b" }));
    expect(definitionHash(salt, { command: "x", env: { TOKEN: "1" } })).not.toBe(definitionHash(salt, { command: "x", env: { TOKEN: "2" } }));
  });
  it("무작위 값이 다르면 지문이 다르고, 지문에 원문이 없다", () => {
    const hash = definitionHash(salt, { command: "x", env: { TOKEN: "secret-value" } });
    expect(hash).not.toBe(definitionHash("cd".repeat(32), { command: "x", env: { TOKEN: "secret-value" } }));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain("secret");
  });
  it("전송 방식, 명령, 인자, 머리말과 환경 변수의 이름과 값, 주소 가운데 하나만 달라도 지문이 다르다. 인자의 차례도 정의다", () => {
    const base = { type: "stdio", command: "npx", args: ["a", "b"], env: { K: "1" }, headers: { H: "v" }, url: "https://e.example/mcp" };
    const variants: Record<string, unknown>[] = [
      base,
      { ...base, type: "http" },
      { ...base, command: "node" },
      { ...base, args: ["a", "c"] },
      { ...base, args: ["b", "a"] },
      { ...base, env: { K2: "1" } },
      { ...base, env: { K: "2" } },
      { ...base, headers: { H2: "v" } },
      { ...base, headers: { H: "w" } },
      { ...base, url: "https://e.example/mcp2" },
    ];
    expect(new Set(variants.map((d) => definitionHash(salt, d))).size).toBe(variants.length);
  });
  it("묶음 안의 열쇠 차례까지 바꾼 같은 정의는 같은 지문이다", () => {
    expect(definitionHash(salt, { command: "x", env: { A: "1", B: "2" }, headers: { X: "1", Y: "2" } })).toBe(
      definitionHash(salt, { headers: { Y: "2", X: "1" }, env: { B: "2", A: "1" }, command: "x" }),
    );
  });
  it("너무 깊게 중첩된 정의는 지문이 null이다(정의를 읽지 못한 서버). 던지지 않는다", () => {
    const deep = JSON.parse(`${"[".repeat(200_000)}${"]".repeat(200_000)}`) as unknown;
    expect(definitionHash(salt, { command: "x", args: deep })).toBeNull();
    expect(definitionHash(salt, { command: "x", args: [] })).toMatch(/^[0-9a-f]{64}$/);
  });
});

/** 두 정의가 같은 곳을 가리키는지. 잇지 않는 정의는 어느 것과도 같지 않다 */
const sameEndpoint = (a: Record<string, unknown>, b: Record<string, unknown>): boolean => mcpEndpoint(a) !== null && JSON.stringify(mcpEndpoint(a)) === JSON.stringify(mcpEndpoint(b));

describe("mcpEndpoint(짝 18차, Claude Code 2.1.356에서 확인)", () => {
  it("명령으로 띄우는 서버는 명령과 인자가 차례까지 같으면 같은 서버다. 환경 변수와 방식의 표기는 견주지 않는다", () => {
    const server = { command: "npx", args: ["-y", "srv"] };
    const others = [{ ...server, env: { A: "1" } }, { ...server, type: "stdio" }, { command: "npx", args: ["srv", "-y"] }, { command: "npx", args: ["-y", "srv", "--x"] }, { command: "npx" }, { command: "npx -y srv" }];
    expect(others.map((other) => sameEndpoint(server, other))).toEqual([true, true, false, false, false, false]);
    expect(sameEndpoint({ command: "srv" }, { command: "srv", args: [] })).toBe(true);
  });

  it.each([
    ["https://mcp.example.com/mcp", ["https://mcp.example.com/mcp/", "HTTPS://MCP.Example.com/mcp", "https://mcp.example.com:443/mcp"], ["http://mcp.example.com/mcp", "https://mcp.example.com/MCP", "https://mcp.example.com/mcp//", "https://mcp.example.com/mcp?a=1", "https://me@mcp.example.com/mcp", "https://mcp.example.com./mcp", "https://mcp.example.com:8443/mcp", "https://mcp.example.com"]],
    ["https://mcp.example.com", ["https://mcp.example.com/"], ["https://mcp.example.com/mcp"]],
    ["https://mcp.example.com/mcp?a=1", ["https://mcp.example.com/mcp/?a=1"], ["https://mcp.example.com/mcp?a=2", "https://mcp.example.com/mcp?a=1/"]],
    // 풀리지 않는 주소와 값을 모르는 환경 변수는 글자 그대로 견준다
    ["${MCP_BASE}/mcp", ["${MCP_BASE}/mcp"], ["${MCP_OTHER}/mcp", "${MCP_BASE}/mcp/"]],
  ])("주소 %s 와 같은 주소와 다른 주소", (url, same, different) => {
    const hits = (other: string) => sameEndpoint({ type: "http", url }, { type: "http", url: other });
    expect(same.filter((other) => !hits(other))).toEqual([]);
    expect(different.filter(hits)).toEqual([]);
  });

  it("방식(http, sse)과 머리말이 달라도 주소가 같으면 같은 서버이고, 명령과 주소는 서로 다르다", () => {
    const url = "https://mcp.example.com/mcp";
    expect(sameEndpoint({ type: "http", url }, { type: "sse", url, headers: { A: "1" } })).toBe(true);
    expect(mcpEndpoint({ command: url })!.kind).toBe("command");
    expect(mcpEndpoint({ type: "http", url })!.kind).toBe("url");
  });

  it("도구가 잇지 않는 정의와 읽지 못한 정의는 어느 서버와도 같지 않다", () => {
    const none = [null, { url: "https://mcp.example.com/mcp" }, { type: "http", url: "" }, { type: "http" }, { type: "sdk", command: "x" }, { command: 3 }, {}, { command: "x", args: ["a", 1] }];
    expect(none.map((definition) => mcpEndpoint(definition as Record<string, unknown> | null))).toEqual(none.map(() => null));
  });
});

/** 그 프로젝트의 .claude.json 기록 */
const projectEntry = (input: Partial<NonNullable<McpContext["project"]>> = {}): NonNullable<McpContext["project"]> => ({
  key: "k",
  normKey: "k",
  mcpServers: [],
  enabledMcpjsonServers: [],
  disabledMcpjsonServers: [],
  disabledMcpServers: [],
  outsideGuidesApproved: false,
  ...input,
});

describe("막음과 승인", () => {
  const view = (value: Record<string, unknown> | null) => viewOf(value);
  const context = (layers: Record<string, unknown>[], managed: Record<string, unknown> | null = null, project: McpContext["project"] = null): McpContext => mcpContext(layers.map(view), view(managed), project);
  const denies = (matcher: Record<string, unknown>, name: string, definition: Record<string, unknown> | null = null): boolean => !mcpAllowed(context([{ deniedMcpServers: [matcher] }]), name, definition);
  const remote = (url: string) => ({ type: "http", url });

  it("막는 목록의 이름은 사용자가 붙인 이름 그대로만 맞는다. 도구 이름에 적히는 꼴과 별표는 맞지 않는다(공식 문서 managed-mcp 「How serverName entries match」, 짝 17차)", () => {
    const hits = (name: string, ...written: string[]) => written.filter((serverName) => denies({ serverName }, name));
    expect(hits("my.server", "my.server", "my_server", "my.*", "My.server", " my.server")).toEqual(["my.server"]);
    expect(hits("docs_", "docs", "docs_")).toEqual(["docs_"]);
    expect(hits("plugin:p:db", "plugin_p_db", "db", "plugin:p:db")).toEqual(["plugin:p:db"]);
    expect(hits("claude.ai Slack", "claude_ai_Slack", "claude.ai Slack", "Slack")).toEqual(["claude.ai Slack"]);
  });

  it("막는 목록의 명령은 명령과 인자가 차례까지 모두 같아야 맞고, 환경 변수는 견주지 않는다", () => {
    const hits = (...serverCommand: string[]) => denies({ serverCommand }, "x", { command: "npx", args: ["-y", "srv"], env: { A: "1" } });
    expect([hits("npx", "-y", "srv"), hits("npx", "srv"), hits("npx"), hits("npx", "srv", "-y"), hits("npx", "-y", "srv", "--flag"), hits("npx", "-y", "*")]).toEqual([true, false, false, false, false, false]);
    expect(denies({ serverCommand: ["srv"] }, "x", { command: "srv" })).toBe(true);
    expect(denies({ serverCommand: ["srv"] }, "x", remote("https://srv/"))).toBe(false);
  });

  it.each([
    // 호스트는 대소문자와 끝의 점을 가리지 않고, 다 적은 호스트에 포트가 없으면 기본 포트에만 맞는다
    ["https://mcp.example.com/*", ["https://mcp.example.com/api", "https://MCP.example.com./api", "https://mcp.example.com:443/api", "https://mcp.example.com", "https://me:pw@mcp.example.com/api"], ["https://mcp.example.com:8443/api", "http://mcp.example.com/api", "https://mcp.example.com.other.com/api", "https://a.mcp.example.com/api"]],
    ["https://Mcp.Example.com./*", ["https://mcp.example.com/api"], ["https://example.com/api"]],
    // 경로를 적지 않으면 모든 경로에 맞고, 적은 경로는 대소문자를 가린다
    ["https://mcp.example.com", ["https://mcp.example.com", "https://mcp.example.com/a/b?c=1"], ["https://mcp.example.com:8443/a"]],
    ["https://mcp.example.com:443/*", ["https://mcp.example.com/mcp"], ["https://mcp.example.com:444/mcp"]],
    ["HTTPS://mcp.example.com/*", ["https://mcp.example.com/mcp", "Https://mcp.example.com/mcp"], ["http://mcp.example.com/mcp"]],
    ["https://mcp.example.com/Api", ["https://mcp.example.com/Api"], ["https://mcp.example.com/api", "https://mcp.example.com/Api/v2", "https://mcp.example.com"]],
    ["https://mcp.example.com/", ["https://mcp.example.com", "https://mcp.example.com/"], ["https://mcp.example.com/api"]],
    ["https://mcp.example.com:8443/*", ["https://mcp.example.com:8443/api"], ["https://mcp.example.com/api", "https://mcp.example.com:443/api"]],
    ["https://mcp.example.com:*/*", ["https://mcp.example.com/api", "https://mcp.example.com:8443/api"], ["http://mcp.example.com/api"]],
    // 호스트에 별표가 있으면 모든 포트에 맞는다
    ["https://*.example.com/*", ["https://api.example.com/x", "https://api.internal.example.com:8443/x"], ["https://example.com/x", "https://api.example.org/x"]],
    ["http://localhost:*/*", ["http://localhost:3000/mcp", "http://localhost/mcp"], ["https://localhost:3000/mcp"]],
    ["http://[::1]:*/*", ["http://[::1]:3000/mcp", "http://[::1]/mcp"], ["http://[::2]:3000/mcp"]],
    // 방식의 별표는 방식마다 기본 포트에만 맞는다
    ["*://mcp.example.com/*", ["https://mcp.example.com/a", "http://mcp.example.com/a", "http://mcp.example.com:80/a", "wss://mcp.example.com/a"], ["https://mcp.example.com:8443/a", "http://mcp.example.com:443/a"]],
    ["*://mcp.example.com:*/*", ["https://mcp.example.com:8443/a", "http://mcp.example.com/a"], ["https://other.example.com/a"]],
    // 주소 꼴이 아닌 글과 값을 모르는 환경 변수는 글자 그대로 견준다
    ["*", ["https://mcp.example.com/a", "http://localhost:3000"], []],
    ["https://${MCP_HOST}/*", ["https://${MCP_HOST}/mcp"], ["https://mcp.example.com/mcp"]],
    ["${MCP_BASE}/mcp", ["${MCP_BASE}/mcp"], ["${MCP_OTHER}/mcp"]],
  ])("주소 항목 %s 에 맞는 주소와 맞지 않는 주소(공식 문서 managed-mcp 「How serverUrl entries match」, 짝 17차)", (serverUrl, inside, outside) => {
    const hits = (url: string) => denies({ serverUrl }, "x", remote(url));
    expect(inside.filter((url) => !hits(url))).toEqual([]);
    expect(outside.filter(hits)).toEqual([]);
    // 명령으로 띄우는 서버에는 맞지 않는다
    expect(denies({ serverUrl }, "x", { command: "npx" })).toBe(false);
  });

  it("어느 층에서 막았거나, 관리 정책의 허용 목록 밖이거나, 그 프로젝트에서 끈 서버는 막힌 것이다", () => {
    expect(mcpAllowed(context([{ deniedMcpServers: [{ serverName: "a" }] }]), "a", null)).toBe(false);
    expect(mcpAllowed(context([{}], { allowedMcpServers: [{ serverName: "b" }] }), "a", null)).toBe(false);
    expect(mcpAllowed(context([{}], { allowedMcpServers: [{ serverName: "a" }] }), "a", null)).toBe(true);
    const project = projectEntry({ disabledMcpServers: ["a", "my_server"] });
    expect(mcpAllowed(context([{}], null, project), "a", null)).toBe(false);
    // 끈 이름도 붙인 이름 그대로 적힌다
    expect(mcpAllowed(context([{}], null, project), "my.server", null)).toBe(true);
    expect(mcpAllowed(context([{}]), "a", null)).toBe(true);
  });

  it("막는 목록은 모든 층을 본다. 앞 층이 비어 있고 프로젝트·로컬·관리 정책 층 하나에서만 막아도 막힌 것이다", () => {
    const deny = { deniedMcpServers: [{ serverName: "s" }] };
    expect(mcpAllowed(context([{}, deny, {}]), "s", null)).toBe(false);
    expect(mcpAllowed(context([{}, {}, deny]), "s", null)).toBe(false);
    expect(mcpAllowed(context([{}, {}, {}], deny), "s", null)).toBe(false);
    expect(mcpAllowed(context([{}, {}, {}]), "s", null)).toBe(true);
  });

  it("권한 거부 규칙이 서버의 도구를 모두 막는지 가른다. 도구 하나를 막는 규칙과 괄호가 붙은 규칙은 서버를 막지 않는다", () => {
    const denied = (rules: readonly string[], name: string, plugin: string | null = null): string[] =>
      rules.filter((rule) => mcpToolsDenied([view({ permissions: { deny: [rule] } })], mcpToolForm(name, plugin)));
    const whole = ["mcp__docs", "mcp__docs__*", "mcp__docs_*", "mcp__do*", "mcp__*", "mcp__*__*", "*"];
    expect(denied(whole, "docs")).toEqual(whole);
    const part = ["mcp__docs__read", "mcp__docs__read_*", "mcp__docs__*_read", "mcp__*__", "mcp__doc", "mcp__docs2", "mcp__docs2__*", "mcp__docs(repo:x)", "mcp__docs__*(repo:x)", "docs", "Bash", "Bash(*)", "Skill(mcp__docs__*)"];
    expect(denied(part, "docs")).toEqual([]);
    // 도구 이름에 적히는 꼴로 견준다. 기호는 _로 바뀌고 플러그인에 든 서버는 앞에 plugin_<플러그인>_이 붙는다
    expect(denied(["mcp__my_server", "mcp__my.server"], "my.server")).toEqual(["mcp__my_server"]);
    expect(denied(["mcp__plugin_my-plugin_db__*", "mcp__plugin_my-plugin_db", "mcp__db", "mcp__db__*"], "db", "my-plugin")).toEqual(["mcp__plugin_my-plugin_db__*", "mcp__plugin_my-plugin_db"]);
    // 이름에 __가 들었으면 그 앞까지만 적은 거부 규칙도 그 서버를 모두 막는다. 거꾸로 짧은 이름의 서버에게 긴 이름은 도구 하나다
    const long = ["mcp__reports", "mcp__reports__v2", "mcp__reports__v2__*", "mcp__reports__*"];
    expect(denied(long, "reports__v2")).toEqual(long);
    expect(denied(long, "reports")).toEqual(["mcp__reports", "mcp__reports__*"]);
    expect(denied(["mcp__srv", "mcp__srv_", "mcp__srv___*"], "srv_")).toEqual(["mcp__srv", "mcp__srv_", "mcp__srv___*"]);
  });

  it("권한 규칙은 어느 층의 거부 규칙이든 듣고, 허용 규칙과 묻는 규칙은 막지 않는다", () => {
    const layers = (...values: Record<string, unknown>[]) => values.map(view);
    const deny = { permissions: { deny: ["Read(./.env)", "mcp__docs"] } };
    for (const at of [0, 1, 2]) expect(mcpToolsDenied(layers(...[0, 1, 2].map((index) => (index === at ? deny : {}))), "docs")).toBe(true);
    expect(mcpToolsDenied(layers({ permissions: { allow: ["mcp__docs"], ask: ["mcp__docs__*"] } }, {}), "docs")).toBe(false);
    expect(mcpToolsDenied([], "docs")).toBe(false);
  });

  const choice = (layers: Record<string, unknown>[], managed: Record<string, unknown> | null = null, project: McpContext["project"] = null) => projectServerChoice(context(layers, managed, project), "s");

  it(".mcp.json의 서버는 모두 켜기나 켠 목록에 있으면 승인, 끈 목록에 있으면 거절, 어느 쪽도 아니면 아직 묻는 것이다. 끈 목록이 먼저다", () => {
    expect(choice([{ enableAllProjectMcpServers: true }])).toBe("approved");
    expect(choice([{ enabledMcpjsonServers: ["s"] }])).toBe("approved");
    expect(choice([{}], null, projectEntry({ enabledMcpjsonServers: ["s"] }))).toBe("approved");
    expect(choice([{ enableAllProjectMcpServers: true, disabledMcpjsonServers: ["s"] }])).toBe("rejected");
    expect(choice([{ enabledMcpjsonServers: ["s"] }, {}, { disabledMcpjsonServers: ["s"] }])).toBe("rejected");
    expect(choice([{ enabledMcpjsonServers: ["s"] }], null, projectEntry({ disabledMcpjsonServers: ["s"] }))).toBe("rejected");
    expect(choice([{}])).toBe("asks");
    expect(choice([{ enabledMcpjsonServers: ["other"], disabledMcpjsonServers: ["another"] }])).toBe("asks");
  });

  it("일괄 승인은 우선순위가 가장 높은 층이 정한 값이다(신뢰한 폴더). 위 층의 거짓이 아래 층의 참을 덮고, 정하지 않은 층은 덮지 않는다", () => {
    // 층은 사용자, 프로젝트, 로컬 차례이고 관리 정책이 맨 위다
    expect(choice([{ enableAllProjectMcpServers: true }], { enableAllProjectMcpServers: false })).toBe("asks");
    expect(choice([{ enableAllProjectMcpServers: true }, { enableAllProjectMcpServers: false }])).toBe("asks");
    expect(choice([{ enableAllProjectMcpServers: false }, { enableAllProjectMcpServers: true }])).toBe("approved");
    expect(choice([{ enableAllProjectMcpServers: true }, {}, {}], {})).toBe("approved");
    // 일괄 승인이 꺼져도 켠 목록에 있으면 승인이다
    expect(choice([{ enabledMcpjsonServers: ["s"] }], { enableAllProjectMcpServers: false })).toBe("approved");
  });

  describe("권한 우회로 시작하고 그 확인창도 받아들인 사용자에게는 프로젝트 서버를 쓸지 묻지 않는다(공식 문서 mcp 「Project scope」, 짝 18차)", () => {
    const mode = (defaultMode: string, rest: Record<string, unknown> = {}) => ({ permissions: { defaultMode, ...rest } });
    const accepted = { skipDangerousModePermissionPrompt: true };
    const BYPASS = { ...mode("bypassPermissions"), ...accepted };

    it("기본 모드와 받아들인 표시가 둘 다 있어야 한다", () => {
      expect(choice([BYPASS])).toBe("approved");
      expect(choice([mode("bypassPermissions")])).toBe("asks");
      expect(choice([{ ...mode("bypassPermissions"), skipDangerousModePermissionPrompt: "true" }])).toBe("asks");
      expect(choice([accepted])).toBe("asks");
      expect(choice([{ ...mode("acceptEdits"), ...accepted }])).toBe("asks");
      expect(choice([])).toBe("asks");
    });

    it("거절한 서버는 그래도 싣지 않는다", () => {
      expect(choice([BYPASS, { disabledMcpjsonServers: ["s"] }])).toBe("rejected");
    });

    it("기본 모드는 관리 정책, 로컬, 프로젝트, 사용자 차례로 먼저 정한 것이다. 프로젝트와 로컬에 적은 권한 우회와 auto는 듣지 않는다", () => {
      expect(choice([BYPASS, mode("plan"), {}])).toBe("asks");
      expect(choice([BYPASS, {}, mode("default")])).toBe("asks");
      expect(choice([BYPASS, mode("auto"), {}])).toBe("approved");
      expect(choice([BYPASS, mode("plan"), mode("bypassPermissions")])).toBe("asks");
      expect(choice([accepted, mode("bypassPermissions"), mode("bypassPermissions")])).toBe("asks");
      expect(choice([BYPASS, {}, {}], mode("default"))).toBe("asks");
      expect(choice([{ ...mode("plan"), ...accepted }, mode("plan"), {}], mode("bypassPermissions"))).toBe("approved");
    });

    it("받아들인 표시는 사용자 설정과 관리 정책의 것만 듣는다", () => {
      expect(choice([mode("bypassPermissions"), accepted, accepted])).toBe("asks");
      expect(choice([mode("bypassPermissions"), {}, {}], accepted)).toBe("approved");
    });

    it("어느 층이든 권한 우회를 못 쓰게 막으면 다른 모드로 시작해 묻는다", () => {
      const off = { permissions: { disableBypassPermissionsMode: "disable" } };
      expect(choice([{ ...mode("bypassPermissions", off.permissions), ...accepted }])).toBe("asks");
      expect([choice([BYPASS, off, {}]), choice([BYPASS, {}, off]), choice([BYPASS, {}, {}], off)]).toEqual(["asks", "asks", "asks"]);
      expect(choice([BYPASS, { permissions: { disableBypassPermissionsMode: "enable" } }, {}])).toBe("approved");
    });
  });

  describe("mcpBlocks: 다른 파일을 읽지 못해도 이름만으로 막힌 것이 확실한 서버(짝 18차)", () => {
    const blocks = (layers: Record<string, unknown>[], managed: Record<string, unknown> | null = null, project: McpContext["project"] = null) => mcpBlocks(context(layers, managed, project));
    it("막는 목록의 이름과 그 프로젝트에서 끈 이름을 층마다의 것을 합쳐 낸다. 주소나 명령으로 적은 항목은 이름을 말하지 않는다", () => {
      expect(blocks([{}])).toEqual({ denied: [], rejected: [], connectorsOff: false, allowedNames: null });
      expect(blocks([{ deniedMcpServers: [{ serverName: "b" }, { serverUrl: "https://x/*" }, { serverCommand: ["c"] }] }, { deniedMcpServers: [{ serverName: "a" }, { serverName: "b" }] }], { deniedMcpServers: [{ serverName: "m" }] }, projectEntry({ disabledMcpServers: ["claude.ai Gmail"] })).denied).toEqual(["a", "b", "claude.ai Gmail", "m"]);
    });
    it("거절한 프로젝트 서버와 claude.ai 연결 끄기도 어느 층에서든 듣는다", () => {
      expect(blocks([{ disabledMcpjsonServers: ["b"] }, {}, { disabledMcpjsonServers: ["a", "b"] }], null, projectEntry({ disabledMcpjsonServers: ["c"] })).rejected).toEqual(["a", "b", "c"]);
      expect([blocks([{}, { disableClaudeAiConnectors: true }]).connectorsOff, blocks([{}], { disableClaudeAiConnectors: true }).connectorsOff, blocks([{ disableClaudeAiConnectors: false }]).connectorsOff]).toEqual([true, true, false]);
    });
    it("허용 목록은 이름 항목뿐일 때만 이름으로 말한다. 주소나 명령 항목이 있으면 정의를 알아야 한다. 허용 목록에 적을 수 없는 이름은 쳐 주지 않는다", () => {
      const names = (...listed: string[]) => ({ allowedMcpServers: listed.map((serverName) => ({ serverName })) });
      expect(blocks([names("b", "claude.ai Gmail"), names("a", "b")]).allowedNames).toEqual(["a", "b"]);
      expect(blocks([{ allowedMcpServers: [] }]).allowedNames).toEqual([]);
      expect(blocks([{ allowedMcpServers: [{ serverName: "a" }, { serverUrl: "https://x/*" }] }]).allowedNames).toBeNull();
      expect(blocks([names("a"), { allowedMcpServers: [{ serverCommand: ["c"] }] }]).allowedNames).toBeNull();
    });
  });

  /** 허용 목록에 이름만 적은 층 */
  const names = (...listed: string[]) => ({ allowedMcpServers: listed.map((serverName) => ({ serverName })) });
  const local = (command: string, ...args: string[]) => ({ command, args });

  it("허용 목록은 층마다의 항목을 하나로 합친다. 어느 층에든 있으면 허용이고, 목록이 있는데 어디에도 없으면 막힌 것이다(공식 문서 managed-mcp 「How a server is evaluated」, 짝 17차)", () => {
    const open = (layers: Record<string, unknown>[], managed: Record<string, unknown> | null = null) => mcpAllowed(context(layers, managed), "a", local("a"));
    expect([open([names("b")]), open([names("a")]), open([{}, names("b"), {}]), open([{ allowedMcpServers: [] }])]).toEqual([false, true, false, false]);
    expect([open([names("a"), names("b")]), open([names("b"), names("a")]), open([names("b"), {}, names("a")]), open([names("b"), names("c")])]).toEqual([true, true, true, false]);
    expect([open([names("a")], names("b")), open([{}, names("a")], { allowedMcpServers: [] }), open([names("b")], names("a")), open([names("b")], names("b"))]).toEqual([true, true, true, false]);
    // 막는 목록이 앞선다
    expect(open([{ ...names("a"), deniedMcpServers: [{ serverName: "a" }] }])).toBe(false);
  });

  it("관리 정책이 자기 허용 목록만 쓰게 하면(allowManagedMcpServersOnly) 다른 층의 목록은 치지 않는다. 관리 정책이 목록을 주지 않았으면 막지 않고, 다른 층에 적은 그 열쇠는 듣지 않는다(공식 문서 managed-settings 「Keys read from every admin source」, 짝 17차)", () => {
    const open = (user: Record<string, unknown>, managed: Record<string, unknown>) => mcpAllowed(context([user], managed), "a", local("a"));
    const only = { allowManagedMcpServersOnly: true };
    expect([open(names("a"), { ...only, ...names("b") }), open(names("b"), { ...only, ...names("a") }), open(names("b"), only), open({ ...only, ...names("a") }, names("b"))]).toEqual([false, true, true, true]);
    // 사용자가 막은 것은 그대로 막힌다
    expect(open({ deniedMcpServers: [{ serverName: "a" }] }, { ...only, ...names("a") })).toBe(false);
  });

  it("허용 목록에 그 종류의 항목(명령으로 띄우는 서버는 명령, 원격은 주소)이 하나라도 있으면 이름만으로는 허용되지 않는다(공식 문서 managed-mcp의 네 예시, 짝 17차)", () => {
    const allowed = (list: Record<string, unknown>[]) => (name: string, definition: Record<string, unknown>) => mcpAllowed(context([{ allowedMcpServers: list }]), name, definition);
    const files = ["npx", "-y", "@modelcontextprotocol/server-filesystem", "."] as const;
    const byUrl = allowed([{ serverUrl: "https://mcp.example.com/*" }, { serverUrl: "https://*.internal.example.com/*" }]);
    expect([byUrl("a", remote("https://mcp.example.com/api")), byUrl("a", remote("https://api.internal.example.com/mcp")), byUrl("a", remote("https://external.example.com/mcp")), byUrl("a", local("any"))]).toEqual([true, true, false, false]);
    const byCommand = allowed([{ serverCommand: [...files] }]);
    expect([byCommand("a", local(...files)), byCommand("a", local("node", "server.js")), byCommand("my-api", remote("https://x.example.com/"))]).toEqual([true, false, false]);
    const mixed = allowed([{ serverName: "github" }, { serverCommand: [...files] }]);
    expect([mixed("local-tool", local(...files)), mixed("local-tool", local("node", "server.js")), mixed("github", local("node", "server.js")), mixed("github", remote("https://x.example.com/")), mixed("other-api", remote("https://x.example.com/"))]).toEqual([true, false, false, true, false]);
    const byName = allowed([{ serverName: "github" }, { serverName: "internal-tool" }]);
    expect([byName("github", local("any")), byName("internal-tool", local("any")), byName("github", remote("https://x.example.com/")), byName("other", local("any"))]).toEqual([true, true, true, false]);
    // 주소 항목만 있으면 명령으로 띄우는 서버는 이름으로 허용된다. 항목은 어느 층에 있든 하나로 센다
    const urlAndName = [{ serverName: "docs" }, { serverUrl: "https://other.example.com/*" }];
    expect([allowed(urlAndName)("docs", local("docs")), allowed(urlAndName)("docs", remote("https://docs.example.com/mcp"))]).toEqual([true, false]);
    expect(mcpAllowed(context([{ allowedMcpServers: [urlAndName[0]] }, { allowedMcpServers: [urlAndName[1]] }]), "docs", remote("https://docs.example.com/mcp"))).toBe(false);
    // 막는 목록은 이름과 명령과 주소를 저마다 본다
    const both = context([{ allowedMcpServers: [{ serverUrl: "https://*.example.com/*" }], deniedMcpServers: [{ serverUrl: "https://staging.example.com/*" }] }]);
    expect(["https://mcp.example.com/api", "https://staging.example.com/api", "https://staging.example.com:8443/api", "https://other.com/mcp"].map((url) => mcpAllowed(both, "a", remote(url)))).toEqual([true, false, true, false]);
  });

  it("허용 목록의 이름 항목은 영문자·숫자·-·_만 적을 수 있다. 플러그인 서버의 등록 이름과 기호가 든 이름은 명령과 주소의 항목으로만 허용된다. 막는 목록은 등록 이름으로 막는다(「6단계 1부 계획 전 결정」 2번)", () => {
    const name = "plugin:p:db";
    const definition = local("npx", "srv");
    expect(mcpAllowed(context([names("plugin:p:db")]), name, definition)).toBe(false);
    expect(mcpAllowed(context([names("db")]), name, definition)).toBe(false);
    expect(mcpAllowed(context([{ allowedMcpServers: [{ serverCommand: ["npx", "srv"] }] }]), name, definition)).toBe(true);
    expect(mcpAllowed(context([{}], names("plugin:p:db")), name, definition)).toBe(false);
    expect(mcpAllowed(context([{}]), name, definition)).toBe(true);
    expect(mcpAllowed(context([{ deniedMcpServers: [{ serverName: "plugin:p:db" }] }]), name, definition)).toBe(false);
    expect([mcpAllowed(context([names("my.server", "claude.ai Slack")]), "my.server", definition), mcpAllowed(context([names("my.server", "claude.ai Slack")]), "claude.ai Slack", null), mcpAllowed(context([names("my-server_2")]), "my-server_2", definition)]).toEqual([false, false, true]);
  });

  it("도구가 잇지 않는 정의를 가른다. 주소가 빈 원격 서버, 방식 없이 주소만 적은 서버, 앱 안에서만 등록하는 서버다(공식 문서 mcp, 짝 17차)", () => {
    const connects = [{ command: "npx" }, { type: "stdio", command: "npx", url: "" }, { command: "npx", url: "" }, { type: "http", url: "https://a.example/mcp" }, { type: "sse", url: "${MCP_URL}" }, { type: "ws", url: "wss://a.example" }, { type: "streamable-http", url: "https://a.example" }, { type: "http", url: " " }, {}, null];
    expect(connects.filter((definition) => !mcpConnects(definition))).toEqual([]);
    const skipped = [{ type: "http", url: "" }, { type: "sse", url: "" }, { url: "" }, { type: "http", command: "npx", url: "" }, { url: "https://a.example/mcp" }, { type: "sdk", name: "x" }];
    expect(skipped.filter(mcpConnects)).toEqual([]);
  });
});
