// 2교시 로컬 계획과 두 번의 동의(첫 실행·캐시·조회 거절·조회만 승인·낡은 승인·비용 상한 집행 불가·상한 변경, 확인창 명령)를 시험한다. 자식 실행과 네트워크 연결 시도를 센다
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stateDir } from "../../src/state/folder.ts";
import { dialogRequest, runPolicyStep, runStartStep, START_CONSENT, windowsDialog, windowsDialogSpec, type Dialog, type PolicyQuery } from "../../src/practice/consent.ts";
import { costCapEnforcement, makeLocalPlan, parseCostCap, readLocalFacts, shellArgsFrom, shellDefinition, type PlanEnvironment } from "../../src/practice/plan.ts";
import { loadPlan, readPracticeIndex, takePracticeLock } from "../../src/practice/state.ts";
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

describe("설정 지문", () => {
  const nl = String.fromCharCode(10);
  const lines = (...rows: string[]): string => rows.join(nl) + nl;
  const base = lines('model = "gpt-test"', 'approval_policy = "on-request"', 'sandbox_mode = "workspace-write"', 'approvals_reviewer = "auto_review"', "[mcp_servers.docs]", 'command = "docs-mcp"');
  /** 응시·정책 조회 폴더가 생기는 임시 폴더(계획 환경으로 넘긴다) */
  const tmpRoot = (): string => join(home, "tmp");
  const printOf = async (text: string, root: string = tmpRoot()): Promise<string | null> => {
    await writeFile(join(home, ".codex", "config.toml"), text);
    return (await readLocalFacts({ ...environment, env: { ...environment.env, TEMP: join(home, "elsewhere-temp") }, tmpRoot: root })).config.fingerprint;
  };
  const trust = (path: string, level = "trusted"): string => lines("[projects.'" + path + "']", 'trust_level = "' + level + '"');

  it("Codex·데스크톱 앱이 스스로 다시 쓰는 칸(꼴이 맞는 다른 폴더 신뢰·화면 설정·TUI 안내·안내 숨김)과 칸 차례는 지문을 바꾸지 않고, 시험 조건 칸은 바꾼다(14단계 실기기)", async () => {
    const before = await printOf(base);
    const volatile = base + trust("C:/work/other") + lines("[desktop]", 'appearanceTheme = "dark"', "[tui]", "screen_reader_detection_done = true", "[tui.model_availability_nux]", '"model-example" = 1', "[notice]", "hide_full_access_warning = true", "[notice.model_migrations]", 'old = "new"');
    expect(await printOf(volatile)).toBe(before);
    expect(await printOf(lines('approval_policy = "on-request"', 'model = "gpt-test"', 'approvals_reviewer = "auto_review"', 'sandbox_mode = "workspace-write"', "", "[mcp_servers.docs]", 'command = "docs-mcp"'))).toBe(before);
    for (const changed of [base.replace("on-request", "never"), base.replace("gpt-test", "gpt-other"), base.replace("docs-mcp", "docs-mcp-2"), base + lines("[hooks]", 'state = "x"'), base + lines("[features]", "hooks = true")]) {
      expect([changed, await printOf(changed)]).not.toEqual([changed, before]);
    }
    // 아주 큰 정수(BigInt로 풀림)도 지문을 낸다
    const big = await printOf(base + lines("big_number = 9007199254740993"));
    expect(big).toMatch(/^[0-9a-f]{64}$/);
    expect(big).not.toBe(before);
    // 풀리지 않는 설정은 바이트 그대로 지문을 낸다
    expect(await printOf("model = [")).not.toBe(before);
  });

  it("응시·정책 조회에 쓰는 임시 폴더(계획 환경으로 넘긴 것)와 같거나 그 위·아래 경로의 신뢰 변경은 지문을 바꾸고, 키는 원본 그대로 견준다", async () => {
    const before = await printOf(base);
    for (const path of [tmpRoot(), home, join(tmpRoot(), "aq-practice-ledger-x")]) {
      const trusted = await printOf(base + trust(path));
      expect([path, trusted]).not.toEqual([path, before]);
      expect(await printOf(base + trust(path, "untrusted"))).not.toBe(trusted);
      // 대소문자·구분자만 다른 키도 이 폴더의 항목으로 보아 남기고, 원본 키를 그대로 적는다
      const variant = path.toUpperCase().split(String.fromCharCode(92)).join("/");
      const other = await printOf(base + trust(variant));
      expect([variant, other]).not.toEqual([variant, before]);
      expect(other).not.toBe(trusted);
    }
    expect(await printOf(base + trust(join(home, "elsewhere")))).toBe(before);
    // 환경 변수 TEMP가 다른 곳을 가리켜도 계획 환경의 임시 폴더를 본다
    expect(await printOf(base + trust(join(home, "elsewhere-temp")))).toBe(before);
    // 같은 폴더를 가리키는 두 키가 있으면 앞 키의 신뢰를 바꿔도 지문이 바뀐다
    const pair = (first: string): string => base + trust(tmpRoot(), first) + trust(tmpRoot().toUpperCase(), "trusted");
    expect(await printOf(pair("untrusted"))).not.toBe(await printOf(pair("trusted")));
    // 유니코드 대소문자는 합치지 않는다(서로 다른 폴더)
    const dotted = join(tmpRoot(), String.fromCharCode(0x130));
    const combining = join(tmpRoot(), "i" + String.fromCharCode(0x307));
    expect(await printOf(base + trust(dotted))).not.toBe(await printOf(base + trust(combining)));
  });

  it("임시 폴더가 정션이면 그 실제 경로에 걸린 신뢰 변경도 지문을 바꾼다", async () => {
    const real = join(home, "real-temp");
    const link = join(home, "linked-temp");
    await mkdir(real, { recursive: true });
    await symlink(real, link, "junction");
    const before = await printOf(base, link);
    expect(await printOf(base + trust(real), link)).not.toBe(before);
    expect(await printOf(base + trust(join(home, "unrelated")), link)).toBe(before);
  });

  it("TOML 값의 종류를 지킨다: 날짜와 같은 글자의 문자열, 서로 다른 비유한 수, 정수와 소수점 실수는 지문이 다르다", async () => {
    const prints = [
      await printOf(base + lines("stamp = 1979-05-27T07:32:00Z")),
      await printOf(base + lines('stamp = "1979-05-27T07:32:00.000Z"')),
      await printOf(base + lines("stamp = 1979-05-27T07:32:00.0001Z")),
      await printOf(base + lines("limit = inf")),
      await printOf(base + lines("limit = -inf")),
      await printOf(base + lines("limit = nan")),
      await printOf(base + lines("model_context_window = 100000")),
      await printOf(base + lines("model_context_window = 100000.0")),
    ];
    expect(new Set(prints).size).toBe(prints.length);
  });

  it("자동으로 다시 쓰는 칸이라도 Codex가 받아들이는 종류·범위가 아니면 지문에 남는다", async () => {
    const valid = await printOf(base + lines("[tui.model_availability_nux]", '"model-example" = 1'));
    expect(valid).toBe(await printOf(base));
    for (const bad of ["1.0", "-1", "4294967296"]) expect([bad, await printOf(base + lines("[tui.model_availability_nux]", '"model-example" = ' + bad))]).not.toEqual([bad, valid]);
    expect(await printOf(base + lines("[tui]", "model_availability_nux = true"))).not.toBe(valid);
    expect(await printOf(base + lines("[tui]", 'animations = "yes"'))).not.toBe(valid);
    expect(await printOf(base + lines("[notice.hide_full_access_warning]", "x = true"))).not.toBe(valid);
    expect(await printOf(base + lines("[notice.model_migrations]", "old = 1"))).not.toBe(valid);
    expect(await printOf(base + lines("[notice]", 'hide_full_access_warning = "yes"'))).not.toBe(valid);
    expect(await printOf(base + trust("C:/work/other", "maybe"))).not.toBe(valid);
    expect(await printOf(base + lines("[projects.'C:/work/other']", 'trust_level = "trusted"', 'note = "x"'))).not.toBe(valid);
    expect(await printOf(base + lines("desktop = 3"))).not.toBe(valid);
  });
});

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
    expect((await makeLocalPlan(dir, { ...environment, osRelease: "10.0.19045" }, options, clock())).unsupported).toBe("windows_version_not_supported");
    expect((await makeLocalPlan(dir, { ...environment, osRelease: "garbage" }, options, clock())).unsupported).toBe("windows_version_not_supported");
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
      const outcome = await runPolicyStep({ stateDir: dir, planId: local.plan.planId, currentFingerprint: async () => local.plan.fingerprint, dialog, query, clock: clock(), lang: "ko" });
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
    const outcome = await runPolicyStep({ stateDir: dir, planId: local.plan.planId, currentFingerprint: async () => local.plan.fingerprint, dialog, query, clock: clock(), lang: "ko" });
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
    const outcome = await runPolicyStep({ stateDir: dir, planId: local.plan.planId, currentFingerprint: async () => local.plan.fingerprint, dialog: dialogOf("yes").dialog, query: queryOf().query, clock: clock(), lang: "ko" });
    if (outcome.status !== "checked") throw new Error("정책 확인 실패");
    return (await loadPlan(dir, outcome.planId))!;
  }

  it("정책을 확인하지 않은 계획은 응시 창을 띄우지 않는다", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    const { dialog, shown } = dialogOf("yes");
    expect(await runStartStep({ stateDir: dir, planId: local.plan.planId, currentFingerprint: async () => local.plan.fingerprint, dialog, clock: clock(), lang: "ko" })).toEqual({ status: "policy_required" });
    expect(shown).toEqual([]);
  });

  it("비용 상한을 제공자가 집행할 수 없으면 응시를 승인해도 시작하지 않고 창도 띄우지 않는다", async () => {
    const plan = await checkedPlan({ currency: "USD", amount: 5 });
    const { dialog, shown } = dialogOf("yes");
    expect(await runStartStep({ stateDir: dir, planId: plan.planId, currentFingerprint: async () => plan.fingerprint, dialog, clock: clock(), lang: "ko" })).toEqual({ status: "cost_cap_unenforceable" });
    expect(shown).toEqual([]);
    expect((await readPracticeIndex(dir)).exams).toEqual([]);
  });

  it("상한이 없는 정상 계획은 응시 창에서 승인하면 시험 번호를 받고, 다시 불러도 창 없이 같은 번호다", async () => {
    const plan = await checkedPlan();
    const first = dialogOf("yes");
    const started = await runStartStep({ stateDir: dir, planId: plan.planId, currentFingerprint: async () => plan.fingerprint, dialog: first.dialog, clock: clock(), lang: "ko" });
    expect(started).toMatchObject({ status: "started", created: true });
    expect(first.shown[0]).toContain(START_CONSENT.ko);
    const again = dialogOf("no");
    const second = await runStartStep({ stateDir: dir, planId: plan.planId, currentFingerprint: async () => plan.fingerprint, dialog: again.dialog, clock: clock(), lang: "ko" });
    expect(second).toMatchObject({ status: "started", created: false });
    if (started.status === "started" && second.status === "started") expect(second.examId).toBe(started.examId);
    expect(again.shown).toEqual([]);
    expect(outside.counts).toEqual({ children: 0, connections: 0 });
  });

  it("응시를 거절하면 시작하지 않고, 조건 지문이 바뀌면 새 동의가 필요하다", async () => {
    const plan = await checkedPlan();
    expect(await runStartStep({ stateDir: dir, planId: plan.planId, currentFingerprint: async () => plan.fingerprint, dialog: dialogOf("no").dialog, clock: clock(), lang: "ko" })).toEqual({ status: "declined" });
    expect(await runStartStep({ stateDir: dir, planId: plan.planId, currentFingerprint: async () => "0".repeat(64), dialog: dialogOf("yes").dialog, clock: clock(), lang: "ko" })).toEqual({ status: "consent_required" });
    expect((await readPracticeIndex(dir)).exams).toEqual([]);
  });

  it("상한을 바꾸거나 철회한 새 계획은 그 계획에 다시 동의해야 시작한다", async () => {
    const capped = await checkedPlan({ currency: "USD", amount: 5 });
    const withdrawn = await checkedPlan(null);
    expect(withdrawn.fingerprint).not.toBe(capped.fingerprint);
    const { dialog, shown } = dialogOf("yes");
    expect(await runStartStep({ stateDir: dir, planId: withdrawn.planId, currentFingerprint: async () => withdrawn.fingerprint, dialog, clock: clock(), lang: "ko" })).toMatchObject({ status: "started" });
    expect(shown.length).toBe(1);
  });

  it("대체된 이전 계획으로는 시작하지 않는다", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    await runPolicyStep({ stateDir: dir, planId: local.plan.planId, currentFingerprint: async () => local.plan.fingerprint, dialog: dialogOf("yes").dialog, query: queryOf().query, clock: clock(), lang: "ko" });
    expect(await runStartStep({ stateDir: dir, planId: local.plan.planId, currentFingerprint: async () => local.plan.fingerprint, dialog: dialogOf("yes").dialog, clock: clock(), lang: "ko" })).toEqual({ status: "superseded" });
  });
});

