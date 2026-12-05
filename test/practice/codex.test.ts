// Codex 어댑터(셸이 보태는 인수와 exec 인수 배열, 앱 서버 정책 조회와 판단, JSONL 해석, 조건이 바뀌면 새 동의 전 풀이 0건)를 가짜 CLI로 시험한다
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexExecArgs, codexPolicyQuery, codexVersion, judgePolicy, readAppServer, runCodexItem, type Runner } from "../../src/practice/codex.ts";
import { runPolicyStep, runStartStep, type Dialog } from "../../src/practice/consent.ts";
import { makeLocalPlan, conditionsFrom, readLocalFacts } from "../../src/practice/plan.ts";
import { runManaged } from "../../src/practice/process.ts";
import { loadPlan, planFingerprint } from "../../src/practice/state.ts";
import { stateDir } from "../../src/state/folder.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

const fake = join(import.meta.dirname, "..", "helpers", "practice-codex.mjs");

let home: string;
let log: string;
beforeEach(async () => {
  home = await makeTemp("aq-practice-codex-");
  log = join(home, "codex-calls.jsonl");
});
afterEach(async () => removeTemp(home));

/** 프로세스 실행 경계에 가짜 CLI를 끼운다: 실행 파일 자리에 node와 가짜 스크립트를 넣고 나머지 인수는 그대로 넘긴다 */
const fakeRunner = (calls: string[][] = []): Runner => async (spec) => {
  calls.push([...spec.args]);
  return runManaged({ ...spec, command: process.execPath, args: [fake, ...spec.args] });
};

const envOf = (scenario: Record<string, unknown>) => ({ ...process.env, AQ_FAKE_CODEX: JSON.stringify(scenario), AQ_FAKE_CODEX_LOG: log });
const launch = { executable: "C:/tools/codex.exe", shellArgs: ["--no-daemon"] };
const calls = async (): Promise<string[][]> => {
  try {
    return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
  } catch {
    return [];
  }
};

describe("exec 인수", () => {
  it("셸이 보태던 인수를 앞에 두고 exec의 -c로 승인 정책을 하나의 인수로 넘긴다", () => {
    expect(codexExecArgs(launch, "C:/tmp/item")).toEqual(["--no-daemon", "exec", "-c", 'approval_policy="never"', "--cd", "C:/tmp/item", "--json", "-"]);
  });
});

