// 2교시 로컬 계획과 두 번의 동의(첫 실행·캐시·조회 거절·조회만 승인·낡은 승인·비용 상한 집행 불가·상한 변경, 확인창 명령)를 시험한다. 자식 실행과 네트워크 연결 시도를 센다
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stateDir } from "../../src/state/folder.ts";
import { dialogRequest, runPolicyStep, runStartStep, START_CONSENT, windowsDialog, windowsDialogSpec, type Dialog, type PolicyQuery } from "../../src/practice/consent.ts";
import { costCapEnforcement, makeLocalPlan, parseCostCap, shellArgsFrom, type PlanEnvironment } from "../../src/practice/plan.ts";
import { loadPlan, readPracticeIndex } from "../../src/practice/state.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

const require = createRequire(import.meta.url);

/** 자식 실행과 네트워크 연결 시도를 센다(내장 모듈 함수를 바꿔 끼우고 ESM 바인딩에 반영) */
function countOutside() {
  const cp = require("node:child_process") as Record<string, unknown>;
  const net = require("node:net") as Record<string, unknown> & { Socket: { prototype: Record<string, unknown> } };
  const counts = { children: 0, connections: 0 };
  const saved: [Record<string, unknown>, string, unknown][] = [];
  const wrap = (target: Record<string, unknown>, name: string, bucket: "children" | "connections") => {
    const original = target[name] as (...args: unknown[]) => unknown;
    saved.push([target, name, original]);
    target[name] = function (this: unknown, ...args: unknown[]) {
      counts[bucket]++;
      return original.apply(this, args);
    };
  };
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) wrap(cp, name, "children");
  for (const name of ["connect", "createConnection"]) wrap(net, name, "connections");
  wrap(net.Socket.prototype, "connect", "connections");
  syncBuiltinESMExports();
  return {
    counts,
    restore: () => {
      for (const [target, name, original] of saved) target[name] = original;
      syncBuiltinESMExports();
    },
  };
}

let home: string;
let dir: string;
let bin: string;
let environment: PlanEnvironment;
let outside: ReturnType<typeof countOutside>;

beforeEach(async () => {
  home = await makeTemp("aq-practice-plan-");
  dir = stateDir(home);
  bin = join(home, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "codex.exe"), "fake codex binary");
  await mkdir(join(home, ".codex", "rules"), { recursive: true });
  await writeFile(join(home, ".codex", "config.toml"), 'model = "gpt-test"\napproval_policy = "on-request"\nsandbox_mode = "workspace-write"\napprovals_reviewer = "auto_review"\n[mcp_servers.docs]\ncommand = "docs-mcp"\n');
  await writeFile(join(home, ".codex", "rules", "default.rules"), 'prefix_rule(pattern=["git", "status"], decision="allow")\n');
  await writeFile(join(home, ".codex", "AGENTS.md"), "# personal\n");
  await mkdir(join(home, "Documents", "PowerShell"), { recursive: true });
  await writeFile(join(home, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1"), `function codex {\n  & "${join(bin, "codex.exe")}" --no-daemon --mystery @args\n}\n`);
  environment = { env: { PATH: bin }, homedir: home, platform: "win32", osRelease: "10.0.26300" };
  outside = countOutside();
});

afterEach(async () => {
  outside.restore();
  await removeTemp(home);
});

const T0 = Date.parse("2026-12-01T09:00:00.000Z");
let seq = 0;
const clock = () => ({ nowMs: T0, random: () => (++seq).toString(16).padStart(6, "0") });
const options = { lang: "ko" as const, runs: 1, costCap: null, retestOf: null };

function dialogOf(answer: "yes" | "no" | "unavailable") {
  const shown: string[] = [];
  const dialog: Dialog = async (request) => {
    shown.push(`${request.stage}:${request.body}`);
    return answer;
  };
  return { dialog, shown };
}

function queryOf() {
  const calls: string[] = [];
  const query: PolicyQuery = async (plan) => {
    calls.push(plan.planId);
    return { status: "ok", version: "0.172.0", summary: { approval: "never", reviewer: "user", sandbox: "workspace-write" } };
  };
  return { query, calls };
}

describe("로컬 계획", () => {
  it("첫 실행도 로컬 파일만 읽고 자식 실행·네트워크 연결은 0건이며 원격 정책은 확인 대기다", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    expect(outside.counts).toEqual({ children: 0, connections: 0 });
    expect(local.plan.conditions.policy).toEqual({ status: "pending", fingerprint: null });
    expect(local.plan.conditions.executable).toMatchObject({ path: join(bin, "codex.exe"), version: null, shellArgs: ["--no-daemon"] });
    expect(local.facts.shell).toMatchObject({ source: "powershell-profile", verifiedArgs: ["--no-daemon"], unverifiedArgs: ["--mystery"] });
    expect(local.facts.config).toMatchObject({ status: "ok", approval: "on-request", sandbox: "workspace-write", reviewer: "auto_review", mcpServers: 1, rulesFiles: 1, allowRules: 1, personalInstructions: true });
    expect(local.load).toEqual({ sessions: 3, solveMs: 16 * 60_000, totalMs: 21 * 60_000 + 15_000, usage: "unmeasured" });
    expect(local.unsupported).toBeNull();
    const text = JSON.stringify(await loadPlan(dir, local.plan.planId));
    expect(text).not.toContain("gpt-test");
    expect(text).not.toContain("docs-mcp");
  });

  it("Codex 캐시가 있어도 원격 정책은 확인 대기이고 외부 호출은 0건이다", async () => {
    await mkdir(join(home, ".codex", "cache"), { recursive: true });
    await writeFile(join(home, ".codex", "cache", "managed_config.json"), JSON.stringify({ approval_policy: "never" }));
    const local = await makeLocalPlan(dir, environment, options, clock());
    expect(local.plan.conditions.policy.status).toBe("pending");
    expect(outside.counts).toEqual({ children: 0, connections: 0 });
  });

  it("실행 파일이 없거나 Windows가 아니면 미지원 사유를 보인다", async () => {
    expect((await makeLocalPlan(dir, { ...environment, env: { PATH: join(home, "none") } }, options, clock())).unsupported).toBe("codex_not_found");
    expect((await makeLocalPlan(dir, { ...environment, platform: "darwin" }, options, clock())).unsupported).toBe("os_not_supported_yet");
  });

  it("셸 정의에서 codex에 보태는 인수를 읽고 확인한 인수만 넘긴다", () => {
    expect(shellArgsFrom("function codex {\n  codex.exe --no-daemon @args\n}\n")).toEqual(["--no-daemon"]);
    expect(shellArgsFrom("alias codex='codex --no-daemon --yolo'")).toEqual(["--no-daemon", "--yolo"]);
    expect(shellArgsFrom("function other { codex --x }")).toEqual([]);
  });

  it("비용 상한 꼴과 집행 가능 여부", () => {
    expect(parseCostCap("usd:5")).toEqual({ currency: "USD", amount: 5 });
    expect(parseCostCap("5 dollars")).toBe("invalid");
    expect(parseCostCap(null)).toBeNull();
    expect(costCapEnforcement("codex", null)).toBe("not_requested");
    expect(costCapEnforcement("codex", { currency: "USD", amount: 5 })).toBe("unenforceable");
    expect(costCapEnforcement("gemini", { currency: "USD", amount: 5 })).toBe("unknown");
  });
});

