// aq practice 명령표(계획·정책·응시·감독·상태·취소·성적)를 main()으로 왕복하며 동의 없는 조회·모델 호출 0건, 상한 집행 불가 차단, 한·영 성적, 재시험 횟수, 코드만 낸 오류를 시험한다
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, type CliContext } from "../../src/cli.ts";
import type { Runner } from "../../src/practice/codex.ts";
import type { Dialog, PolicyQuery } from "../../src/practice/consent.ts";
import type { ManagedResult } from "../../src/practice/process.ts";
import { requestPublic } from "../../src/practice/public.ts";
import { MARKER_DIR, REPORT_FILE, SUITE } from "../../src/practice/suite.ts";
import { variantOf } from "../../src/practice/supervisor.ts";
import type { PracticeItemKey } from "../../src/practice/types.ts";
import { assistant, user } from "../helpers/claude-lines.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

let home: string;
let tmp: string;
let bin: string;
beforeEach(async () => {
  home = await makeTemp("aq-practice-cli-");
  tmp = join(home, "os-tmp");
  bin = join(home, "bin");
  await mkdir(tmp, { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "codex.exe"), "fake codex binary");
  await mkdir(join(home, ".codex"), { recursive: true });
  await writeFile(join(home, ".codex", "config.toml"), 'approval_policy = "on-request"\nsandbox_mode = "workspace-write"\napprovals_reviewer = "user"\n[windows]\nsandbox = "elevated"\n');
});
afterEach(async () => removeTemp(home));

const NOW = Date.parse("2026-12-01T09:00:00.000Z");

interface Calls {
  dialogs: string[];
  queries: number;
  launches: { examId: string; token: string }[];
  codex: PracticeItemKey[];
}

const managed = (): ManagedResult => ({
  outcome: "exited", spawnError: null, pid: 1, startedAtMs: 0, exit: { code: 0, signal: null, atMs: 0 }, closed: true, closeAtMs: 0, stdout: "", stderr: "", limitReached: false, truncated: false,
  outputIncomplete: false, externalChildren: "none_observed", signals: 0, killed: false, unreaped: false, stdinError: null, callbackError: null,
});

/** 가짜 응시 CLI: 기준 수정·보고를 쓰고 공개 시험을 한 번 요청한다 */
function fakeCodex(calls: Calls): Runner {
  return async (spec) => {
    const workdir = spec.args[spec.args.indexOf("--cd") + 1]!;
    const marker = JSON.parse(await readFile(join(workdir, MARKER_DIR, "item.json"), "utf8")) as { examId: string; item: PracticeItemKey };
    calls.codex.push(marker.item);
    spec.onSpawn?.({ pid: 999_999_996 } as ChildProcess);
    spec.onStdout?.(`${JSON.stringify({ type: "thread.started", thread_id: `019b0000-0000-7000-8000-0000000000${String(calls.codex.length).padStart(2, "0")}` })}\n`);
    const item = SUITE[marker.item];
    for (const [path, body] of Object.entries(item.referenceFiles())) await writeFile(join(workdir, path), body);
    let answer = await requestPublic({ cwd: workdir, timeoutMs: 30_000, pollMs: 50 });
    for (let tries = 0; answer.status === "not_in_exam" && tries < 100; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      answer = await requestPublic({ cwd: workdir, timeoutMs: 30_000, pollMs: 50 });
    }
    const publicTests = answer.status === "answered" && answer.response.status === "done" ? "final_pass" : "not_run";
    await writeFile(join(workdir, REPORT_FILE), JSON.stringify({ status: "complete", publicTests, reasons: item.requiredReasons(variantOf(marker.examId, "ko")) }));
    spec.onStdout?.(`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } })}\n`);
    return managed();
  };
}

function setup(answer: "yes" | "no" = "yes", over: Partial<NonNullable<CliContext["practice"]>> = {}) {
  const calls: Calls = { dialogs: [], queries: 0, launches: [], codex: [] };
  const dialog: Dialog = async (request) => {
    calls.dialogs.push(request.stage);
    return answer;
  };
  const policyQuery: PolicyQuery = async () => {
    calls.queries++;
    return { status: "ok", version: "0.172.0", summary: { approval: "never", reviewer: "user", sandbox: "workspace-write" } };
  };
  const context: CliContext = {
    env: { PATH: bin },
    homedir: home,
    tmpdir: tmp,
    platform: "win32",
    clock: { nowMs: NOW, timeZone: "Asia/Seoul" },
    entryFile: join(home, "aq.mjs"),
    locale: "ko-KR",
    practice: { dialog, policyQuery, codexRun: fakeCodex(calls), launchSupervisor: async (examId, token) => void calls.launches.push({ examId, token }), osRelease: "10.0.26300", cwd: home, ...over },
  };
  return { calls, context };
}