describe("앱 서버 정책", () => {
  it("버전과 설정·관리 요구를 읽는다", async () => {
    const env = envOf({ version: "0.172.0", config: { sandbox_mode: "workspace-write", approvals_reviewer: "user", windows: { sandbox: "elevated" } }, requirements: { allowedApprovalPolicies: ["on-request", "never"] } });
    expect(JSON.stringify(await readAppServer(launch, env, home, fakeRunner()))).not.toContain("userAgent");
    expect(await codexVersion(launch, env, fakeRunner())).toBe("0.172.0");
    const read = await readAppServer(launch, env, home, fakeRunner());
    expect(read).toEqual({ status: "ok", config: { sandbox_mode: "workspace-write", approvals_reviewer: "user", windows: { sandbox: "elevated" } }, requirements: { allowedApprovalPolicies: ["on-request", "never"] } });
    expect((await calls()).map((args) => args.slice(0, 2))).toEqual([["--no-daemon", "app-server"], ["--no-daemon", "--version"], ["--no-daemon", "app-server"]]);
  });

  it("앱 서버가 죽거나 요청을 거절하면 실패다", async () => {
    expect(await readAppServer(launch, envOf({ appServer: "crash" }), home, fakeRunner())).toMatchObject({ status: "failed" });
    expect(await readAppServer(launch, envOf({ requirementsError: true }), home, fakeRunner())).toEqual({ status: "failed", reason: "request_rejected" });
  });

  it("판단: 확인한 버전·사용자 검토자·Windows 방식·workspace-write면 지원하고, 관리 정책·읽기 전용·불명·auto_review·미확인은 미지원이다", () => {
    const ok = { sandbox_mode: "workspace-write", approvals_reviewer: "user", approval_policy: "on-request", windows: { sandbox: "elevated" } };
    const ctx = { version: "0.172.0", platform: "win32" as const };
    expect(judgePolicy(ok, null, 0, ctx)).toMatchObject({ supported: true, reasons: [] });
    expect(judgePolicy(ok, { allowedApprovalPolicies: ["on-request"] }, 0, ctx).reasons).toEqual(["managed_disallows_never"]);
    expect(judgePolicy({ ...ok, sandbox_mode: "read-only" }, null, 0, ctx).reasons).toEqual(["sandbox_read_only"]);
    expect(judgePolicy({ ...ok, sandbox_mode: undefined }, null, 0, ctx).reasons).toEqual(["sandbox_unconfirmed"]);
    expect(judgePolicy(ok, { allowedSandboxModes: ["read-only"] }, 0, ctx).reasons).toEqual(["managed_disallows_sandbox"]);
    expect(judgePolicy({ ...ok, approvals_reviewer: "auto_review" }, null, 0, ctx).reasons).toEqual(["auto_review_recomputes"]);
    expect(judgePolicy({ ...ok, approvals_reviewer: undefined }, null, 0, ctx).reasons).toEqual(["reviewer_unconfirmed"]);
    expect(judgePolicy({ ...ok, windows: undefined }, null, 0, ctx).reasons).toEqual(["windows_sandbox_unconfirmed"]);
    expect(judgePolicy({ ...ok, windows: { sandbox: "mystery" } }, null, 0, ctx).reasons).toEqual(["windows_sandbox_unknown"]);
    expect(judgePolicy(ok, null, 0, { version: "0.173.0", platform: "win32" }).reasons).toEqual(["codex_version_unverified"]);
    expect(judgePolicy(ok, null, 0, { version: null, platform: "win32" }).reasons).toEqual(["codex_version_unverified"]);
    const wide = judgePolicy({ ...ok, sandbox_mode: "danger-full-access", windows: { sandbox: "unelevated" } }, null, 2, ctx);
    expect(wide.supported).toBe(true);
    expect(wide.summary.outsideWrites).toBe("unrestricted");
    expect(wide.warnings).toEqual(["rules_allow_outside_sandbox", "outside_writes_unrestricted", "unelevated_read_limits_not_independent"]);
    const open = judgePolicy({ ...ok, sandbox_workspace_write: { network_access: true, writable_roots: ["C:/x"] } }, null, 0, ctx);
    expect(open.summary).toMatchObject({ networkAccess: true, writableRoots: 1 });
    expect(open.warnings).toEqual(["network_allowed", "extra_writable_roots"]);
    expect(open.summary).not.toEqual(judgePolicy(ok, null, 0, ctx).summary);
    const other = judgePolicy({ ...ok, sandbox_workspace_write: { network_access: true, writable_roots: ["C:/y"] } }, null, 0, ctx);
    expect(other.summary.writableRoots).toBe(1);
    expect(other.summary.writableRootsDigest).not.toBe(open.summary.writableRootsDigest);
    expect(judgePolicy(ok, null, 0, { version: "0.172.0-beta.1", platform: "win32" }).reasons).toEqual(["codex_version_unverified"]);
  });

  it("초기화 전 답·관리 요구 누락이나 모양 오류·비정상 종료는 조회 실패다", async () => {
    const config = { sandbox_mode: "workspace-write", approvals_reviewer: "user", windows: { sandbox: "elevated" } };
    expect(await readAppServer(launch, envOf({ config, appServer: "skip-init" }), home, fakeRunner(), 1500)).toMatchObject({ status: "failed" });
    expect(await readAppServer(launch, envOf({ config, requirementsResult: {} }), home, fakeRunner())).toEqual({ status: "failed", reason: "requirements_shape" });
    expect(await readAppServer(launch, envOf({ config, requirements: { allowedApprovalPolicies: "never" } }), home, fakeRunner())).toEqual({ status: "failed", reason: "requirements_shape" });
    expect(await readAppServer(launch, envOf({ config, exitCode: 9 }), home, fakeRunner())).toEqual({ status: "failed", reason: "app_server_exit" });
    expect(await readAppServer(launch, envOf({ config, nullLine: true }), home, fakeRunner())).toMatchObject({ status: "ok" });
    expect(await readAppServer(launch, envOf({ config, initResult: [] }), home, fakeRunner(), 1500)).toMatchObject({ status: "failed" });
    expect(await readAppServer(launch, envOf({ config, initResult: {} }), home, fakeRunner(), 1500)).toMatchObject({ status: "failed" });
    expect(await codexVersion(launch, envOf({ version: "0.172.0-beta.1" }), fakeRunner())).toBe("0.172.0-beta.1");
  }, 20_000);
});

