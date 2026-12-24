// 셋팅 스캐너를 임시 홈 폴더로 처음부터 끝까지 시험한다. 설정 층 합치기, 스킬·플러그인·MCP 서버의 켜짐, 훅의 겉모양, 프로젝트와 파일의 읽기 상태, 문제와 그 주인, 그리고 값과 글이 결과에 남지 않는지(설계 10, 11.3, 19.1, 21.1)
import { mkdir, readFile, realpath, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizePath } from "../../src/adapters/claude/locate.ts";
import { hookFingerprint } from "../../src/adapters/common/hook-fingerprint.ts";
import { isOnIn } from "../../src/core/projects.ts";
import { scanClaudeSetup, type ScanInput } from "../../src/scan/claude.ts";
import * as fsModule from "../../src/scan/fs.ts";
import { installKeysOf, mcpInstallKey, skillInstallKey } from "../../src/scan/identity.ts";
import type { InstructionSet } from "../../src/scan/instructions.ts";
import type { ClaudeSetupFacts } from "../../src/scan/types.ts";
import { EVERYWHERE, hookOwner, onlyAt } from "../helpers/facts.ts";
import { linkDir, makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

let root: string;
let input: ScanInput;
const SALT = "5a".repeat(32);
const skill = (name: string, extra = ""): string => `---\nname: ${name}\ndescription: 시험용 스킬\n${extra}---\n\n본문 글은 남지 않는다.\n`;
const json = (value: unknown): string => JSON.stringify(value, null, 2);

beforeEach(async () => {
  root = await makeTemp();
  const home = join(root, "home");
  const claude = join(home, ".claude");
  const proj = join(root, "work", "proj");
  input = {
    env: {},
    homedir: home,
    tmpdir: join(root, "os-tmp"),
    platform: process.platform,
    cwds: [join(proj, "sub"), proj, home, join(root, "work", "deleted")],
    claudeAiNames: ["claude.ai Drive", "not-claude-ai"],
    salt: SALT,
    managedDir: join(root, "managed"),
  };
  await put(join(proj, ".git", "HEAD"), "ref: refs/heads/main\n");
  await put(join(proj, "sub", "x.txt"), "x");

  // 전역 지침과 사용자 설정
  await put(join(claude, "CLAUDE.md"), `# 전역 지침\n${"모든 일은 시험을 먼저 돌린 뒤에 끝났다고 말한다. ".repeat(8)}\n${proj} 에서는 따로 정한 규칙을 따른다.\n`);
  await put(join(claude, "rules", "style.md"), "Keep replies short and in Korean every time.\n");
  await put(
    join(claude, "settings.json"),
    json({
      permissions: { defaultMode: "bypassPermissions", deny: ["Bash(rm -rf *)"], allow: [] },
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node C:/secret/guard-secret.mjs" }] }],
        SessionStart: [{ hooks: [{ type: "command", command: `node ${join(claude, "skills", "hooked", "inject.mjs")}` }] }],
      },
      skillOverrides: { "old-skill": "off", "quiet-skill": "user-invocable-only" },
      enabledPlugins: { "pa@m": true, "ghost@m": true, "off@m": false },
      deniedMcpServers: [{ serverName: "blocked" }],
    }),
  );
  // 사용자 스킬
  await put(join(claude, "skills", "active-skill", "SKILL.md"), skill("active-skill"));
  await put(join(claude, "skills", "old-skill", "SKILL.md"), skill("old-skill"));
  await put(join(claude, "skills", "quiet-skill", "SKILL.md"), skill("quiet-skill"));
  await put(join(claude, "skills", "manual", "SKILL.md"), skill("manual", "disable-model-invocation: true\n"));
  await put(join(claude, "skills", "hooked", "SKILL.md"), skill("hooked"));
  await put(join(claude, "skills", "nofront", "SKILL.md"), "# 머리말 없음\n");
  await put(join(root, "store", "gone", "SKILL.md"), skill("gone"));
  await linkDir(join(root, "store", "gone"), join(claude, "skills", "gone"));
  await rm(join(root, "store", "gone"), { recursive: true, force: true });

  // .claude.json. 같은 뿌리를 다르게 적은 열쇠 둘(구분 기호만 다름, 끝에 /. 를 붙임)에 같은 정의를 열쇠 차례만 바꿔 둔다.
  // 하위 폴더의 열쇠는 본 저장소의 뿌리가 아니므로 보지 않는다(설계 10 「프로젝트를 세는 단위와 셋팅을 읽는 곳은 같다」)
  await put(
    join(home, ".claude.json"),
    json({
      oauthAccount: { emailAddress: "someone@example.com" },
      mcpServers: {
        ctx: { type: "stdio", command: "npx", args: ["ctx"], env: { API_TOKEN: "TOKEN-VALUE-123" } },
        blocked: { type: "http", url: "https://blocked.example/mcp?key=QUERY-SECRET" },
      },
      projects: {
        [proj.replace(/\\/g, "/")]: { mcpServers: { loc: { command: "loc-server" }, twin: { command: "x", args: ["a"] } }, enabledMcpjsonServers: ["pj"], disabledMcpjsonServers: [], disabledMcpServers: ["ctx"] },
        [`${proj}/.`]: { mcpServers: { twin: { args: ["a"], command: "x" } } },
        [join(proj, "sub")]: { mcpServers: { "sub-only": { command: "s" } }, disabledMcpjsonServers: ["pj"] },
      },
      skillUsage: { "active-skill": { usageCount: 2, lastUsedAt: 1_760_000_000_000 }, "pa:s1": { usageCount: 1, lastUsedAt: 1_760_000_500_000 } },
      pluginUsage: { "pa@m": { usageCount: 1, lastUsedAt: 1_760_000_600_000 } },
      claudeAiMcpEverConnected: ["claude.ai Gmail"],
    }),
  );

  // 플러그인 둘(사용자가 켠 것, 관리 정책이 강제로 켠 것)과 그 마켓
  const pa = join(claude, "plugins", "cache", "m", "pa", "1.0.0");
  await put(join(pa, ".claude-plugin", "plugin.json"), json({ name: "pa", dependencies: ["helper"] }));
  await put(join(pa, "skills", "s1", "SKILL.md"), skill("s1"));
  await put(join(pa, "hooks", "hooks.json"), json({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }));
  await put(join(pa, ".mcp.json"), json({ mcpServers: { db: { command: "${CLAUDE_PLUGIN_ROOT}/db" } } }));
  const forced = join(claude, "plugins", "cache", "m", "forced", "2.0.0");
  await put(join(forced, "hooks", "hooks.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash|PowerShell", hooks: [{ type: "command", command: "check.sh" }] }] } }));
  await put(
    join(claude, "plugins", "installed_plugins.json"),
    json({ version: 2, plugins: { "pa@m": [{ scope: "user", installPath: pa, version: "1.0.0" }], "forced@m": [{ scope: "user", installPath: forced, version: "2.0.0" }] } }),
  );
  const market = join(root, "market-m");
  await put(join(market, ".claude-plugin", "marketplace.json"), json({ name: "m", plugins: [{ name: "pa", source: "./pa" }, { name: "forced", source: "./forced" }] }));
  await put(join(claude, "plugins", "known_marketplaces.json"), json({ m: { source: { source: "github" }, installLocation: market } }));
  await put(join(root, "managed", "managed-settings.json"), json({ enabledPlugins: { "forced@m": true } }));

  // 프로젝트
  await put(join(proj, "CLAUDE.md"), "프로젝트 지침입니다. 이 저장소에서는 계획 문서를 먼저 읽는다.\n");
  await put(join(proj, ".claude", "settings.json"), json({ permissions: { allow: ["Bash(rm -rf *)"] } }));
  await put(join(proj, ".claude", "settings.local.json"), json({ permissions: { defaultMode: "bypassPermissions" } }));
  await put(join(proj, ".mcp.json"), json({ mcpServers: { pj: { command: "pj" }, unapproved: { command: "u" } } }));
  await put(join(proj, ".claude", "skills", "ps", "SKILL.md"), skill("ps"));
});
afterEach(async () => removeTemp(root));

const find = <T extends { name: string }>(list: T[], name: string, scope?: string): T => {
  const hit = list.find((x) => x.name === name && (scope === undefined || (x as unknown as { scope: string }).scope === scope));
  if (hit === undefined) throw new Error(`없음: ${name}`);
  return hit;
};