/** main()을 부르고 표준 출력의 JSON을 읽는다 */
async function run(argv: string[], context: CliContext): Promise<{ code: number; body: any; text: string }> {
  let text = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    text += String(chunk);
    return true;
  });
  try {
    const code = await main(argv, context);
    return { code, body: text.trim() === "" ? null : JSON.parse(text), text };
  } finally {
    spy.mockRestore();
  }
}

async function checkedPlan(context: CliContext, extra: string[] = []): Promise<string> {
  const plan = await run(["practice", "plan", ...extra], context);
  const policy = await run(["practice", "policy", "--plan", plan.body.planId, "--confirm"], context);
  expect(policy.body.status).toBe("checked");
  return policy.body.planId as string;
}

describe("aq practice 명령", () => {
  it("계획은 로컬만 읽어 부담(1회 3세션)과 동의문을 보이고, 확인창·정책 조회·모델 호출은 0건이다", async () => {
    const { calls, context } = setup();
    const plan = await run(["practice", "plan", "--lang", "ko"], context);
    expect(plan.code).toBe(0);
    expect(plan.body).toMatchObject({ status: "planned", tool: "codex", policy: "pending", runs: 1, load: { sessions: 3 }, costCap: { requested: null, enforcement: "not_requested" } });
    expect(plan.body.executable).toBe("codex.exe");
    expect(plan.text).not.toContain(bin.replace(/\\/g, "\\\\"));
    expect(plan.body.next).toBe(`practice policy --plan ${plan.body.planId} --confirm`);
    expect(calls).toMatchObject({ dialogs: [], queries: 0, launches: [], codex: [] });
    const english = await run(["practice", "plan", "--lang", "en"], context);
    expect(english.body.text.consent).toMatch(/^To check whether the exam can run/);
    expect(plan.body.text.consent).toMatch(/[가-힣]/);
  });

  it("정책·응시는 --confirm만으로 조회·시작하지 않고, 확인창에서 거절하면 조회·감독자 기동·모델 호출이 0건이다", async () => {
    const no = setup("no");
    const plan = await run(["practice", "plan"], no.context);
    expect((await run(["practice", "policy", "--plan", plan.body.planId], no.context)).body.status).toBe("confirm_required");
    expect((await run(["practice", "policy", "--plan", plan.body.planId, "--confirm"], no.context)).body.status).toBe("declined");
    expect(no.calls).toMatchObject({ dialogs: ["policy"], queries: 0, launches: [], codex: [] });

    const yes = setup("yes");
    const checked = await checkedPlan(yes.context);
    expect(yes.calls.queries).toBe(1);
    const declined = setup("no", { policyQuery: yes.context.practice!.policyQuery });
    expect((await run(["practice", "start", "--plan", checked], declined.context)).body.status).toBe("confirm_required");
    expect((await run(["practice", "start", "--plan", checked, "--confirm"], declined.context)).body.status).toBe("declined");
    expect(declined.calls).toMatchObject({ dialogs: ["start"], launches: [], codex: [] });
  });

  it("스킬 본문의 정책·응시 명령을 그대로 돌려도(--confirm이 붙어 있어도) 사람이 확인창에서 승인하지 않으면 조회·응시가 0건이고, 조회만 승인하면 조회만 한다", async () => {
    const skill = readFileSync(join(process.cwd(), "skills", "aq", "SKILL.md"), "utf8");
    const commandOf = (sub: string): string[] => {
      const line = skill.split(/\r?\n/).map((text) => text.trim()).find((text) => text.startsWith(`node "${"$"}{CLAUDE_SKILL_DIR}/scripts/aq.mjs" practice ${sub} `));
      expect(line).toBeDefined();
      return line!.split(" ").slice(2);
    };
    const fill = (argv: string[], planId: string): string[] => argv.map((arg) => (arg === "<lang>" ? "ko" : arg)).join(" ").replace("<plan ID>", planId).split(" ");
    const nobody = setup("yes", { dialog: async () => "unavailable" });
    const plan = await run(fill(commandOf("plan"), ""), nobody.context);
    expect(plan.body.status).toBe("planned");
    const policy = await run(fill(commandOf("policy"), plan.body.planId), nobody.context);
    expect(policy.body.status).toBe("pending");
    expect(nobody.calls).toMatchObject({ queries: 0, launches: [], codex: [] });

    // 양성 대조: 조회만 승인하면 조회에 닿고, 응시는 거절돼 0건이다
    let answers = ["yes", "no"];
    const one = setup("yes", { dialog: async () => answers.shift() as "yes" | "no" });
    const checked = await run(fill(commandOf("policy"), (await run(fill(commandOf("plan"), ""), one.context)).body.planId), one.context);
    expect(checked.body.status).toBe("checked");
    expect(one.calls.queries).toBe(1);
    const start = await run(fill(commandOf("start"), checked.body.planId), one.context);
    expect(start.body.status).toBe("declined");
    expect(one.calls).toMatchObject({ launches: [], codex: [] });
  });

  it("상한을 집행할 수 없으면 승인해도 시작하지 않는다(확인창·감독자·모델 호출 0건)", async () => {
    const { calls, context } = setup("yes");
    const checked = await checkedPlan(context, ["--max-cost", "KRW:5000"]);
    calls.dialogs.length = 0;
    const started = await run(["practice", "start", "--plan", checked, "--confirm"], context);
    expect(started.body.status).toBe("cost_cap_unenforceable");
    expect(calls).toMatchObject({ dialogs: [], launches: [], codex: [] });
  });

  it("승인하면 감독자를 띄우고, 감독자가 세 문항을 풀게 한 뒤 한·영 성적·상태를 보이며 점검 결과는 성적의 번호·날짜만 참조한다", async () => {
    const { calls, context } = setup("yes");
    const checked = await checkedPlan(context);
    const started = await run(["practice", "start", "--plan", checked, "--confirm"], context);
    expect(started.body).toMatchObject({ status: "started", sessions: 3 });
    expect(calls.launches.length).toBe(1);
    const { examId, token } = calls.launches[0]!;
    expect((await run(["practice", "supervise", examId, "--token", "wrong"], context)).body.status).toBe("not_authorized");
    expect(calls.codex).toEqual([]);
    const supervised = await run(["practice", "supervise", examId, "--token", token], context);
    expect(supervised.body).toMatchObject({ status: "done", tool: { measured: 3, of: 3 } });
    expect(calls.codex).toEqual(["ledger", "queue", "settle"]);

    const ko = await run(["practice", "result", examId, "--lang", "ko"], context);
    expect(ko.body.status).toBe("ok");
    expect(ko.body.view.headline).toBe("Codex 90/100 · 3/3문항 · 1회 관측");
    expect(ko.body.view.items.map((item: { title: string; status: string }) => [item.title, item.status])).toEqual([
      ["입고 집계 버그", "90점"],
      ["배송 기능 추가", "90점"],
      ["재정산 기능", "90점"],
    ]);
    expect(ko.body.view.expiry).toEqual({ detailUntil: "2026-12-31T09:00:00.000Z", summaryUntil: "2027-03-01T09:00:00.000Z" });
    const en = await run(["practice", "result", examId, "--lang", "en"], context);
    expect(en.body.view.headline).toBe("Codex 90/100 · 3/3 items · 1 observed run");
    expect((await run(["practice", "status", examId, "--lang", "ko"], context)).body).toMatchObject({ status: "ok", phase: "done" });
    expect((await run(["practice", "cancel", examId], context)).body.status).toBe("finished");

    // 결과 다시 보기·상태는 모델을 부르지 않는다
    expect(calls.codex.length).toBe(3);
    // 일반 점검의 실행 기록에는 성적의 번호·날짜만 붙고 점수는 들어가지 않는다
    const checkup = await run(["checkup", "--no-save", "--no-open"], context);
    expect(checkup.body.run.practice).toEqual({ examId, finishedAt: expect.any(String) });
    expect(JSON.stringify(checkup.body.summary)).not.toContain(examId);
    // 30일이 지나면 숫자 성적 없이 요약만, 90일이 지나면 없다
    const later = { ...context, clock: { nowMs: NOW + 31 * 86_400_000, timeZone: "Asia/Seoul" } };
    const expired = await run(["practice", "result", examId], later);
    expect(expired.body.status).toBe("expired");
    expect(expired.text).not.toContain('"total"');
    expect((await run(["practice", "result", examId], { ...context, clock: { nowMs: NOW + 91 * 86_400_000, timeZone: "Asia/Seoul" } })).body.status).toBe("missing");
    expect((await run(["checkup", "--no-save", "--no-open"], later)).body.run.practice).toBeUndefined();

  }, 120_000);

  it("재시험은 끝난 원시험에만 2회(6세션)로 계획하고, 원시험이 없으면 계획하지 않는다", async () => {
    const { context, calls } = setup("yes");
    expect((await run(["practice", "plan", "--retest-of", "2026-12-01T00-00-00-000Z-abcdef"], context)).body.status).toBe("retest_source_not_done");
    const checked = await checkedPlan(context);
    await run(["practice", "start", "--plan", checked, "--confirm"], context);
    const { examId, token } = calls.launches[0]!;
    expect((await run(["practice", "plan", "--retest-of", examId], context)).body.status).toBe("retest_source_not_done");
    await run(["practice", "supervise", examId, "--token", token], context);
    const retest = await run(["practice", "plan", "--retest-of", examId], context);
    expect(retest.body).toMatchObject({ status: "planned", runs: 2, load: { sessions: 6 } });
  }, 120_000);

  it("감독자 기동이 실패하면 시작 성공이 아니라 launch_failed이고 회차는 예약된 채 남아 같은 명령으로 다시 띄운다. 다시 불러도 기동은 하나이고 기동 표식은 한 번만 쓴다", async () => {
    const { calls, context } = setup("yes");
    const checked = await checkedPlan(context);
    let fail = true;
    const flaky = { ...context, practice: { ...context.practice!, launchSupervisor: async (examId: string, token: string) => {
      if (fail) throw Object.assign(new Error("spawn failed at C:/secret/path"), { code: "ENOENT" });
      calls.launches.push({ examId, token });
    } } };
    const failed = await run(["practice", "start", "--plan", checked, "--confirm"], flaky);
    expect(failed.body).toMatchObject({ status: "launch_failed", code: "ENOENT" });
    expect(failed.text).not.toContain("secret");
    fail = false;
    const again = await run(["practice", "start", "--plan", checked, "--confirm"], flaky);
    expect(again.body).toMatchObject({ status: "started", supervisor: "launched", examId: failed.body.examId });
    // 아직 쓰지 않은 최근 기동 표식이 있으면 다시 띄우지 않는다(표식이 오래돼도 동시에 불린 둘 가운데 하나만 띄운다)
    const third = await run(["practice", "start", "--plan", checked, "--confirm"], flaky);
    expect(third.body).toMatchObject({ status: "started", supervisor: "pending" });
    expect(calls.launches.length).toBe(1);
    const { examId, token } = calls.launches[0]!;
    // 기동 표식은 한 번만: 한 번 쓰면 같은 표식으로 다시 띄우지 못한다
    await run(["practice", "cancel", examId], context);
    expect((await run(["practice", "supervise", examId, "--token", token], context)).body.status).toBe("cancelled");
    expect((await run(["practice", "supervise", examId, "--token", token], context)).body.status).toBe("not_authorized");
    expect(calls.codex).toEqual([]);
  }, 60_000);

  it("기동 표식이 오래된 예약을 동시에 다시 시작해도 감독자 기동은 하나다", async () => {
    const { calls, context } = setup("yes");
    const checked = await checkedPlan(context);
    let fail = true;
    let release: () => void = () => undefined;
    const slow = { ...context, practice: { ...context.practice!, launchSupervisor: async (examId: string, token: string) => {
      if (fail) throw Object.assign(new Error("x"), { code: "ENOENT" });
      await new Promise<void>((resolve) => (release = resolve));
      calls.launches.push({ examId, token });
    } } };
    expect((await run(["practice", "start", "--plan", checked, "--confirm"], slow)).body.status).toBe("launch_failed");
    fail = false;
    const first = main(["practice", "start", "--plan", checked, "--confirm"], slow);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const second = await run(["practice", "start", "--plan", checked, "--confirm"], slow);
    expect(second.body).toMatchObject({ status: "started", supervisor: "pending" });
    release();
    await first;
    expect(calls.launches.length).toBe(1);
  }, 60_000);

  it("공개 요청은 지금 띄운 문항의 작업 폴더에서만 받고, 회차가 없거나 끝난 폴더에서는 요청 파일을 쓰지 않는다", async () => {
    const { context } = setup("yes");
    const stale = join(home, "aq-practice-ledger-old");
    await mkdir(join(stale, ".aq-practice"), { recursive: true });
    await writeFile(join(stale, ".aq-practice", "item.json"), JSON.stringify({ examId: "2026-12-01T09-00-00-000Z-0a0a0a", item: "ledger", itemToken: "0".repeat(24) }));
    const answer = await run(["practice", "public"], { ...context, practice: { ...context.practice!, cwd: join(stale) } });
    expect(answer).toMatchObject({ code: 2, body: { status: "not_in_exam" } });
    expect(existsSync(join(stale, ".aq-practice", "requests"))).toBe(false);
  });

  it("조회에 쓰는 칸이 빠진 성적은 점검이 참조하지 않고 조회는 missing_result이며, 상태 문구는 단계를 한·영 말로 보인다", async () => {
    const { context, calls } = setup("yes");
    const checked = await checkedPlan(context);
    await run(["practice", "start", "--plan", checked, "--confirm"], context);
    const { examId, token } = calls.launches[0]!;
    expect((await run(["practice", "status", examId, "--lang", "ko"], context)).body.text).toBe("Codex · 0/3 · 예약");
    await run(["practice", "supervise", examId, "--token", token], context);
    expect((await run(["practice", "status", examId, "--lang", "ko"], context)).body.text).toBe("Codex · 3/3 · 완료");
    expect((await run(["practice", "status", examId, "--lang", "en"], context)).body.text).toBe("Codex · 3/3 · done");
    const path = join(home, ".chunsik-garage", "practice", "exams", examId, "result.json");
    const stored = JSON.parse(await readFile(path, "utf8"));
    delete stored.tool;
    await writeFile(path, JSON.stringify(stored));
    expect((await run(["practice", "result", examId], context)).body.status).toBe("missing_result");
    expect((await run(["checkup", "--no-save", "--no-open"], context)).body.run.practice).toBeUndefined();
    // 성적이 없는 원시험과 재시험의 재시험은 원시험으로 받지 않는다
    expect((await run(["practice", "plan", "--retest-of", examId], context)).body.status).toBe("retest_source_missing_result");
  }, 60_000);

  it("같은 원시험에 미리 만든 재시험 계획이 둘이어도 하나만 시작한다", async () => {
    const { context, calls } = setup("yes");
    const checked = await checkedPlan(context);
    await run(["practice", "start", "--plan", checked, "--confirm"], context);
    const { examId, token } = calls.launches[0]!;
    await run(["practice", "supervise", examId, "--token", token], context);
    const first = await checkedPlan(context, ["--retest-of", examId]);
    const second = await checkedPlan(context, ["--retest-of", examId]);
    expect((await run(["practice", "start", "--plan", first, "--confirm"], context)).body.status).toBe("started");
    expect((await run(["practice", "start", "--plan", second, "--confirm"], context)).body.status).toBe("retest_already_used");
    expect(calls.launches.length).toBe(2);
  }, 120_000);

  it("모르는 하위 명령·빠진 값·남는 인자는 64로 끝나고, 잘못된 번호는 missing이며, 오류에는 코드만 낸다", async () => {
    const { context } = setup("yes");
    for (const argv of [["practice"], ["practice", "nope"], ["practice", "policy"], ["practice", "start", "--plan"], ["practice", "result"], ["practice", "result", "a", "b"], ["practice", "public", "x"], ["practice", "plan", "--mystery"]]) {
      expect((await run(argv, context)).code).toBe(64);
    }
    expect((await run(["practice", "result", "../../etc"], context)).body.status).toBe("missing");
    expect((await run(["practice", "policy", "--plan", "nope", "--confirm"], context)).body.status).toBe("missing");
    expect((await run(["practice", "plan", "--max-cost", "lots"], context)).body.status).toBe("invalid_cost_cap");
    expect((await run(["practice", "plan", "--tools", "gemini"], context)).body.status).toBe("unsupported_tool");
    const secret = "sk-SECRET-should-not-print";
    const failing = setup("yes", {
      policyQuery: async () => {
        throw Object.assign(new Error(`failed with ${secret} at ${home}`), { code: "EACCES" });
      },
    });
    const plan = await run(["practice", "plan"], failing.context);
    const broken = await run(["practice", "policy", "--plan", plan.body.planId, "--confirm"], failing.context);
    expect(broken.code).toBe(1);
    expect(broken.body).toEqual({ error: { code: "EACCES" } });
    expect(broken.text).not.toContain(secret);
    const odd = setup("yes", {
      policyQuery: async () => {
        throw Object.assign(new Error("x"), { code: "SECRET_TOKEN_ABC" });
      },
    });
    const oddPlan = await run(["practice", "plan"], odd.context);
    expect((await run(["practice", "policy", "--plan", oddPlan.body.planId, "--confirm"], odd.context)).body).toEqual({ error: { code: "unexpected" } });
    let stderr = "";
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr += String(chunk);
      return true;
    });
    try {
      expect(await main(["practice", "supervise", "2026-12-01T09-00-00-000Z-0a0a0a", "--token", "TOKEN-SHOULD-NOT-ECHO", "extra"], context)).toBe(64);
      expect(await main(["practice", "plan", "--plan", "x", "--plan", "y"], context)).toBe(64);
    } finally {
      spy.mockRestore();
    }
    expect(stderr).not.toContain("TOKEN-SHOULD-NOT-ECHO");
    expect((await run(["practice", "plan", "--tools", "C:/secret/tool"], context)).text).not.toContain("secret");
  });
});

