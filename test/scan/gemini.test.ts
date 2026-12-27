// 제미나이 셋팅 스캐너를 임시 홈 폴더로 시험한다. 사용자·시스템 층, 작업 폴더 신뢰, 승인·샌드박스·셸 자동 허용, 지침 이름, MCP 서버와 비밀값, 문제와 그 위치(설계 10, 「0.4.0에서 정한 것」)
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizePath } from "../../src/adapters/claude/locate.ts";
import { geminiServerRecordName, importBoundary, scanGeminiSetup, type GeminiScanInput } from "../../src/scan/gemini.ts";
import type { InstructionSet } from "../../src/scan/instructions.ts";
import type { GeminiSetupFacts } from "../../src/scan/types.ts";
import { linkDir, makeTemp, put, removeTemp, seal } from "../helpers/temp-fs.ts";

let root: string;
let home: string;
let gemini: string;
let proj: string;
let other: string;
let input: GeminiScanInput;
const SALT = "7d".repeat(32);
const json = (value: unknown): string => JSON.stringify(value, null, 2);
const projectOf = (facts: GeminiSetupFacts, path: string) => facts.projects.find((project) => project.normRoot === normalizePath(path))!;

beforeEach(async () => {
  root = await makeTemp();
  home = join(root, "home");
  gemini = join(home, ".gemini");
  proj = join(root, "work", "proj");
  other = join(root, "work", "other");
  input = {
    // 이 PC의 시스템 설정이 끼어들지 않게 시험 폴더 안의 없는 자리를 가리킨다
    env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(root, "system", "settings.json"), GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(root, "system", "system-defaults.json") },
    homedir: home,
    tmpdir: join(root, "os-tmp"),
    platform: process.platform,
    cwds: [proj, other],
    salt: SALT,
  };
  await put(join(proj, ".git", "HEAD"), "ref: refs/heads/main\n");
  await put(join(other, ".git", "HEAD"), "ref: refs/heads/main\n");
});

afterEach(async () => {
  await removeTemp(root);
});

describe("geminiServerRecordName", () => {
  it("서버 이름을 도구 이름 규칙으로 바꾼 이름을 통째로 쓴다. 해석기가 앞부분마다 세므로 밑줄이 든 서버끼리 가른다(짝 5차)", () => {
    expect([geminiServerRecordName("github"), geminiServerRecordName("my_srv"), geminiServerRecordName("a b"), geminiServerRecordName("x.y-z")]).toEqual(["github", "my_srv", "a_b", "x.y-z"]);
  });
});