describe("scanClaudeSetup", () => {
  let facts: ClaudeSetupFacts;
  beforeEach(async () => {
    facts = await scanClaudeSetup(input);
  });

  it("비밀값: 사용자·로컬·프로젝트 범위 서버와 사용자 설정의 env에 그대로 적힌 값의 자리만 내고, 플러그인 서버는 빼며, 값은 내지 않는다(0.2.0)", async () => {
    // 기본 준비물에는 ctx의 env.API_TOKEN과 blocked 주소의 ?key=가 있다
    expect(facts.secrets).toEqual([
      { scope: "user", server: "blocked", projectRoot: null, field: "url", key: "key" },
      { scope: "user", server: "ctx", projectRoot: null, field: "env", key: "API_TOKEN" },
    ]);
    const home = input.homedir;
    const proj = join(root, "work", "proj");
    const ant = `sk-ant-${"q".repeat(8)}${"Z9".repeat(12)}`;
    const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8"));
    await put(join(home, ".claude", "settings.json"), json({ ...settings, env: { ANTHROPIC_API_KEY: ant, EDITOR: "vim" } }));
    const claudeJson = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    claudeJson.projects[proj.replace(/\\/g, "/")].mcpServers.loc.env = { LOC_SECRET: "loc-secret-value-1" };
    await put(join(home, ".claude.json"), json(claudeJson));
    await put(join(proj, ".mcp.json"), json({ mcpServers: { pj: { type: "http", url: "https://pj.example/mcp", headers: { Authorization: "Bearer pj-bearer-value-123456" } }, unapproved: { command: "u" } } }));
    await put(join(home, ".claude", "plugins", "cache", "m", "pa", "1.0.0", ".mcp.json"), json({ mcpServers: { db: { command: "db", env: { DB_TOKEN: "plugin-token-value-1" } } } }));
    const again = await scanClaudeSetup(input);
    expect(again.secrets).toEqual([
      { scope: "settings", server: null, projectRoot: null, field: "env", key: "ANTHROPIC_API_KEY" },
      { scope: "user", server: "blocked", projectRoot: null, field: "url", key: "key" },
      { scope: "user", server: "ctx", projectRoot: null, field: "env", key: "API_TOKEN" },
      { scope: "local", server: "loc", projectRoot: normalizePath(proj), field: "env", key: "LOC_SECRET" },
      { scope: "project", server: "pj", projectRoot: normalizePath(proj), field: "headers", key: "Authorization" },
    ]);
    const text = JSON.stringify(again);
    for (const value of [ant, "loc-secret-value-1", "pj-bearer-value-123456", "plugin-token-value-1", "TOKEN-VALUE-123", "QUERY-SECRET"]) expect(text).not.toContain(value);
  });

  it("전역 지침은 CLAUDE.md와 규칙 파일이고 프로젝트가 나온 횟수를 센다", () => {
    expect(facts.globalInstructions.files.map((f) => f.path)).toEqual([join(input.homedir, ".claude", "CLAUDE.md"), join(input.homedir, ".claude", "rules", "style.md")]);
    expect(facts.globalInstructions.bytes).toBeGreaterThan(200);
    expect(facts.globalInstructions.unreadableDirs).toEqual([]);
    const proj = normalizePath(join(root, "work", "proj"));
    expect(facts.globalMentions[proj]).toBeGreaterThanOrEqual(1);
  });

  it("프로젝트: 깃 뿌리로 묶고, 홈은 프로젝트로 보지 않고, 없어진 폴더는 없다고 적고 읽지 않는다", () => {
    const byRoot = Object.fromEntries(facts.projects.map((p) => [p.root, p]));
    const proj = byRoot[join(root, "work", "proj")]!;
    expect(proj).toMatchObject({ kind: "git", exists: true, excluded: false, settingsStatus: "ok", localSettingsStatus: "ok", mcpJsonStatus: "ok", hasSettings: true, hasLocalSettings: true, bypassInProject: false, bypassInLocal: true, permissionConflicts: 1 });
    expect(proj.cwds).toHaveLength(2);
    expect(proj.instructions.files.map((f) => f.path)).toEqual([join(root, "work", "proj", "CLAUDE.md")]);
    expect(byRoot[input.homedir]).toMatchObject({ excluded: true, settingsStatus: null });
    expect(byRoot[join(root, "work", "deleted")]).toMatchObject({ exists: false, kind: "folder", settingsStatus: null, localSettingsStatus: null, mcpJsonStatus: null });
  });

  it("프로젝트 폴더 이름은 정규화하기 전 뿌리 경로의 마지막 이름이다. 하위 폴더에서 연 세션도 깃 뿌리의 이름이고 대소문자가 그대로다", async () => {
    expect(facts.projects.find((p) => p.root === join(root, "work", "proj"))!.name).toBe("proj");
    const mixed = join(root, "work", "MyApp");
    await put(join(mixed, ".git", "HEAD"), "ref: refs/heads/main\n");
    await put(join(mixed, "src", "x.txt"), "x");
    const scanned = await scanClaudeSetup({ ...input, cwds: [join(mixed, "src")] });
    expect(scanned.projects.map((p) => p.name)).toEqual(["MyApp"]);
  });

  it("읽는 프로젝트 가운데 폴더 이름이 같은 것(대소문자를 가리지 않는다)은 정규화한 뿌리 차례로 둘째부터 차례 번호를 붙인다. 읽지 않는 폴더는 세지 않는다", async () => {
    const first = join(root, "a", "app");
    const second = join(root, "b", "App");
    const third = join(root, "c", "app");
    for (const dir of [first, second, third]) await put(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    const gone = join(root, "0", "app");
    const scanned = await scanClaudeSetup({ ...input, cwds: [third, gone, first, second] });
    const nameOf = (dir: string) => scanned.projects.find((p) => p.root === dir)!.name;
    expect([nameOf(first), nameOf(second), nameOf(third)]).toEqual(["app", "App (2)", "app (3)"]);
    expect(nameOf(gone)).toBe("app");
  });

  it("붙인 번호는 다른 읽는 프로젝트의 원래 이름과도 겹치지 않는다. 원래 이름을 먼저 잡아 두고 비어 있는 가장 작은 번호를 고른다", async () => {
    const first = join(root, "a", "app");
    const second = join(root, "b", "app");
    const numbered = join(root, "c", "app (2)");
    const twice = join(root, "d", "App (2)");
    for (const dir of [first, second, numbered, twice]) await put(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    const scanned = await scanClaudeSetup({ ...input, cwds: [twice, numbered, second, first] });
    const names = [first, second, numbered, twice].map((dir) => scanned.projects.find((p) => p.root === dir)!.name);
    expect(names).toEqual(["app", "app (3)", "app (2)", "App (2) (2)"]);
    expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(names.length);
  });

  it("사용자 범위 위치의 앞머리(~, $CLAUDE_CONFIG_DIR)와 같은 이름의 프로젝트에도 번호를 붙인다. S3 위치가 사용자 설정과 같은 글이 되지 않게 한다", async () => {
    const tilde = join(root, "x", "~");
    const config = join(root, "y", "$claude_config_dir");
    for (const dir of [tilde, config]) await put(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    const scanned = await scanClaudeSetup({ ...input, cwds: [tilde, config] });
    expect([tilde, config].map((dir) => scanned.projects.find((p) => p.root === dir)!.name)).toEqual(["~ (2)", "$claude_config_dir (2)"]);
  });

  it("있지만 프로젝트로 보지 않는 폴더(홈)는 이름을 받지 않아, 같은 이름의 읽는 프로젝트가 번호 없이 이름을 받는다. 입력 차례와 상관없다", async () => {
    const namesake = join(root, "x", "home");
    await put(join(namesake, ".git", "HEAD"), "ref: refs/heads/main\n");
    for (const cwds of [[input.homedir, namesake], [namesake, input.homedir]]) {
      const scanned = await scanClaudeSetup({ ...input, cwds });
      expect(scanned.projects.find((p) => p.root === input.homedir)).toMatchObject({ excluded: true, name: "home" });
      expect(scanned.projects.find((p) => p.root === namesake)).toMatchObject({ excluded: false, name: "home" });
    }
  });

  it("스킬: skillOverrides의 off는 꺼짐, user-invocable-only와 disable-model-invocation은 켜져 있지만 목록에 실리지 않는다", () => {
    expect(find(facts.skills, "active-skill")).toMatchObject({ scope: "user", enabled: true, listed: true, hookProvided: false, nameUnreadable: false, usageLastUsedMs: 1_760_000_000_000 });
    expect(find(facts.skills, "old-skill")).toMatchObject({ enabled: false, listed: false });
    expect(find(facts.skills, "quiet-skill")).toMatchObject({ enabled: true, listed: false });
    expect(find(facts.skills, "manual")).toMatchObject({ enabled: true, listed: false });
    expect(find(facts.skills, "ps")).toMatchObject({ scope: "project", projectRoot: normalizePath(join(root, "work", "proj")), enabled: true });
  });

  it("켜져 있어도 사용자 설정에 끄는 값을 적어서는 꺼지는 곳이 없는 스킬과 플러그인을 모은다. 프로젝트 밖에서는 이미 꺼져 있거나, 다른 이름으로 켜 둔 스킬이다", async () => {
    const proj = join(root, "work", "proj");
    const own = join(input.homedir, ".claude", "skills");
    const see = async (user: object, project: object) => {
      await put(join(input.homedir, ".claude", "settings.json"), json(user));
      await put(join(proj, ".claude", "settings.json"), json(project));
      return scanClaudeSetup(input);
    };
    // 플러그인: 기본값, 사용자 설정의 값, 프로젝트 설정의 값, 켜져 있는가, 꺼도 꺼지는 곳이 없는가
    const plugins: [boolean, boolean | null, boolean | null, boolean, boolean][] = [
      [true, null, null, true, false],
      [true, null, true, true, false],
      [true, false, null, false, false],
      [true, false, true, true, true],
      [false, null, null, false, false],
      [false, null, true, true, true],
      [false, false, true, true, true],
      [false, true, null, true, false],
      [false, true, true, true, false],
      [false, true, false, true, false],
    ];
    const layer = (value: boolean | null) => (value === null ? {} : { enabledPlugins: { "tool@skills-dir": value } });
    for (const [byDefault, user, project, enabled, elsewhere] of plugins) {
      await put(join(own, "tool", ".claude-plugin", "plugin.json"), json({ name: "tool", defaultEnabled: byDefault }));
      const scanned = await see(layer(user), layer(project));
      expect([find(scanned.plugins, "tool").enabled, scanned.onElsewhere.plugins], JSON.stringify([byDefault, user, project])).toEqual([enabled, elsewhere ? ["tool@skills-dir"] : []]);
    }
    // 스킬: 머리말의 이름, 사용자 설정, 프로젝트 설정. 같은 층에서는 글자 차례로 뒤인 이름의 값이 이긴다
    const skills: [string, object, object, boolean, boolean][] = [
      ["mid", {}, {}, true, false],
      ["mid", {}, { mid: "on" }, true, false],
      ["mid", { mid: "off" }, {}, false, false],
      ["mid", { mid: "off" }, { mid: "on" }, true, true],
      ["zzz", { zzz: "off" }, { mid: "on" }, true, true],
      ["zzz", { zzz: "on" }, {}, true, true],
      ["zzz", { zzz: "name-only" }, {}, true, true],
      ["zzz", { mid: "on" }, {}, true, false],
      ["aaa", { aaa: "on" }, {}, true, false],
    ];
    for (const [declared, user, project, enabled, elsewhere] of skills) {
      await put(join(own, "mid", "SKILL.md"), skill(declared));
      const scanned = await see({ skillOverrides: user }, { skillOverrides: project });
      expect([find(scanned.skills, "mid").enabled, scanned.onElsewhere.skills], JSON.stringify([declared, user, project])).toEqual([enabled, elsewhere ? ["mid"] : []]);
    }
    // 프로젝트에 든 것은 사용자 설정으로 끄는 것이 아니라 넣지 않는다
    await put(join(proj, ".claude", "skills", "mine", ".claude-plugin", "plugin.json"), json({ name: "mine", defaultEnabled: false }));
    const scanned = await see({ skillOverrides: { ps: "off" } }, { skillOverrides: { ps: "on" }, enabledPlugins: { "mine@skills-dir": true } });
    expect([find(scanned.skills, "ps").enabled, find(scanned.plugins, "mine").enabled, scanned.onElsewhere]).toEqual([true, true, { skills: [], plugins: [] }]);
  });

  it("스킬: 훅 명령에 경로가 나오는 스킬과 훅을 가진 플러그인의 스킬은 훅이 내용을 넣어 주는 스킬이다", () => {
    expect(find(facts.skills, "hooked").hookProvided).toBe(true);
    expect(find(facts.skills, "pa:s1")).toMatchObject({ scope: "plugin", pluginId: "pa@m", enabled: true, hookProvided: true, recordNames: ["pa:s1"], usageLastUsedMs: 1_760_000_500_000 });
  });

  it("문제: 머리말이 없는 스킬과 가리키는 곳이 없는 링크를 주인과 실제 경로와 함께 낸다", async () => {
    const nofront = join(input.homedir, ".claude", "skills", "nofront");
    expect(facts.problems).toEqual([
      { kind: "danglingLink", owner: "user", path: join(input.homedir, ".claude", "skills", "gone"), realPath: null, place: "~/.claude/skills/gone" },
      { kind: "noFrontmatter", owner: "user", path: nofront, realPath: normalizePath(await realpath(nofront)), place: "~/.claude/skills/nofront" },
    ]);
  });

  it("사용자의 문제에는 결과 화면에 보일 위치를 붙인다. 프로젝트의 것은 프로젝트 폴더 이름부터, 사용자 범위의 것은 설정 폴더부터이고 그 밖의 주인은 위치가 없다", async () => {
    const proj = join(root, "work", "proj");
    await put(join(proj, ".claude", "settings.json"), "{ 깨짐");
    await put(join(proj, ".claude", "settings.local.json"), "{ 깨짐");
    await put(join(proj, ".mcp.json"), "{ 깨짐");
    await put(join(proj, ".claude", "skills", "bare", "SKILL.md"), "# 머리말 없음\n");
    await put(join(root, "managed", "managed-settings.json"), "{ 깨짐");
    const scanned = await scanClaudeSetup(input);
    const places = scanned.problems.map((p) => [p.owner, p.place]);
    expect(places).toEqual(expect.arrayContaining([
      ["user", "proj/.claude/settings.json"],
      ["user", "proj/.claude/settings.local.json"],
      ["user", "proj/.mcp.json"],
      ["user", "proj/.claude/skills/bare"],
      ["user", "~/.claude/skills/nofront"],
      ["managed", null],
    ]));
    // 위치에는 사용자 이름이 든 홈 경로나 프로젝트의 위 폴더가 없다
    for (const problem of scanned.problems) if (problem.place !== null) expect(problem.place).not.toContain(root.replace(/\\/g, "/"));
  });

  it("설정 폴더를 CLAUDE_CONFIG_DIR로 옮겼으면 사용자 범위의 위치를 그 이름부터 적는다. 이름이 같은 프로젝트는 차례 번호가 붙은 이름부터 적는다", async () => {
    const config = join(root, "elsewhere", "claude-config");
    await put(join(config, "settings.json"), "{ 깨짐");
    const first = join(root, "a", "app");
    const second = join(root, "b", "app");
    for (const dir of [first, second]) {
      await put(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
      await put(join(dir, ".mcp.json"), "{ 깨짐");
    }
    const scanned = await scanClaudeSetup({ ...input, env: { CLAUDE_CONFIG_DIR: config }, cwds: [first, second] });
    expect(scanned.problems.filter((p) => p.owner === "user").map((p) => p.place).sort()).toEqual(["$CLAUDE_CONFIG_DIR/settings.json", "app (2)/.mcp.json", "app/.mcp.json"]);
  });

  it("설정 폴더를 옮겨 쓰면 기본 위치(~/.claude.json, ~/.claude/settings.json)의 사본도 비밀값만 보고 사본이라고 적는다. 옮기지 않았으면 두 번 세지 않는다(0.3.0, 다른 PC 피드백 3번)", async () => {
    const config = join(root, "profiles", "p1", "home");
    await put(join(config, ".claude.json"), json({ mcpServers: { moved: { command: "m", env: { MOVED_TOKEN: "moved-token-value-1" } } } }));
    const settings = JSON.parse(await readFile(join(input.homedir, ".claude", "settings.json"), "utf8"));
    await put(join(input.homedir, ".claude", "settings.json"), json({ ...settings, env: { GITHUB_TOKEN: `ghp_${"a1B2".repeat(9)}` } }));
    const moved = await scanClaudeSetup({ ...input, env: { CLAUDE_CONFIG_DIR: config } });
    expect(moved.secrets).toEqual([
      { scope: "user", server: "moved", projectRoot: null, field: "env", key: "MOVED_TOKEN" },
      { scope: "settings", server: null, projectRoot: null, field: "env", key: "GITHUB_TOKEN", copy: "default" },
      { scope: "user", server: "blocked", projectRoot: null, field: "url", key: "key", copy: "default" },
      { scope: "user", server: "ctx", projectRoot: null, field: "env", key: "API_TOKEN", copy: "default" },
    ]);
    expect(JSON.stringify(moved)).not.toContain("moved-token-value-1");
    // 옮기지 않았으면 기본 위치가 지금 쓰는 곳이라 사본으로 따로 세지 않는다
    const here = await scanClaudeSetup(input);
    expect(here.secrets.filter((secret) => "copy" in secret)).toEqual([]);
  });

  it("설정 폴더를 옮기고 그곳의 CLAUDE.md가 홈의 지침을 가져오는 한 줄뿐이어도 가져온 지침까지 전역 지침으로 센다(0.3.0, 다른 PC 피드백 1번)", async () => {
    const config = join(root, "profiles", "p1", "home");
    await put(join(config, "CLAUDE.md"), "@~/.claude/CLAUDE.md\n");
    await put(join(input.homedir, ".claude", "CLAUDE.md"), `${"Keep the tests green before you say the work is done.\n".repeat(5)}@~/.agents/common.md\n`);
    await put(join(input.homedir, ".agents", "common.md"), "Shared working rules for every project.\n");
    const scanned = await scanClaudeSetup({ ...input, env: { CLAUDE_CONFIG_DIR: config } });
    expect(scanned.globalInstructions.files.map((f) => f.path)).toEqual([join(config, "CLAUDE.md"), join(input.homedir, ".claude", "CLAUDE.md"), join(input.homedir, ".agents", "common.md")]);
    expect(scanned.globalInstructions.bytes).toBeGreaterThanOrEqual(200);
  });

  it("이름이 ~인 프로젝트의 설정 문제는 사용자 설정의 문제와 다른 위치로 적는다", async () => {
    await put(join(input.homedir, ".claude", "settings.json"), "{ 깨짐");
    const tilde = join(root, "x", "~");
    await put(join(tilde, ".git", "HEAD"), "ref: refs/heads/main\n");
    await put(join(tilde, ".claude", "settings.json"), "{ 깨짐");
    const scanned = await scanClaudeSetup({ ...input, cwds: [tilde] });
    const places = scanned.problems.filter((p) => p.owner === "user" && p.kind === "unparsable").map((p) => p.place).sort();
    expect(places).toEqual(["~ (2)/.claude/settings.json", "~/.claude/settings.json"]);
  });

  it("같은 원본을 두 곳에서 링크로 걸었으면 문제의 경로는 둘이고 실제 경로는 하나다(S3은 한 번만 센다). 위치는 링크를 푼 실제 경로가 아니라 링크가 놓인 경로로 만든다", async () => {
    const store = join(root, "store", "bare");
    await put(join(store, "SKILL.md"), "# 머리말 없음\n");
    await linkDir(store, join(input.homedir, ".claude", "skills", "bare"));
    await linkDir(store, join(root, "work", "proj", ".claude", "skills", "bare"));
    const bare = (await scanClaudeSetup(input)).problems.filter((p) => p.kind === "noFrontmatter" && p.path.endsWith("bare"));
    expect(bare).toHaveLength(2);
    expect([...new Set(bare.map((p) => p.realPath))]).toEqual([normalizePath(await realpath(store))]);
    // 원본은 설정 폴더와 프로젝트 밖(store)에 있다. 위치에 원본 쪽 폴더 이름이 나오면 안 된다
    expect(bare.map((p) => p.place).sort()).toEqual(["proj/.claude/skills/bare", "~/.claude/skills/bare"]);
  });

  it("MCP 서버: 막은 것, 승인하지 않은 .mcp.json 서버는 꺼져 있고, claude.ai 서버는 정의가 없다", () => {
    expect(find(facts.mcpServers, "ctx")).toMatchObject({ scope: "user", enabled: true, recordNames: ["ctx"] });
    expect(find(facts.mcpServers, "blocked")).toMatchObject({ enabled: false });
    expect(find(facts.mcpServers, "loc")).toMatchObject({ scope: "local", enabled: true });
    expect(find(facts.mcpServers, "pj")).toMatchObject({ scope: "project", enabled: true });
    expect(find(facts.mcpServers, "unapproved")).toMatchObject({ scope: "project", enabled: false });
    expect(find(facts.mcpServers, "db")).toMatchObject({ scope: "plugin", pluginId: "pa@m", enabled: true, recordNames: ["plugin:pa:db", "plugin_pa_db"] });
    expect(find(facts.mcpServers, "claude.ai Gmail")).toMatchObject({ scope: "claude-ai", definitionHash: null, enabled: true });
    expect(find(facts.mcpServers, "claude.ai Drive").scope).toBe("claude-ai");
    expect(facts.mcpServers.some((s) => s.name === "not-claude-ai")).toBe(false);
    expect(find(facts.mcpServers, "ctx").definitionHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("플러그인 서버는 막는 목록의 등록 이름으로만 막히고, 사용자 설정의 허용 목록은 일반 서버와 플러그인 서버에 듣는다(「6단계 1부 계획 전 결정」 2번)", async () => {
    const userSettings = join(input.homedir, ".claude", "settings.json");
    const managedSettings = join(root, "managed", "managed-settings.json");
    const userBase = JSON.parse(await readFile(userSettings, "utf8")) as Record<string, unknown>;
    const managedBase = JSON.parse(await readFile(managedSettings, "utf8")) as Record<string, unknown>;
    const scanWith = async (user: Record<string, unknown>, managed: Record<string, unknown> = {}) => {
      await put(userSettings, json({ ...userBase, ...user }));
      await put(managedSettings, json({ ...managedBase, ...managed }));
      return (await scanClaudeSetup(input)).mcpServers;
    };
    // 막는 목록. 플러그인 안의 서버 이름과 도구 이름 꼴로는 막히지 않고 등록 이름으로 막힌다
    for (const name of ["db", "plugin_pa_db"]) expect(find(await scanWith({ deniedMcpServers: [{ serverName: name }] }), "db").enabled).toBe(true);
    expect(find(await scanWith({ deniedMcpServers: [{ serverName: "plugin:pa:db" }] }), "db").enabled).toBe(false);
    // 관리 정책의 막는 목록도 같다. 등록 이름일 때만 관리 정책이 정한 것이다
    expect(find(await scanWith({}, { deniedMcpServers: [{ serverName: "db" }] }), "db")).toMatchObject({ enabled: true, managedFixed: false });
    expect(find(await scanWith({}, { deniedMcpServers: [{ serverName: "plugin:pa:db" }] }), "db")).toMatchObject({ enabled: false, managedFixed: true });
    // 사용자 설정의 허용 목록. 든 서버만 켜지고, 플러그인 서버는 이름 항목으로 허용되지 않는다
    const allowCtx = await scanWith({ allowedMcpServers: [{ serverName: "ctx" }] });
    expect(["ctx", "loc", "db"].map((name) => find(allowCtx, name).enabled)).toEqual([true, false, false]);
    for (const name of ["db", "plugin:pa:db"]) expect(find(await scanWith({ allowedMcpServers: [{ serverName: name }] }), "db").enabled).toBe(false);
  });

  it("같은 뿌리를 다르게 적은 열쇠 둘에 정의가 같은 로컬 서버는 열쇠의 차례와 상관없이 하나다", () => {
    expect(facts.mcpServers.filter((s) => s.name === "twin")).toHaveLength(1);
  });

  it("~/.claude.json의 프로젝트 값은 본 저장소 뿌리의 열쇠로만 찾는다. 하위 폴더나 워크트리의 열쇠는 보지 않는다", () => {
    expect(facts.mcpServers.some((s) => s.name === "sub-only")).toBe(false);
    // 하위 폴더 열쇠의 거절 표시도 듣지 않는다
    expect(find(facts.mcpServers, "pj").enabled).toBe(true);
  });

  it("SKILL.md를 읽지 못한 스킬은 머리말이 없는 문제로 세지 않고, 읽지 못했다는 것을 위치의 사실로 낸다", async () => {
    // SKILL.md가 폴더라 글로 읽지 못한다
    await mkdir(join(input.homedir, ".claude", "skills", "unreadable-skill", "SKILL.md"), { recursive: true });
    await mkdir(join(input.homedir, ".claude", "plugins", "cache", "m", "pa", "1.0.0", "skills", "s-bad", "SKILL.md"), { recursive: true });
    const scanned = await scanClaudeSetup(input);
    expect(find(scanned.skills, "unreadable-skill")).toMatchObject({ scope: "user", readable: false });
    expect(find(scanned.skills, "pa:s-bad")).toMatchObject({ scope: "plugin", readable: false });
    expect(find(scanned.skills, "active-skill").readable).toBe(true);
    expect(scanned.problems.some((p) => p.path.endsWith("unreadable-skill") || p.path.endsWith("s-bad"))).toBe(false);
  });

  it("스킬과 MCP 서버의 사실에 설치의 정체 열쇠가 실려 있다. 모으면 installKeysOf와 같고 정의가 없는 서버는 null이다(설계 11.3 「설치의 정체」)", () => {
    expect(facts.skills.every((s) => s.installKey === skillInstallKey(s))).toBe(true);
    expect(facts.mcpServers.every((s) => s.installKey === mcpInstallKey(s))).toBe(true);
    expect(find(facts.mcpServers, "claude.ai Gmail").installKey).toBeNull();
    expect(find(facts.mcpServers, "ctx").installKey).toContain(find(facts.mcpServers, "ctx").definitionHash);
    const keys = [...facts.skills.map((s) => s.installKey), ...facts.mcpServers.flatMap((s) => (s.installKey === null ? [] : [s.installKey]))];
    expect([...new Set(keys)].sort()).toEqual(installKeysOf(facts));
  });

  it("켜져 있는데 설치 기록이 없는 플러그인은 따로 적는다(꺼 둔 것은 넣지 않는다)", () => {
    expect(facts.pluginsWithoutInstall).toEqual(["ghost@m"]);
  });

  it("사용자 범위 서버를 한 프로젝트에서만 껐으면 사용자 범위에서는 켜져 있다", () => {
    expect(find(facts.mcpServers, "ctx").enabled).toBe(true);
  });

  it("서버와 스킬마다 켜진 곳을 낸다. 프로젝트 밖에서 켜져 있는지와, 그와 다른 프로젝트다(짝 12차)", async () => {
    const [proj, other] = [join(root, "work", "proj"), join(root, "work", "other")];
    const here = normalizePath(proj);
    await put(join(other, ".git", "HEAD"), "ref: refs/heads/main\n");
    const scan = async (user: object, project: object) => {
      await put(join(input.homedir, ".claude", "settings.json"), json(user));
      await put(join(proj, ".claude", "settings.json"), json(project));
      const scanned = await scanClaudeSetup({ ...input, cwds: [proj, other] });
      return Object.fromEntries([...scanned.mcpServers, ...scanned.skills].map((fact) => [fact.name, fact.enabledPlaces]));
    };
    const [everywhere, nowhere, onlyHere, butHere] = [{ outside: true, except: [] }, { outside: false, except: [] }, { outside: false, except: [here] }, { outside: true, except: [here] }];
    // ctx는 .claude.json이 그 프로젝트에서만 껐다
    expect(await scan({ enabledPlugins: { "pa@m": true }, skillOverrides: { "old-skill": "off" } }, {})).toMatchObject({
      ctx: butHere,
      blocked: everywhere,
      loc: onlyHere,
      pj: onlyHere,
      unapproved: nowhere,
      db: everywhere,
      "claude.ai Gmail": everywhere,
      "active-skill": everywhere,
      "old-skill": nowhere,
      ps: onlyHere,
      "pa:s1": everywhere,
    });
    // 프로젝트 설정이 플러그인과 스킬과 서버를 끄거나 켠다
    const off = { enabledPlugins: { "pa@m": false }, skillOverrides: { "active-skill": "off", "old-skill": "on", ps: "off" }, deniedMcpServers: [{ serverName: "blocked" }] };
    expect(await scan({ enabledPlugins: { "pa@m": true }, skillOverrides: { "old-skill": "off" } }, off)).toMatchObject({ blocked: butHere, db: butHere, "pa:s1": butHere, "active-skill": butHere, "old-skill": onlyHere, ps: nowhere });
    expect(await scan({ enabledPlugins: { "pa@m": false } }, { enabledPlugins: { "pa@m": true } })).toMatchObject({ db: onlyHere, "pa:s1": onlyHere });
    // 플러그인은 켜 두고 그 서버만 막은 프로젝트
    expect(await scan({ enabledPlugins: { "pa@m": true } }, { deniedMcpServers: [{ serverName: "plugin:pa:db" }] })).toMatchObject({ db: butHere, "pa:s1": everywhere });
    // 권한 규칙이 도구를 모두 막은 곳은 그 서버를 쓸 수 있는 곳이 아니다. 도구 하나만 막은 곳은 그대로다
    const plugins = { enabledPlugins: { "pa@m": true } };
    const denying = (...deny: string[]) => ({ ...plugins, permissions: { deny } });
    expect(await scan(denying("mcp__blocked", "mcp__plugin_pa_db__*", "mcp__pj__read", "mcp__claude_ai_Gmail"), {})).toMatchObject({ blocked: nowhere, db: nowhere, ctx: butHere, loc: onlyHere, pj: onlyHere, "claude.ai Gmail": nowhere, "pa:s1": everywhere });
    expect(await scan(plugins, denying("mcp__blocked", "mcp__plugin_pa_db", "mcp__loc"))).toMatchObject({ blocked: butHere, db: butHere, loc: nowhere, pj: onlyHere });
    expect(await scan(denying("mcp__*"), {})).toMatchObject({ ctx: nowhere, blocked: nowhere, loc: nowhere, pj: nowhere, db: nowhere, "active-skill": everywhere });
  });

  it("권한 규칙은 도구만 막고 연결은 그대로라, 도구가 모두 막힌 서버도 켜진 서버다(E6·S5·정비가 본다)", async () => {
    const enabled = async (user: object) => {
      await put(join(input.homedir, ".claude", "settings.json"), json({ enabledPlugins: { "pa@m": true }, ...user }));
      return Object.fromEntries((await scanClaudeSetup(input)).mcpServers.map((server) => [server.name, server.enabled]));
    };
    const open = await enabled({});
    expect(open).toMatchObject({ ctx: true, blocked: true, loc: true, pj: true, unapproved: false, db: true, "claude.ai Gmail": true });
    expect(await enabled({ permissions: { deny: ["mcp__*"] } })).toEqual(open);
    expect(await enabled({ deniedMcpServers: ["ctx", "blocked", "loc", "pj", "plugin:pa:db", "claude.ai Gmail"].map((serverName) => ({ serverName })) })).toMatchObject({ ctx: false, blocked: false, loc: false, pj: false, db: false, "claude.ai Gmail": false });
  });

  it("권한 규칙이 도구를 막아 쓸 수 있는 곳과 연결하는 곳이 다른 서버만 연결하는 곳을 따로 적는다(S5가 본다, 짝 17차)", async () => {
    const here = normalizePath(join(root, "work", "proj"));
    const connects = async (user: object, project: object) => {
      await put(join(input.homedir, ".claude", "settings.json"), json({ enabledPlugins: { "pa@m": true }, ...user }));
      await put(join(root, "work", "proj", ".claude", "settings.json"), json(project));
      return Object.fromEntries((await scanClaudeSetup(input)).mcpServers.flatMap(({ name, connectPlaces }) => (connectPlaces === undefined ? [] : [[name, connectPlaces]])));
    };
    const deny = (...rules: string[]) => ({ permissions: { deny: rules } });
    expect(await connects({}, {})).toEqual({});
    // blocked는 관리 정책이 막아 연결도 하지 않는다. ctx는 .claude.json이 이 프로젝트에서만 껐다
    expect(await connects({ ...deny("mcp__ctx", "mcp__loc", "mcp__pj__read"), deniedMcpServers: [{ serverName: "blocked" }] }, {})).toEqual({ ctx: { outside: true, except: [here] }, loc: onlyAt(here) });
    expect(await connects({}, deny("mcp__plugin_pa_db", "mcp__claude_ai_Gmail"))).toEqual({ db: EVERYWHERE, "claude.ai Gmail": EVERYWHERE });
  });

  it("claude.ai 연결도 /mcp에서 한 프로젝트만 끌 수 있고, disableClaudeAiConnectors가 참인 층이 하나라도 있으면 거기서는 모두 꺼진다(짝 17차)", async () => {
    const proj = join(root, "work", "proj");
    const gmail = async (settings: { user?: object; project?: object; managed?: object }, projectEntry: object = {}) => {
      await put(join(input.homedir, ".claude", "settings.json"), json(settings.user ?? {}));
      await put(join(proj, ".claude", "settings.json"), json(settings.project ?? {}));
      await put(join(root, "managed", "managed-settings.json"), json(settings.managed ?? {}));
      await put(join(input.homedir, ".claude.json"), json({ claudeAiMcpEverConnected: ["claude.ai Gmail"], projects: { [proj.replace(/\\/g, "/")]: projectEntry } }));
      const { enabled, enabledPlaces, managedFixed } = find((await scanClaudeSetup(input)).mcpServers, "claude.ai Gmail");
      return { enabled, enabledPlaces, managedFixed };
    };
    const off = { disableClaudeAiConnectors: true };
    const butHere = { outside: true, except: [normalizePath(proj)] };
    const nowhere = { outside: false, except: [] };
    expect(await gmail({})).toEqual({ enabled: true, enabledPlaces: EVERYWHERE, managedFixed: false });
    expect(await gmail({}, { disabledMcpServers: ["claude.ai Gmail"] })).toEqual({ enabled: true, enabledPlaces: butHere, managedFixed: false });
    expect(await gmail({ project: off })).toEqual({ enabled: true, enabledPlaces: butHere, managedFixed: false });
    // 뒤 층의 거짓이 앞 층의 참을 되돌리지 못한다
    expect(await gmail({ user: off, project: { disableClaudeAiConnectors: false } })).toEqual({ enabled: false, enabledPlaces: nowhere, managedFixed: false });
    expect(await gmail({ managed: off })).toEqual({ enabled: false, enabledPlaces: nowhere, managedFixed: true });
  });

  describe("설정이 서버를 가리키는 법(짝 17차)", () => {
    const [everywhere, nowhere] = [{ outside: true, except: [] }, { outside: false, except: [] }];
    /** 사용자 범위의 서버를 servers로 바꾸고 설정을 둔 뒤 훑어, 서버마다 켜짐과 쓸 수 있는 곳을 낸다 */
    const scanWith = async (settings: { user?: object; project?: object; managed?: object }, servers: Record<string, object> = {}, projectEntry: object = {}) => {
      const [home, proj] = [input.homedir, join(root, "work", "proj")];
      await put(join(home, ".claude", "settings.json"), json({ enabledPlugins: { "pa@m": true, "guide@m": true }, ...settings.user }));
      await put(join(proj, ".claude", "settings.json"), json(settings.project ?? {}));
      await put(join(root, "managed", "managed-settings.json"), json(settings.managed ?? {}));
      await put(join(home, ".claude.json"), json({ mcpServers: servers, projects: { [proj.replace(/\\/g, "/")]: { mcpServers: { loc: { command: "loc" } }, enabledMcpjsonServers: ["pj"], ...projectEntry } } }));
      const scanned = await scanClaudeSetup(input);
      return Object.fromEntries(scanned.mcpServers.map(({ name, enabled, enabledPlaces, recordNames, managedFixed }) => [name, { enabled, enabledPlaces, recordNames, managedFixed }]));
    };
    const named = (...names: string[]) => names.map((serverName) => ({ serverName }));

    it("막는 목록과 프로젝트에서 끈 목록은 붙인 이름 그대로만 듣는다. 도구 이름에 적히는 꼴은 호출 기록을 찾는 데만 쓴다", async () => {
      const servers = { "my.server": { command: "a" }, docs_: { command: "b" } };
      const on = { enabled: true, enabledPlaces: everywhere };
      const open = await scanWith({ user: { deniedMcpServers: named("my_server", "docs") } }, servers, { disabledMcpServers: ["my_server", "docs"] });
      expect(open).toMatchObject({ "my.server": { ...on, recordNames: ["my.server", "my_server"] }, docs_: { ...on, recordNames: ["docs", "docs_"] } });
      const off = { enabled: false, enabledPlaces: nowhere };
      expect(await scanWith({ user: { deniedMcpServers: named("my.server", "docs_") } }, servers)).toMatchObject({ "my.server": off, docs_: off });
      expect(await scanWith({ managed: { deniedMcpServers: named("my_server") } }, servers)).toMatchObject({ "my.server": { ...on, managedFixed: false } });
      expect(await scanWith({}, servers, { disabledMcpServers: ["my.server"] })).toMatchObject({ "my.server": { enabled: true, enabledPlaces: { outside: true, except: [normalizePath(join(root, "work", "proj"))] } }, docs_: on });
    });

    it("마켓 항목의 이름과 매니페스트의 이름이 다른 플러그인의 서버는 매니페스트의 이름으로만 막힌다. 지난 기록은 두 이름으로 찾는다", async () => {
      const claude = join(input.homedir, ".claude");
      const guide = join(claude, "plugins", "cache", "m", "guide", "1.0.0");
      await put(join(guide, ".claude-plugin", "plugin.json"), json({ name: "actual" }));
      await put(join(guide, ".mcp.json"), json({ mcpServers: { docs: { command: "docs" } } }));
      await put(join(claude, "plugins", "installed_plugins.json"), json({ version: 2, plugins: { "guide@m": [{ scope: "user", installPath: guide, version: "1.0.0" }] } }));
      await put(join(root, "market-m", ".claude-plugin", "marketplace.json"), json({ name: "m", plugins: [{ name: "guide", source: "./guide" }] }));
      const docs = async (user: object) => (await scanWith({ user })).docs!;
      const on = { enabled: true, enabledPlaces: everywhere, recordNames: ["plugin:actual:docs", "plugin:guide:docs", "plugin_actual_docs", "plugin_guide_docs"] };
      expect(await docs({})).toMatchObject(on);
      for (const deny of ["mcp__plugin_guide_docs__*", "mcp__plugin_guide_docs"]) expect(await docs({ permissions: { deny: [deny] } })).toMatchObject(on);
      expect(await docs({ deniedMcpServers: named("plugin:guide:docs") })).toMatchObject(on);
      for (const deny of ["mcp__plugin_actual_docs__*", "mcp__plugin_actual_docs"]) expect(await docs({ permissions: { deny: [deny] } })).toMatchObject({ enabled: true, enabledPlaces: nowhere });
      expect(await docs({ deniedMcpServers: named("plugin:actual:docs") })).toMatchObject({ enabled: false, enabledPlaces: nowhere });
    });

    it("허용 목록은 층마다의 항목을 합쳐 듣고, 관리 정책이 자기 것만 쓰게 하면 그것만 듣는다", async () => {
      const servers = { docs: { command: "docs" }, api: { type: "http", url: "https://api.example.com/mcp" } };
      const enabled = async (settings: Parameters<typeof scanWith>[0]) => Object.entries(await scanWith(settings, servers)).filter(([, server]) => server.enabled).map(([name]) => name).sort();
      expect(await enabled({ user: { allowedMcpServers: named("docs") }, project: { allowedMcpServers: named("loc") } })).toEqual(["docs", "loc"]);
      expect(await enabled({ user: { allowedMcpServers: named("docs") }, managed: { allowedMcpServers: named("api") } })).toEqual(["api", "docs"]);
      expect(await enabled({ user: { allowedMcpServers: named("docs") }, managed: { allowedMcpServers: named("api"), allowManagedMcpServersOnly: true } })).toEqual(["api"]);
      // 그 종류의 항목이 있으면 이름만으로는 허용되지 않는다
      expect(await enabled({ user: { allowedMcpServers: [...named("docs", "api"), { serverCommand: ["other"] }] } })).toEqual(["api"]);
      expect(await enabled({ user: { allowedMcpServers: [...named("docs", "api"), { serverUrl: "https://other.example.com/*" }] } })).toEqual(["docs"]);
    });

    it("막는 주소는 호스트의 대소문자와 기본 포트와 생략한 경로를 도구처럼 견준다", async () => {
      const servers = { api: { type: "http", url: "https://docs.example.com/mcp" } };
      const enabled = async (serverUrl: string) => (await scanWith({ user: { deniedMcpServers: [{ serverUrl }] } }, servers)).api!.enabled;
      for (const url of ["https://docs.example.com", "https://docs.example.com:443/*", "https://DOCS.example.com/*", "https://docs.example.com/*"]) expect([url, await enabled(url)]).toEqual([url, false]);
      for (const url of ["https://docs.example.com/MCP", "https://docs.example.com:8443/*"]) expect([url, await enabled(url)]).toEqual([url, true]);
    });

    it("주소가 빈 원격 서버는 도구가 잇지 않아 어디서도 켜져 있지 않다. 플러그인이 자리만 둔 서버도 같다", async () => {
      await put(join(input.homedir, ".claude", "plugins", "cache", "m", "pa", "1.0.0", ".mcp.json"), json({ mcpServers: { db: { type: "http", url: "" }, live: { type: "http", url: "https://live.example/mcp" } } }));
      const scanned = await scanWith({}, { soon: { type: "http", url: "" }, untyped: { url: "https://a.example/mcp" }, api: { type: "sse", url: "https://a.example/sse" } });
      const off = { enabled: false, enabledPlaces: nowhere };
      expect(scanned).toMatchObject({ soon: off, untyped: off, db: off, live: { enabled: true, enabledPlaces: everywhere }, api: { enabled: true, enabledPlaces: everywhere } });
    });
  });

  it("플러그인: 켜짐, 관리 정책이 강제로 켬, 구성 요소, 사용 집계", () => {
    expect(find(facts.plugins, "pa")).toMatchObject({ id: "pa@m", entryName: "pa", scopes: ["user"], marketplaceEntry: "ok", enabled: true, compositionKnown: true, managedForced: false, hasHooks: true, components: ["hooks", "mcpServers", "skills"], dependencies: ["helper"], skills: ["pa:s1"], usageLastUsedMs: 1_760_000_600_000 });
    expect(find(facts.plugins, "forced")).toMatchObject({ enabled: true, managedForced: true, managedFixed: true });
  });

  it("훅의 겉모양: 관리 정책이 강제로 켠 플러그인과 사용자 설정의 셸 훅을 출처와 함께 낸다", () => {
    expect(facts.hooks.guards).toEqual([
      { source: "managed-plugin", pluginId: "forced@m", coversShell: true, canBlock: true },
      { source: "user", pluginId: null, coversShell: true, canBlock: true },
    ]);
    expect(facts.settings).toMatchObject({ user: "ok", defaultMode: { user: "bypass", managed: null } });
    expect(facts.settings.managedParts).toEqual([{ path: join(root, "managed", "managed-settings.json"), status: "ok" }]);
    expect(facts.hooks.unreadableSettings).toEqual([]);
  });

  it("설정 파일의 훅은 파일마다 본다. 뼈대나 처리기 검사에 걸린 파일의 확인 훅은 세지 않고 훅을 읽지 못한 설정 파일로 낸다(관리 정책은 그 출처의 hooks를 통째로 버리기도 한다)", async () => {
    const guard = { matcher: "Bash", hooks: [{ type: "command", command: "g" }] };
    const managedFile = join(root, "managed", "managed-settings.json");
    const userFile = join(input.homedir, ".claude", "settings.json");
    // 관리 정책 파일에는 맞는 확인 훅과 type이 없는 처리기가 함께 있고, 드롭인 파일에는 맞는 확인 훅만 있다
    await put(managedFile, json({ enabledPlugins: { "forced@m": true }, hooks: { PreToolUse: [guard, { matcher: "Bash", hooks: [{ command: "x" }] }] } }));
    await put(join(root, "managed", "managed-settings.d", "20-guard.json"), json({ hooks: { PreToolUse: [guard] } }));
    // 사용자 설정에는 맞는 확인 훅과, 다른 사건의 command가 없는 처리기가 함께 있다
    await put(userFile, json({ permissions: { defaultMode: "bypassPermissions" }, enabledPlugins: { "pa@m": true }, hooks: { PreToolUse: [guard], SessionStart: [{ hooks: [{ type: "command" }] }] } }));
    const scanned = await scanClaudeSetup(input);
    expect(scanned.hooks.guards).toEqual([
      { source: "managed", pluginId: null, coversShell: true, canBlock: true },
      { source: "managed-plugin", pluginId: "forced@m", coversShell: true, canBlock: true },
    ]);
    expect(scanned.hooks.unreadableSettings).toEqual([managedFile, userFile]);
    // 사용자 설정의 hooks가 묶음이 아니어도 그 파일의 훅을 읽지 못한 것이다
    await put(userFile, json({ hooks: "x" }));
    expect((await scanClaudeSetup(input)).hooks.unreadableSettings).toEqual([managedFile, userFile]);
  });

  it("훅 명령이 스킬 경로를 가리키는지는 관리 정책 파일마다 본다. 뒤 드롭인의 틀린 hooks가 앞 파일의 명령을 지우지 않는다(설계 11.3 E5 ⑤)", async () => {
    const skillDir = join(input.homedir, ".claude", "skills", "managed-hooked");
    await put(join(skillDir, "SKILL.md"), skill("managed-hooked"));
    await put(join(root, "managed", "managed-settings.json"), json({ enabledPlugins: { "forced@m": true }, hooks: { SessionStart: [{ hooks: [{ type: "command", command: `node ${join(skillDir, "inject.mjs")}` }] }] } }));
    for (const bad of ["x", [], { SessionStart: false }]) {
      await put(join(root, "managed", "managed-settings.d", "20-bad.json"), json({ hooks: bad }));
      expect(find((await scanClaudeSetup(input)).skills, "managed-hooked")).toMatchObject({ hookProvided: true });
    }
  });

  it("훅 명령의 지문과 그 명령을 둔 곳(설정, 관리 정책, 플러그인)을 모은다. 명령의 글은 싣지 않는다(규칙 2.0.0)", () => {
    const claude = join(input.homedir, ".claude");
    const expected = [
      hookOwner("node C:/secret/guard-secret.mjs", { settings: EVERYWHERE }),
      hookOwner(`node ${join(claude, "skills", "hooked", "inject.mjs")}`, { settings: EVERYWHERE }),
      hookOwner("echo hi", { plugins: [{ id: "pa@m", places: EVERYWHERE }] }),
      // 관리 정책이 강제로 켠 플러그인의 명령은 관리 쪽이다(짝 4차)
      hookOwner("check.sh", { inManaged: true }),
    ].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1));
    expect(facts.hooks.commandOwners).toEqual(expected);
  });
  it("프로젝트·로컬 설정의 훅 명령은 그 프로젝트에서만 도는 것으로 적는다. 사용자 설정에도 있으면 어디서나 도는 것이다(짝 5차)", async () => {
    const proj = join(root, "work", "proj");
    await put(join(proj, ".claude", "settings.json"), json({ hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "lint-here" }] }] } }));
    await put(join(proj, ".claude", "settings.local.json"), json({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node C:/secret/guard-secret.mjs" }] }] } }));
    const scanned = await scanClaudeSetup(input);
    const root0 = scanned.projects.find((project) => project.root === proj)!.normRoot;
    const owner = (command: string) => scanned.hooks.commandOwners.find((item) => item.fingerprint === hookFingerprint(command));
    expect(owner("lint-here")).toEqual(hookOwner("lint-here", { settings: onlyAt(root0) }));
    expect(owner("node C:/secret/guard-secret.mjs")).toEqual(hookOwner("node C:/secret/guard-secret.mjs", { settings: EVERYWHERE }));
  });
  it("훅을 한꺼번에 끈 곳은 훅이 도는 곳이 아니다. 뒤 층의 거짓이 앞 층의 참을 덮고, 관리 정책의 훅은 관리 정책만 끈다(짝 13차)", async () => {
    const proj = join(root, "work", "proj");
    const here = normalizePath(proj);
    const user = JSON.parse(await readFile(join(input.homedir, ".claude", "settings.json"), "utf8")) as object;
    const owners = async (off: { user?: unknown; project?: unknown; local?: unknown }, managed: object = {}) => {
      const layer = (value: unknown): object => (value === undefined ? {} : { disableAllHooks: value });
      await put(join(input.homedir, ".claude", "settings.json"), json({ ...user, ...layer(off.user) }));
      await put(join(proj, ".claude", "settings.json"), json({ hooks: { Stop: [{ hooks: [{ type: "command", command: "lint-here" }] }] }, ...layer(off.project) }));
      await put(join(proj, ".claude", "settings.local.json"), json(layer(off.local)));
      await put(join(root, "managed", "managed-settings.json"), json({ enabledPlugins: { "forced@m": true }, ...managed }));
      const { commandOwners, userDisableAll } = (await scanClaudeSetup(input)).hooks;
      const places = (command: string) => { const owner = commandOwners.find((item) => item.fingerprint === hookFingerprint(command)); return owner === undefined ? null : (owner.plugins[0]?.places ?? owner.settings); };
      expect(commandOwners.find((item) => item.fingerprint === hookFingerprint("check.sh"))).toEqual(hookOwner("check.sh", { inManaged: true }));
      return [places("node C:/secret/guard-secret.mjs"), places("echo hi"), places("lint-here"), userDisableAll];
    };
    const [here1, butHere] = [onlyAt(here), { outside: true, except: [here] }];
    expect(await owners({})).toEqual([EVERYWHERE, EVERYWHERE, here1, false]);
    expect(await owners({ user: true })).toEqual([null, null, null, true]);
    expect(await owners({ user: true, project: false })).toEqual([here1, here1, here1, true]);
    expect(await owners({ user: true, project: false, local: true })).toEqual([null, null, null, true]);
    expect(await owners({ project: true })).toEqual([butHere, butHere, null, false]);
    expect(await owners({ project: true, local: false })).toEqual([EVERYWHERE, EVERYWHERE, here1, false]);
    // 참거짓이 아닌 값은 정하지 않은 것이다
    expect(await owners({ user: true, project: "false" })).toEqual([null, null, null, true]);
    // 관리 정책의 값이 가장 앞선다. 거짓으로 정하면 사용자 설정의 참은 듣지 않는다(S2도 같다)
    expect(await owners({ project: false }, { disableAllHooks: true })).toEqual([null, null, null, false]);
    expect(await owners({ user: true }, { disableAllHooks: false })).toEqual([EVERYWHERE, EVERYWHERE, here1, false]);
    expect(await owners({}, { allowManagedHooksOnly: true })).toEqual([null, null, null, false]);
  });
  it("프로젝트·로컬 설정의 훅 뼈대가 맞지 않으면 훅을 읽지 못한 설정 파일로 낸다(13차)", async () => {
    const [file, local] = ["settings.json", "settings.local.json"].map((name) => join(root, "work", "proj", ".claude", name)) as [string, string];
    const good = { hooks: { Stop: [{ hooks: [{ type: "command", command: "lint-here" }] }] } };
    const unread = async (project: object, mine: object) => {
      await put(file, json(project));
      await put(local, json(mine));
      return (await scanClaudeSetup(input)).hooks.unreadableSettings;
    };
    expect(await unread(good, {})).toEqual([]);
    expect(await unread({ hooks: { Stop: [{ hooks: [{ type: "command" }] }] } }, good)).toEqual([file]);
    expect(await unread(good, { hooks: "x" })).toEqual([local]);
    expect(await unread({ hooks: [] }, { hooks: { Stop: {} } })).toEqual([file, local]);
  });
  it("결과에는 설정의 값, 훅 명령, 권한 규칙, 지침과 스킬의 글, 메일이 남지 않는다", () => {
    const text = JSON.stringify(facts);
    for (const secret of ["TOKEN-VALUE-123", "QUERY-SECRET", "guard-secret", "check.sh", "Bash(rm -rf *)", "시험을 먼저 돌린", "본문 글은", "someone@example.com", "echo hi"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("같은 입력이면 같은 사실이다", async () => {
    const again = await scanClaudeSetup({ ...input, cwds: [...input.cwds].reverse() });
    expect(JSON.stringify(again)).toBe(JSON.stringify(facts));
  });

  it(".claude.json이 풀리지 않으면 주인을 도구(tool)로 적고, 사용자 셋팅의 문제로 적지 않는다", async () => {
    await put(join(input.homedir, ".claude.json"), "{\"mcpServers\": {");
    const broken = await scanClaudeSetup(input);
    expect(broken.claudeJson).toBe("unparsable");
    expect(broken.problems.filter((p) => p.kind === "unparsable")).toEqual([
      { kind: "unparsable", owner: "tool", path: join(input.homedir, ".claude.json"), realPath: normalizePath(await realpath(join(input.homedir, ".claude.json"))), place: null },
    ]);
    expect(broken.mcpServers.some((s) => s.scope === "user")).toBe(false);
  });

  it("관리 정책이 기본 모드를 정하지 않은 것과 다른 모드로 정한 것을 가른다(설계 11.3 S2 ㉡)", async () => {
    await put(join(root, "managed", "managed-settings.json"), json({ enabledPlugins: { "forced@m": true }, permissions: { defaultMode: "default" } }));
    const overridden = await scanClaudeSetup(input);
    expect(facts.settings.defaultMode).toEqual({ user: "bypass", managed: null });
    expect(overridden.settings.defaultMode).toEqual({ user: "bypass", managed: "other" });
  });

  it("권한 우회를 못 쓰게 막은 것은 사용자 설정과 관리 정책의 것을 낸다. 프로젝트의 설정은 거기서만 막는다(짝 18차)", async () => {
    const files = { user: join(input.homedir, ".claude", "settings.json"), managed: join(root, "managed", "managed-settings.json"), project: join(root, "work", "proj", ".claude", "settings.json") };
    const off = json({ permissions: { disableBypassPermissionsMode: "disable" } });
    const seen: Record<string, boolean> = {};
    for (const [layer, path] of [["none", null], ...Object.entries(files)] as const) {
      for (const file of Object.values(files)) await put(file, file === path ? off : "{}");
      seen[layer] = (await scanClaudeSetup(input)).settings.bypassDisabled;
    }
    expect(seen).toEqual({ none: false, user: true, managed: true, project: false });
  });

  it("글이 없는 설정 파일과 .mcp.json은 도구처럼 빈 설정으로 읽어 고칠 문제로 세지 않는다. 깨진 파일은 그대로 문제다", async () => {
    const proj = join(root, "work", "proj");
    const files = [join(proj, ".claude", "settings.json"), join(proj, ".claude", "settings.local.json"), join(proj, ".mcp.json"), join(input.homedir, ".claude", "settings.json")];
    const seen = async (text: string) => {
      for (const file of files) await put(file, text);
      const scanned = await scanClaudeSetup(input);
      const { settingsStatus, localSettingsStatus, mcpJsonStatus } = scanned.projects.find((item) => item.root === proj)!;
      const broken = scanned.problems.filter((problem) => problem.kind === "unparsable" && files.includes(problem.path)).length;
      return [settingsStatus, localSettingsStatus, mcpJsonStatus, scanned.settings.user, broken];
    };
    expect(await seen("")).toEqual(["ok", "ok", "ok", "ok", 0]);
    expect(await seen(" \n")).toEqual(["ok", "ok", "ok", "ok", 0]);
    expect(await seen("{")).toEqual(["unparsable", "unparsable", "unparsable", "unparsable", 4]);
  });
  describe("설정이 뺀 지침(claudeMdExcludes, 짝 17차)", () => {
    const layers = () => {
      const proj = join(root, "work", "proj");
      return { user: join(input.homedir, ".claude", "settings.json"), project: join(proj, ".claude", "settings.json"), local: join(proj, ".claude", "settings.local.json"), managed: join(root, "managed", "managed-settings.json") };
    };
    type Layer = keyof ReturnType<typeof layers>;
    const BROKEN = Symbol("풀리지 않는 설정");
    /** 층마다 무늬를 두고(locked인 층은 열지 못하게 하고) 훑어, 프로젝트 밖과 proj에서 실리는 전역 지침, proj의 지침을 낸다 */
    const scanWith = async (excludes: Partial<Record<Layer, unknown>>, locked: Layer[] = []) => {
      for (const [layer, path] of Object.entries(layers()) as [Layer, string][]) {
        await rm(path, { recursive: true, force: true });
        await (locked.includes(layer) ? mkdir(path, { recursive: true }) : put(path, excludes[layer] === BROKEN ? "{" : json({ claudeMdExcludes: excludes[layer] ?? [] })));
      }
      const scanned = await scanClaudeSetup(input);
      const project = scanned.projects.find((item) => item.root === join(root, "work", "proj"))!;
      const shown = (set: InstructionSet | null) => (set === null ? null : [set.loading, ...set.files.map((file) => relative(root, file.path).replace(/\\/g, "/"))]);
      return [scanned.globalInstructions, project.globalInstructions, project.instructions].map(shown);
    };
    const [main, rule, own, agents] = ["home/.claude/CLAUDE.md", "home/.claude/rules/style.md", "work/proj/CLAUDE.md", "work/proj/AGENTS.md"];
    beforeEach(async () => put(join(root, "work", "proj", "AGENTS.md"), "어느 도구나 읽는 이 저장소의 규칙이다.\n"));

    it("네 층의 무늬를 합쳐 지침을 뺀다. 프로젝트의 설정이 전역 지침까지 빼면 그 프로젝트에서만 실리지 않는다", async () => {
      expect(await scanWith({})).toEqual([["known", main, rule], null, ["known", own]]);
      expect(await scanWith({ user: ["**/proj/CLAUDE.md"] })).toEqual([["known", main, rule], null, ["known", agents]]);
      expect(await scanWith({ managed: ["**/proj/*.md"] })).toEqual([["known", main, rule], null, ["known"]]);
      expect(await scanWith({ user: ["**/rules/**"], local: ["**/.claude/CLAUDE.md"] })).toEqual([["known", main], ["known"], ["known", own]]);
      expect(await scanWith({ project: ["**/CLAUDE.md"], local: ["**/none.md"] })).toEqual([["known", main, rule], ["known", rule], ["known", agents]]);
      expect(await scanWith({ local: ["**/proj/CLAUDE.md"] })).toEqual([["known", main, rule], null, ["known", agents]]);
      // 틀린 값이 든 설정은 도구도 듣지 않는다
      expect(await scanWith({ user: "**/CLAUDE.md", local: ["**/CLAUDE.md", 1] })).toEqual([["known", main, rule], null, ["known", own]]);
      expect(await scanWith({ user: BROKEN, project: BROKEN, local: BROKEN })).toEqual([["known", main, rule], null, ["known", own]]);
    });

    it("설정을 열지 못하면 무엇을 뺐는지 몰라, 내용이 있는 지침이 실리는지 모른다. 없는 지침은 없는 것이 확실하다", async () => {
      expect(await scanWith({}, ["user"])).toEqual([["unknown", main, rule], null, ["unknown", own]]);
      for (const locked of ["project", "local"] as const) expect(await scanWith({}, [locked])).toEqual([["known", main, rule], ["some"], ["unknown", own]]);
      // 열어 본 층이 이미 다 뺐으면 확실하다
      expect(await scanWith({ project: ["**/*.md"] }, ["local"])).toEqual([["known", main, rule], ["known"], ["known"]]);
      expect(await scanWith({ local: ["**/CLAUDE.md"] }, ["user"])).toEqual([["unknown", main, rule], ["unknown", rule], ["unknown", agents]]);
      // 관리 정책을 열지 못하거나 풀지 못하면 도구가 시작하지 않는다. 지난 기록은 그것이 온전할 때의 것이라 무엇을 뺐는지 모른다. 권한이 없을 때만 도구가 그것 없이 돈다(공식 문서 managed-settings)
      expect(await scanWith({}, ["managed"])).toEqual([["unknown", main, rule], null, ["unknown", own]]);
      expect(await scanWith({ managed: BROKEN })).toEqual([["unknown", main, rule], null, ["unknown", own]]);
      const dropIn = join(root, "managed", "managed-settings.d", "10-guide.json");
      await put(dropIn, "{");
      expect(await scanWith({})).toEqual([["unknown", main, rule], null, ["unknown", own]]);
      await rm(dropIn);
      const original = fsModule.readJson;
      vi.spyOn(fsModule, "readJson").mockImplementation(async (path) => (path === layers().managed ? { status: "unreadable", denied: true } : original(path)));
      expect(await scanWith({ managed: ["**/CLAUDE.md"] })).toEqual([["known", main, rule], null, ["known", own]]);
      vi.restoreAllMocks();
      for (const path of [main, rule, own, agents]) await rm(join(root, path!));
      expect(await scanWith({}, ["user", "local"])).toEqual([["known"], null, ["known"]]);
    });
  });

  it("프로젝트 밖을 가리키는 가져오기는 그 프로젝트에서 승인했을 때만 싣는다. 승인을 적는 파일(.claude.json)을 읽지 못하면 더 실렸는지 모른다(짝 18차)", async () => {
    const [proj, file] = [join(root, "work", "proj"), join(input.homedir, ".claude.json")];
    const key = proj.replace(/\\/g, "/");
    await put(join(root, "shared", "team.md"), "팀이 함께 쓰는 규칙이다.\n");
    await put(join(proj, "CLAUDE.md"), "프로젝트의 규칙이다.\n@../../shared/team.md\n");
    const seen = async () => {
      const set = (await scanClaudeSetup(input)).projects.find((item) => item.root === proj)!.instructions;
      return [set.loading, ...set.files.map((one) => relative(root, one.path).replace(/\\/g, "/"))];
    };
    const [own, shared] = ["work/proj/CLAUDE.md", "shared/team.md"];
    const approve = (...values: unknown[]) => put(file, json({ projects: Object.fromEntries(values.map((value, index) => [`${key}${"/.".repeat(index)}`, { hasClaudeMdExternalIncludesApproved: value }])) }));
    await rm(file);
    expect(await seen()).toEqual(["known", own]);
    for (const [values, approved] of [[[], false], [[false], false], [["true"], false], [[true], true], [[false, true], true]] as const) {
      await approve(...values);
      expect([values, await seen()]).toEqual([values, approved ? ["known", own, shared] : ["known", own]]);
    }
    await put(file, "{");
    expect(await seen()).toEqual(["more", own]);
    await rm(file);
    await mkdir(file);
    expect(await seen()).toEqual(["more", own]);
    // 밖을 가리키는 것이 없으면 승인을 몰라도 확실하다
    await put(join(proj, "CLAUDE.md"), "프로젝트의 규칙이다.\n");
    expect(await seen()).toEqual(["known", own]);
  });

  it("프로젝트 설정·로컬 설정·.mcp.json을 읽지 못하면 그 상태를 적는다. 깨진 것으로 세지 않는다", async () => {
    const proj = join(root, "work", "proj");
    for (const file of [join(proj, ".claude", "settings.json"), join(proj, ".claude", "settings.local.json"), join(proj, ".mcp.json")]) {
      await rm(file, { force: true });
      await mkdir(file, { recursive: true });
    }
    const unreadable = await scanClaudeSetup(input);
    expect(unreadable.projects.find((p) => p.root === proj)).toMatchObject({ settingsStatus: "unreadable", localSettingsStatus: "unreadable", mcpJsonStatus: "unreadable", hasSettings: true, permissionConflicts: 0 });
    expect(unreadable.problems.some((p) => p.path.startsWith(proj))).toBe(false);
  });

  it("아주 깊게 중첩된 값이 설정·관리 정책 드롭인·.claude.json·플러그인 정의에 있어도 끝까지 읽고, 그 정의의 지문만 null이다", async () => {
    const deepList = `${"[".repeat(200_000)}${"]".repeat(200_000)}`;
    const deepObject = `${'{"a":'.repeat(200_000)}1${"}".repeat(200_000)}`;
    await put(join(input.homedir, ".claude", "settings.json"), `{"permissions":{"deny":[${deepList}]},"env":${deepObject},"hooks":{"PreToolUse":[${deepList}]}}`);
    await put(join(root, "managed", "managed-settings.d", "10-deep.json"), `{"permissions":{"deny":[${deepList}]},"env":${deepObject}}`);
    await put(join(root, "managed", "managed-settings.d", "20-deep.json"), `{"permissions":{"deny":[${deepList},"x"]},"env":${deepObject}}`);
    await put(join(input.homedir, ".claude.json"), `{"mcpServers":{"deep":{"command":"x","args":${deepList}},"plain":{"command":"y"}}}`);
    await put(join(input.homedir, ".claude", "plugins", "cache", "m", "pa", "1.0.0", ".mcp.json"), `{"mcpServers":{"db":{"command":"z","env":${deepObject}}}}`);
    const deep = await scanClaudeSetup(input);
    expect(deep.settings.user).toBe("ok");
    expect(deep.settings.managedParts.map((p) => p.status)).toEqual(["ok", "ok", "ok"]);
    expect(find(deep.mcpServers, "deep").definitionHash).toBeNull();
    expect(find(deep.mcpServers, "plain").definitionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(find(deep.mcpServers, "db").definitionHash).toBeNull();
  });
});

describe("scanClaudeSetup의 플러그인", () => {
  const readJsonFile = async (path: string): Promise<Record<string, any>> => JSON.parse(await readFile(path, "utf8")) as Record<string, any>;
  /** 설치 기록과 마켓 항목을 더한다. 마켓이 없으면 known_marketplaces.json에도 더한다 */
  const addPlugin = async (id: string, path: string, marketEntry: Record<string, unknown>): Promise<void> => {
    const plugins = join(input.homedir, ".claude", "plugins");
    const installed = await readJsonFile(join(plugins, "installed_plugins.json"));
    installed.plugins[id] = [{ scope: "user", installPath: path }];
    await put(join(plugins, "installed_plugins.json"), json(installed));
    const market = id.slice(id.indexOf("@") + 1);
    const location = join(root, `market-${market}`);
    const marketFile = join(location, ".claude-plugin", "marketplace.json");
    let file: Record<string, any> = { name: market, plugins: [] };
    try {
      file = await readJsonFile(marketFile);
    } catch {
      const known = await readJsonFile(join(plugins, "known_marketplaces.json"));
      known[market] = { source: { source: "github" }, installLocation: location };
      await put(join(plugins, "known_marketplaces.json"), json(known));
    }
    file.plugins.push(marketEntry);
    await put(marketFile, json(file));
  };
  const setEnabled = async (id: string, value: boolean): Promise<void> => {
    const path = join(input.homedir, ".claude", "settings.json");
    const settings = await readJsonFile(path);
    settings.enabledPlugins[id] = value;
    await put(path, json(settings));
  };

  it("두 이름이 다르면 기록의 이름 꼴을 두 이름으로 만들고 집계도 두 이름으로 찾는다. 열쇠는 마켓 항목의 이름이다", async () => {
    const p = join(root, "plugins", "store-alias");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "runtime-name" }));
    await put(join(p, "skills", "one", "SKILL.md"), skill("one"));
    await put(join(p, ".mcp.json"), json({ mcpServers: { db2: { command: "d" } } }));
    await addPlugin("store-alias@demo", p, { name: "store-alias", source: "./store-alias" });
    const claudeJson = await readJsonFile(join(input.homedir, ".claude.json"));
    claudeJson.pluginUsage["runtime-name@demo"] = { usageCount: 1, lastUsedAt: 1_760_000_900_000 };
    claudeJson.skillUsage["store-alias:one"] = { usageCount: 1, lastUsedAt: 1_760_000_800_000 };
    await put(join(input.homedir, ".claude.json"), json(claudeJson));
    const scanned = await scanClaudeSetup(input);
    expect(find(scanned.skills, "runtime-name:one")).toMatchObject({ pluginId: "store-alias@demo", recordNames: ["runtime-name:one", "store-alias:one"], usageLastUsedMs: 1_760_000_800_000 });
    expect(find(scanned.mcpServers, "db2").recordNames).toEqual(["plugin:runtime-name:db2", "plugin:store-alias:db2", "plugin_runtime-name_db2", "plugin_store-alias_db2"]);
    expect(find(scanned.plugins, "runtime-name")).toMatchObject({ id: "store-alias@demo", entryName: "store-alias", usageLastUsedMs: 1_760_000_900_000, usageUndated: false });
  });

  it("사용자 설정에서 끄고 프로젝트 설정에서만 켠 플러그인의 훅 명령은 그 프로젝트의 플러그인으로 적는다(짝 6차)", async () => {
    const p = join(root, "plugins", "lint");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "lint" }));
    await put(join(p, "hooks", "hooks.json"), json({ hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "lint-project-only" }] }] } }));
    await addPlugin("lint@demo", p, { name: "lint", source: "./lint" });
    await setEnabled("lint@demo", false);
    const proj = join(root, "work", "proj");
    await put(join(proj, ".claude", "settings.json"), json({ enabledPlugins: { "lint@demo": true } }));
    const scanned = await scanClaudeSetup(input);
    const projRoot = scanned.projects.find((project) => project.root === proj)!.normRoot;
    expect(scanned.hooks.commandOwners.find((owner) => owner.fingerprint === hookFingerprint("lint-project-only"))).toEqual(hookOwner("lint-project-only", { plugins: [{ id: "lint@demo", places: onlyAt(projRoot) }] }));
    // 사용자 설정에서 켜면 어디서든 그 플러그인의 것이다
    await setEnabled("lint@demo", true);
    const everywhere = await scanClaudeSetup(input);
    expect(everywhere.hooks.commandOwners.find((owner) => owner.fingerprint === hookFingerprint("lint-project-only"))).toEqual(hookOwner("lint-project-only", { plugins: [{ id: "lint@demo", places: EVERYWHERE }] }));
    // 사용자 설정에서 켜고 프로젝트 설정에서 끄면 그 프로젝트는 끈 자리로 적는다(짝 7차)
    await put(join(proj, ".claude", "settings.json"), json({ enabledPlugins: { "lint@demo": false } }));
    const offInProject = await scanClaudeSetup(input);
    expect(offInProject.hooks.commandOwners.find((owner) => owner.fingerprint === hookFingerprint("lint-project-only"))).toEqual(hookOwner("lint-project-only", { plugins: [{ id: "lint@demo", places: { outside: true, except: [projRoot] } }] }));
  });

  it("집계의 항목은 있는데 시각을 읽을 수 없으면 시각 모름으로 낸다. 이름 꼴 하나라도 그러면 그렇다(설계 11.3 「30일의 경계」)", async () => {
    const p = join(root, "plugins", "store-alias");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "runtime-name" }));
    await put(join(p, "skills", "one", "SKILL.md"), skill("one"));
    await addPlugin("store-alias@demo", p, { name: "store-alias", source: "./store-alias" });
    const claudeJson = await readJsonFile(join(input.homedir, ".claude.json"));
    claudeJson.pluginUsage["runtime-name@demo"] = { usageCount: 1, lastUsedAt: 1_760_000_900_000 };
    claudeJson.pluginUsage["store-alias@demo"] = { usageCount: 3 };
    claudeJson.skillUsage["store-alias:one"] = { usageCount: 1, lastUsedAt: 1_760_000_800_000 };
    claudeJson.skillUsage["runtime-name:one"] = { usageCount: 1, lastUsedAt: "yesterday" };
    claudeJson.skillUsage["active-skill"] = { usageCount: 1, lastUsedAt: 9_000_000_000_000_000 };
    await put(join(input.homedir, ".claude.json"), json(claudeJson));
    const scanned = await scanClaudeSetup(input);
    // 읽힌 시각은 그대로 남기고, 시각 모름이 하나라도 있었다는 것을 따로 낸다
    expect(find(scanned.skills, "runtime-name:one")).toMatchObject({ usageLastUsedMs: 1_760_000_800_000, usageUndated: true });
    expect(find(scanned.plugins, "runtime-name")).toMatchObject({ usageLastUsedMs: 1_760_000_900_000, usageUndated: true });
    expect(find(scanned.skills, "active-skill")).toMatchObject({ usageLastUsedMs: null, usageUndated: true });
    // 집계에 항목이 없는 것은 시각 모름이 아니다
    expect(find(scanned.skills, "pa:s1")).toMatchObject({ usageLastUsedMs: 1_760_000_500_000, usageUndated: false });
  });

  it("플러그인의 놓인 곳이 링크이면 실제 경로를 따로 낸다. 그 플러그인의 스킬은 실제 경로가 그 안에 있다(설계 18.1 「읽지 못한 곳」)", async () => {
    const real = join(root, "store", "linked-plugin");
    await put(join(real, ".claude-plugin", "plugin.json"), json({ name: "linked" }));
    await put(join(real, "skills", "one", "SKILL.md"), skill("one"));
    const link = join(root, "plugins", "linked");
    await linkDir(real, link);
    await addPlugin("linked@demo", link, { name: "linked", source: "./linked" });
    const scanned = await scanClaudeSetup(input);
    const plugin = find(scanned.plugins, "linked");
    expect(plugin.installPath).toBe(link);
    expect(plugin.installRealPath).toBe(normalizePath(await realpath(real)));
    expect(find(scanned.skills, "linked:one").realPath!.startsWith(`${plugin.installRealPath}/`)).toBe(true);
    // 놓인 곳이 없으면 실제 경로도 없다
    await addPlugin("gone@demo", join(root, "plugins", "gone"), { name: "gone", source: "./gone" });
    expect(find((await scanClaudeSetup(input)).plugins, "gone")).toMatchObject({ exists: false, installRealPath: null });
  });

  it("로컬 마켓의 플러그인은 켠 곳마다, 기록 없이 받아 둔 플러그인은 사용자가 스스로 켠 곳에서만 실린다. 받아 온 마켓의 것에 기록이 있으면 그 범위다(짝 19차)", async () => {
    const claude = join(input.homedir, ".claude");
    // loose는 깃 저장소가 아닌 폴더다. 거기의 로컬 설정은 함께 쓰는 파일인지 가를 수 없어, 도구는 받아 둔 플러그인을 켜는 데 쓰지 않는다
    const [proj, loose] = [join(root, "work", "proj"), join(root, "work", "loose")];
    await put(join(loose, "x.txt"), "x");
    input.cwds = [proj, loose];
    const market = join(root, "market-own");
    const cached = join(claude, "plugins", "cache", "own", "lint", "1.0.0");
    for (const at of [join(market, "lint"), cached]) {
      await put(join(at, ".claude-plugin", "plugin.json"), json({ name: "lint", version: "1.0.0" }));
      await put(join(at, "skills", "tidy", "SKILL.md"), skill("tidy"));
      await put(join(at, "hooks", "hooks.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "lint-guard" }] }] } }));
    }
    await put(join(market, ".claude-plugin", "marketplace.json"), json({ name: "own", plugins: [{ name: "lint", source: "./lint" }] }));
    const layers = {
      user: join(claude, "settings.json"),
      project: join(proj, ".claude", "settings.json"),
      local: join(proj, ".claude", "settings.local.json"),
      loose: join(loose, ".claude", "settings.local.json"),
      managed: join(root, "managed", "managed-settings.json"),
    };
    const at = [["밖", null], ["proj", normalizePath(proj)], ["loose", normalizePath(loose)]] as const;
    /** 한 층에서만 켰을 때 스킬이 켜진 곳과, 어디서나 도는 훅의 출처 */
    const seen = async (source: string, records: object[], layer: keyof typeof layers): Promise<unknown> => {
      await put(join(claude, "plugins", "known_marketplaces.json"), json({ own: { source: { source }, installLocation: market } }));
      await put(join(claude, "plugins", "installed_plugins.json"), json({ version: 2, plugins: records.length === 0 ? {} : { "lint@own": records } }));
      for (const [name, path] of Object.entries(layers)) await put(path, json(name === layer ? { enabledPlugins: { "lint@own": true } } : {}));
      const scanned = await scanClaudeSetup(input);
      expect([scanned.plugins.map(({ id }) => id), scanned.pluginsWithoutInstall]).toEqual([["lint@own"], []]);
      const { enabledPlaces } = find(scanned.skills, "lint:tidy");
      return [at.filter(([, project]) => isOnIn(enabledPlaces, project)).map(([name]) => name).join(" "), ...scanned.hooks.guards.map((guard) => guard.source)];
    };
    const elsewhere = [{ scope: "project", projectPath: join(root, "work", "other"), installPath: cached }];
    const here = [{ scope: "project", projectPath: proj, installPath: cached }];
    const mine = [{ scope: "user", installPath: cached }];
    const everywhere = "밖 proj loose";
    for (const records of [[], elsewhere, mine]) {
      for (const [layer, want] of [["user", [everywhere, "user-plugin"]], ["project", ["proj"]], ["local", ["proj"]], ["loose", ["loose"]], ["managed", [everywhere, "managed-plugin"]]] as const) {
        expect([records, layer, await seen("directory", records, layer)]).toEqual([records, layer, want]);
      }
    }
    for (const [records, layer, want] of [
      [[], "user", [everywhere, "user-plugin"]],
      [[], "project", [""]],
      [[], "local", ["proj"]],
      [[], "loose", [""]],
      [[], "managed", [everywhere, "managed-plugin"]],
      [elsewhere, "user", [""]],
      [here, "user", ["proj"]],
      [mine, "project", ["proj"]],
    ] as const) {
      expect([records, layer, await seen("github", [...records], layer)]).toEqual([records, layer, want]);
    }
  });

  it("enabledPlugins에 @builtin으로 끝나는 ID가 켜져 있어도 설치 기록이 없는 플러그인으로 세지 않는다", async () => {
    await setEnabled("cc-plugin-agents-md@builtin", true);
    expect((await scanClaudeSetup(input)).pluginsWithoutInstall).toEqual(["ghost@m"]);
  });

  it("마켓 항목의 hooks가 경로로 적힌 플러그인은 훅이 든 플러그인이다. 그 훅은 셸 명령을 덮는 확인 훅이 아니다", async () => {
    const p = join(root, "plugins", "ph");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "ph" }));
    await put(join(p, "skills", "s2", "SKILL.md"), skill("s2"));
    await put(join(p, "h.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "g" }] }] } }));
    await addPlugin("ph@m", p, { name: "ph", source: "./ph", hooks: "./h.json" });
    await setEnabled("ph@m", true);
    const scanned = await scanClaudeSetup(input);
    expect(find(scanned.plugins, "ph")).toMatchObject({ hasHooks: true, hooksUnreadable: false, components: ["hooks", "skills"] });
    expect(find(scanned.skills, "ph:s2").hookProvided).toBe(true);
    expect(scanned.hooks.guards.some((g) => g.pluginId === "ph@m")).toBe(false);
  });

  it("설치 기록은 있는데 어느 설정에도 값이 없는 마켓 플러그인은 꺼져 있다. 그 안의 스킬·서버·훅도 꺼져 있다(짝 18차 뒤)", async () => {
    const p = join(root, "plugins", "dg");
    await put(join(p, "hooks", "hooks.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "g" }] }] } }));
    await put(join(p, "skills", "s", "SKILL.md"), skill("s"));
    await put(join(p, ".mcp.json"), json({ mcpServers: { srv: { command: "x" } } }));
    await addPlugin("dg@m", p, { name: "dg", source: "./dg" });
    const guard = { source: "user-plugin", pluginId: "dg@m", coversShell: true, canBlock: true };
    const owner = hookFingerprint("g");
    const seen = async () => {
      const { plugins, skills, mcpServers, hooks } = await scanClaudeSetup(input);
      return [find(plugins, "dg").enabled, find(skills, "dg:s").enabled, find(mcpServers, "srv").enabled, hooks.guards.some((one) => one.pluginId === "dg@m"), hooks.commandOwners.some((one) => one.fingerprint === owner)];
    };
    expect(await seen()).toEqual([false, false, false, false, false]);
    await setEnabled("dg@m", true);
    expect(await seen()).toEqual([true, true, true, true, true]);
    expect((await scanClaudeSetup(input)).hooks.guards).toContainEqual(guard);
  });

  it("㉠의 플러그인 훅은 사용자 설정에서 켠 플러그인만 본다. 프로젝트의 설정만 켠 플러그인과 값 없이 켜진 스킬 폴더의 플러그인은 넣지 않는다", async () => {
    const hooks = json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "g" }] }] } });
    const p = join(root, "plugins", "dg");
    await put(join(p, "hooks", "hooks.json"), hooks);
    await addPlugin("dg@m", p, { name: "dg", source: "./dg" });
    await put(join(root, "work", "proj", ".claude", "settings.json"), json({ enabledPlugins: { "dg@m": true } }));
    const folder = join(input.homedir, ".claude", "skills", "tool");
    await put(join(folder, ".claude-plugin", "plugin.json"), json({ name: "tool" }));
    await put(join(folder, "hooks", "hooks.json"), hooks);
    const scanned = await scanClaudeSetup(input);
    expect([find(scanned.plugins, "dg").enabled, find(scanned.plugins, "tool").enabled]).toEqual([true, true]);
    expect(scanned.hooks.guards.filter((one) => one.source === "user-plugin" && one.pluginId !== "pa@m")).toEqual([]);
  });

  it("스킬 폴더에 둔 플러그인(@skills-dir)은 스킬로 세지 않고 플러그인으로 낸다. 설치 기록이 없어도 구성을 안다", async () => {
    const userTool = join(input.homedir, ".claude", "skills", "my-tool");
    await put(join(userTool, ".claude-plugin", "plugin.json"), json({ name: "my-tool" }));
    await put(join(userTool, "SKILL.md"), skill("my-tool"));
    await put(join(userTool, "skills", "inner", "SKILL.md"), skill("inner"));
    // 그 플러그인의 훅 명령이 사용자 스킬의 경로를 가리킨다
    await put(join(userTool, "hooks", "hooks.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `node ${join(input.homedir, ".claude", "skills", "active-skill", "x.mjs")}` }] }] } }));
    const projTool = join(root, "work", "proj", ".claude", "skills", "proj-tool");
    await put(join(projTool, ".claude-plugin", "plugin.json"), json({ name: "proj-tool", defaultEnabled: false }));
    await setEnabled("my-tool@skills-dir", false);
    const off = await scanClaudeSetup(input);
    expect(off.skills.some((s) => s.name === "my-tool")).toBe(false);
    expect(find(off.plugins, "my-tool")).toMatchObject({ id: "my-tool@skills-dir", scopes: ["user"], compositionKnown: true, enabled: false, unknownEntries: ["SKILL.md"], skills: ["my-tool:inner"] });
    expect(find(off.skills, "my-tool:inner")).toMatchObject({ scope: "plugin", pluginId: "my-tool@skills-dir", hookProvided: true });
    expect(find(off.skills, "active-skill").hookProvided).toBe(true);
    expect(find(off.plugins, "proj-tool")).toMatchObject({ scopes: ["project"], projectRoots: [normalizePath(join(root, "work", "proj"))], enabled: false });
    expect(off.pluginsWithoutInstall).toEqual(["ghost@m"]);
    // ㉠: 사용자 스킬 폴더의 것이 사용자 설정에 참으로 적혀 있을 때만 넣는다
    expect(off.hooks.guards.some((g) => g.pluginId === "my-tool@skills-dir")).toBe(false);
    await setEnabled("my-tool@skills-dir", true);
    const on = await scanClaudeSetup(input);
    expect(find(on.plugins, "my-tool").enabled).toBe(true);
    expect(on.pluginsWithoutInstall).toEqual(["ghost@m"]);
    expect(on.hooks.guards).toContainEqual({ source: "user-plugin", pluginId: "my-tool@skills-dir", coversShell: true, canBlock: true });
  });

  it("플러그인 스킬은 위치마다 사실을 낸다. 실제 경로가 다르면 이름이 같아도 따로, 같은 원본을 다른 이름의 링크로 찾으면 그 링크도 위치 하나다", async () => {
    const p = join(root, "plugins", "dup");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "dup", skills: ["./extra", "./alias"] }));
    await put(join(p, "skills", "s", "SKILL.md"), skill("s"));
    await put(join(p, "extra", "s", "SKILL.md"), skill("other-s"));
    await put(join(p, "skills", "real", "SKILL.md"), skill("real"));
    await linkDir(join(p, "skills", "real"), join(p, "alias"));
    await addPlugin("dup@m", p, { name: "dup", source: "./dup" });
    // 집계에는 링크의 이름 꼴로만 남았고, 사용자 설정의 훅 명령은 링크 경로만 가리킨다
    const claudeJson = await readJsonFile(join(input.homedir, ".claude.json"));
    claudeJson.skillUsage["dup:alias"] = { usageCount: 1, lastUsedAt: 1_760_000_700_000 };
    await put(join(input.homedir, ".claude.json"), json(claudeJson));
    const settingsPath = join(input.homedir, ".claude", "settings.json");
    const settings = await readJsonFile(settingsPath);
    settings.hooks.SessionStart.push({ hooks: [{ type: "command", command: `node ${join(p, "alias", "SKILL.md")}` }] });
    await put(settingsPath, json(settings));
    const scanned = await scanClaudeSetup(input);
    expect(find(scanned.plugins, "dup").skills).toEqual(["dup:alias", "dup:real", "dup:s", "dup:s"]);
    expect(scanned.skills.filter((s) => s.name === "dup:s").map((s) => s.recordNames)).toContainEqual(["dup:other-s", "dup:s"]);
    const real = find(scanned.skills, "dup:real");
    const alias = find(scanned.skills, "dup:alias");
    // 두 위치의 실제 경로는 같고(2부가 스킬 하나로 묶는다), 링크 위치는 자기 이름 꼴·집계·링크 시각·훅 표시를 따로 갖는다
    expect(alias.realPath).toBe(real.realPath);
    expect(real).toMatchObject({ isLink: false, recordNames: ["dup:real"], usageLastUsedMs: null, hookProvided: false });
    expect(alias).toMatchObject({ isLink: true, recordNames: ["dup:alias", "dup:real"], usageLastUsedMs: 1_760_000_700_000, hookProvided: true });
    expect(alias.targetCreatedMs).not.toBeNull();
  });

  it("관리 정책이 강제로 켰어도 한 프로젝트에서만 도는 플러그인(프로젝트 스킬 폴더에 둔 것)의 훅은 ㉠으로 내지 않는다", async () => {
    const projGuard = join(root, "work", "proj", ".claude", "skills", "proj-guard");
    await put(join(projGuard, ".claude-plugin", "plugin.json"), json({ name: "proj-guard" }));
    await put(join(projGuard, "hooks", "hooks.json"), json({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "g" }] }] } }));
    await put(join(root, "managed", "managed-settings.json"), json({ enabledPlugins: { "forced@m": true, "proj-guard@skills-dir": true } }));
    const scanned = await scanClaudeSetup(input);
    expect(find(scanned.plugins, "proj-guard")).toMatchObject({ enabled: true, managedForced: true, scopes: ["project"] });
    expect(scanned.hooks.guards.some((g) => g.pluginId === "proj-guard@skills-dir")).toBe(false);
    expect(scanned.hooks.guards.some((g) => g.pluginId === "forced@m")).toBe(true);
  });

  it("관리 정책의 skillOverrides가 정하면 다른 층과 상관없이 그 값이다", async () => {
    await put(join(root, "managed", "managed-settings.json"), json({ enabledPlugins: { "forced@m": true }, skillOverrides: { "active-skill": "off", "old-skill": "on" } }));
    const scanned = await scanClaudeSetup(input);
    expect(find(scanned.skills, "active-skill")).toMatchObject({ enabled: false, managedFixed: true });
    expect(find(scanned.skills, "old-skill")).toMatchObject({ enabled: true, managedFixed: true });
  });

  it("플러그인의 skills 경로가 스킬 하나를 바로 가리키면 그것이 위치 하나다. 이미 찾은 위치를 다시 가리키면 한 번만 센다", async () => {
    const p = join(root, "plugins", "sk");
    await put(join(p, ".claude-plugin", "plugin.json"), json({ name: "sk", skills: ["./extra/uno", "./skills/one", "./alias"] }));
    await put(join(p, "skills", "one", "SKILL.md"), skill("one"));
    await put(join(p, "skills", "two", "SKILL.md"), skill("two"));
    await put(join(p, "extra", "uno", "SKILL.md"), skill("uno"));
    await linkDir(join(p, "skills", "one"), join(p, "alias"));
    await addPlugin("sk@m", p, { name: "sk", source: "./sk" });
    expect(find((await scanClaudeSetup(input)).plugins, "sk")).toMatchObject({ skills: ["sk:alias", "sk:one", "sk:two", "sk:uno"], unknownEntries: [] });
  });
});