describe("정책 조회 동의", () => {
  it("조회를 거절하거나 창을 열 수 없으면 조회·자식·연결이 0건이고 계획은 그대로다", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    for (const answer of ["no", "unavailable"] as const) {
      const { dialog, shown } = dialogOf(answer);
      const { query, calls } = queryOf();
      const outcome = await runPolicyStep({ stateDir: dir, planId: local.plan.planId, dialog, query, clock: clock(), lang: "ko" });
      expect(outcome.status).toBe(answer === "no" ? "declined" : "pending");
      expect(shown.length).toBe(1);
      expect(calls).toEqual([]);
    }
    expect(outside.counts).toEqual({ children: 0, connections: 0 });
    expect((await loadPlan(dir, local.plan.planId))?.approvals.policy).toBeNull();
  });

  it("조회만 승인하면 모의 서비스에 한 번 닿고 확인한 새 계획이 생기며 이전 계획은 대체된다(응시 승인은 없다)", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    const { dialog, shown } = dialogOf("yes");
    const { query, calls } = queryOf();
    const outcome = await runPolicyStep({ stateDir: dir, planId: local.plan.planId, dialog, query, clock: clock(), lang: "ko" });
    expect(outcome.status).toBe("checked");
    if (outcome.status !== "checked") return;
    expect(calls).toEqual([local.plan.planId]);
    expect(shown[0]).toContain(local.plan.planId);
    expect(outcome.changes).toEqual(["policy", "executable.version"]);
    const next = await loadPlan(dir, outcome.planId);
    expect(next?.conditions.policy.status).toBe("checked");
    expect(next?.conditions.executable.version).toBe("0.172.0");
    expect(next?.approvals.start).toBeNull();
    expect((await loadPlan(dir, local.plan.planId))?.supersededBy).toBe(outcome.planId);
    expect((await readPracticeIndex(dir)).exams).toEqual([]);
  });
});

