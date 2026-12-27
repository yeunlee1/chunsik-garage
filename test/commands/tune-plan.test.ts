// aq tune plan의 실행(입력 모으기, 평가, 계획 항목, 바꿀 파일의 지문, 저장하거나 저장하지 않음, 실행 알림)을 임시 홈 폴더로 시험한다(설계 16.5의 1번, 「6단계 1부 계획 전 결정」 5·6번)
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCheckup, type CheckupOptions } from "../../src/commands/checkup.ts";
import { normalizePath } from "../../src/adapters/claude/locate.ts";
import { gapsOf, hides, runTunePlan, unjudged, type Gap, type TunePlanOptions } from "../../src/commands/tune-plan.ts";
import type { ClaudeSetupFacts } from "../../src/scan/types.ts";
import { resultStamp } from "../../src/state/reports.ts";
import { FOLDERS_FILE } from "../../src/tune/folders.ts";
import type { TunePlan } from "../../src/tune/plan.ts";
import { assistant, user } from "../helpers/claude-lines.ts";
import { codexFacts, facts, plugin, skill } from "../helpers/facts.ts";
import { makeTemp, put, removeTemp, seal } from "../helpers/temp-fs.ts";

const NOW = Date.parse("2026-11-12T03:00:00Z");
const DAY = 86_400_000;
const FILE_TIME = Date.parse("2026-11-11T12:00:00Z");

let root: string;
let home: string;
let stateDir: string;
let tmp: string;
let proj: string;
let settings: string;

const common = () => ({ env: {}, homedir: home, tmpdir: tmp, platform: process.platform, lang: "en" as const, stateDir, rescan: false, entryFile: join(root, "repo", "src", "entry.ts"), managedDir: join(root, "managed") });
const checkup = (nowMs: number): Promise<unknown> => runCheckup({ ...common(), clock: { nowMs, timeZone: "Asia/Seoul" }, save: true } satisfies CheckupOptions);
const options = (overrides: Partial<TunePlanOptions> = {}): TunePlanOptions => {
  let tick = 1000;
  return { ...common(), clock: { nowMs: NOW, timeZone: "Asia/Seoul" }, save: true, now: () => (tick += 250), random: () => "abc123", ...overrides };
};

