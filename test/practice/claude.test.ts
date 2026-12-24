// Claude Code 어댑터(부모 세션 연결 변수 정리, 버전·로그인·관리 정책 확인과 판단, 시작 이벤트의 권한 모드 확인, 계획의 MCP·훅·접속 경로 사실)를 가짜 실행 경계로 시험한다
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_PERMISSION_MODE, claudeAuth, claudeEnv, claudeManaged, claudePolicyQuery, claudeVersion, judgeClaudePolicy, runClaudeItem, VERIFIED_CLAUDE_VERSIONS, type ClaudeAuth, type ClaudeManaged } from "../../src/practice/claude.ts";
import type { Runner } from "../../src/practice/codex.ts";
import { claudeEndpoint, readLocalFacts, unsupportedReason, type PlanEnvironment } from "../../src/practice/plan.ts";
import type { ManagedResult, ManagedSpec } from "../../src/practice/process.ts";
import type { PlanRecord } from "../../src/practice/types.ts";
import { makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

let home: string;
beforeEach(async () => {
  home = await makeTemp("aq-practice-claude-");
});
afterEach(async () => removeTemp(home));

const result = (over: Partial<ManagedResult> = {}): ManagedResult => ({
  outcome: "exited", spawnError: null, pid: 1, startedAtMs: 0, exit: { code: 0, signal: null, atMs: 0 }, closed: true, closeAtMs: 0, stdout: "", stderr: "", limitReached: false, truncated: false,
  outputIncomplete: false, externalChildren: "none_observed", signals: 0, killed: false, unreaped: false, stdinError: null, callbackError: null, ...over,
});
const exitCode = (code: number): Partial<ManagedResult> => ({ exit: { code, signal: null, atMs: 0 } });

/** 시험용 계정 값. 판단에 쓰지 않는 칸(주소·조직)은 결과에 남으면 안 된다 */
const AUTH = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max", email: "fixture@example.invalid", orgName: "Fixture Org", orgId: "org-fixture", configDirectory: "C:\\aq-fixture\\home\\.claude" };
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
/** 레지스트리 정책 값이 두 곳 다 없을 때 Windows PowerShell이 내는 답 */
const NO_REGISTRY = "HKLM missing\r\nHKCU missing\r\n";

/** 정책 확인의 자식 실행(버전·로그인·레지스트리 조회 PowerShell)에 정해 둔 답을 돌려주는 가짜 실행 경계 */
function policyRunner(answers: { version?: ManagedResult; auth?: ManagedResult; registry?: ManagedResult } = {}, specs: ManagedSpec[] = []): Runner {
  return async (spec) => {
    specs.push(spec);
    if (spec.args[0] === "--version") return answers.version ?? result({ stdout: "2.1.335 (Claude Code)\n" });
    if (spec.args[0] === "auth") return answers.auth ?? result({ stdout: JSON.stringify(AUTH) });
    if (spec.command.endsWith("powershell.exe")) return answers.registry ?? result({ stdout: NO_REGISTRY });
    throw new Error("unexpected child " + spec.command);
  };
}
const registry = (stdout: string, over: Partial<ManagedResult> = {}): ManagedResult => result({ stdout, ...over });

const PARENT_ENV = {
  PATH: "C:\\aq-fixture\\bin",
  ANTHROPIC_MODEL: "fixture-model",
  CLAUDE_CONFIG_DIR: "C:\\aq-fixture\\home\\.claude",
  CLAUDE_CODE_USE_BEDROCK: "0",
  CLAUDECODE: "1",
  CLAUDE_CODE_ENTRYPOINT: "cli",
  CLAUDE_CODE_SESSION_ID: "parent-session",
  CLAUDE_CODE_REMOTE_SESSION_ID: "remote-parent",
  CLAUDE_CODE_CHILD_SESSION: "1",
  CLAUDE_CODE_MESSAGING_SOCKET: "\\\\.\\pipe\\fixture",
  CLAUDE_CODE_MESSAGING_TOKEN: "fixture-token",
  CLAUDE_PID: "42",
  CLAUDE_EFFORT: "max",
  ORCA_TAB_ID: "tab-fixture",
  ORCA_AGENT_HOOK_TOKEN: "hook-token",
  ORCA_CLAUDE_AGENT_VIEW_PLUGIN_DIR: "C:\\aq-fixture\\orca\\agent-view",
  CLAUDE_CODE_PLUGIN_DIRS: "C:\\aq-fixture\\orca\\agent-view;C:\\aq-fixture\\my-plugins",
};

describe("시험 세션 환경", () => {
  it("부모 Claude 세션과 Orca의 연결 정보를 빼고, 평소 설정 변수와 사용자가 넣은 플러그인 폴더는 둔다", () => {
    const env = claudeEnv(PARENT_ENV);
    expect(env).toEqual({
      PATH: "C:\\aq-fixture\\bin",
      ANTHROPIC_MODEL: "fixture-model",
      CLAUDE_CONFIG_DIR: "C:\\aq-fixture\\home\\.claude",
      CLAUDE_CODE_USE_BEDROCK: "0",
      CLAUDE_CODE_PLUGIN_DIRS: "C:\\aq-fixture\\my-plugins",
    });
  });

  it("Windows처럼 대소문자가 섞인 이름도 빼고, 실행기 폴더만 있던 플러그인 목록은 변수째 뺀다", () => {
    expect(claudeEnv({ ClaudeCode: "1", orca_tab_id: "x", Path: "C:\\bin", CLAUDE_CODE_PLUGIN_DIRS: "c:\\AQ-FIXTURE\\orca\\agent-view", ORCA_CLAUDE_AGENT_VIEW_PLUGIN_DIR: "C:\\aq-fixture\\orca\\agent-view" })).toEqual({ Path: "C:\\bin" });
  });

  it("실행기 폴더는 구분자·끝 구분자·따옴표가 달라도 같은 폴더로 보고 뺀다", () => {
    const env = claudeEnv({ ORCA_CLAUDE_AGENT_VIEW_PLUGIN_DIR: "C:/aq-fixture/orca/agent-view/", CLAUDE_CODE_PLUGIN_DIRS: "\"C:\\aq-fixture\\orca\\agent-view\\\";C:\\aq-fixture\\orca\\agent-view-2" });
    expect(env).toEqual({ CLAUDE_CODE_PLUGIN_DIRS: "C:\\aq-fixture\\orca\\agent-view-2" });
  });
});

describe("버전·로그인·관리 정책 읽기", () => {
  it("버전은 숫자 꼴과 미리 보기 꼬리까지 읽고, 실패하면 null이다", async () => {
    expect(await claudeVersion("C:/fixture/claude.exe", {}, policyRunner())).toBe("2.1.335");
    expect(await claudeVersion("C:/fixture/claude.exe", {}, policyRunner({ version: result({ stdout: "2.1.335-preview.1 (Claude Code)\n" }) }))).toBe("2.1.335-preview.1");
    expect(await claudeVersion("C:/fixture/claude.exe", {}, policyRunner({ version: result({ ...exitCode(1), stdout: "2.1.335" }) }))).toBeNull();
    expect(await claudeVersion("C:/fixture/claude.exe", {}, policyRunner({ version: result({ stdout: "unknown" }) }))).toBeNull();
  });

  it("로그인은 판단에 쓰는 네 칸만 읽고, 계정 주소·조직은 결과에 남기지 않는다", async () => {
    const auth = await claudeAuth("C:/fixture/claude.exe", {}, policyRunner());
    expect(auth).toEqual({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });
    expect(JSON.stringify(auth)).not.toMatch(/fixture@|Fixture Org|org-fixture|aq-fixture/);
  });

  it("모르는 값은 other, 로그아웃 답은 종료 코드와 관계없이 읽고, JSON이 아니면 null이다", async () => {
    const odd = policyRunner({ auth: result({ stdout: JSON.stringify({ loggedIn: true, authMethod: "C:\\secret", apiProvider: "x", subscriptionType: "y" }) }) });
    expect(await claudeAuth("c", {}, odd)).toEqual({ loggedIn: true, authMethod: "other", apiProvider: "other", subscriptionType: "other" });
    const out = policyRunner({ auth: result({ ...exitCode(1), stdout: JSON.stringify({ loggedIn: false, authMethod: "none" }) }) });
    expect(await claudeAuth("c", {}, out)).toMatchObject({ loggedIn: false });
    expect(await claudeAuth("c", {}, policyRunner({ auth: result({ stdout: "Not logged in" }) }))).toBeNull();
    expect(await claudeAuth("c", {}, policyRunner({ auth: result({ outcome: "timeout", exit: null }) }))).toBeNull();
  });

  it("로그인했는데 방식·제공자 칸이 없거나 claude.ai 로그인의 요금제 칸이 없으면 지원 밖이 아니라 읽지 못한 것이다", async () => {
    const auth = (body: object) => claudeAuth("c", {}, policyRunner({ auth: result({ stdout: JSON.stringify(body) }) }));
    expect(await auth({ loggedIn: true, apiProvider: "firstParty", subscriptionType: "max" })).toBeNull();
    expect(await auth({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" })).toBeNull();
    expect(await auth({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" })).toBeNull();
    // API 키 로그인에는 요금제 칸이 없어도 된다(로그인 방식으로 미지원이 된다)
    expect(await auth({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" })).toEqual({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", subscriptionType: "other" });
  });

  it("관리 정책 폴더의 세 위치를 보고, 레지스트리 두 곳은 고정 경로 Windows PowerShell 한 번으로 있음·없음·못 읽음을 가른다", async () => {
    const folder = join(home, "policy");
    const specs: ManagedSpec[] = [];
    const env = { CLAUDE_CODE_MANAGED_SETTINGS_PATH: folder, CLAUDECODE: "1" };
    expect(await claudeManaged(env, policyRunner({}, specs), "C:\\Windows")).toEqual({ settingsFile: "missing", settingsFolder: "missing", mcpFile: "missing", registryMachine: "missing", registryUser: "missing" });
    expect(specs).toHaveLength(1);
    expect(specs[0]!.command).toBe(POWERSHELL);
    expect(specs[0]!.args.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
    expect(specs[0]!.args[4]).toContain("OpenSubKey('SOFTWARE\\Policies\\ClaudeCode')");
    expect(specs[0]!.args[4]).toContain("GetValue('Settings')");
    expect(specs[0]!.env?.CLAUDECODE).toBeUndefined();
    await put(join(folder, "managed-settings.json"), "{}");
    await put(join(folder, "managed-settings.d", "10.json"), "{}");
    const found = await claudeManaged(env, policyRunner({ registry: registry("HKLM present\nHKCU unreadable\n") }));
    expect(found).toEqual({ settingsFile: "present", settingsFolder: "present", mcpFile: "missing", registryMachine: "present", registryUser: "unreadable" });
  });

  it("레지스트리 조회가 실패했거나 출력을 끝까지 받지 못했거나 답의 꼴이 다르면(빠짐·겹침·다른 줄) 두 곳 다 읽지 못한 것이다", async () => {
    const env = { CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, "policy") };
    const both = async (answer: ManagedResult) => {
      const managed = await claudeManaged(env, policyRunner({ registry: answer }));
      return [managed.registryMachine, managed.registryUser];
    };
    const unreadable = ["unreadable", "unreadable"];
    expect(await both(registry("", { outcome: "spawn_failed", exit: null }))).toEqual(unreadable);
    expect(await both(registry(NO_REGISTRY, exitCode(1)))).toEqual(unreadable);
    // 종료 코드가 0이어도 출력 통로가 남았거나 잘렸으면 빠진 줄이 있을 수 있다
    for (const cut of [{ outputIncomplete: true }, { truncated: true }, { limitReached: true }]) expect(await both(registry(NO_REGISTRY, cut))).toEqual(unreadable);
    expect(await both(registry("HKLM missing\n"))).toEqual(unreadable);
    expect(await both(registry("HKLM missing\nHKLM present\nHKCU missing\n"))).toEqual(unreadable);
    expect(await both(registry("HKLM missing\nHKCU missing\nWARNING: fixture\n"))).toEqual(unreadable);
    expect(await both(registry("hklm missing\nHKCU missing\n"))).toEqual(unreadable);
    expect(await both(registry("HKCU missing\nHKLM missing"))).toEqual(["missing", "missing"]);
  });
});

const AUTH_OK: ClaudeAuth = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" };
const NONE: ClaudeManaged = { settingsFile: "missing", settingsFolder: "missing", mcpFile: "missing", registryMachine: "missing", registryUser: "missing" };

describe("판단", () => {
  it("확인한 조합(claude.ai 로그인·직접 연결·Pro·Max·관리 정책 없음)은 지원하고 요약에 권한 인수를 남긴다", () => {
    for (const plan of ["pro", "max"]) {
      const judged = judgeClaudePolicy({ version: VERIFIED_CLAUDE_VERSIONS[0]!, auth: { ...AUTH_OK, subscriptionType: plan }, managed: NONE });
      expect(judged).toMatchObject({ supported: true, reasons: [], warnings: [], summary: { permissionMode: CLAUDE_PERMISSION_MODE, permissionPrompts: "none", subscriptionType: plan } });
    }
  });

  it("확인한 버전보다 높으면 경고만, 낮거나 꼴이 다르면 미지원이다", () => {
    expect(judgeClaudePolicy({ version: "2.1.400", auth: AUTH_OK, managed: NONE })).toMatchObject({ supported: true, warnings: ["claude_version_unverified"] });
    expect(judgeClaudePolicy({ version: "2.2.0", auth: AUTH_OK, managed: NONE }).supported).toBe(true);
    expect(judgeClaudePolicy({ version: "3.0.0", auth: AUTH_OK, managed: NONE }).supported).toBe(true);
    expect(judgeClaudePolicy({ version: "2.1.334", auth: AUTH_OK, managed: NONE }).reasons).toEqual(["claude_version_too_old"]);
    expect(judgeClaudePolicy({ version: "1.9.999", auth: AUTH_OK, managed: NONE }).reasons).toEqual(["claude_version_too_old"]);
  });

  it("실기기로 응시한 2.1.336도 확인한 버전이라 경고가 없다", () => {
    expect(VERIFIED_CLAUDE_VERSIONS).toEqual(expect.arrayContaining(["2.1.335", "2.1.336"]));
    expect(judgeClaudePolicy({ version: "2.1.336", auth: AUTH_OK, managed: NONE })).toMatchObject({ supported: true, reasons: [], warnings: [] });
  });

  it("미리 보기 버전은 확인한 버전으로 보지 않는다(같은 번호면 그보다 앞, 높은 번호면 경고)", () => {
    expect(judgeClaudePolicy({ version: "2.1.335-preview.1", auth: AUTH_OK, managed: NONE }).reasons).toEqual(["claude_version_too_old"]);
    expect(judgeClaudePolicy({ version: "2.1.336-beta", auth: AUTH_OK, managed: NONE })).toMatchObject({ supported: true, warnings: ["claude_version_unverified"] });
  });

  it("로그인 없음·다른 로그인 방식·다른 제공자·팀과 기업 요금제·관리 정책은 미지원이다", () => {
    const reasons = (auth: Partial<ClaudeAuth>, managed: Partial<ClaudeManaged> = {}) => judgeClaudePolicy({ version: "2.1.335", auth: { ...AUTH_OK, ...auth }, managed: { ...NONE, ...managed } }).reasons;
    expect(reasons({ loggedIn: false, authMethod: "none", subscriptionType: "other" })).toEqual(["not_logged_in"]);
    expect(reasons({ authMethod: "api_key" })).toEqual(["sign_in_unverified"]);
    expect(reasons({ apiProvider: "bedrock" })).toEqual(["sign_in_unverified"]);
    expect(reasons({ subscriptionType: "team" })).toEqual(["plan_unverified"]);
    expect(reasons({ subscriptionType: "enterprise" })).toEqual(["plan_unverified"]);
    expect(reasons({ subscriptionType: "other" })).toEqual(["plan_unverified"]);
    expect(reasons({}, { registryUser: "present" })).toEqual(["managed_settings_present"]);
    expect(reasons({}, { mcpFile: "present", registryMachine: "unreadable" })).toEqual(["managed_settings_present"]);
    expect(reasons({}, { settingsFolder: "unreadable" })).toEqual(["managed_settings_unreadable"]);
  });
});

const PLAN = { conditions: { executable: { path: "C:\\aq-fixture\\bin\\claude.exe" } } } as unknown as PlanRecord;

describe("정책 조회", () => {
  it("동의 뒤 버전·로그인·관리 정책을 차례로 묻고, 요약에는 분류값만 남기며 부모 세션 변수는 넘기지 않는다", async () => {
    const specs: ManagedSpec[] = [];
    const query = claudePolicyQuery({ env: { ...PARENT_ENV, CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, "policy") }, run: policyRunner({}, specs) });
    const answer = await query(PLAN);
    expect(answer).toEqual({ status: "ok", version: "2.1.335", summary: { permissionMode: "acceptEdits", permissionPrompts: "none", version: "2.1.335", authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max", managed: NONE, warnings: [] } });
    expect(JSON.stringify(answer)).not.toMatch(/fixture@|Fixture Org|org-fixture|aq-fixture/);
    expect(specs.map(spec => spec.args.slice(0, 2))).toEqual([["--version"], ["auth", "status"], ["-NoLogo", "-NoProfile"]]);
    expect(specs.map(spec => spec.command)).toEqual(["C:\\aq-fixture\\bin\\claude.exe", "C:\\aq-fixture\\bin\\claude.exe", POWERSHELL]);
    for (const spec of specs) expect(Object.keys(spec.env ?? {}).filter(key => /^(CLAUDECODE|CLAUDE_CODE_SESSION_ID|CLAUDE_CODE_REMOTE_SESSION_ID|CLAUDE_CODE_MESSAGING_|ORCA_)/.test(key))).toEqual([]);
  });

  it("값을 읽지 못하면 다시 시도할 수 있는 실패, 조건이 맞지 않으면 첫 이유 하나로 미지원이다", async () => {
    const env = { CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, "policy") };
    expect(await claudePolicyQuery({ env, run: policyRunner({ version: result({ outcome: "spawn_failed", exit: null }) }) })(PLAN)).toEqual({ status: "failed", reason: "version_unreadable" });
    expect(await claudePolicyQuery({ env, run: policyRunner({ auth: result({ stdout: "" }) }) })(PLAN)).toEqual({ status: "failed", reason: "auth_unreadable" });
    // 접근이 막힌 레지스트리 키(reg.exe는 이것도 「없음」과 같은 종료 코드 1을 낸다)는 정책 없음으로 넘기지 않는다
    expect(await claudePolicyQuery({ env, run: policyRunner({ registry: registry("HKLM unreadable\nHKCU missing\n") }) })(PLAN)).toEqual({ status: "failed", reason: "managed_settings_unreadable" });
    expect(await claudePolicyQuery({ env, run: policyRunner({ registry: registry("", exitCode(1)) }) })(PLAN)).toEqual({ status: "failed", reason: "managed_settings_unreadable" });
    const old = policyRunner({ version: result({ stdout: "2.0.1 (Claude Code)" }), auth: result({ stdout: JSON.stringify({ ...AUTH, subscriptionType: "team" }) }) });
    expect(await claudePolicyQuery({ env, run: old })(PLAN)).toEqual({ status: "unsupported", reason: "claude_version_too_old" });
    await put(join(home, "policy", "managed-mcp.json"), "{}");
    expect(await claudePolicyQuery({ env, run: policyRunner({ registry: registry("HKLM unreadable\nHKCU unreadable\n") }) })(PLAN)).toEqual({ status: "unsupported", reason: "managed_settings_present" });
  });
});

describe("응시 세션", () => {
  const SESSION = "4a9f0c1e-2b3d-4e5f-8a7b-6c5d4e3f2a1b";
  const OK_RESULT = { type: "result", subtype: "success", is_error: false, session_id: SESSION, usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 3 } };
  const init = (mode?: string) => ({ type: "system", subtype: "init", session_id: SESSION, ...(mode === undefined ? {} : { permissionMode: mode }) });

  /** 이벤트를 줄마다 따로 내거나(oneChunk가 거짓) 한 출력 조각에 몰아 내는 가짜 실행 경계 */
  function itemRunner(events: object[], specs: ManagedSpec[], during?: (spec: ManagedSpec) => void, oneChunk = false): Runner {
    return async (spec) => {
      specs.push(spec);
      spec.onSpawn?.({ pid: 4242 } as ChildProcess);
      if (oneChunk) spec.onStdout?.(events.map(event => JSON.stringify(event) + "\n").join(""));
      else for (const event of events) spec.onStdout?.(JSON.stringify(event) + "\n");
      during?.(spec);
      return result({ stdout: "raw output must not be kept", stderr: "raw error" });
    };
  }

  const options = (run: Runner, over: { signal?: AbortSignal; onThread?: (id: string) => void; onHalt?: () => void } = {}) => ({
    launch: { executable: "C:\\aq-fixture\\bin\\claude.exe", shellArgs: [] }, dir: "C:\\aq-fixture\\item", prompt: "fixture prompt", env: PARENT_ENV, timeoutMs: 60_000, run, ...over,
  });

  it("시험 권한 모드를 알리는 시작 이벤트에서 인도하고, 인수·환경·출력 원문을 계약대로 다룬다", async () => {
    const specs: ManagedSpec[] = [];
    const threads: string[] = [];
    const ran = await runClaudeItem(options(itemRunner([{ type: "system", subtype: "hook_started", session_id: SESSION }, init("acceptEdits"), OK_RESULT], specs), { onThread: id => threads.push(id) }), SESSION, 'node "C:\\aq-fixture\\aq.mjs" practice public');
    expect(ran).toMatchObject({ threadId: SESSION, completed: true, failed: null, usage: { inputTokens: 12, cachedInputTokens: 2, outputTokens: 3 } });
    expect(threads).toEqual([SESSION]);
    expect(specs[0]!.args).toEqual(["-p", "--session-id", SESSION, "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits", "--permission-prompts", "none", "--allowedTools", 'Bash(node "C:\\aq-fixture\\aq.mjs" practice public)']);
    expect(specs[0]!.env).toEqual(claudeEnv(PARENT_ENV));
    expect(specs[0]!.signal?.aborted).toBe(false);
    expect(JSON.stringify(ran)).not.toContain("raw ");
  });

  it("입력은 Codex처럼 캐시를 포함한 전체 입력(새 입력·캐시 쓰기·캐시 읽기)으로 세고, 캐시 쓰기 칸이 없으면 0, 모양이 틀리면 사용량을 모름으로 둔다", async () => {
    const usageOf = async (usage: Record<string, unknown>) => (await runClaudeItem(options(itemRunner([init("acceptEdits"), { ...OK_RESULT, usage }], [])), SESSION, "node aq.mjs practice public")).usage;
    expect(await usageOf({ input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 2, output_tokens: 3 })).toEqual({ inputTokens: 17, cachedInputTokens: 2, outputTokens: 3 });
    expect(await usageOf({ input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 3 })).toEqual({ inputTokens: 12, cachedInputTokens: 2, outputTokens: 3 });
    expect(await usageOf({ input_tokens: 10, cache_creation_input_tokens: -1, cache_read_input_tokens: 2, output_tokens: 3 })).toBeNull();
    expect(await usageOf({ input_tokens: 10, cache_creation_input_tokens: "5", cache_read_input_tokens: 2, output_tokens: 3 })).toBeNull();
  });

  it("평소 설정이 권한 모드를 바꿨거나 모드를 알리지 않으면 인도하지 않고 그 세션을 바로 멈추며 감독자에게 알린다", async () => {
    for (const mode of ["bypassPermissions", "default", undefined]) {
      const specs: ManagedSpec[] = [];
      const threads: string[] = [];
      let halts = 0;
      let abortedDuringRun = false;
      const ran = await runClaudeItem(options(itemRunner([init(mode), OK_RESULT], specs, spec => { abortedDuringRun = spec.signal?.aborted === true; }), { onThread: id => threads.push(id), onHalt: () => halts++ }), SESSION, "node aq.mjs practice public");
      expect([mode, ran.failed, ran.threadId, ran.completed, threads, abortedDuringRun, halts]).toEqual([mode, "permission_mode_mismatch", null, false, [], true, 1]);
    }
  });

  it("시작 이벤트가 두 번 오면 매번 모드를 보고, 한 출력 조각 안에서도 멈춘 뒤의 줄은 읽지 않는다", async () => {
    for (const oneChunk of [true, false]) {
      // 다른 모드가 먼저: 뒤의 시험 모드 시작 이벤트로 인도하지 않는다
      const threads: string[] = [];
      let halts = 0;
      const first = await runClaudeItem(options(itemRunner([init("default"), init("acceptEdits"), OK_RESULT], [], undefined, oneChunk), { onThread: id => threads.push(id), onHalt: () => halts++ }), SESSION, "c");
      expect([oneChunk, first.failed, first.threadId, first.completed, threads, halts]).toEqual([oneChunk, "permission_mode_mismatch", null, false, [], 1]);
      // 시험 모드가 먼저: 이미 인도했어도 멈추고 감독자에게 알리며, 뒤의 완료 이벤트로 완료 처리하지 않는다
      const delivered: string[] = [];
      let laterHalts = 0;
      let aborted = false;
      const second = await runClaudeItem(options(itemRunner([init("acceptEdits"), init("default"), OK_RESULT], [], spec => { aborted = spec.signal?.aborted === true; }, oneChunk), { onThread: id => delivered.push(id), onHalt: () => laterHalts++ }), SESSION, "c");
      expect([oneChunk, second.failed, second.threadId, second.completed, delivered, laterHalts, aborted]).toEqual([oneChunk, "permission_mode_mismatch", SESSION, false, [SESSION], 1, true]);
    }
  });

  it("세션 번호 없는 시작 이벤트나 다른 세션의 이벤트가 오면 인도 전이든 뒤든 바로 멈추고 감독자에게 알린다", async () => {
    const OTHER = "0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9";
    const cases: [string, object[], string | null][] = [
      ["번호 없는 시작", [{ type: "system", subtype: "init", permissionMode: "default" }, init("acceptEdits"), OK_RESULT], null],
      ["번호 없는 시험 모드 시작", [{ type: "system", subtype: "init", permissionMode: "acceptEdits" }, init("acceptEdits"), OK_RESULT], null],
      ["다른 세션의 시작", [{ ...init("acceptEdits"), session_id: OTHER }, init("acceptEdits"), OK_RESULT], null],
      ["인도 뒤 다른 세션의 이벤트", [init("acceptEdits"), { type: "assistant", session_id: OTHER }, OK_RESULT], SESSION],
    ];
    for (const oneChunk of [true, false]) {
      for (const [name, events, delivered] of cases) {
        const threads: string[] = [];
        let halts = 0;
        let aborted = false;
        const ran = await runClaudeItem(options(itemRunner(events, [], spec => { aborted = spec.signal?.aborted === true; }, oneChunk), { onThread: id => threads.push(id), onHalt: () => halts++ }), SESSION, "c");
        expect([name, oneChunk, ran.failed, ran.threadId, ran.completed, threads, halts, aborted]).toEqual([name, oneChunk, "session_mismatch", delivered, false, delivered === null ? [] : [SESSION], 1, true]);
      }
    }
    // 세션 번호가 없는 시작 이벤트 밖의 줄은 그대로 읽는다
    const plain = await runClaudeItem(options(itemRunner([init("acceptEdits"), { type: "system", subtype: "status" }, OK_RESULT], [])), SESSION, "c");
    expect([plain.failed, plain.completed]).toEqual([null, true]);
  });

  it("같은 시험 모드의 시작 이벤트가 다시 오면 한 번만 인도하고 정상으로 끝낸다", async () => {
    const threads: string[] = [];
    let halts = 0;
    const ran = await runClaudeItem(options(itemRunner([init("acceptEdits"), init("acceptEdits"), OK_RESULT], []), { onThread: id => threads.push(id), onHalt: () => halts++ }), SESSION, "c");
    expect([ran.failed, ran.completed, threads, halts]).toEqual([null, true, [SESSION], 0]);
  });

  it("감독자의 멈춤 신호는 세션에 그대로 전해지고, 이미 멈춘 신호면 시작부터 멈춘 상태로 넘긴다", async () => {
    const outer = new AbortController();
    const specs: ManagedSpec[] = [];
    let seen = false;
    await runClaudeItem(options(itemRunner([], specs, spec => { outer.abort(); seen = spec.signal?.aborted === true; }), { signal: outer.signal }), SESSION, "c");
    expect(seen).toBe(true);
    const stopped = new AbortController();
    stopped.abort();
    const again: ManagedSpec[] = [];
    await runClaudeItem(options(itemRunner([], again), { signal: stopped.signal }), SESSION, "c");
    expect(again[0]!.signal?.aborted).toBe(true);
  });
});

describe("접속 경로", () => {
  it("https의 api.anthropic.com이 아닌 주소·소켓 경유·다른 제공자와 게이트웨이 전환만 바뀐 것으로 보고, 이름의 대소문자는 가리지 않는다", () => {
    expect(claudeEndpoint([{}])).toBe("default");
    for (const official of ["https://api.anthropic.com", "https://api.anthropic.com/", "https://API.anthropic.com:443/v1", "https://api.anthropic.com./"]) {
      expect([official, claudeEndpoint([{ ANTHROPIC_BASE_URL: official }])]).toEqual([official, "default"]);
    }
    for (const other of ["https://proxy.example.invalid", "http://api.anthropic.com", "https://api.anthropic.com:8443", "https://api.anthropic.com.example.invalid", "not a url"]) {
      expect([other, claudeEndpoint([{ ANTHROPIC_BASE_URL: other }])]).toEqual([other, "custom"]);
    }
    expect(claudeEndpoint([{ anthropic_base_url: "http://127.0.0.1:8080" }])).toBe("custom");
    expect(claudeEndpoint([{ CLAUDE_CODE_API_BASE_URL: "https://gateway.example.invalid" }])).toBe("custom");
    expect(claudeEndpoint([{ CLAUDE_CODE_API_BASE_URL: "https://api.anthropic.com" }])).toBe("default");
    expect(claudeEndpoint([{ ANTHROPIC_BASE_URL: "  " }])).toBe("default");
    expect(claudeEndpoint([{ ANTHROPIC_UNIX_SOCKET: "C:\\aq-fixture\\proxy.sock" }])).toBe("custom");
    for (const off of ["0", "false", "NO", "off", ""]) expect(claudeEndpoint([{ CLAUDE_CODE_USE_BEDROCK: off }])).toBe("default");
    for (const on of ["1", "true", "yes"]) expect(claudeEndpoint([{ claude_code_use_vertex: on }])).toBe("custom");
    for (const name of ["CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_GATEWAY"]) {
      expect([name, claudeEndpoint([{}, { [name]: "1" }])]).toEqual([name, "custom"]);
    }
    // 다른 배포로 보내는 사용자 지정 OAuth 주소는 바뀐 것이고, 목적지를 바꾸지 않는 전송 프록시는 판정하지 않는다
    expect(claudeEndpoint([{ claude_code_custom_oauth_url: "https://deployment.example.invalid" }])).toBe("custom");
    // 이 두 변수는 Claude Code가 값의 유무만 보므로 공백뿐인 값도 바뀐 것이다
    expect(claudeEndpoint([{ CLAUDE_CODE_CUSTOM_OAUTH_URL: " " }])).toBe("custom");
    expect(claudeEndpoint([{ anthropic_unix_socket: " " }])).toBe("custom");
    expect(claudeEndpoint([{ CLAUDE_CODE_CUSTOM_OAUTH_URL: "", ANTHROPIC_UNIX_SOCKET: "" }])).toBe("default");
    expect(claudeEndpoint([{ HTTPS_PROXY: "http://127.0.0.1:3128", HTTP_PROXY: "http://127.0.0.1:3128", NO_PROXY: "localhost" }])).toBe("default");
    // 시험과 관계없는 다른 Claude Code 변수는 접속 경로로 보지 않는다
    expect(claudeEndpoint([{ CLAUDE_CODE_USE_POWERSHELL_TOOL: "1", ANTHROPIC_MODEL: "fixture-model" }])).toBe("default");
  });
});

describe("계획의 Claude 사실", () => {
  let bin: string;
  let policy: string;
  let environment: PlanEnvironment;
  const settings = (body: object) => put(join(home, ".claude", "settings.json"), JSON.stringify(body));
  const facts = () => readLocalFacts(environment, "claude-code");
  beforeEach(async () => {
    bin = join(home, "bin");
    policy = join(home, "policy");
    await put(join(bin, "claude.exe"), "fake Claude binary");
    environment = { env: { PATH: bin, CLAUDE_CODE_MANAGED_SETTINGS_PATH: policy }, homedir: home, platform: "win32", osRelease: "10.0.26300" };
    await settings({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "fixture" }] }], PermissionRequest: [] }, deniedMcpServers: [{ serverName: "off" }] });
  });

  it("사용자 MCP 정의는 끈 서버를 빼고 세며, 정의가 바뀌면 지문이 바뀌고 기록 집계·계정 칸이 바뀌어도 그대로다", async () => {
    const write = (body: object) => put(join(home, ".claude.json"), JSON.stringify(body));
    await write({ mcpServers: { docs: { type: "stdio", command: "docs" }, off: { type: "stdio", command: "off" } }, skillUsage: { a: { lastUsedAt: 1 } }, oauthAccount: { emailAddress: "fixture@example.invalid" } });
    const first = await facts();
    expect(first.config).toMatchObject({ status: "ok", mcpServers: 1, hooks: { sources: 1, sessionStart: true, permissionRequest: false } });
    await write({ mcpServers: { docs: { type: "stdio", command: "docs" }, off: { type: "stdio", command: "off" } }, skillUsage: { a: { lastUsedAt: 2 }, b: { lastUsedAt: 3 } }, oauthAccount: { emailAddress: "other@example.invalid" }, projects: { "C:/x": {} } });
    expect((await facts()).config.fingerprint).toBe(first.config.fingerprint);
    await write({ mcpServers: { docs: { type: "stdio", command: "docs-v2" }, off: { type: "stdio", command: "off" } } });
    expect((await facts()).config.fingerprint).not.toBe(first.config.fingerprint);
  });

  it("MCP 정의의 키 순서만 바뀌면 지문이 같다", async () => {
    const write = (body: object) => put(join(home, ".claude.json"), JSON.stringify(body));
    await write({ mcpServers: { docs: { type: "stdio", command: "docs", args: ["a", "b"] }, web: { type: "http", url: "https://example.invalid" } } });
    const first = await facts();
    await write({ mcpServers: { web: { url: "https://example.invalid", type: "http" }, docs: { args: ["a", "b"], command: "docs", type: "stdio" } } });
    expect((await facts()).config.fingerprint).toBe(first.config.fingerprint);
    // 배열 안의 순서는 정의의 일부다
    await write({ mcpServers: { docs: { type: "stdio", command: "docs", args: ["b", "a"] }, web: { type: "http", url: "https://example.invalid" } } });
    expect((await facts()).config.fingerprint).not.toBe(first.config.fingerprint);
  });

  it("글이 없는 사용자 설정은 Claude Code처럼 빈 설정으로 읽어 응시를 막지 않는다. 깨진 설정은 막는다", async () => {
    const seen = async (text: string) => {
      await put(join(home, ".claude", "settings.json"), text);
      const now = await facts();
      return [now.config.status, unsupportedReason(now, "win32", "claude-code") === "config_unparsable"];
    };
    for (const text of ["{}", "", " \n", "\uFEFF"]) expect(await seen(text), JSON.stringify(text)).toEqual(["ok", false]);
    for (const text of ["{", "[]", "null"]) expect(await seen(text), text).toEqual(["unparsable", true]);
  });

  it(".claude.json이 없으면 MCP 0개로 보고, 깨졌으면 해석 실패로 응시를 막으며 없음과 깨짐은 지문이 다르다", async () => {
    const missing = await facts();
    expect(missing.config).toMatchObject({ status: "ok", mcpServers: 0 });
    await put(join(home, ".claude.json"), "{ broken");
    const broken = await facts();
    expect(broken.config.status).toBe("unparsable");
    expect(unsupportedReason(broken, "win32", "claude-code")).toBe("config_unparsable");
    expect(broken.config.fingerprint).not.toBe(missing.config.fingerprint);
  });

  it(".claude.json이 없다가 MCP 정의 없이 계정·기록만 담겨 생기거나 빈 정의로 생기면 같은 조건이고, 정의가 생기면 바뀐 것이다", async () => {
    const missing = await facts();
    await put(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "fixture@example.invalid" }, skillUsage: { a: { lastUsedAt: 1 } } }));
    expect((await facts()).config.fingerprint).toBe(missing.config.fingerprint);
    await put(join(home, ".claude.json"), JSON.stringify({ mcpServers: {} }));
    expect((await facts()).config.fingerprint).toBe(missing.config.fingerprint);
    await put(join(home, ".claude.json"), JSON.stringify({ mcpServers: { docs: { type: "stdio", command: "docs" } } }));
    expect((await facts()).config.fingerprint).not.toBe(missing.config.fingerprint);
  });

  it("다른 세션이 .claude.json을 쓰는 도중에 읽었으면 잠깐 쉬었다 다시 읽는다", async () => {
    await put(join(home, ".claude.json"), "{ \"mcpServers\": { \"docs\": ");
    const reading = facts();
    await new Promise(done => setTimeout(done, 30));
    await put(join(home, ".claude.json"), JSON.stringify({ mcpServers: { docs: { type: "stdio", command: "docs" } } }));
    expect((await reading).config).toMatchObject({ status: "ok", mcpServers: 1 });
  });

  it("이벤트 이름만 있고 비어 있는 훅은 없는 것으로 본다", async () => {
    await settings({ hooks: { SessionStart: [], PermissionRequest: [{ hooks: [{ type: "command", command: "fixture" }] }] } });
    expect((await facts()).config.hooks).toMatchObject({ sessionStart: false, permissionRequest: true });
  });

  it("평소 허용 규칙과 추가 폴더 수를 센다", async () => {
    await settings({ permissions: { allow: ["Bash(npm test)", "mcp__fixture"], additionalDirectories: ["C:\\aq-fixture\\shared"] } });
    expect((await facts()).config).toMatchObject({ allowRules: 2, extraFolders: 1 });
    await settings({});
    expect((await facts()).config).toMatchObject({ allowRules: 0, extraFolders: 0 });
  });

  it("접속 경로를 바꾸는 설정(환경·사용자 설정 env)이 있으면 미지원이고, 주소 원문은 사실에 남기지 않는다", async () => {
    const plain = await facts();
    expect(plain.config.endpoint).toBe("default");
    expect(unsupportedReason(plain, "win32", "claude-code")).toBeNull();
    environment = { ...environment, env: { ...environment.env, ANTHROPIC_BASE_URL: "https://proxy.example.invalid/v1" } };
    const viaEnv = await facts();
    expect(unsupportedReason(viaEnv, "win32", "claude-code")).toBe("custom_endpoint");
    expect(viaEnv.config.fingerprint).not.toBe(plain.config.fingerprint);
    expect(JSON.stringify(viaEnv)).not.toContain("proxy.example");
    environment = { ...environment, env: { PATH: bin, CLAUDE_CODE_MANAGED_SETTINGS_PATH: policy } };
    await settings({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } });
    expect(unsupportedReason(await facts(), "win32", "claude-code")).toBe("custom_endpoint");
  });

  it("관리 정책 파일이 정책 확인 뒤에 생기면 지문이 바뀐다(감독자가 조건 변경으로 멈춘다)", async () => {
    const before = await facts();
    await put(join(policy, "managed-settings.json"), "{}");
    expect((await facts()).config.fingerprint).not.toBe(before.config.fingerprint);
  });
});
