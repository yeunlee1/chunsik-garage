// 제미나이 셋팅 스캐너를 임시 홈 폴더로 시험한다. 사용자·시스템 층, 작업 폴더 신뢰, 승인·샌드박스·셸 자동 허용, 지침 이름, MCP 서버와 비밀값, 문제와 그 위치(설계 10, 「0.4.0에서 정한 것」)
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizePath } from "../../src/adapters/claude/locate.ts";
import { geminiServerRecordName, importBoundary, scanGeminiSetup, type GeminiScanInput } from "../../src/scan/gemini.ts";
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

  it("사용자 서버도 신뢰한 프로젝트마다 켜짐을 본다. 프로젝트 설정의 거르개가 끄거나 켠다(짝 12차)", async () => {
    await put(join(gemini, "settings.json"), json({ mcpServers: { ctx: { command: "x" }, off: { command: "y" } }, mcp: { excluded: ["off"] } }));
    await put(join(gemini, "trustedFolders.json"), json({ [proj]: "TRUST_FOLDER" }));
    const places = async () => Object.fromEntries((await scanGeminiSetup(input)).mcpServers.map((server) => [server.name, [server.enabled, server.enabledPlaces]]));
    expect(await places()).toEqual({ ctx: [true, { outside: true, except: [] }], off: [false, { outside: false, except: [] }] });
    // 뒤의 층이 정한 목록이 이겨, 그 프로젝트에서는 ctx가 꺼지고 off가 켜진다
    const swap = json({ mcp: { excluded: ["ctx"] }, mcpServers: { own: { command: "z" } } });
    await put(join(proj, ".gemini", "settings.json"), swap);
    const here = normalizePath(proj);
    expect(await places()).toEqual({ ctx: [true, { outside: true, except: [here] }], off: [true, { outside: false, except: [here] }], own: [true, { outside: false, except: [here] }] });
    // 신뢰하지 않은 프로젝트의 설정은 듣지 않는다
    await put(join(gemini, "trustedFolders.json"), json({ [proj]: "DO_NOT_TRUST" }));
    expect(await places()).toEqual({ ctx: [true, { outside: true, except: [] }], off: [false, { outside: false, except: [] }] });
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
    expect(facts.globalInstructions.files.map((file) => file.path.replace(/\\/g, "/").split("/").pop())).toEqual(["GEMINI.md", "inside.md", "outside.md"]);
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
      const files = file === settings ? 1 : 2;
      expect(await seen(), file).toEqual([`more ${files}`, `more ${files}`, "unknown 0"]);
      await put(file, before);
      const open = await seal(file);
      expect(await seen(), file).toEqual([`more ${files}`, `more ${files}`, "unknown 0"]);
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