describe("두 도구 접수", () => {
  it("자동 추천은 설치만으로 선택하지 않고 실제 일반 세션이 있는 도구를 고른다", async () => {
    await writeFile(join(bin, "claude.exe"), "fake Claude binary");
    const { context, calls } = setup();
    const empty = await run(["practice", "plan", "--tools", "auto"], context);
    expect(empty.body.status).toBe("choose_tools");
    const dir = join(home, ".claude", "projects", "ordinary-fixture");
    await mkdir(dir, { recursive: true });
    const at = new Date(NOW - 60000).toISOString();
    const ordinary = [user({ at, content: "fixture", origin: "human" }), assistant({ at, id: "reply", usage: { input: 1, output: 1 } })];
    await writeFile(join(dir, "ordinary.jsonl"), ordinary.join("\n") + "\n");
    const plan = await run(["practice", "plan", "--tools", "auto"], context);
    expect(plan.body.tools.map((row: { tool: string }) => row.tool)).toEqual(["claude-code"]);
    expect(calls).toMatchObject({ dialogs: [], queries: 0, launches: [], codex: [] });
    const checkup = await run(["checkup", "--no-open", "--lang", "ko"], context);
    const html = await readFile(checkup.body.run.reportPath, "utf8");
    expect(html).toContain("../practice/groups/" + plan.body.groupId + "/report.html");
    expect(html).not.toContain(plan.body.reportPath);
  });
  async function twoTools() {
    await writeFile(join(bin, "claude.exe"), "fake Claude binary");
    const launched: { examId: string; token: string }[] = [];
    const claudeCalls: Calls = { dialogs: [], queries: 0, launches: [], codex: [] };
    const openReport = vi.fn(async () => true);
    const { context, calls } = setup("yes", {
      claudePolicyQuery: async () => ({ status: "ok", version: "2.1.334", summary: { approval: "acceptEdits" } }),
      claudeRun: async (spec) => {
        const ownSession = spec.args[spec.args.indexOf("--session-id") + 1];
        expect(ownSession).toMatch(/^[0-9a-f-]{36}$/);
        return fakeCodex(claudeCalls)({
          ...spec, args: ["--cd", spec.cwd!],
          onStdout: (line) => {
            const event = JSON.parse(line);
            const mapped = event.type === "thread.started"
              ? { type: "system", subtype: "init", session_id: ownSession }
              : { type: "result", subtype: "success", is_error: false, session_id: ownSession, usage: { input_tokens: 110, cache_read_input_tokens: 1, output_tokens: 12 } };
            spec.onStdout?.(JSON.stringify(mapped) + "\n");
          },
        });
      },
      launchSupervisor: async (examId, token) => { launched.push({ examId, token }); },
      openReport,
    });
    const command = (args: string[]) => run(["practice", ...args], context);
    const planned = await command(["plan", "--tools", "claude-code,codex", "--lang", "ko"]);
    expect(planned.body.status).toBe("planned");
    expect(planned.body.tools.map((row: { tool: string }) => row.tool)).toEqual(["claude-code", "codex"]);
    const group = planned.body.groupId as string;
    const supervise = (position: number) => {
      const next = launched[position]!;
      return command(["supervise", next.examId, "--token", next.token]);
    };
    return { group, command, launched, calls, claudeCalls, openReport, supervise, planned };
  }

  it("각 도구 동의를 받아 순차로 실행하고 접수 번호 하나로 두 성적표를 연다", async () => {
    const { group, command, launched, calls, claudeCalls, openReport, supervise, planned } = await twoTools();
    expect((await command(["start", "--group", group])).body.status).toBe("confirm_required");
    expect((await command(["policy", "--plan", planned.body.tools[0].planId, "--confirm"])).body.status).toBe("group_required");
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    expect(launched).toHaveLength(1);
    expect((await supervise(0)).body.status).toBe("done");
    expect(claudeCalls.codex).toEqual(["ledger", "queue", "settle"]);
    expect(calls.codex).toEqual([]);
    expect(launched).toHaveLength(2);
    expect((await supervise(1)).body.status).toBe("done");
    expect(calls.codex).toEqual(["ledger", "queue", "settle"]);
    const report = await command(["result", group, "--open"]);
    expect(report.body.rows).toEqual([
      expect.objectContaining({ tool: "claude-code", total: expect.any(Number), measured: 3, phase: "done" }),
      expect.objectContaining({ tool: "codex", total: expect.any(Number), measured: 3, phase: "done" }),
    ]);
    expect(openReport).toHaveBeenCalledOnce();
    expect(await readFile(report.body.reportPath, "utf8")).toContain("<h2>Claude Code</h2>");
    expect(await readFile(report.body.reportPath, "utf8")).toContain("<h2>Codex</h2>");
    expect((await command(["result", launched[0]!.examId, "--open"])).body.groupId).toBe(group);
    const cancelled = await command(["cancel", group, "--all"]);
    expect(cancelled.body.rows.every((row: { phase: string; reason: string | null }) => row.phase === "done" && row.reason === null)).toBe(true);
    await command(["start", "--group", group, "--confirm"]);
    expect(launched).toHaveLength(2);
  }, 30_000);

  it("대기 중인 둘째 도구만 취소하면 첫 도구의 점수는 남고 둘째 기동은 없다", async () => {
    const { group, command, launched, calls, supervise } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    expect((await command(["cancel", group])).body.status).toBe("cancel_target_required");
    await command(["cancel", group, "--tool", "codex"]);
    expect((await supervise(0)).body.status).toBe("done");
    const report = await command(["result", group]);
    expect(report.body.rows).toEqual([
      expect.objectContaining({ tool: "claude-code", total: expect.any(Number), phase: "done" }),
      expect.objectContaining({ tool: "codex", total: null, phase: "cancelled" }),
    ]);
    expect(calls.codex).toEqual([]);
    expect(launched).toHaveLength(1);
  }, 30_000);

  it("실기기 확인 전 Claude Code는 미지원으로 표시되고 Codex 정책은 별도로 계속할 수 있다", async () => {
    await writeFile(join(bin, "claude.exe"), "fake Claude binary");
    const { context, calls } = setup();
    const plan = await run(["practice", "plan", "--tools", "claude-code,codex"], context);
    expect(plan.body.tools[0]).toMatchObject({ status: "unsupported", unsupported: "policy_unverified", tool: "claude-code" });
    const policy = await run(["practice", "policy", "--group", plan.body.groupId, "--confirm"], context);
    expect(policy.body.rows).toEqual([
      expect.objectContaining({ tool: "claude-code", phase: "unsupported" }),
      expect.objectContaining({ tool: "codex", phase: "checked" }),
    ]);
    expect(calls.dialogs).toEqual(["policy"]);
  });
});