describe("응시 동의", () => {
  async function checkedPlan(costCap: { currency: string; amount: number } | null = null) {
    const local = await makeLocalPlan(dir, environment, { ...options, costCap }, clock());
    const outcome = await runPolicyStep({ stateDir: dir, planId: local.plan.planId, dialog: dialogOf("yes").dialog, query: queryOf().query, clock: clock(), lang: "ko" });
    if (outcome.status !== "checked") throw new Error("정책 확인 실패");
    return (await loadPlan(dir, outcome.planId))!;
  }

  it("정책을 확인하지 않은 계획은 응시 창을 띄우지 않는다", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    const { dialog, shown } = dialogOf("yes");
    expect(await runStartStep({ stateDir: dir, planId: local.plan.planId, currentFingerprint: local.plan.fingerprint, dialog, clock: clock(), lang: "ko" })).toEqual({ status: "policy_required" });
    expect(shown).toEqual([]);
  });

  it("비용 상한을 제공자가 집행할 수 없으면 응시를 승인해도 시작하지 않고 창도 띄우지 않는다", async () => {
    const plan = await checkedPlan({ currency: "USD", amount: 5 });
    const { dialog, shown } = dialogOf("yes");
    expect(await runStartStep({ stateDir: dir, planId: plan.planId, currentFingerprint: plan.fingerprint, dialog, clock: clock(), lang: "ko" })).toEqual({ status: "cost_cap_unenforceable" });
    expect(shown).toEqual([]);
    expect((await readPracticeIndex(dir)).exams).toEqual([]);
  });

  it("상한이 없는 정상 계획은 응시 창에서 승인하면 시험 번호를 받고, 다시 불러도 창 없이 같은 번호다", async () => {
    const plan = await checkedPlan();
    const first = dialogOf("yes");
    const started = await runStartStep({ stateDir: dir, planId: plan.planId, currentFingerprint: plan.fingerprint, dialog: first.dialog, clock: clock(), lang: "ko" });
    expect(started).toMatchObject({ status: "started", created: true });
    expect(first.shown[0]).toContain(START_CONSENT.ko);
    const again = dialogOf("no");
    const second = await runStartStep({ stateDir: dir, planId: plan.planId, currentFingerprint: plan.fingerprint, dialog: again.dialog, clock: clock(), lang: "ko" });
    expect(second).toMatchObject({ status: "started", created: false });
    if (started.status === "started" && second.status === "started") expect(second.examId).toBe(started.examId);
    expect(again.shown).toEqual([]);
    expect(outside.counts).toEqual({ children: 0, connections: 0 });
  });

  it("응시를 거절하면 시작하지 않고, 조건 지문이 바뀌면 새 동의가 필요하다", async () => {
    const plan = await checkedPlan();
    expect(await runStartStep({ stateDir: dir, planId: plan.planId, currentFingerprint: plan.fingerprint, dialog: dialogOf("no").dialog, clock: clock(), lang: "ko" })).toEqual({ status: "declined" });
    expect(await runStartStep({ stateDir: dir, planId: plan.planId, currentFingerprint: "0".repeat(64), dialog: dialogOf("yes").dialog, clock: clock(), lang: "ko" })).toEqual({ status: "consent_required" });
    expect((await readPracticeIndex(dir)).exams).toEqual([]);
  });

  it("상한을 바꾸거나 철회한 새 계획은 그 계획에 다시 동의해야 시작한다", async () => {
    const capped = await checkedPlan({ currency: "USD", amount: 5 });
    const withdrawn = await checkedPlan(null);
    expect(withdrawn.fingerprint).not.toBe(capped.fingerprint);
    const { dialog, shown } = dialogOf("yes");
    expect(await runStartStep({ stateDir: dir, planId: withdrawn.planId, currentFingerprint: withdrawn.fingerprint, dialog, clock: clock(), lang: "ko" })).toMatchObject({ status: "started" });
    expect(shown.length).toBe(1);
  });

  it("대체된 이전 계획으로는 시작하지 않는다", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    await runPolicyStep({ stateDir: dir, planId: local.plan.planId, dialog: dialogOf("yes").dialog, query: queryOf().query, clock: clock(), lang: "ko" });
    expect(await runStartStep({ stateDir: dir, planId: local.plan.planId, currentFingerprint: local.plan.fingerprint, dialog: dialogOf("yes").dialog, clock: clock(), lang: "ko" })).toEqual({ status: "superseded" });
  });
});

describe("Windows 확인창", () => {
  it("셸 함수를 거치지 않는 PowerShell을 쓰고 글은 base64로 넘기며 기본 단추는 「아니요」다", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    const request = dialogRequest("start", local.plan, "ko");
    const spec = windowsDialogSpec(request, { SystemRoot: "C:\\Windows" });
    expect(spec.command).toBe(join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    expect(spec.args.slice(0, 4)).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"]);
    const script = spec.args[5]!;
    expect(script).toContain("[System.Windows.MessageBoxResult]::No");
    expect(script).not.toContain(local.plan.planId);
    const encoded = [...script.matchAll(/FromBase64String\('([^']+)'\)/g)].map((match) => Buffer.from(match[1]!, "base64").toString("utf8"));
    expect(encoded[1]).toContain(local.plan.planId);
  });

  it("「예」만 승인이고, 「아니요」는 거절, 창을 못 열거나 닫으면 대기다(실제 창은 띄우지 않는다)", async () => {
    const answer = (stdout: string, code = 0) => windowsDialog(async () => ({ outcome: "exited", exit: { code, signal: null, atMs: 0 }, stdout }) as never, { SystemRoot: "C:\\Windows", AQ_APPROVE: "yes" });
    const request = { stage: "start" as const, title: "t", body: "b" };
    expect(await answer("Yes")(request)).toBe("yes");
    expect(await answer("No")(request)).toBe("no");
    expect(await answer("None")(request)).toBe("unavailable");
    expect(await answer("Yes", 1)(request)).toBe("unavailable");
  });
});