describe("scanGeminiSetup", () => {
  it("주석이 든 사용자 설정을 읽고, 신뢰한 프로젝트만 프로젝트 층과 지침을 읽는다. 서버와 비밀값의 자리를 내고 값은 남기지 않는다", async () => {
    await put(
      join(gemini, "settings.json"),
      [
        "{",
        "  // 사용자 설정",
        '  "general": { "defaultApprovalMode": "auto_edit" },',
        '  /* 서버 */ "mcpServers": {',
        '    "ctx": { "command": "npx", "env": { "API_TOKEN": "TOKEN-VALUE-123" } },',
        '    "my_srv": { "url": "https://srv.example/mcp" }',
        "  },",
        '  "mcp": { "excluded": ["my_srv"] }',
        "}",
      ].join("\n"),
    );
    await put(join(gemini, "trustedFolders.json"), json({ [proj]: "TRUST_FOLDER" }));
    await put(join(proj, ".gemini", "settings.json"), json({ tools: { allowed: ["run_shell_command"] }, mcpServers: { projsrv: { command: "x" } } }));
    await put(join(proj, "GEMINI.md"), "프로젝트 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n");
    await put(join(other, ".gemini", "settings.json"), json({ tools: { allowed: ["run_shell_command"] }, mcpServers: { untrusted: { command: "y" } } }));
    await put(join(other, "GEMINI.md"), "신뢰하지 않은 폴더의 지침은 제미나이가 싣지 않는다.\n");

    const facts = await scanGeminiSetup(input);
    expect([facts.settings, facts.folderTrust, facts.trustedFolders, facts.managedParts]).toEqual(["ok", true, "ok", []]);
    expect(facts.safety).toEqual({ approvalMode: "auto_edit", sandbox: false, shellAutoApproved: false });
    expect(projectOf(facts, proj)).toMatchObject({ scanned: true, trusted: true, settingsStatus: "ok", safety: { approvalMode: "auto_edit", sandbox: false, shellAutoApproved: true } });
    expect(projectOf(facts, proj).instructions.files).toHaveLength(1);
    expect(projectOf(facts, other)).toMatchObject({ scanned: true, trusted: false, settingsStatus: null, safety: null });
    expect(projectOf(facts, other).instructions.files).toEqual([]);
    expect(facts.mcpServers.map((server) => [server.name, server.scope, server.enabled, server.recordNames])).toEqual([
      ["ctx", "user", true, ["ctx"]],
      ["my_srv", "user", false, ["my_srv"]],
      ["projsrv", "project", true, ["projsrv"]],
    ]);
    expect(facts.secrets.map((secret) => secret.server)).toEqual(["ctx"]);
    expect(JSON.stringify(facts)).not.toContain("TOKEN-VALUE-123");
    expect(facts.problems).toEqual([]);
  });

  describe("MCP 서버가 켜진 곳", () => {
    const places = async () => Object.fromEntries((await scanGeminiSetup(input)).mcpServers.map((server) => [server.name, [server.enabled, server.enabledPlaces]]));
    const ON = [true, { outside: true, except: [] }];
    const OFF = [false, { outside: false, except: [] }];
    const notIn = (...paths: string[]) => [true, { outside: true, except: paths.map((path) => normalizePath(path)).sort() }];
    const onlyIn = (path: string) => [true, { outside: false, except: [normalizePath(path)] }];
    const servers = (...names: string[]) => ({ mcpServers: Object.fromEntries(names.map((name) => [name, { command: "x" }])) });
    const trust = (rules: Record<string, string>) => put(join(gemini, "trustedFolders.json"), json(rules));

    it("사용자 서버도 신뢰한 프로젝트마다 켜짐을 본다. 프로젝트 설정은 끄기만 하고, 다른 이름을 막아도 사용자 설정의 차단은 남는다(짝 12·16차)", async () => {
      await put(join(gemini, "settings.json"), json({ ...servers("ctx", "off"), mcp: { excluded: ["off"] } }));
      await trust({ [proj]: "TRUST_FOLDER" });
      expect(await places()).toEqual({ ctx: ON, off: OFF });
      await put(join(proj, ".gemini", "settings.json"), json({ ...servers("own"), mcp: { excluded: ["ctx"] } }));
      expect(await places()).toEqual({ ctx: notIn(proj), off: OFF, own: onlyIn(proj) });
      // 빈 목록으로도 되살리지 못한다
      await put(join(proj, ".gemini", "settings.json"), json({ mcp: { excluded: [] } }));
      expect(await places()).toEqual({ ctx: ON, off: OFF });
      // 신뢰하지 않은 프로젝트의 설정은 듣지 않는다
      await put(join(proj, ".gemini", "settings.json"), json({ ...servers("own"), mcp: { excluded: ["ctx"] } }));
      await trust({ [other]: "TRUST_FOLDER" });
      expect(await places()).toEqual({ ctx: ON, off: OFF });
    });

    it("허용 목록은 적은 층 모두에 든 서버만 켠다(짝 16차)", async () => {
      await put(join(gemini, "settings.json"), json({ ...servers("foo", "bar", "docs"), mcp: { allowed: ["foo", "bar"] } }));
      await trust({ [proj]: "TRUST_FOLDER" });
      expect(await places()).toEqual({ foo: ON, bar: ON, docs: OFF });
      await put(join(proj, ".gemini", "settings.json"), json({ mcp: { allowed: ["foo", "docs"] } }));
      expect(await places()).toEqual({ foo: ON, bar: notIn(proj), docs: OFF });
      await put(join(root, "system", "settings.json"), json({ mcp: { allowed: ["bar", "docs"] } }));
      expect(await places()).toEqual({ foo: OFF, bar: notIn(proj), docs: OFF });
    });

    it("명령으로 끈 서버(mcp-server-enablement.json)는 어디서도 켜져 있지 않다. 이름은 소문자로 견주고 세션에서만 끈 것은 적히지 않는다(짝 16차)", async () => {
      const switches = join(gemini, "mcp-server-enablement.json");
      await put(join(gemini, "settings.json"), json(servers("Docs", "ctx")));
      await put(join(proj, ".gemini", "settings.json"), json(servers("own")));
      await trust({ [proj]: "TRUST_FOLDER" });
      const status = async () => (await scanGeminiSetup(input)).mcpEnablement;
      expect([await status(), await places()]).toEqual(["missing", { Docs: ON, ctx: ON, own: onlyIn(proj) }]);
      await put(switches, json({ docs: { enabled: false }, own: { enabled: false }, ctx: { enabled: true }, other: { enabled: false } }));
      expect([await status(), await places()]).toEqual(["ok", { Docs: OFF, ctx: ON, own: OFF }]);
      // 열쇠는 소문자로 바꾼 이름이라 글자가 다른 열쇠는 맞지 않고, 꺼짐을 적지 않은 값은 켜진 것이다
      await put(switches, json({ Docs: { enabled: false }, ctx: {}, own: "off" }));
      expect(await places()).toEqual({ Docs: ON, ctx: ON, own: onlyIn(proj) });
      // 풀리지 않으면(주석도 받지 않는다) 무엇을 껐는지 모른다. 도구가 쓰는 파일이라 고칠 셋팅의 문제로 세지 않는다
      for (const broken of ["{ 깨진 파일", "[]", '{ // 주석\n "docs": { "enabled": false } }']) {
        await put(switches, broken);
        expect([await status(), await places()], broken).toEqual(["unparsable", { Docs: ON, ctx: ON, own: onlyIn(proj) }]);
      }
      expect((await scanGeminiSetup(input)).problems).toEqual([]);
      await put(switches, json({ docs: { enabled: false } }));
      const open = await seal(switches);
      expect(await status()).toBe("unreadable");
      await open();
    });

    it("신뢰하지 않는다고 정한 폴더에서는 사용자 서버도 연결하지 않는다. 규칙이 없는 폴더는 실행할 때 신뢰했을 수 있어 그대로 둔다(짝 16차)", async () => {
      await put(join(gemini, "settings.json"), json(servers("docs")));
      await trust({ [proj]: "DO_NOT_TRUST" });
      expect(await places()).toEqual({ docs: notIn(proj) });
      await trust({ [join(root, "work")]: "DO_NOT_TRUST", [other]: "TRUST_FOLDER" });
      expect(await places()).toEqual({ docs: notIn(proj) });
      await trust({ [join(root, "work")]: "DO_NOT_TRUST" });
      expect(await places()).toEqual({ docs: notIn(proj, other) });
      await trust({});
      expect(await places()).toEqual({ docs: ON });
      // 셋팅을 읽지 않는 폴더(홈, 지금 PC에 없는 폴더)도 신뢰하지 않으면 연결하지 않는다
      const gone = join(root, "work", "gone");
      await trust({ [input.homedir]: "DO_NOT_TRUST", [gone]: "DO_NOT_TRUST" });
      const elsewhere = await scanGeminiSetup({ ...input, cwds: [proj, input.homedir, gone] });
      expect(elsewhere.mcpServers[0]!.enabledPlaces).toEqual({ outside: true, except: [normalizePath(gone), normalizePath(input.homedir)].sort() });
      expect(elsewhere.projects.filter((project) => !project.scanned).map((project) => project.trusted)).toEqual([false, false]);
      // 신뢰 기능을 껐거나, 껐는지 모르면 규칙만으로 꺼졌다고 하지 않는다
      await trust({ [proj]: "DO_NOT_TRUST" });
      await put(join(gemini, "settings.json"), json({ ...servers("docs"), security: { folderTrust: { enabled: false } } }));
      expect(await places()).toEqual({ docs: ON });
      await put(join(gemini, "settings.json"), json(servers("docs")));
      await put(join(root, "system", "settings.json"), "{ 깨진 설정");
      expect(await places()).toEqual({ docs: ON });
    });
  });

  it("꺼 둔 스킬을 프로젝트 밖과 신뢰한 프로젝트마다 낸다. 신뢰하지 않은 프로젝트의 설정은 듣지 않는다(짝 16차)", async () => {
    const seen = async () => {
      const facts = await scanGeminiSetup(input);
      return [facts.skillsOff, projectOf(facts, proj).skillsOff, projectOf(facts, other).skillsOff];
    };
    const off = (names: string[], all = false) => ({ all, names });
    expect(await seen()).toEqual([off([]), null, null]);
    await put(join(gemini, "settings.json"), json({ skills: { disabled: ["Reply"] } }));
    for (const dir of [proj, other]) await put(join(dir, ".gemini", "settings.json"), json({ skills: { disabled: ["own"] } }));
    await put(join(gemini, "trustedFolders.json"), json({ [proj]: "TRUST_FOLDER" }));
    expect(await seen()).toEqual([off(["reply"]), off(["own", "reply"]), null]);
    await put(join(proj, ".gemini", "settings.json"), json({ skills: { enabled: false } }));
    expect(await seen()).toEqual([off(["reply"]), off(["reply"], true), null]);
    await put(join(root, "system", "settings.json"), json({ skills: { enabled: false } }));
    await put(join(proj, ".gemini", "settings.json"), json({ skills: { enabled: true } }));
    expect(await seen()).toEqual([off(["reply"], true), off(["reply"], true), null]);
  });

  it("신뢰 규칙은 규칙 폴더(TRUST_PARENT는 그 부모) 안의 가장 긴 규칙이 정하고, 신뢰 기능이 꺼져 있으면 모든 폴더를 신뢰한다", async () => {
    await put(join(gemini, "trustedFolders.json"), json({ [join(root, "work")]: "TRUST_FOLDER", [other]: "DO_NOT_TRUST", [join(proj, "child")]: "TRUST_PARENT" }));
    let facts = await scanGeminiSetup(input);
    expect([projectOf(facts, proj).trusted, projectOf(facts, other).trusted]).toEqual([true, false]);

    await put(join(gemini, "trustedFolders.json"), json({ [join(proj, "child")]: "TRUST_PARENT" }));
    facts = await scanGeminiSetup(input);
    expect([projectOf(facts, proj).trusted, projectOf(facts, other).trusted]).toEqual([true, false]);

    await put(join(gemini, "settings.json"), json({ security: { folderTrust: { enabled: false } } }));
    await put(join(gemini, "trustedFolders.json"), "{ 깨진 파일");
    facts = await scanGeminiSetup(input);
    expect([facts.folderTrust, projectOf(facts, proj).trusted, projectOf(facts, other).trusted]).toEqual([false, true, true]);
    // 신뢰 기능이 꺼져 있으면 규칙 파일을 읽지 않으므로 문제가 아니다
    expect(facts.problems).toEqual([]);
  });

  it("시스템 기본값은 사용자 층 아래에, 시스템 설정은 모든 층 위에 얹는다", async () => {
    await put(join(root, "system", "system-defaults.json"), json({ general: { defaultApprovalMode: "plan" }, tools: { sandbox: true } }));
    await put(join(gemini, "settings.json"), json({ tools: { sandbox: false } }));
    let facts = await scanGeminiSetup(input);
    expect(facts.safety).toEqual({ approvalMode: "plan", sandbox: false, shellAutoApproved: false });
    expect(facts.managedParts.map((part) => part.status)).toEqual(["ok"]);

    await put(join(root, "system", "settings.json"), json({ tools: { sandbox: "docker" } }));
    facts = await scanGeminiSetup(input);
    expect(facts.safety.sandbox).toBe(true);
    expect(facts.managedParts.map((part) => part.status)).toEqual(["ok", "ok"]);
  });

  it("지침 파일 이름을 정해도 GEMINI.md를 함께 읽는다", async () => {
    await put(join(gemini, "settings.json"), json({ context: { fileName: "AGENTS.md" } }));
    await put(join(gemini, "AGENTS.md"), "전역 지침 하나는 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n");
    await put(join(gemini, "GEMINI.md"), "전역 지침 둘은 고친 뒤에 다시 확인한다고 말한다.\n");
    const facts = await scanGeminiSetup(input);
    expect(facts.globalInstructions.files).toHaveLength(2);
  });

  it("이름을 정한 설정보다 우선하는 설정을 읽지 못했으면 그 이름의 지침은 확실하지 않다. 덮은 옛 이름이 살아나지 않는다(짝 16차)", async () => {
    const named = (fileName: string) => json({ context: { fileName } });
    const files = { defaults: join(root, "system", "system-defaults.json"), user: join(gemini, "settings.json"), project: join(proj, ".gemini", "settings.json"), system: join(root, "system", "settings.json") };
    await put(join(gemini, "trustedFolders.json"), json({ [proj]: "TRUST_FOLDER" }));
    for (const dir of [gemini, proj]) await put(join(dir, "ON.md"), "옛 이름의 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n");
    const seen = async () => {
      const facts = await scanGeminiSetup(input);
      return [facts.globalInstructions, projectOf(facts, proj).instructions].map((set) => `${set.loading} ${set.files.length}`);
    };
    // 아래 층이 정한 ON.md를 위의 층이 OFF.md로 덮는다. 위의 층만 읽지 못하면 ON.md가 실리는지 모른다
    for (const [below, above, global] of [["defaults", "user", true], ["user", "system", true], ["defaults", "system", true], ["user", "project", false]] as const) {
      await put(files[below], named("ON.md"));
      expect(await seen(), `${below}만`).toEqual(["known 1", "known 1"]);
      await put(files[above], named("OFF.md"));
      expect(await seen(), `${below} < ${above}`).toEqual([global ? "known 0" : "known 1", "known 0"]);
      const open = await seal(files[above]);
      expect(await seen(), `${above}를 읽지 못함`).toEqual([global ? "more 0" : "known 1", "more 0"]);
      await open();
      // 아래 층을 읽지 못한 것은 상관없다. 가져오기의 경계도 가져오기가 없으면 바꾸지 않는다
      const reopen = await seal(files[below]);
      await put(files[above], named("ON.md"));
      expect(await seen(), `${below}를 읽지 못함`).toEqual([global ? "known 1" : "more 0", "known 1"]);
      await reopen();
      for (const file of [files[below], files[above]]) await rm(file);
    }
  });

  it("신뢰한 프로젝트의 설정이 더한 이름은 전역 지침의 이름이기도 하다. 그 프로젝트에서 함께 실리는 전역 지침을 따로 낸다(짝 16차)", async () => {
    for (const name of ["GEMINI.md", "AGENTS.md"]) await put(join(gemini, name), `${name}의 전역 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n`);
    await linkDir(join(gemini), join(proj, "same"));
    for (const dir of [proj, other]) await put(join(dir, ".gemini", "settings.json"), json({ context: { fileName: ["AGENTS.md", "same/AGENTS.md"] } }));
    await put(join(gemini, "trustedFolders.json"), json({ [proj]: "TRUST_FOLDER" }));
    const names = (set: { files: { path: string }[] } | null) => set && set.files.map((file) => file.path.replace(/\\/g, "/").split("/").pop());
    let facts = await scanGeminiSetup(input);
    expect(names(facts.globalInstructions)).toEqual(["GEMINI.md"]);
    expect(names(projectOf(facts, proj).globalInstructions)).toEqual(["AGENTS.md", "GEMINI.md"]);
    expect(projectOf(facts, proj).globalInstructions!.loading).toBe("known");
    // 그 전역 지침과 같은 파일이면 프로젝트의 것이 아니다
    expect(projectOf(facts, proj).instructions.files.map((file) => file.sameAsGlobal)).toEqual([true]);
    // 신뢰하지 않은 폴더의 이름은 쓰지 않는다
    expect(projectOf(facts, other).globalInstructions).toBeNull();
    // 사용자 설정이 같은 이름을 적었거나 그 이름의 전역 파일이 없으면 프로젝트 밖과 같다
    await put(join(gemini, "settings.json"), json({ context: { fileName: "AGENTS.md" } }));
    facts = await scanGeminiSetup(input);
    expect([names(facts.globalInstructions), projectOf(facts, proj).globalInstructions]).toEqual([["AGENTS.md", "GEMINI.md"], null]);
    await rm(join(gemini, "settings.json"));
    await rm(join(gemini, "AGENTS.md"));
    expect(projectOf(await scanGeminiSetup(input), proj).globalInstructions).toBeNull();
    // 프로젝트가 이름을 바꿔 사용자 설정이 더한 전역 지침을 싣지 않는 것도 다른 묶음이다
    await put(join(gemini, "NOTES.md"), "사용자 설정이 더한 전역 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n");
    await put(join(gemini, "settings.json"), json({ context: { fileName: "NOTES.md" } }));
    facts = await scanGeminiSetup(input);
    expect([names(facts.globalInstructions), names(projectOf(facts, proj).globalInstructions)]).toEqual([["NOTES.md", "GEMINI.md"], ["GEMINI.md"]]);
    // 파일의 수가 같아도 다른 파일이면 다른 묶음이다
    await put(join(gemini, "AGENTS.md"), "프로젝트가 더한 전역 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n");
    facts = await scanGeminiSetup(input);
    expect([names(facts.globalInstructions), names(projectOf(facts, proj).globalInstructions)]).toEqual([["NOTES.md", "GEMINI.md"], ["AGENTS.md", "GEMINI.md"]]);
  });

  it("신뢰한 프로젝트의 설정이 정한 가져오기 경계는 전역 지침에도 쓰인다. 이름만 확실하고 경계를 모르면 전역 지침이 더 실릴 수 있다(짝 16차)", async () => {
    const [settings, trust] = [join(proj, ".gemini", "settings.json"), join(gemini, "trustedFolders.json")];
    await put(join(gemini, "GEMINI.md"), "전역 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다. @../shared.md\n");
    await put(join(root, "home", "shared.md"), "전역 지침의 폴더 밖에 둔 글\n");
    await put(join(root, "home", "top.marker"), "");
    await put(trust, json({ [proj]: "TRUST_FOLDER" }));
    const seen = async () => {
      const facts = await scanGeminiSetup(input);
      return [facts.globalInstructions, projectOf(facts, proj).globalInstructions].map((set) => set && `${set.loading} ${set.files.length}`);
    };
    await put(settings, json({ context: { memoryBoundaryMarkers: ["top.marker"] } }));
    expect(await seen()).toEqual(["known 1", "known 2"]);
    // 이름은 시스템 설정이 정해 확실하고, 경계는 읽지 못한 프로젝트 설정이 정했을 수 있다
    await put(join(root, "system", "settings.json"), json({ context: { fileName: "GEMINI.md" } }));
    const open = await seal(settings);
    expect(await seen()).toEqual(["known 1", "more 1"]);
    const reopen = await seal(trust);
    expect(await seen()).toEqual(["known 1", "more 1"]);
    // 폴더 밖을 가져오는 글이 없으면 경계가 무엇이든 같다
    await put(join(gemini, "GEMINI.md"), "전역 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n");
    expect(await seen()).toEqual(["known 1", null]);
    await reopen();
    expect(await seen()).toEqual(["known 1", null]);
    await open();
  });

  it("프로젝트의 설정이나 신뢰를 읽지 못하면, 아직 읽지 않은 전역 지침이 있을 때만 그 프로젝트에 더 실릴 수 있다고 본다(짝 16차)", async () => {
    const [settings, trust] = [join(proj, ".gemini", "settings.json"), join(gemini, "trustedFolders.json")];
    await put(join(gemini, "GEMINI.md"), "기본 전역 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n");
    await put(join(gemini, "AGENTS.md"), "프로젝트가 더한 전역 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n");
    await put(settings, json({ context: { fileName: "AGENTS.md" } }));
    await put(trust, json({ [proj]: "TRUST_FOLDER" }));
    const seen = async () => {
      const facts = await scanGeminiSetup(input);
      const own = projectOf(facts, proj).globalInstructions;
      return [facts.globalInstructions.loading, own && `${own.loading} ${own.files.length}`];
    };
    expect(await seen()).toEqual(["known", "known 2"]);
    for (const file of [settings, trust]) {
      const open = await seal(file);
      expect(await seen(), file).toEqual(["known", "more 1"]);
      await open();
    }
    // 상태 파일(JSON)은 지침이 아니다. 신뢰를 몰라도 설정을 읽었으면 그 이름의 파일만 본다
    await rm(join(gemini, "AGENTS.md"));
    await put(join(gemini, "projects.json"), json({ projects: {} }));
    for (const file of [settings, trust]) {
      const open = await seal(file);
      expect(await seen(), file).toEqual(["known", null]);
      await open();
    }
    await put(join(gemini, "OTHER.md"), "싣지 않는 글\n");
    const open = await seal(trust);
    expect(await seen()).toEqual(["known", null]);
    await open();
    const reopen = await seal(settings);
    expect(await seen()).toEqual(["known", "more 1"]);
    await reopen();
    expect(await seen()).toEqual(["known", null]);
  });

  it("프로젝트가 프로젝트 밖의 전역 지침을 덮어썼는지 모르면 확실히 실리는 것만 낸다. 더 실릴 수 있는 것이 이미 읽은 글뿐이면 some이다. 작업 폴더를 모르는 세션을 위해 어느 폴더에서든 실리는 것도 낸다(짝 17차)", async () => {
    const files = { user: join(gemini, "settings.json"), project: join(proj, ".gemini", "settings.json"), trust: join(gemini, "trustedFolders.json"), system: join(root, "system", "settings.json") };
    const named = (fileName: string) => json({ context: { fileName } });
    const shown = (set: InstructionSet | null) => set && [set.loading, ...set.files.map((file) => basename(file.path, ".md"))].join(" ");
    /** 프로젝트 밖, 그 프로젝트, 어느 폴더에서든 */
    const seen = async (locked?: string) => {
      const open = locked === undefined ? null : await seal(locked);
      const facts = await scanGeminiSetup(input);
      await open?.();
      return [facts.globalInstructions, projectOf(facts, proj).globalInstructions, facts.globalsAnywhere].map(shown);
    };
    for (const name of ["GEMINI", "ON"]) await put(join(gemini, `${name}.md`), `${name}의 전역 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n`);
    await put(files.user, named("ON.md"));
    await put(files.project, named("OFF.md"));
    await put(files.trust, json({ [proj]: "TRUST_FOLDER" }));
    expect(await seen()).toEqual(["known ON GEMINI", "known GEMINI", "some GEMINI"]);
    for (const file of [files.project, files.trust]) expect([file, ...(await seen(file))]).toEqual([file, "known ON GEMINI", "some GEMINI", "some GEMINI"]);
    // 프로젝트 밖의 이름을 몰라도 프로젝트 설정이 정한 이름은 확실하다
    expect(await seen(files.user)).toEqual(["more GEMINI", "known GEMINI", "more GEMINI"]);

    // 전역 지침 폴더에 프로젝트 밖에서 싣지 않는 글이 있으면 그것이 실릴 수도 있다
    await put(join(gemini, "OFF.md"), "OFF의 전역 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n");
    expect(await seen()).toEqual(["known ON GEMINI", "known OFF GEMINI", "more GEMINI"]);
    for (const file of [files.project, files.trust]) expect([file, ...(await seen(file))]).toEqual([file, "known ON GEMINI", "more GEMINI", "more GEMINI"]);
    await rm(join(gemini, "OFF.md"));

    // 이름을 정하지 않은 프로젝트에서는 신뢰를 몰라도 프로젝트 밖과 같다
    await put(files.project, json({}));
    expect([await seen(), await seen(files.trust)]).toEqual([["known ON GEMINI", null, "some GEMINI"], ["known ON GEMINI", null, "some GEMINI"]]);
    expect(await seen(files.project)).toEqual(["known ON GEMINI", "some GEMINI", "some GEMINI"]);

    // 시스템 설정이 정한 이름은 프로젝트가 덮지 못하고, 기본 이름은 늘 실린다
    await put(files.system, named("ON.md"));
    expect(await seen(files.project)).toEqual(["known ON GEMINI", null, null]);
    await rm(files.system);
    await rm(files.user);
    await rm(join(gemini, "ON.md"));
    expect(await seen(files.project)).toEqual(["known GEMINI", null, null]);
  });

  it("지침을 정하지 않는 프로젝트 설정은 전역 지침을 바꾸지 않아, 다른 설정을 읽지 못해도 프로젝트 밖과 같다. 이름이 확실하면 경계를 몰라도 그 이름의 전역 지침은 실린다(짝 16차)", async () => {
    for (const name of ["GEMINI.md", "AGENTS.md"]) await put(join(gemini, name), `${name}의 전역 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다. @../shared.md\n`);
    await put(join(root, "home", "shared.md"), "전역 지침의 폴더 밖에 둔 글\n");
    await put(join(gemini, "trustedFolders.json"), json({ [proj]: "TRUST_FOLDER", [other]: "TRUST_FOLDER" }));
    await put(join(gemini, "settings.json"), json({ context: { memoryBoundaryMarkers: [] } }));
    await put(join(proj, ".gemini", "settings.json"), json({ context: { loadMemoryFromIncludeDirectories: true }, mcpServers: {} }));
    await put(join(other, ".gemini", "settings.json"), json({ context: { fileName: "AGENTS.md" } }));
    const seen = async () => {
      const facts = await scanGeminiSetup(input);
      return [facts.globalInstructions, projectOf(facts, proj).globalInstructions, projectOf(facts, other).globalInstructions].map((set) => set && `${set.loading} ${set.files.length}`);
    };
    expect(await seen()).toEqual(["known 1", null, "known 2"]);
    const open = await seal(join(gemini, "settings.json"));
    // 사용자 설정이 경계를 정했을 수 있어, 폴더 밖의 가져오기를 따르는지 모른다. 그래도 other에서 AGENTS.md가 실리는 것은 확실하다
    expect(await seen()).toEqual(["more 1", null, "more 2"]);
    await open();
  });

  it("전역 지침의 가져오기는 제미나이의 경계 안만 따른다. 경계는 위로 .git이 있는 폴더, 없으면 그 지침의 폴더다(짝 검토 2차 필수 6)", async () => {
    const long = "가져온 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n".repeat(20);
    await put(join(gemini, "GEMINI.md"), "@../outside.md\n@sub/inside.md\n@~/home-note.md\n");
    await put(join(home, "outside.md"), long);
    await put(join(gemini, "sub", "inside.md"), long);
    await put(join(home, "home-note.md"), long);
    let facts = await scanGeminiSetup(input);
    expect(facts.globalInstructions.files.map((file) => file.path.replace(/\\/g, "/").split("/").slice(-2).join("/"))).toEqual([".gemini/GEMINI.md", "sub/inside.md"]);
    // 홈 폴더가 깃 저장소면 경계가 홈이라 홈 안의 파일을 가져온다. ~는 풀지 않는다
    await put(join(home, ".git", "HEAD"), "ref: refs/heads/main\n");
    facts = await scanGeminiSetup(input);
    expect(facts.globalInstructions.files.map((file) => file.path.replace(/\\/g, "/").split("/").pop())).toEqual(["GEMINI.md", "outside.md", "inside.md"]);
  });

  it("가져오기 경로는 제미나이처럼 빈칸에서 끝난다. 역빗금으로 빈칸을 잇지 않고, .·/·영문자로 시작해야 한다(짝 검토 3차 필수 5)", async () => {
    const long = "가져온 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n".repeat(20);
    await put(join(gemini, "GEMINI.md"), "@./extra\\ guide.md\n@~note.md\n@_under.md\n");
    await put(join(gemini, "extra guide.md"), long);
    await put(join(gemini, "~note.md"), long);
    await put(join(gemini, "_under.md"), long);
    const facts = await scanGeminiSetup(input);
    expect(facts.globalInstructions.files.map((file) => file.path.replace(/\\/g, "/").split("/").pop())).toEqual(["GEMINI.md"]);
  });

  it("프로젝트를 연결 경로로 열어도 실제 경로가 경계 안인 가져오기는 따른다(짝 검토 3차 필수 5)", async () => {
    const alias = join(root, "work", "proj-alias");
    await linkDir(proj, alias);
    await put(join(gemini, "trustedFolders.json"), json({ [proj]: "TRUST_FOLDER" }));
    await put(join(proj, "GEMINI.md"), `@${join(proj, "extra.md")}\n`);
    await put(join(proj, "extra.md"), "가져온 프로젝트 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n");
    const facts = await scanGeminiSetup({ ...input, cwds: [alias] });
    const scanned = facts.projects.filter((project) => project.scanned);
    expect(scanned.map((project) => [project.trusted, project.instructions.files.length])).toEqual([[true, 2]]);
  });

  it("경계 표지는 연결을 따라가지 않고 보고, 네트워크를 가리키는 표지는 조회하지 않는다(짝 검토 3차 필수 6)", async () => {
    const probed: string[] = [];
    const ops = {
      reachesNetwork: async (path: string) => path.endsWith("remote-marker"),
      exists: async (path: string) => {
        probed.push(path);
        return path.endsWith(".git");
      },
    };
    const start = join(root, "a", "b");
    expect(await importBoundary(start, ["remote-marker"], ops)).toBe(start);
    expect(probed.filter((path) => path.endsWith("remote-marker"))).toEqual([]);
    expect(await importBoundary(start, [".git"], ops)).toBe(start);
    expect(await importBoundary(start, [], ops)).toBe(start);
  });

  it("가져오기는 다섯 단계까지 따른다(제미나이의 maxDepth 5)", async () => {
    const line = (n: number) => `단계 ${n}의 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n`;
    await put(join(gemini, "GEMINI.md"), `${line(0)}@h1.md\n`);
    for (let depth = 1; depth <= 6; depth++) await put(join(gemini, `h${depth}.md`), `${line(depth)}@h${depth + 1}.md\n`);
    const facts = await scanGeminiSetup(input);
    expect(facts.globalInstructions.files.map((file) => file.path.replace(/\\/g, "/").split("/").pop()).sort()).toEqual(["GEMINI.md", "h1.md", "h2.md", "h3.md", "h4.md", "h5.md"]);
  });

  it("신뢰 규칙의 폴더와 프로젝트 폴더는 연결을 푼 실제 경로로 견준다(짝 검토 2차 필수 7)", async () => {
    const alias = join(root, "work", "proj-alias");
    await linkDir(proj, alias);
    await put(join(proj, "GEMINI.md"), "프로젝트 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n");
    await put(join(gemini, "trustedFolders.json"), json({ [alias]: "TRUST_FOLDER" }));
    let facts = await scanGeminiSetup(input);
    expect(projectOf(facts, proj)).toMatchObject({ trusted: true });
    expect(projectOf(facts, proj).instructions.files).toHaveLength(1);
    // 기록의 작업 폴더가 연결 쪽이어도 실제 폴더에 준 규칙으로 신뢰한다
    await put(join(gemini, "trustedFolders.json"), json({ [proj]: "TRUST_FOLDER" }));
    facts = await scanGeminiSetup({ ...input, cwds: [alias] });
    expect(facts.projects.filter((project) => project.scanned).map((project) => project.trusted)).toEqual([true]);
  });

  it("지침 이름과 신뢰를 정하는 설정을 읽지 못하면 어디까지 확실한지 가른다. 신뢰한 폴더의 GEMINI.md는 확실히 실리고, 신뢰를 모르는 폴더는 모른다(짝 15차)", async () => {
    const [settings, trust, system] = [join(gemini, "settings.json"), join(gemini, "trustedFolders.json"), join(root, "system", "settings.json")];
    for (const dir of [gemini, proj, other]) for (const name of ["GEMINI.md", "NOTES.md"]) await put(join(dir, name), `${name}의 지침은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n`);
    const seen = async () => {
      const facts = await scanGeminiSetup(input);
      return [facts.globalInstructions, ...[proj, other].map((path) => projectOf(facts, path).instructions)].map((set) => `${set.loading} ${set.files.length}`);
    };
    const named = json({ context: { fileName: "NOTES.md" } });
    await put(settings, named);
    await put(trust, json({ [proj]: "TRUST_FOLDER" }));
    expect(await seen()).toEqual(["known 2", "known 2", "known 0"]);
    // 사용자나 시스템 설정을 읽지 못했으면 더한 이름을 모르고, 신뢰 기능을 껐을 수 있어 규칙에 없는 폴더도 모른다
    for (const file of [settings, system]) {
      const before = file === settings ? named : json({});
      await put(file, "{ 깨진 설정");
      expect(await seen(), file).toEqual(["more 1", "more 1", "unknown 0"]);
      await put(file, before);
      const open = await seal(file);
      expect(await seen(), file).toEqual(["more 1", "more 1", "unknown 0"]);
      await open();
    }
    expect(await seen()).toEqual(["known 2", "known 2", "known 0"]);
    // 규칙 파일을 읽지 못했으면 어느 폴더를 신뢰하는지 모른다. 신뢰 기능을 껐으면 규칙은 상관없다
    const open = await seal(trust);
    expect(await seen()).toEqual(["known 2", "unknown 0", "unknown 0"]);
    await open();
    await put(trust, json({ [proj]: "MAYBE" }));
    expect(await seen()).toEqual(["known 2", "unknown 0", "unknown 0"]);
    await put(settings, json({ security: { folderTrust: { enabled: false } } }));
    expect(await seen()).toEqual(["known 1", "known 1", "known 1"]);
    // 읽은 층이 신뢰 기능을 껐어도 위의 층을 읽지 못했으면 다시 켰을 수 있다
    await put(system, "{ 깨진 설정");
    expect(await seen()).toEqual(["more 1", "unknown 0", "unknown 0"]);
    await put(system, json({}));
    // 프로젝트의 설정 하나를 읽지 못했으면 그 프로젝트에 더한 이름만 모른다
    await put(join(proj, ".gemini", "settings.json"), "{ 깨진 설정");
    expect(await seen()).toEqual(["known 1", "more 1", "known 1"]);
  });

  it("신뢰를 몰라도 신뢰한다고 쳐서 실을 글이 없는 폴더는 지침이 없는 것이 확실하다. 그 폴더의 설정이 다른 이름을 더했을 수 있으면 모른다(짝 15차)", async () => {
    await put(join(gemini, "trustedFolders.json"), "{ 깨진 목록");
    const seen = async (cwds = input.cwds) => (await scanGeminiSetup({ ...input, cwds })).projects.map(({ trusted, settingsStatus, instructions }) => ({ trusted, settingsStatus, loading: instructions.loading, files: instructions.files.length }));
    const [none, maybe] = (["known", "unknown"] as const).map((loading) => ({ trusted: false, settingsStatus: null, loading, files: 0 }));
    expect(await seen()).toEqual([none, none]);
    // 빈 글과 전역 지침 파일 자체(그 폴더에서 연 세션)는 실려도 전용 지침이 아니다
    await put(join(gemini, "GEMINI.md"), "전역 지침\n");
    await put(join(proj, "GEMINI.md"), " \n\n");
    expect(await seen([proj, gemini])).toEqual([none, none]);
    // 실을 글이 있으면 실리는지 모른다. 그 폴더의 설정이 더한 이름도 본다
    await put(join(proj, "GUIDE.md"), "전용 지침\n");
    expect(await seen()).toEqual([none, none]);
    await put(join(proj, ".gemini", "settings.json"), json({ context: { fileName: "GUIDE.md" } }));
    expect(await seen()).toContainEqual(maybe);
    expect(await seen()).toContainEqual(none);
    // 그 폴더의 설정이나 지침을 읽지 못해도 모른다. 신뢰를 모르는 폴더의 깨진 설정은 고칠 곳으로 알리지 않는다
    await rm(join(proj, "GUIDE.md"));
    expect(await seen()).toEqual([none, none]);
    await put(join(proj, ".gemini", "settings.json"), "{ 깨진 설정");
    expect(await seen()).toContainEqual(maybe);
    expect((await scanGeminiSetup(input)).problems.map((problem) => problem.path)).toEqual([join(gemini, "trustedFolders.json")]);
    await rm(join(proj, ".gemini", "settings.json"));
    const open = await seal(join(proj, "GEMINI.md"));
    expect(await seen()).toContainEqual(maybe);
    await open();
    expect(await seen()).toEqual([none, none]);
  });

  it("설정을 읽지 못하면 가져오기의 경계도 몰라, 어느 경계로도 실리는 그 폴더 안의 것만 따른다(짝 15차)", async () => {
    await put(join(gemini, "GEMINI.md"), "@./inside.md @../outside.md\n");
    await put(join(gemini, "inside.md"), "안의 지침\n");
    await put(join(home, "outside.md"), "밖의 지침\n");
    await put(join(home, ".git", "HEAD"), "ref: refs/heads/main\n");
    const names = async () => (await scanGeminiSetup(input)).globalInstructions.files.map((file) => file.path.replace(/\\/g, "/").split("/").pop());
    expect(await names()).toEqual(["GEMINI.md", "inside.md", "outside.md"]);
    await put(join(gemini, "settings.json"), "{ 깨진 설정");
    expect(await names()).toEqual(["GEMINI.md", "inside.md"]);
  });

  it("풀리지 않는 설정과 신뢰 규칙은 문제로 적고, 안전 설정은 모른다고 낸다", async () => {
    await put(join(gemini, "settings.json"), "{ 깨진 설정");
    await put(join(gemini, "trustedFolders.json"), json({ [proj]: "MAYBE" }));
    await put(join(root, "system", "settings.json"), "[1, 2]");
    const facts = await scanGeminiSetup(input);
    expect([facts.settings, facts.trustedFolders]).toEqual(["unparsable", "unparsable"]);
    expect(facts.safety).toEqual({ approvalMode: null, sandbox: null, shellAutoApproved: null });
    expect(projectOf(facts, proj)).toMatchObject({ trusted: false, safety: null });
    expect(facts.problems.map((problem) => [problem.owner, problem.place])).toEqual(
      expect.arrayContaining([
        ["user", "~/.gemini/settings.json"],
        ["user", "~/.gemini/trustedFolders.json"],
        ["managed", null],
      ]),
    );
    expect(facts.problems).toHaveLength(3);
  });
});