beforeEach(async () => {
  root = await makeTemp();
  home = join(root, "home");
  stateDir = join(home, ".chunsik-garage");
  tmp = join(root, "os-tmp");
  proj = join(root, "work", "proj");
  settings = join(home, ".claude", "settings.json");
  await mkdir(tmp, { recursive: true });
  await put(join(proj, ".git", "HEAD"), "ref: refs/heads/main\n");
  await put(settings, '{\n  "permissions": {}\n}\n');
  await put(join(home, ".claude.json"), JSON.stringify({ mcpServers: { "idle-db": { command: "db-server", env: { TOKEN: "secret-value" } } } }));
  for (const [id, at] of [["s1", "2026-11-11T01:00:00Z"], ["s2", "2026-11-10T01:00:00Z"]] as const) {
    const dir = join(home, ".claude", "projects", "p-proj");
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${id}.jsonl`);
    await writeFile(path, `${[user({ at, content: "고쳐 줘", origin: "human", extra: { cwd: proj } }), assistant({ id: `${id}-a`, at, cwd: proj, usage: { input: 10, cacheRead: 80, cacheWrite: 10, output: 5 } })].join("\n")}\n`);
    await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
  }
});
afterEach(async () => removeTemp(root));

describe("저장하는 계획", () => {
  it("지켜본 지 14일이 넘은 안 부른 사용자 서버는 서버 막기 항목이 되고, 계획을 상태 폴더에 저장한다. 바꿀 파일의 지문을 싣고 상태는 고치지 않는다", async () => {
    // 20일 전의 점검이 그 서버의 관측 기록을 남긴다
    await checkup(NOW - 20 * DAY);
    const stateBefore = await readFile(join(stateDir, "state.json"));
    const outcome = await runTunePlan(options());
    expect(outcome.plan.planId).toBe(`${resultStamp(NOW)}-abc123`);
    expect(outcome.plan.items.map((item) => [item.id, item.file, item.blocked])).toEqual([["A3:claude-code:idle-db", settings, null]]);
    const fingerprint = createHash("sha256").update(await readFile(settings)).digest("hex");
    expect(outcome.plan.files).toEqual([{ path: settings, status: "ok", fingerprint, items: ["A3:claude-code:idle-db"] }]);
    expect(JSON.parse(await readFile(join(stateDir, "tune", "plans", `${outcome.plan.planId}.json`), "utf8"))).toEqual(outcome.plan);
    expect(outcome.run).toMatchObject({ saved: true, notices: [], text: { notices: [] } });
    // 실행 기록에 항목마다 요청한 언어의 문장이 든다. 저장한 계획에는 문장이 없다
    expect(outcome.run.text.items["A3:claude-code:idle-db"]!.title).toBe("Block an unused MCP server: idle-db");
    expect(JSON.stringify(JSON.parse(await readFile(join(stateDir, "tune", "plans", `${outcome.plan.planId}.json`), "utf8")))).not.toContain("Block an unused");
    expect(await readFile(join(stateDir, "state.json"))).toEqual(stateBefore);
    // 계획에는 설정 파일의 다른 내용(서버 정의의 환경 변수 값)이 없다
    expect(JSON.stringify(outcome)).not.toContain("secret-value");
  });

  it("막아도 플러그인에 든 같은 서버가 이어지면 항목의 영향 범위가 그것을 말한다(짝 19차)", async () => {
    await put(settings, '{"enabledPlugins":{"pack@skills-dir":true}}');
    await put(join(home, ".claude", "skills", "pack", ".claude-plugin", "plugin.json"), '{"name":"pack"}');
    await put(join(home, ".claude", "skills", "pack", ".mcp.json"), JSON.stringify({ mcpServers: { db: { command: "db-server" } } }));
    await checkup(NOW - 20 * DAY);
    const { plan: planned, run } = await runTunePlan(options());
    expect(planned.items.map(({ id, impact }) => [id, impact])).toEqual([["A3:claude-code:idle-db", { unit: "A3", sameName: { local: 0, project: 0, claudeAi: 0 }, standIns: ["plugin:pack:db"] }]]);
    expect(run.text.items["A3:claude-code:idle-db"]!.impact).toContain("(plugin:pack:db)");
  });

  it("첫 점검 전이면 관측 기록이 없어 항목이 없다. 그래도 계획은 저장한다", async () => {
    const outcome = await runTunePlan(options());
    expect(outcome.plan.items).toEqual([]);
    expect(outcome.plan.files).toEqual([]);
    expect(await readdir(join(stateDir, "tune", "plans"))).toEqual([`${outcome.plan.planId}.json`]);
  });
});

describe("판정하지 못했을 때의 계획", () => {
  const UNJUDGED = "Claude Code: some records could not be read in full, so unused ones may be missing from this plan. The checkup report shows what was not read.";
  const setupUnread = (tool: string, ...paths: string[]): string => `${tool}: some setup is missing or could not be read (${paths.join(", ")}), so unused ones may be missing from this plan. Plan again once it can be read.`;

  it("셋팅을 읽지 못해 항목이 없으면 어느 파일인지 도구의 알림으로 말한다. 풀리면 알림 없이 항목이 다시 나온다", async () => {
    await checkup(NOW - 20 * DAY);
    const local = join(proj, ".claude", "settings.local.json");
    await put(local, "{}\n");
    const open = await seal(local);
    const blocked = await runTunePlan(options());
    expect(blocked.plan.items).toEqual([]);
    expect(blocked.run.notices).toEqual([{ kind: "setup_unread", tool: "claude-code", paths: [local] }]);
    expect(blocked.run.text.notices).toEqual([setupUnread("Claude Code", local)]);
    await open();
    const plan = await runTunePlan(options());
    expect(plan.plan.items).toHaveLength(1);
    expect(plan.run.notices).toEqual([]);
  });

  it("기록 폴더를 통째로 읽지 못해 점수에 넣지 못한 도구도 알린다", async () => {
    await checkup(NOW - 20 * DAY);
    await seal(join(home, ".claude", "projects"), "dir");
    const plan = await runTunePlan(options());
    expect(plan.plan.items).toEqual([]);
    expect(plan.run.text.notices).toEqual([UNJUDGED]);
  });

  it("스킬의 집계가 든 전역 파일이 없으면 점검 결과에는 없는 까닭이라 그 자리를 말한다. 설정 폴더를 정해 쓰면 그 폴더 안의 자리다", async () => {
    await rm(join(home, ".claude.json"));
    expect((await runTunePlan(options())).run.text.notices).toEqual([setupUnread("Claude Code", join(home, ".claude.json"))]);
    const env = { CLAUDE_CONFIG_DIR: join(home, ".claude") };
    expect((await runTunePlan(options({ env }))).run.text.notices).toEqual([setupUnread("Claude Code", join(home, ".claude", ".claude.json"))]);
  });

  it("셋팅과 기록을 함께 읽지 못했으면 둘 다, 도구마다 말한다", async () => {
    const config = join(home, ".codex", "config.toml");
    await put(config, "[mcp_servers");
    const record = join(home, ".codex", "sessions", "2026", "11", "11", "rollout-2026-11-11T12-00-00-019a0000-0000-7000-8000-000000000001.jsonl");
    const usage = { input_tokens: 100, cached_input_tokens: 60, output_tokens: 1, total_tokens: 101 };
    const lines = [["session_meta", { id: "019a0000-0000-7000-8000-000000000001", cwd: proj, cli_version: "0.166.0", thread_source: "user" }], ["token_usage_record", { response_id: "r1", usage, thread_token_usage: usage }]];
    await put(record, `${lines.map(([type, payload]) => JSON.stringify({ timestamp: "2026-11-11T03:00:00Z", type, payload })).join("\n")}\n`);
    await utimes(record, FILE_TIME / 1000, FILE_TIME / 1000);
    // 전역 파일이 없어 스킬을, 기록 하나가 깨져 프로젝트의 서버를 판정하지 못한다
    await rm(join(home, ".claude.json"));
    await put(join(proj, ".mcp.json"), JSON.stringify({ mcpServers: { one: { command: "one" }, two: { command: "two" } } }));
    await put(settings, '{"enableAllProjectMcpServers":true}');
    await writeFile(join(home, ".claude", "projects", "p-proj", "s2.jsonl"), "{\n{\n");
    await utimes(join(home, ".claude", "projects", "p-proj", "s2.jsonl"), FILE_TIME / 1000, FILE_TIME / 1000);
    expect((await runTunePlan(options())).run.text.notices).toEqual([setupUnread("Claude Code", join(home, ".claude.json")), UNJUDGED, setupUnread("Codex", config)]);
  });
});

describe("네 단위의 후보가 모두 있는 홈", () => {
  // 스킬은 폴더를 만든 지 14일이 넘어야 후보가 된다. 시험이 방금 만든 폴더라 시계를 먼 뒤에 둔다
  const LATER = Date.parse("2040-11-12T03:00:00Z");
  const [A1, A2, A3, A4] = ["A1:claude-code:idle", "A2:claude-code:pack@skills-dir", "A3:claude-code:idle-db", "A4:codex:idle-cx"] as const;
  const skills = () => join(home, ".claude", "skills");
  const work = (name: string, ...rest: string[]): string => join(root, "work", name, ...rest);
  const globalFile = () => join(home, ".claude.json");
  const codexConfig = () => join(home, ".codex", "config.toml");
  const skillMd = (name: string): string => `---\nname: ${name}\ndescription: 안 쓰는 스킬\n---\n본문\n`;
  const servers = (command: string): string => JSON.stringify({ mcpServers: { "idle-db": { command } } });
  const trusted = (...names: string[]): string => names.map((name) => `[projects.${JSON.stringify(work(name))}]\ntrust_level = "trusted"\n`).join("");
  const plan = () => runTunePlan(options({ clock: { nowMs: LATER, timeZone: "Asia/Seoul" } }));
  const ids = async () => {
    const { plan: planned, run } = await plan();
    return [planned.items.map((item) => item.id), run.notices];
  };
  const record = async (path: string, lines: string[]): Promise<void> => {
    await put(path, `${lines.join("\n")}\n`);
    await utimes(path, (LATER - DAY) / 1000, (LATER - DAY) / 1000);
  };

  beforeEach(async () => {
    await put(join(skills(), "idle", "SKILL.md"), skillMd("idle"));
    await put(join(skills(), "pack", ".claude-plugin", "plugin.json"), '{"name":"pack"}');
    await put(join(skills(), "pack", "skills", "tidy", "SKILL.md"), skillMd("tidy"));
    await put(codexConfig(), `[mcp_servers.idle-cx]\ncommand = "one"\n${trusted("proj")}`);
    const at = new Date(LATER - DAY).toISOString();
    await record(join(home, ".claude", "projects", "p-proj", "s3.jsonl"), [user({ at, content: "고쳐 줘", origin: "human", extra: { cwd: proj } }), assistant({ id: "s3-a", at, cwd: proj, usage: { input: 10, output: 5 } })]);
    const id = "019a0000-0000-7000-8000-000000000002";
    const usage = { input_tokens: 100, cached_input_tokens: 60, output_tokens: 1, total_tokens: 101 };
    const lines = [["session_meta", { id, cwd: proj, cli_version: "0.166.0", thread_source: "user" }], ["token_usage_record", { response_id: "r2", usage, thread_token_usage: usage }]];
    await record(join(home, ".codex", "sessions", "2040", "11", "11", `rollout-2040-11-11T12-00-00-${id}.jsonl`), lines.map(([type, payload]) => JSON.stringify({ timestamp: at, type, payload })));
    await checkup(LATER - 20 * DAY);
  });

  describe("함께 꺼지는 것", () => {
    // 최근에 쓰지 않아 점검의 프로젝트 목록에 없는 프로젝트 넷. 같은 이름의 스킬이나 서버가 있다
    beforeEach(async () => {
      for (const name of ["opened", "listed", "trusted", "saved"]) await put(work(name, ".git", "HEAD"), "ref: refs/heads/main\n");
      // 열어만 보고 응답이 없는 세션이 있다
      await record(join(home, ".claude", "projects", "p-opened", "s4.jsonl"), [user({ at: new Date(LATER - DAY).toISOString(), content: "열어만 봤다", origin: "human", extra: { cwd: work("opened") } })]);
      await put(work("opened", ".claude", "skills", "idle", "SKILL.md"), skillMd("idle"));
      await put(work("opened", ".mcp.json"), servers("project-db"));
      await put(work("opened", ".claude", "settings.json"), '{"enableAllProjectMcpServers":true}');
      // Claude Code의 전역 파일에만 있다
      await put(globalFile(), JSON.stringify({ mcpServers: { "idle-db": { command: "db-server", env: { TOKEN: "secret-value" } } }, projects: { [work("listed")]: { mcpServers: { "idle-db": { command: "local-db" } } } } }));
      // Codex의 사용자 설정이 신뢰한다. 켜짐은 적지 않았다
      await put(codexConfig(), `[mcp_servers.idle-cx]\ncommand = "one"\n${trusted("proj", "trusted")}`);
      await put(work("trusted", ".codex", "config.toml"), '[mcp_servers.idle-cx]\nargs = ["--specific"]\n');
      // 앞선 정비가 알던 작업 폴더다
      await put(join(stateDir, FOLDERS_FILE), JSON.stringify({ folders: [work("saved")] }));
      await put(work("saved", ".claude", "skills", "idle", "SKILL.md"), skillMd("idle"));
      await put(manifest(), '{"name":"other"}');
      await put(work("saved", ".claude", "skills", "pack-main", "commands", "go.md"), "해 줘\n");
    });
    /** 최근에 쓰지 않은 프로젝트의 스킬 폴더에 둔 플러그인. 폴더의 이름은 이름이 아니다 */
    const manifest = () => work("saved", ".claude", "skills", "pack-main", ".claude-plugin", "plugin.json");
    const impacts = async () => {
      const { plan: planned, run } = await plan();
      return [Object.fromEntries(planned.items.map((item) => [item.id, item.impact])), run.notices];
    };
    const ALL = {
      [A1]: { unit: "A1", skills: { user: 1, project: 2, plugin: 0 } },
      [A2]: { unit: "A2", skills: 1 },
      [A3]: { unit: "A3", sameName: { local: 1, project: 1, claudeAi: 0 } },
      [A4]: { unit: "A4", projects: 1 },
    };

    it("수는 후보를 고른 최근 프로젝트만이 아니라 지금 알 수 있는 프로젝트 모두에서 센다", async () => {
      expect(await impacts()).toEqual([ALL, []]);
      // 저장한 계획에도 그 수가 든다
      const { plan: planned } = await plan();
      expect(JSON.parse(await readFile(join(stateDir, "tune", "plans", `${planned.planId}.json`), "utf8"))).toEqual(planned);
    });

    it("끄면 다른 프로젝트의 플러그인까지 영향을 받는 플러그인은 까닭과 함께 막는다. 설치 ID가 같은 것과 이것에 기대는 켜진 것이다", async () => {
      const tied = async () => {
        const { plan: planned, run } = await plan();
        return [planned.items.map((item) => item.blocked), run.notices];
      };
      const [FREE, TIED] = [[[null, null, null, null], []], [[null, "tied-elsewhere", null, null], []]];
      await put(manifest(), '{"name":"user","dependencies":["other"]}');
      expect(await tied()).toEqual(FREE);
      await put(manifest(), '{"name":"user","dependencies":["pack"]}');
      expect(await tied()).toEqual(TIED);
      const project = work("saved", ".claude", "settings.json");
      await put(project, '{"enabledPlugins":{"user@skills-dir":false}}');
      expect(await tied()).toEqual(FREE);
      await rm(project);
      await put(manifest(), '{"name":"pack"}');
      expect(await tied()).toEqual(TIED);
      // 직접 끄라고 하는 다른 까닭이 함께 있어도 이것을 말한다
      await put(settings, `\uFEFF${await readFile(settings, "utf8")}`);
      const { plan: planned, run } = await plan();
      expect(planned.items.map((item) => item.blocked)).toEqual(["byte-order-mark", "tied-elsewhere", "byte-order-mark", null]);
      expect(run.text.items[A2]).toMatchObject({ blocked: "Turning this off can also turn off or break a plugin in another project (one with the same install ID, or one that depends on this plugin), so it is not changed automatically. If you still want it off, change it yourself as described above.", undo: null });
    });

    it("플러그인의 설치 기록에만 적힌 프로젝트의 것도 본다. 그 프로젝트에 깐 플러그인이 기대는 플러그인은 막는다", async () => {
      const [tool, market, plugins] = [join(root, "tool"), join(root, "market"), join(home, ".claude", "plugins")];
      await put(join(tool, ".claude-plugin", "plugin.json"), '{"name":"tool","dependencies":["pack"]}');
      await put(join(market, ".claude-plugin", "marketplace.json"), '{"name":"market","plugins":[{"name":"tool","source":"./tool"}]}');
      await put(join(plugins, "known_marketplaces.json"), JSON.stringify({ market: { source: { source: "github" }, installLocation: market } }));
      await put(work("installed", ".git", "HEAD"), "ref: refs/heads/main\n");
      await put(work("installed", ".claude", "skills", "idle", "SKILL.md"), skillMd("idle"));
      const record = (scope: string, projectPath: string) => put(join(plugins, "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "tool@market": [{ scope, projectPath, installPath: tool }] } }));
      // 도구는 플러그인을 그 범위의 설정에서 켠다
      const switchOn = (file: string, on: boolean) => put(work("installed", ".claude", file), JSON.stringify({ enabledPlugins: { "tool@market": on } }));
      const blocks = async () => {
        const { plan: planned, run } = await plan();
        return [planned.items.map(({ blocked }) => blocked), planned.items[0]!.impact, run.notices];
      };
      const found = { unit: "A1", skills: { user: 1, project: 3, plugin: 0 } };
      for (const [scope, file] of [["project", "settings.json"], ["local", "settings.local.json"]] as const) {
        await record(scope, work("installed"));
        expect(await blocks(), scope).toEqual([[null, null, null, null], found, []]);
        await switchOn(file, true);
        expect(await blocks(), scope).toEqual([[null, "tied-elsewhere", null, null], found, []]);
        await switchOn(file, false);
      }
      await record("project", work("gone"));
      expect(await blocks()).toEqual([[null, null, null, null], ALL[A1], []]);
    });

    it("보지 못한 곳이 있으면 함께 꺼지는 것이 더 있을 수 있다고 그 자리를 알린다. 읽을 수 있게 되면 알림 없이 다시 본다", async () => {
      const places: [string, string, object][] = [
        [work("opened", ".claude", "skills", "idle", "SKILL.md"), "---\nname: >\n  idle\n---\n", {}],
        [work("opened", ".mcp.json"), "{", { [A3]: { unit: "A3", sameName: { local: 1, project: 0, claudeAi: 0 } } }],
        [work("opened", ".claude", "settings.json"), "{", { [A3]: { unit: "A3", sameName: { local: 1, project: 0, claudeAi: 0 } } }],
        [work("trusted", ".codex", "config.toml"), "[", { [A4]: { unit: "A4", projects: 0 } }],
        [join(stateDir, FOLDERS_FILE), "{", { [A1]: { unit: "A1", skills: { user: 1, project: 1, plugin: 0 } } }],
        [manifest(), "{", {}],
      ];
      for (const [path, broken, less] of places) {
        const text = await readFile(path, "utf8");
        await put(path, broken);
        // Codex만 아는 프로젝트는 정규화한 경로로 적는다
        expect(await impacts(), path).toEqual([{ ...ALL, ...less }, [{ kind: "impact_unread", paths: [path.endsWith(".toml") ? join(normalizePath(work("trusted")), ".codex", "config.toml") : path] }]]);
        await put(path, text);
      }
      // 지금 쓰지 않는 자리의 전역 파일과, 어느 작업 폴더의 것인지 모르는 기록
      const other = join(home, ".claude", ".claude.json");
      await put(other, "{");
      const lost = join(home, ".codex", "sessions", "2040", "11", "11", "rollout-2040-11-11T13-00-00-019a0000-0000-7000-8000-000000000003.jsonl");
      await record(lost, ["{깨진 줄"]);
      const { run } = await plan();
      expect(run.notices).toEqual([{ kind: "unjudged", tool: "codex" }, { kind: "impact_unread", paths: [other, lost] }]);
      expect(run.text.notices[1]).toBe(`Some records or setup could not be read (${other}, ${lost}), so more may be turned off together than the numbers above.`);
      for (const path of [other, lost]) await rm(path);
      expect(await impacts()).toEqual([ALL, []]);
    });
  });

  it("사용자 설정에서 꺼도 꺼지는 곳이 없는 것은 자동으로 고치지 않는다. 다른 설정이 켠 것이다", async () => {
    const blocks = ({ items }: TunePlan) => items.map(({ id, current, blocked }) => [id, current, blocked]);
    const [B3, B4] = [[A3, undefined, null], [A4, undefined, null]];
    const off = '{"skillOverrides":{"idle":"off"},"enabledPlugins":{"pack@skills-dir":false}}';
    await put(settings, off);
    expect(await ids()).toEqual([[A3, A4], []]);
    await put(join(proj, ".claude", "settings.json"), '{"skillOverrides":{"idle":"on"},"enabledPlugins":{"pack@skills-dir":true}}');
    const { plan: planned, run } = await plan();
    expect(blocks(planned)).toEqual([[A1, "off", "on-elsewhere"], [A2, false, "on-elsewhere"], B3, B4]);
    const byHand = "Another setting turns this on, so it stays on even when your user settings turn it off, and it is not changed automatically. Turn it off yourself where it is turned on, usually .claude/settings.json or .claude/settings.local.json in a project.";
    expect(run.text.items[A1]).toMatchObject({ blocked: `${byHand} It may also be turned on in your user settings under the name in its SKILL.md.`, undo: null });
    expect(run.text.items[A2]).toMatchObject({ blocked: byHand, undo: null });
    // 기본이 꺼짐인 플러그인을 프로젝트의 설정만 켰다. 사용자 설정에는 아무 값도 없다
    await put(settings, "{}");
    const pack = join(skills(), "pack", ".claude-plugin", "plugin.json");
    await put(pack, '{"name":"pack","defaultEnabled":false}');
    expect(blocks((await plan()).plan)).toEqual([[A1, undefined, null], [A2, undefined, "on-elsewhere"], B3, B4]);
    // 사용자 설정에서도 켜 두었으면 프로젝트 밖에서는 꺼진다
    await put(settings, '{"enabledPlugins":{"pack@skills-dir":true}}');
    expect(blocks((await plan()).plan)).toEqual([[A1, undefined, null], [A2, true, null], B3, B4]);
    // 같은 사용자 설정에서 머리말의 이름으로 켠 것도 같다. 스킬은 폴더의 이름과 머리말의 이름 어느 쪽으로도 듣는다
    await put(pack, '{"name":"pack"}');
    await rm(join(proj, ".claude", "settings.json"));
    await put(join(skills(), "idle", "SKILL.md"), skillMd("lazy"));
    await checkup(LATER - 20 * DAY);
    for (const [overrides, current] of [[{ idle: "off", lazy: "on" }, "off"], [{ lazy: "on" }, undefined], [{ idle: "on", lazy: "on" }, "on"]] as const) {
      await put(settings, JSON.stringify({ skillOverrides: overrides }));
      expect(blocks((await plan()).plan)).toEqual([[A1, current, "on-elsewhere"], [A2, undefined, null], B3, B4]);
    }
    await put(settings, '{"skillOverrides":{"idle":"on"}}');
    expect(blocks((await plan()).plan)).toEqual([[A1, "on", null], [A2, undefined, null], B3, B4]);
  });

  it("막는 것이 없으면 네 단위가 모두 나오고 알림이 없다", async () => {
    expect(await ids()).toEqual([[A1, A2, A3, A4], []]);
  });

  it("이름을 모르는 스킬이 하나라도 있으면 스킬을 고르지 않는다. 어느 SKILL.md인지 알린다", async () => {
    const places = [[join(skills(), "other", "SKILL.md"), [A2, A3, A4]], [join(proj, ".claude", "skills", "other", "SKILL.md"), [A2, A3, A4]], [join(skills(), "pack", "skills", "tidy", "SKILL.md"), [A3, A4]]] as const;
    for (const [path, left] of places) {
      await put(path, "---\nname: >\n  other\n---\n");
      expect(await ids(), path).toEqual([left, [{ kind: "skills_unnamed", tool: "claude-code", paths: [path] }]]);
      const open = await seal(path);
      const { plan: planned, run } = await plan();
      const missing = `Claude Code: the names of some skills could not be read (${path}), so unused skills, or a plugin that has one of them, may be missing from this plan. Check that each SKILL.md can be read and its front matter has a plain "name: value" line, then plan again.`;
      // 읽지 못한 폴더는 스킬이 아니라 다른 플러그인일 수도 있다
      const more = `Some records or setup could not be read (${path}), so more may be turned off together than the numbers above.`;
      expect([planned.items.map((item) => item.id), run.text.notices], path).toEqual([left, left.length === 3 ? [missing, more] : [missing]]);
      await open();
      await put(path, skillMd("tidy"));
    }
  });

  it("켜진 플러그인을 다 보지 못했으면 스킬과 플러그인을 고르지 않는다. 어느 플러그인인지 알린다", async () => {
    const unread = (...plugins: string[]) => [{ kind: "plugins_unread", tool: "claude-code", plugins }];
    const folder = join(skills(), "pack");
    // 매니페스트, 훅
    for (const [path, broken] of [[join(folder, ".claude-plugin", "plugin.json"), "{"], [join(folder, "hooks", "hooks.json"), "{"]] as const) {
      await put(path, broken);
      expect(await ids(), path).toEqual([[A3, A4], unread("pack@skills-dir")]);
      await rm(path);
      if (path.endsWith("plugin.json")) await put(path, '{"name":"pack"}');
    }
    await rm(join(folder, "hooks"), { recursive: true });
    // 설정은 켰는데 설치 기록이 없다. 프로젝트의 설정이어도 같다
    await put(join(proj, ".claude", "settings.json"), '{"enabledPlugins":{"gone@market":true}}');
    const { run } = await plan();
    expect(run.notices).toEqual(unread("gone@market"));
    expect(run.text.notices).toEqual(["Claude Code: some enabled plugins could not be fully inspected (gone@market), so unused skills or plugins may be missing from this plan. If this comes up again when you plan again, see the checkup report for why."]);
    // 서버가 든 플러그인은 스킬만 든 것이 아니라서 원래 고르지 않는다. 그 서버를 읽지 못한 것은 알리지 않는다
    await put(join(proj, ".claude", "settings.json"), "{}");
    await put(join(folder, ".mcp.json"), "{");
    expect(await ids()).toEqual([[A1, A3, A4], []]);
  });

  it("쓰지 않는 도구의 플러그인과 스킬은 알리지 않는다. 고를 것이 없다", async () => {
    await put(join(skills(), "other", "SKILL.md"), "---\nname: >\n  other\n---\n");
    await put(settings, '{"enabledPlugins":{"gone@market":true}}');
    await rm(join(home, ".claude", "projects"), { recursive: true });
    expect(await ids()).toEqual([[A4], []]);
  });

  it("상태 파일이 깨졌으면 지켜본 기록이 없어 고르지 못한다. 그렇다고 알린다. 상태 파일이 없는 것은 첫 사용이라 알리지 않는다", async () => {
    const state = join(stateDir, "state.json");
    await put(state, "{");
    const { plan: planned, run } = await plan();
    expect([planned.items, run.notices]).toEqual([[], [{ kind: "state_broken", path: state }]]);
    expect(run.text.notices).toEqual([`The state file is broken (${state}), so this plan was made without the record of watched installs and unused ones may be missing from it. A checkup starts a new state file, and that record builds up again from the start.`]);
    await rm(state);
    expect(await ids()).toEqual([[], []]);
  });
});

describe("안 쓰는 것을 판정하지 못한 까닭", () => {
  type JudgedArg = Parameters<typeof unjudged>[0];
  it("셋팅을 읽지 못한 것과 기록을 다 읽지 못한 것을 가른다. 판정했거나 볼 기록이 없는 도구는 null이다", () => {
    const judged = ({ reasons = {}, scored = true, complete = true }: { reasons?: { E5?: string; E6?: string }; scored?: boolean; complete?: boolean }) =>
      ({
        evaluation: { findings: (["E5", "E6"] as const).map((ruleId) => ({ ruleId, tools: scored ? [{ tool: "claude-code", reason: reasons[ruleId] ?? null }] : [] })) },
        input: { tools: [{ tool: "claude-code", complete: { skills: complete, mcp: complete } }] },
      }) as unknown as JudgedArg;
    const why = (parts: Parameters<typeof judged>[0]) => [unjudged(judged(parts), "claude-code", "E5"), unjudged(judged(parts), "claude-code", "E6")];
    expect(why({ reasons: { E5: "unreadable" } })).toEqual(["setup", null]);
    expect(why({ reasons: { E6: "incomplete" } })).toEqual([null, "records"]);
    expect(why({ reasons: { E5: "watching", E6: "not_applicable" } })).toEqual([null, null]);
    expect(why({ scored: false, complete: false })).toEqual(["records", "records"]);
    expect(why({ scored: false })).toEqual([null, null]);
    expect(unjudged(judged({}), "codex", "E6")).toBeNull();
  });
});

describe("후보가 빠졌을 수 있는 까닭과 그것이 걸리는 단위", () => {
  const BOTH = { A1: "all", A2: "all" };
  const ALL = { ...BOTH, A3: "all", A4: "all" };
  const gaps = (claude: Partial<ClaudeSetupFacts>, { stateBroken = false, scored = true } = {}) =>
    gapsOf({ facts: { claude: facts(claude), codex: codexFacts() }, evaluation: { findings: [], tools: [{ tool: "claude-code", scored }] }, input: { tools: [] }, stateBroken } as unknown as Parameters<typeof gapsOf>[0], { env: {}, homedir: "/home/u", stateDir: "/home/u/.chunsik-garage" }).map(({ units, notice }) => [units, notice.kind, "plugins" in notice ? notice.plugins : null]);

  it("다 보지 못한 켜진 플러그인은 스킬과 플러그인 모두에, 스킬 폴더를 읽지 못한 플러그인은 그 플러그인에만 걸린다. 꺼 둔 것은 상관없다", () => {
    const places = (...plugins: string[]) => ({ user: false, projects: [], plugins });
    const unknown = { compositionKnown: false, hooksUnreadable: true };
    expect(gaps({ plugins: [plugin("a@m"), plugin("b@m", { mcpUnreadable: true })] })).toEqual([]);
    expect(gaps({ plugins: [plugin("a@m", { enabled: false, ...unknown }), plugin("b@m", { enabled: false })], unreadableSkillPlaces: places("b@m") })).toEqual([]);
    expect(gaps({ plugins: [plugin("a@m"), plugin("b@m")], unreadableSkillPlaces: places("b@m") })).toEqual([[{ A2: ["b@m"] }, "plugins_unread", ["b@m"]]]);
    expect(gaps({ plugins: [plugin("c@m", unknown), plugin("b@m", { hooksUnreadable: true })], pluginsWithoutInstall: ["a@m"], unreadableSkillPlaces: places("b@m") })).toEqual([[BOTH, "plugins_unread", ["a@m", "b@m", "c@m"]]]);
  });

  it("대상을 적은 까닭은 그 대상에만, 적지 않은 까닭은 그 단위 모두에 걸린다", () => {
    const notice: Gap["notice"] = { kind: "plugins_unread", tool: "claude-code", plugins: ["b@m"] };
    const hidden = (units: Gap["units"]) => ([["A2", "b@m"], ["A2", "a@m"], ["A1", "b@m"]] as const).map(([unit, target]) => hides({ units, notice }, { unit, target }));
    expect(hidden({ A2: ["b@m"] })).toEqual([true, false, false]);
    expect(hidden({ A2: "all" })).toEqual([true, true, false]);
    expect(hidden({ A1: "all", A2: ["b@m"] })).toEqual([true, false, true]);
  });

  it("이름을 모르는 스킬은 스킬 모두와 그 스킬이 든 플러그인에, 깨진 상태 파일은 네 단위에 걸린다. 쓰지 않는 도구의 플러그인과 스킬은 상관없다", () => {
    const unnamed = { skills: [skill("odd", { nameUnreadable: true }), skill("tidy", { scope: "plugin", pluginId: "b@m", readable: false }), skill("fine", { scope: "plugin", pluginId: "c@m" })], pluginsWithoutInstall: ["a@m"] };
    expect(gaps(unnamed, { stateBroken: true })).toEqual([[ALL, "state_broken", null], [{ A1: "all", A2: ["b@m"] }, "skills_unnamed", null], [BOTH, "plugins_unread", ["a@m"]]]);
    expect(gaps(unnamed, { scored: false })).toEqual([]);
  });
});

describe("저장하지 않는 계획", () => {
  it("저장하지 않으면 계획 ID가 없고 상태 폴더에 아무것도 쓰지 않는다", async () => {
    await checkup(NOW - 20 * DAY);
    const before = (await readdir(stateDir)).sort();
    const outcome = await runTunePlan(options({ save: false }));
    expect(outcome.plan.planId).toBeNull();
    expect(outcome.plan.items.map((item) => item.id)).toEqual(["A3:claude-code:idle-db"]);
    expect(outcome.run).toMatchObject({ saved: false, notices: [{ kind: "not_saved" }], text: { notices: ["This plan was not saved, so it cannot be applied. To apply it, run aq tune plan again without --no-save."] } });
    expect((await readdir(stateDir)).sort()).toEqual(before);
  });

  it("상태 폴더에 쓰지 못하면 계획 ID 없이 목록을 내고 그 까닭을 알린다", async () => {
    await checkup(NOW - 20 * DAY);
    await put(join(stateDir, "tune"), "막음");
    const outcome = await runTunePlan(options());
    expect(outcome.plan.planId).toBeNull();
    expect(outcome.plan.items.map((item) => item.id)).toEqual(["A3:claude-code:idle-db"]);
    expect(outcome.run.saved).toBe(false);
    expect(outcome.run.notices).toEqual([{ kind: "plan_unsaved", code: expect.stringMatching(/^E[A-Z]+$/) }]);
  });
});