describe("Windows 확인창", () => {
  it("셸 함수를 거치지 않는 PowerShell을 쓰고 글은 base64로 넘기며 기본 단추는 「아니요」다", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    const request = dialogRequest("start", local.plan, "ko");
    const spec = windowsDialogSpec(request);
    expect(spec.command).toBe(join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    expect(spec.args.slice(0, 4)).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"]);
    const script = spec.args[5]!;
    expect(script).toContain("[System.Windows.MessageBoxResult]::No");
    expect(script).toContain("[System.Windows.MessageBoxButton]::YesNoCancel");
    expect(windowsDialogSpec(request).command).toBe(windowsDialogSpec(request, "C:\\Windows").command);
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

describe("짝 검토 6단계 반례", () => {
  it("같은 계획의 정책 조회 둘이 겹쳐도 확정 계획은 하나이고 둘 다 그 번호를 받는다", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: PolicyQuery = async () => {
      await gate;
      return { status: "ok", version: "0.172.0", summary: { a: 1 } };
    };
    const fast: PolicyQuery = async () => ({ status: "ok", version: "0.172.0", summary: { a: 1 } });
    const base = { stateDir: dir, planId: local.plan.planId, dialog: dialogOf("yes").dialog, clock: clock(), lang: "ko" as const, currentFingerprint: async () => local.plan.fingerprint };
    const first = runPolicyStep({ ...base, query: slow });
    const second = await runPolicyStep({ ...base, query: fast });
    release();
    const one = await first;
    // 늦은 쪽이 승인 전에 대체를 보든, 조회 뒤에 보든 같은 승자 번호를 받는다
    const late = await runPolicyStep({ ...base, query: fast });
    expect(late).toMatchObject({ status: "checked" });
    if (late.status === "checked" && second.status === "checked") expect(late.planId).toBe(second.planId);
    expect(second.status).toBe("checked");
    expect(one.status).toBe("checked");
    if (one.status !== "checked" || second.status !== "checked") return;
    expect(one.planId).toBe(second.planId);
    expect((await loadPlan(dir, local.plan.planId))?.supersededBy).toBe(second.planId);
    const plans = (await readPracticeIndex(dir)).plans.filter((plan) => plan.conditions.policy.status === "checked" && plan.supersededBy === null);
    expect(plans.map((plan) => plan.planId)).toEqual([second.planId]);
  });

  it("확인창이 열린 동안 조건이 바뀌면 조회·예약하지 않는다", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    let current = local.plan.fingerprint;
    const changing: Dialog = async () => {
      current = "f".repeat(64);
      return "yes";
    };
    const { query, calls } = queryOf();
    expect(await runPolicyStep({ stateDir: dir, planId: local.plan.planId, dialog: changing, query, clock: clock(), lang: "ko", currentFingerprint: async () => current })).toEqual({ status: "stale" });
    expect(calls).toEqual([]);
    const checked = await runPolicyStep({ stateDir: dir, planId: local.plan.planId, dialog: dialogOf("yes").dialog, query, clock: clock(), lang: "ko", currentFingerprint: async () => local.plan.fingerprint });
    if (checked.status !== "checked") throw new Error("확인 실패");
    const plan = (await loadPlan(dir, checked.planId))!;
    let now = plan.fingerprint;
    const startChanging: Dialog = async () => {
      now = "e".repeat(64);
      return "yes";
    };
    expect(await runStartStep({ stateDir: dir, planId: plan.planId, currentFingerprint: async () => now, dialog: startChanging, clock: clock(), lang: "ko" })).toEqual({ status: "consent_required" });
    expect((await readPracticeIndex(dir)).exams).toEqual([]);
    expect((await loadPlan(dir, plan.planId))?.approvals.start).toBeNull();
  });

  it("훅·덮어쓰기 지침도 지문에 들고, 설정을 읽지 못하면 없음이 아니라 읽지 못함·미지원이다", async () => {
    const before = await makeLocalPlan(dir, environment, options, clock());
    await writeFile(join(home, ".codex", "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ command: "notify" }] } }));
    await writeFile(join(home, ".codex", "AGENTS.override.md"), "# override\n");
    const after = await makeLocalPlan(dir, environment, options, clock());
    expect(after.plan.fingerprint).not.toBe(before.plan.fingerprint);
    expect(after.facts.config.hooks).toEqual({ sources: 1, sessionStart: true, unreadable: 0 });
    const { rm, mkdir: makeDir } = await import("node:fs/promises");
    await rm(join(home, ".codex", "config.toml"));
    await makeDir(join(home, ".codex", "config.toml"));
    const unreadable = await makeLocalPlan(dir, environment, options, clock());
    expect(unreadable.facts.config.status).toBe("unreadable");
    expect(unreadable.unsupported).toBe("config_unreadable");
  });

  it("셸 정의: 실제 codex 호출 줄의 인수만, 마지막 정의만, 주석·문자열은 보지 않는다", () => {
    expect(shellDefinition("function codex { & codex.exe --no-daemon @args }")).toEqual({ found: true, flags: ["--no-daemon"], certain: true });
    expect(shellDefinition('codex() {\n  command codex --no-daemon "$@"\n}\n')).toEqual({ found: true, flags: ["--no-daemon"], certain: true });
    expect(shellDefinition('function codex {\n  Write-Host "--no-daemon"\n  & codex.exe @args\n}\n')).toEqual({ found: true, flags: [], certain: true });
    expect(shellDefinition("# function codex { codex.exe --no-daemon @args }\n").found).toBe(false);
    expect(shellDefinition("function codex { codex.exe --no-daemon @args }\nfunction codex { codex.exe @args }\n")).toEqual({ found: true, flags: [], certain: true });
    expect(shellDefinition("function codex { codex.exe --no-daemon @args; codex.exe --other @args }").certain).toBe(false);
  });

  it("PATH의 상대 경로와 네트워크 공유는 보지 않고 실행 파일은 절대 경로다", async () => {
    const local = await makeLocalPlan(dir, { ...environment, env: { PATH: ["\\\\server\\share", "bin", bin].join(";") } }, options, clock());
    expect(local.plan.conditions.executable.path).toBe(join(bin, "codex.exe"));
    const none = await makeLocalPlan(dir, { ...environment, env: { PATH: "\\\\server\\share;relative" } }, options, clock());
    expect(none.unsupported).toBe("codex_not_found");
  });

  it("비용 상한은 유한하고 범위 안의 값만 받는다", () => {
    expect(parseCostCap(`USD:${"9".repeat(320)}`)).toBe("invalid");
    expect(parseCostCap("USD:1000000001")).toBe("invalid");
    expect(parseCostCap("usd:12.5")).toEqual({ currency: "USD", amount: 12.5 });
  });

  it("확인창 글에 사용량 미측정과 확인하지 못한 구성 요소 안내가 들어간다", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    const request = dialogRequest("start", local.plan, "ko", ["훅 1개: 동작 확인 못 함"]);
    expect(request.body).toContain("사용량: 토큰·금액 미측정");
    expect(request.body).toContain("훅 1개: 동작 확인 못 함");
  });
});

describe("짝 검토 6단계 재확인 반례(주 세션 확인)", () => {
  it("대체를 저장하지 못하면 확정 후보 계획을 남기지 않는다", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    let held: Awaited<ReturnType<typeof takePracticeLock>> = null;
    const query: PolicyQuery = async () => {
      held = await takePracticeLock(dir, { waitMs: 0 });
      return { status: "ok", version: "0.172.0", summary: { a: 1 } };
    };
    const outcome = await runPolicyStep({ stateDir: dir, planId: local.plan.planId, dialog: dialogOf("yes").dialog, query, clock: clock(), lang: "ko", currentFingerprint: async () => local.plan.fingerprint });
    await held!.release();
    expect(outcome).toEqual({ status: "locked" });
    const checked = (await readPracticeIndex(dir)).plans.filter((plan) => plan.conditions.policy.status === "checked");
    expect(checked).toEqual([]);
    expect((await loadPlan(dir, local.plan.planId))?.supersededBy).toBeNull();
  }, 15_000);

  it("조회하는 사이·예약 잠금을 기다리는 사이 조건이 바뀌면 확정·예약하지 않는다", async () => {
    const local = await makeLocalPlan(dir, environment, options, clock());
    let current = local.plan.fingerprint;
    const changingQuery: PolicyQuery = async () => {
      current = "d".repeat(64);
      return { status: "ok", version: "0.172.0", summary: { a: 1 } };
    };
    expect(await runPolicyStep({ stateDir: dir, planId: local.plan.planId, dialog: dialogOf("yes").dialog, query: changingQuery, clock: clock(), lang: "ko", currentFingerprint: async () => current })).toEqual({ status: "stale" });
    current = local.plan.fingerprint;
    const checked = await runPolicyStep({ stateDir: dir, planId: local.plan.planId, dialog: dialogOf("yes").dialog, query: queryOf().query, clock: clock(), lang: "ko", currentFingerprint: async () => current });
    if (checked.status !== "checked") throw new Error("확인 실패");
    const plan = (await loadPlan(dir, checked.planId))!;
    let now = plan.fingerprint;
    const held = await takePracticeLock(dir, { waitMs: 0 });
    const pending = runStartStep({ stateDir: dir, planId: plan.planId, currentFingerprint: async () => now, dialog: dialogOf("yes").dialog, clock: clock(), lang: "ko" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    now = "c".repeat(64);
    await held!.release();
    expect(await pending).toEqual({ status: "consent_required" });
    expect((await readPracticeIndex(dir)).exams).toEqual([]);
  });

  it("읽지 못한 훅은 없는 훅과 지문이 다르고, 미지원 사유가 있으면 조회·응시 창을 띄우지 않는다", async () => {
    const none = await makeLocalPlan(dir, environment, options, clock());
    const { mkdir: makeDir } = await import("node:fs/promises");
    await makeDir(join(home, ".codex", "hooks.json"));
    const unreadable = await makeLocalPlan(dir, environment, options, clock());
    expect(unreadable.facts.config.hooks.unreadable).toBe(1);
    expect(unreadable.plan.fingerprint).not.toBe(none.plan.fingerprint);
    const { dialog, shown } = dialogOf("yes");
    const { query, calls } = queryOf();
    expect(await runPolicyStep({ stateDir: dir, planId: none.plan.planId, dialog, query, clock: clock(), lang: "ko", currentFingerprint: async () => none.plan.fingerprint, blocked: "config_unreadable" })).toEqual({ status: "unsupported", reason: "config_unreadable" });
    expect(shown).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("셸 정의: 블록 주석과 따옴표 안의 세미콜론은 호출로 보지 않는다", () => {
    expect(shellDefinition("<#\nfunction codex { codex.exe --no-daemon @args }\n#>\n").found).toBe(false);
    expect(shellDefinition('function codex { Write-Host "x; codex.exe --fake"; & codex.exe --no-daemon @args }')).toEqual({ found: true, flags: ["--no-daemon"], certain: true });
  });

  it("홈이나 Codex 홈이 네트워크 공유면 읽지 않고 미지원이다", async () => {
    const remote = await makeLocalPlan(dir, { ...environment, homedir: "\\\\server\\share\\user" }, options, clock());
    expect(remote.facts.config.status).toBe("unreadable");
    expect(remote.unsupported).not.toBeNull();
    const remoteCodex = await makeLocalPlan(dir, { ...environment, env: { ...environment.env, CODEX_HOME: "//server/share/codex" } }, options, clock());
    expect(remoteCodex.facts.config.status).toBe("unreadable");
  });
});