describe("문항 풀이 실행", () => {
  it("고정 안내를 표준 입력으로 넘기고 스레드 ID·완료·사용량만 읽는다", async () => {
    const dir = join(home, "item");
    await mkdir(dir, { recursive: true });
    const threads: string[] = [];
    const result = await runCodexItem({ launch, dir, prompt: "fix it", env: envOf({ threadId: "0199-thread" }), timeoutMs: 10_000, run: fakeRunner(), onThread: (id) => threads.push(id) });
    expect(result).toMatchObject({ threadId: "0199-thread", completed: true, failed: null, brokenLines: 0, usage: { inputTokens: 1200, cachedInputTokens: 300, outputTokens: 450 } });
    expect(threads).toEqual(["0199-thread"]);
    expect(await readFile(join(dir, "SOLVED.txt"), "utf8")).toBe("solved");
    expect((await calls())[0]).toEqual(["--no-daemon", "exec", "-c", 'approval_policy="never"', "--cd", dir, "--json", "-"]);
  });

  it("이 명령을 띄운 Claude Code 세션의 연결 변수와 실행기(Orca) 변수는 풀이·정책 조회에 넘기지 않고, 나머지는 그대로 넘긴다", async () => {
    const dir = join(home, "item");
    await mkdir(dir, { recursive: true });
    const envs: Record<string, string>[] = [];
    const capture: Runner = async (spec) => {
      envs.push({ ...(spec.env ?? {}) });
      return fakeRunner()(spec);
    };
    const parent = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "parent-session", claude_code_entrypoint: "cli", CLAUDE_CODE_MESSAGING_TOKEN: "messaging-token", orca_tab_id: "tab-fixture", ORCA_AGENT_HOOK_TOKEN: "hook-token", CODEX_HOME: "C:\\aq-fixture\\codex-home", CLAUDE_CODE_PLUGIN_DIRS: "C:\\aq-fixture\\plugins" };
    await runCodexItem({ launch, dir, prompt: "fix it", env: { ...envOf({ threadId: "0199-thread" }), ...parent }, timeoutMs: 10_000, run: capture });
    const config = { sandbox_mode: "workspace-write", approvals_reviewer: "user", windows: { sandbox: "elevated" } };
    await codexVersion(launch, { ...envOf({ config }), ...parent }, capture);
    await readAppServer(launch, { ...envOf({ config }), ...parent }, home, capture);
    expect(envs).toHaveLength(3);
    for (const env of envs) {
      expect(Object.keys(env).filter((key) => /^(claudecode|claude_code_session_id|claude_code_entrypoint|claude_code_messaging_token|orca_)/i.test(key))).toEqual([]);
      expect(env).toMatchObject({ CODEX_HOME: "C:\\aq-fixture\\codex-home", CLAUDE_CODE_PLUGIN_DIRS: "C:\\aq-fixture\\plugins" });
      expect(env.AQ_FAKE_CODEX).toBeDefined();
    }
  });

  it("모양이 다른 JSONL 줄(null·배열·type 없음)은 깨진 줄로 세고 실행을 깨뜨리지 않으며, 결과에 원시 출력은 없다", async () => {
    const dir = join(home, "item3");
    await mkdir(dir, { recursive: true });
    const result = await runCodexItem({ launch, dir, prompt: "x", env: envOf({ exec: "odd-lines" }), timeoutMs: 10_000, run: fakeRunner() });
    expect(result).toMatchObject({ brokenLines: 3, completed: true, threadId: "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000" });
    expect(result.managed.outcome).toBe("exited");
    expect(JSON.stringify(result)).not.toContain("SECRET-AGENT-TEXT");
    const tail = await runCodexItem({ launch, dir, prompt: "x", env: envOf({ exec: "null-tail" }), timeoutMs: 10_000, run: fakeRunner() });
    expect(tail.brokenLines).toBe(1);
  });

  it("깨진 JSONL 줄은 세고, 스레드 ID 전에 끝나면 null, 실패 이벤트는 실패로 남긴다", async () => {
    const dir = join(home, "item2");
    await mkdir(dir, { recursive: true });
    expect(await runCodexItem({ launch, dir, prompt: "x", env: envOf({ exec: "broken" }), timeoutMs: 10_000, run: fakeRunner() })).toMatchObject({ brokenLines: 1, completed: true });
    expect(await runCodexItem({ launch, dir, prompt: "x", env: envOf({ exec: "early-exit" }), timeoutMs: 10_000, run: fakeRunner() })).toMatchObject({ threadId: null, completed: false });
    expect(await runCodexItem({ launch, dir, prompt: "x", env: envOf({ exec: "fail" }), timeoutMs: 10_000, run: fakeRunner() })).toMatchObject({ failed: "turn_failed", completed: false });
  });
});

describe("동의와 연결", () => {
  async function setupHome() {
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "codex.exe"), "fake codex v1");
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"), 'sandbox_mode = "workspace-write"\n');
    return { env: { PATH: bin }, homedir: home, platform: "win32" as const, osRelease: "10.0.26300" };
  }
  const yes: Dialog = async () => "yes";

  it("조회 승인 뒤 실행 파일이 바뀌면 지금 지문이 달라 새 응시 동의 전에는 풀이 명령이 0건이다", async () => {
    const environment = await setupHome();
    const dir = stateDir(home);
    const local = await makeLocalPlan(dir, environment, { lang: "ko", runs: 1, costCap: null, retestOf: null }, { nowMs: Date.now() });
    const query = codexPolicyQuery({ platform: "win32", env: envOf({ config: { sandbox_mode: "workspace-write", approvals_reviewer: "user", windows: { sandbox: "elevated" } } }), cwd: home, allowRules: 0, run: fakeRunner() });
    const checked = await runPolicyStep({ stateDir: dir, planId: local.plan.planId, currentFingerprint: async () => local.plan.fingerprint, dialog: yes, query, clock: { nowMs: Date.now() }, lang: "ko" });
    expect(checked.status).toBe("checked");
    if (checked.status !== "checked") return;
    const plan = (await loadPlan(dir, checked.planId))!;
    expect(plan.conditions.executable.version).toBe("0.172.0");
    await writeFile(join(home, "bin", "codex.exe"), "fake codex v2");
    const facts = await readLocalFacts(environment);
    const now = planFingerprint({ ...conditionsFrom(facts, { lang: "ko", runs: 1, costCap: null, retestOf: null }), executable: { ...conditionsFrom(facts, { lang: "ko", runs: 1, costCap: null, retestOf: null }).executable, version: plan.conditions.executable.version }, policy: plan.conditions.policy });
    expect(now).not.toBe(plan.fingerprint);
    const before = (await calls()).filter((args) => args.includes("exec")).length;
    expect(await runStartStep({ stateDir: dir, planId: plan.planId, currentFingerprint: async () => now, dialog: yes, clock: { nowMs: Date.now() }, lang: "ko" })).toEqual({ status: "consent_required" });
    expect((await calls()).filter((args) => args.includes("exec")).length).toBe(before);
    expect(before).toBe(0);
  });

  it("auto_review 검토자면 정책 단계가 미지원을 돌려주고 새 계획을 만들지 않는다", async () => {
    const environment = await setupHome();
    const dir = stateDir(home);
    const local = await makeLocalPlan(dir, environment, { lang: "ko", runs: 1, costCap: null, retestOf: null }, { nowMs: Date.now() });
    const query = codexPolicyQuery({ platform: "win32", env: envOf({ config: { sandbox_mode: "workspace-write", approvals_reviewer: "auto_review", windows: { sandbox: "elevated" } } }), cwd: home, allowRules: 0, run: fakeRunner() });
    expect(await runPolicyStep({ stateDir: dir, planId: local.plan.planId, currentFingerprint: async () => local.plan.fingerprint, dialog: yes, query, clock: { nowMs: Date.now() }, lang: "ko" })).toEqual({ status: "unsupported", reason: "auto_review_recomputes" });
    expect((await loadPlan(dir, local.plan.planId))?.supersededBy).toBeNull();
  });
});
