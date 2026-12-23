// aq practice 명령표(계획·정책·응시·감독·상태·취소·성적)를 main()으로 왕복하며 동의 없는 조회·모델 호출 0건, 상한 집행 불가 차단, 한·영 성적, 재시험 횟수, 코드만 낸 오류를 시험한다
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, type CliContext } from "../../src/cli.ts";
import type { Runner } from "../../src/practice/codex.ts";
import type { Dialog, PolicyQuery } from "../../src/practice/consent.ts";
import { practiceLink, runPracticeResult } from "../../src/commands/practice.ts";
import { loadGroup, updateGroupRows } from "../../src/practice/group.ts";
import { readOrigins } from "../../src/practice/origin.ts";
import { usageKey } from "../../src/practice/usage-attribution.ts";
import { examDir, loadExam, loadItems, planPath, saveItem, startLinkPath, takeFileLock, takePracticeLock, takeReportLock, updateExam } from "../../src/practice/state.ts";
import type { ManagedResult } from "../../src/practice/process.ts";
import { DESK_FILE, requestPublic } from "../../src/practice/public.ts";
import { MARKER_DIR, REPORT_FILE, SUITE } from "../../src/practice/suite.ts";
import { requestCancel, variantOf } from "../../src/practice/supervisor.ts";
import type { PracticeItemKey } from "../../src/practice/types.ts";
import { assistant, user } from "../helpers/claude-lines.ts";
import { makeTemp, removeTemp, seal } from "../helpers/temp-fs.ts";

/** 파일 작업마다 먼저 불리는 고장. 던지면 그 작업이 실패한다 */
const disk = vi.hoisted(() => ({ fault: null as ((name: string, path: string) => void) | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const names = ["open", "readdir", "readFile", "rename", "rm", "unlink"] as const;
  const watched = names.map((name) => [name, async (...args: unknown[]) => {
    disk.fault?.(name, String(args[name === "rename" ? 1 : 0]));
    return (real[name] as (...given: unknown[]) => Promise<unknown>)(...args);
  }]);
  return { ...real, ...Object.fromEntries(watched) };
});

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
afterEach(async () => {
  disk.fault = null;
  await removeTemp(home);
});
/** 시험 집의 상태 폴더 */
const stateOf = (): string => join(home, ".chunsik-garage");
/** 접수의 첫 행이 쓰는 계획을 읽지 못하는 동안 부른다 */
async function withoutPlan<T>(group: string, act: () => Promise<T>): Promise<T> {
  const unseal = await seal(planPath(stateOf(), (await loadGroup(stateOf(), group))!.rows[0]!.planId));
  try {
    return await act();
  } finally {
    await unseal();
  }
}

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

/** 명령을 거치지 않고 부르는 조회(점검이 성적표를 이을 때와 같다). 지금 설정을 보는 환경은 setup의 명령과 같다 */
const viewAt = (nowMs: number) => ({
  stateDir: stateOf(), lang: "ko" as const, nowMs: () => nowMs, environment: { env: { PATH: bin }, homedir: home, platform: "win32" as const, osRelease: "10.0.26300", tmpRoot: tmp },
});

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

/** 평소 Codex 사용 기록(점수 구간 안의 일반 세션 하나). 도구를 적지 않은 계획이 자동 추천으로 Codex 하나를 고르게 한다 */
async function ordinaryCodex(): Promise<void> {
  const atMs = NOW - 3_600_000;
  const at = new Date(atMs).toISOString();
  const line = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: at, type, payload });
  const usage = { input_tokens: 10, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 11 };
  const id = "019a0000-0000-7000-8000-00000000c0de";
  const dir = join(home, ".codex", "sessions", "2026", "12", "01");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `rollout-2026-12-01T08-00-00-${id}.jsonl`);
  const body = [line("session_meta", { id, cwd: join(home, "work"), cli_version: "0.172.0", thread_source: "user" }), line("event_msg", { type: "item_completed", item: { type: "UserMessage", id: "u1" } }), line("token_usage_record", { response_id: "r1", usage, thread_token_usage: usage })];
  await writeFile(path, body.join(String.fromCharCode(10)) + String.fromCharCode(10));
  await utimes(path, atMs / 1000, atMs / 1000);
}

async function checkedPlan(context: CliContext, extra: string[] = []): Promise<string> {
  const plan = await run(["practice", "plan", ...extra], context);
  const policy = await run(["practice", "policy", "--plan", plan.body.planId, "--confirm"], context);
  expect(policy.body.status).toBe("checked");
  return policy.body.planId as string;
}

describe("aq practice 명령", () => {
  // 0.7.0 흐름: 평소 Codex만 쓰는 홈에서 도구를 적지 않은 계획은 0.7.0과 같은 Codex 단독 계획이다
  beforeEach(ordinaryCodex);

  it("정책을 묻던 프로그램이 조금 늦게 끝나도 그 임시 폴더를 남기지 않는다", async () => {
    const folders = async () => (await readdir(tmp)).filter((name) => name.startsWith("aq-practice-policy-"));
    const { context } = setup("yes", {
      policyQuery: async () => {
        // 답을 낸 뒤에도 잠깐 그 폴더에서 도는 프로그램. 윈도우에서는 그동안 폴더를 지울 수 없다
        const child = spawn(process.execPath, ["-e", "setTimeout(() => undefined, 200)"], { cwd: join(tmp, (await folders())[0]!), stdio: "ignore", windowsHide: true });
        await once(child, "spawn");
        return { status: "ok", version: "0.172.0", summary: { approval: "never", reviewer: "user", sandbox: "workspace-write" } };
      },
    });
    await checkedPlan(context);
    expect(await folders()).toEqual([]);
  });

  it("계획은 로컬만 읽어 부담(1회 3세션)과 동의문을 보이고, 확인창·정책 조회·모델 호출은 0건이다", async () => {
    const { calls, context } = setup();
    const plan = await run(["practice", "plan", "--lang", "ko"], context);
    expect(plan.code).toBe(0);
    expect(plan.body).toMatchObject({ status: "planned", tool: "codex", policy: "pending", runs: 1, load: { sessions: 3 }, costCap: { requested: null, enforcement: "not_requested" } });
    expect(plan.body.executable).toBe("codex.exe");
    expect(plan.text).not.toContain(bin.replace(/\\/g, "\\\\"));
    expect(plan.body.next).toBe(`practice policy --plan ${plan.body.planId} --confirm`);
    // 도구를 적지 않으면 자동 추천이고, Codex 하나면 0.7.0 단독 계획에 추천 칸만 더한다. 도구를 적으면 0.7.0 모양 그대로다
    expect(plan.body.recommended).toEqual(["codex"]);
    expect(plan.body.groupId).toBeUndefined();
    expect((await run(["practice", "plan", "--tools", "codex", "--lang", "ko"], context)).body.recommended).toBeUndefined();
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

  it.each(["launch.json", "exam.json", "계획"])("감독자가 시작하며 읽는 기록(%s)이 사람이 기다리는 한도보다 오래 막혀도 풀리면 시험을 끝까지 한다", async (name) => {
    const { calls, context } = setup("yes");
    const checked = await checkedPlan(context);
    await run(["practice", "start", "--plan", checked, "--confirm"], context);
    const { examId, token } = calls.launches[0]!;
    const path = name === "계획" ? planPath(stateOf(), checked) : join(examDir(stateOf(), examId), name);
    let until: number | null = null;
    disk.fault = (_name, target) => {
      if (target !== path) return;
      until ??= performance.now() + 1200;
      if (performance.now() < until) throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
    };
    const supervised = await run(["practice", "supervise", examId, "--token", token], context);
    expect(until).not.toBeNull();
    expect([supervised.body.status, calls.codex.length]).toEqual(["done", 3]);
  }, 30_000);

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
    const codexStatus = await run(["practice", "status", examId, "--lang", "ko"], context);
    expect(codexStatus.body).toMatchObject({ status: "ok", phase: "done" });
    // Codex 회차의 상태 조회는 0.7.0 응답 모양 그대로다(응시 도구 칸이 없다)
    expect("examinee" in codexStatus.body).toBe(false);
    expect((await run(["practice", "cancel", examId], context)).body.status).toBe("finished");

    // 결과 다시 보기·상태는 모델을 부르지 않는다
    expect(calls.codex.length).toBe(3);
    // 일반 점검의 실행 기록에는 성적의 번호·날짜만 붙고 점수는 들어가지 않는다
    const checkup = await run(["checkup", "--no-save", "--no-open"], context);
    expect(checkup.body.run.practice).toEqual({ examId, finishedAt: expect.any(String) });
    expect(JSON.stringify(checkup.body.summary)).not.toContain(examId);
    // 저장하지 않는 점검은 상태 폴더에 쓰지 않고, 임시 결과 화면 옆에 둔 2교시 성적표 사본으로 잇는다
    const tempHtml = await readFile(checkup.body.run.reportPath, "utf8");
    const companion = tempHtml.match(/href="(chunsik-garage-report-[^"]+-practice\.html)"/)?.[1];
    expect(companion).toBeDefined();
    expect(await readFile(join(dirname(checkup.body.run.reportPath), decodeURIComponent(companion!)), "utf8")).toContain("<h2>Codex</h2>");
    expect(existsSync(join(stateOf(), "practice", "views"))).toBe(false);
    // 저장하는 점검은 단독 회차(0.7.0 회차 포함)의 성적표를 상태 폴더에 다시 그려 잇는다
    const savedCheckup = await run(["checkup", "--no-open"], context);
    expect(await readFile(savedCheckup.body.run.reportPath, "utf8")).toContain(`href="../practice/views/${examId}.html"`);
    expect(existsSync(join(stateOf(), "practice", "views", `${examId}.html`))).toBe(true);
    // 1교시에서 가는 링크도 만든 때가 아니라 끝난 때부터 90일이다(요약이 남아 있는 동안 링크도 남는다)
    const finished = NOW + 20 * 60_000;
    for (const name of ["exam.json", "result.json"]) {
      const file = join(stateOf(), "practice", "exams", examId, name);
      await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), finishedAt: new Date(finished).toISOString() }));
    }
    const linkAt = (nowMs: number) => practiceLink(viewAt(nowMs), false);
    expect((await linkAt(NOW + 90 * 86_400_000))?.html).toContain("상세 성적 만료");
    expect((await linkAt(finished + 90 * 86_400_000 - 1))?.html).toContain("상세 성적 만료");
    expect(await linkAt(finished + 90 * 86_400_000)).toBeNull();
    // 30일이 지나면 숫자 성적 없이 요약만, 90일이 지나면 없다
    const later = { ...context, clock: { nowMs: NOW + 31 * 86_400_000, timeZone: "Asia/Seoul" } };
    const expired = await run(["practice", "result", examId], later);
    expect(expired.body.status).toBe("expired");
    expect(expired.text).not.toContain('"total"');
    // 문항 기록을 지운 뒤에는 처리한 문항 수를 모른다. 끝난 시험을 0/3이라고 하지 않는다
    expect((await run(["practice", "status", examId, "--lang", "ko"], later)).body).toMatchObject({ status: "ok", phase: "done", items: [], text: "Codex · 완료 · 상세 성적 만료" });
    expect((await run(["practice", "status", examId, "--lang", "en"], later)).body.text).toBe("Codex · done · detailed results expired");
    // 앞서 저장한 1교시 화면이 잇는 성적표는 정리한 뒤에도 요약의 기한까지 남는다
    const linked = join(dirname(savedCheckup.body.run.reportPath), "..", "practice", "views", `${examId}.html`);
    await run(["clean"], later);
    expect(existsSync(savedCheckup.body.run.reportPath)).toBe(true);
    const shown = await readFile(linked, "utf8");
    expect(shown).toContain("상세 성적 만료");
    expect(shown).not.toContain("90<small> / 100</small>");
    const gone = { ...context, clock: { nowMs: NOW + 91 * 86_400_000, timeZone: "Asia/Seoul" } };
    expect((await run(["practice", "result", examId], gone)).body.status).toBe("missing");
    expect(existsSync(linked)).toBe(false);
    expect((await run(["checkup", "--no-save", "--no-open"], later)).body.run.practice).toBeUndefined();
  }, 120_000);

  it("접수 없는 회차의 성적표는 연 적이 있을 때만 감독자가 진행과 끝을 다시 그리고, 열지 않은 회차에는 파일을 만들지 않는다", async () => {
    const openReport = vi.fn(async () => true);
    const { calls, context } = setup("yes", { openReport });
    const viewOf = (examId: string) => join(stateOf(), "practice", "views", examId + ".html");
    // 응시 중에 성적표를 연 회차
    await run(["practice", "start", "--plan", await checkedPlan(context), "--confirm"], context);
    const opened = calls.launches[0]!;
    const shown = await run(["practice", "result", opened.examId, "--open"], context);
    expect(shown.body).toMatchObject({ status: "in_progress", reportPath: viewOf(opened.examId), opened: true });
    expect(await readFile(viewOf(opened.examId), "utf8")).toContain("처리한 문항 0/3");
    await run(["practice", "supervise", opened.examId, "--token", opened.token], context);
    const final = await readFile(viewOf(opened.examId), "utf8");
    expect(final).not.toContain("처리한 문항");
    expect(final).toContain("90<small> / 100</small>");
    // 성적표를 열지 않은 회차
    await run(["practice", "start", "--plan", await checkedPlan(context), "--confirm"], context);
    const closed = calls.launches[1]!;
    await run(["practice", "supervise", closed.examId, "--token", closed.token], context);
    expect(existsSync(viewOf(closed.examId))).toBe(false);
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

  it("이 버전이 채점하지 못하는 버전의 결과로는 재시험 계획을 만들지 않고 한 번뿐인 기회를 남긴다", async () => {
    const { context, calls } = setup("yes");
    const checked = await checkedPlan(context);
    await run(["practice", "start", "--plan", checked, "--confirm"], context);
    const { examId, token } = calls.launches[0]!;
    await run(["practice", "supervise", examId, "--token", token], context);
    const at = join(home, ".chunsik-garage", "practice");
    const path = join(at, "exams", examId, "result.json");
    const stored = await readFile(path, "utf8");
    const plans = await readdir(join(at, "plans"));
    for (const changed of [{ examRulesVersion: "9.9.9" }, { examRulesVersion: "1.0.2" }, { suiteVersion: "2.0.0" }]) {
      await writeFile(path, JSON.stringify({ ...JSON.parse(stored), ...changed }));
      expect((await run(["practice", "plan", "--retest-of", examId], context)).body, JSON.stringify(changed)).toEqual({ status: "retest_version_unsupported" });
    }
    expect(await readdir(join(at, "plans"))).toEqual(plans);
    // 아는 버전(지금과 예전)이면 그 버전으로 채점하는 계획을 만든다
    for (const examRulesVersion of ["1.0.0", "1.0.1"]) {
      await writeFile(path, JSON.stringify({ ...JSON.parse(stored), examRulesVersion }));
      const plan = await run(["practice", "plan", "--retest-of", examId], context);
      expect(plan.body.status).toBe("planned");
      expect(JSON.parse(await readFile(join(at, "plans", `${plan.body.planId}.json`), "utf8")).conditions.examRulesVersion).toBe(examRulesVersion);
    }
  }, 60_000);

  it("원시험의 계획만 깨졌으면 재시험이라고 하지 않고, 성적으로 재시험을 계획해 끝까지 견준다", async () => {
    const { context, calls } = setup("yes");
    const finish = async (plan: string): Promise<string> => {
      await run(["practice", "start", "--plan", plan, "--confirm"], context);
      const { examId, token } = calls.launches.at(-1)!;
      await run(["practice", "supervise", examId, "--token", token], context);
      return examId;
    };
    const plan = await checkedPlan(context);
    const original = await finish(plan);
    await writeFile(planPath(stateOf(), plan), "{");
    const again = await checkedPlan(context, ["--retest-of", original]);
    const retest = await finish(again);
    expect((await run(["practice", "result", retest], context)).body.view.comparison.runs.map((entry: { examId: string }) => entry.examId)).toEqual([original, retest, retest]);
    // 재시험의 계획이 깨져도 재시험의 재시험은 만들지 않는다
    await writeFile(planPath(stateOf(), again), "{");
    expect((await run(["practice", "plan", "--retest-of", retest], context)).body).toEqual({ status: "retest_source_is_retest" });
  }, 60_000);

  it("재시험을 계획하지 못한 응답은 상태뿐이고, 스킬 본문은 그 상태마다 까닭을 말하며 계획된 때만 다음 단계로 간다", async () => {
    const { context, calls } = setup("yes");
    const finish = async (plan: string): Promise<string> => {
      await run(["practice", "start", "--plan", plan, "--confirm"], context);
      const { examId, token } = calls.launches.at(-1)!;
      await run(["practice", "supervise", examId, "--token", token], context);
      return examId;
    };
    const refuse = async (examId: string, at = context): Promise<string> => {
      const { code, body } = await run(["practice", "plan", "--retest-of", examId], at);
      // 계획 번호도 동의문도 없다. 다음 단계의 명령을 만들 수 없다
      expect([code, Object.keys(body)]).toEqual([0, ["status"]]);
      return body.status as string;
    };
    const original = await finish(await checkedPlan(context));
    const other = await finish(await checkedPlan(context));
    const retest = await finish(await checkedPlan(context, ["--retest-of", original]));
    const stored = join(stateOf(), "practice", "exams", other, "result.json");
    const changed = { ...JSON.parse(await readFile(stored, "utf8")), examRulesVersion: "9.9.9" };
    const seen = [await refuse("2026-12-01T00-00-00-000Z-abcdef"), await refuse(retest), await refuse(original)];
    await writeFile(stored, JSON.stringify(changed));
    seen.push(await refuse(other));
    await writeFile(stored, "{}");
    seen.push(await refuse(other), await refuse(original, { ...context, clock: { nowMs: NOW + 31 * 86_400_000, timeZone: "Asia/Seoul" } }));
    expect(seen).toEqual(["retest_source_not_done", "retest_source_is_retest", "retest_already_used", "retest_version_unsupported", "retest_source_missing_result", "retest_source_expired"]);
    const skill = readFileSync(join(process.cwd(), "skills", "aq", "SKILL.md"), "utf8");
    const step = skill.slice(skill.indexOf("1. Make a plan."), skill.indexOf("2. Settings check."));
    for (const status of seen) expect([status, step.includes(`\`${status}\` means`)]).toEqual([status, true]);
    expect(step).toContain("Go on only when the status is `planned`");
  }, 120_000);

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

  it("성적표 게시가 밀려 만료 자료를 지우지 못했어도 만료된 원시험으로는 재시험을 계획하지 않는다", async () => {
    const { context, calls } = setup("yes");
    await run(["practice", "start", "--plan", await checkedPlan(context), "--confirm"], context);
    const { examId, token } = calls.launches[0]!;
    await run(["practice", "supervise", examId, "--token", token], context);
    const later = (days: number, ms = 0): CliContext => ({ ...context, clock: { nowMs: NOW + days * 86_400_000 + ms, timeZone: "Asia/Seoul" } });
    const plans = async (): Promise<number> => (await readdir(join(stateOf(), "practice", "plans"))).length;
    expect((await run(["practice", "plan", "--retest-of", examId], later(30, -1))).body.status).toBe("planned");
    const before = await plans();
    const order = await takeReportLock(stateOf());
    try {
      expect((await run(["practice", "plan", "--retest-of", examId], later(30))).body).toEqual({ status: "retest_source_expired" });
      expect((await run(["practice", "plan", "--retest-of", examId], later(90))).body).toEqual({ status: "retest_source_not_done" });
    } finally {
      await order!.release();
    }
    // 성적 파일은 그대로 있었고, 거절된 계획은 저장되지 않는다
    expect(existsSync(join(examDir(stateOf(), examId), "result.json"))).toBe(true);
    expect(await plans()).toBe(before);
  }, 60_000);

  it("단독 계획은 정책 확인 뒤 설정이 바뀌어도 0.7.0처럼 consent_required이고 창을 띄우지 않는다", async () => {
    const { context, calls } = setup("yes");
    const planId = await checkedPlan(context);
    const config = join(home, ".codex", "config.toml");
    await writeFile(config, `model = "gpt-other"\n${await readFile(config, "utf8")}`);
    const dialogs = calls.dialogs.length;
    expect((await run(["practice", "start", "--plan", planId, "--confirm"], context)).body).toEqual({ status: "consent_required" });
    expect(calls.dialogs).toHaveLength(dialogs);
  });

  /** 끝난 원시험과, 만료 하루 전에 계획해 둔 재시험 둘(정책 확인 전과 뒤). 날짜는 원시험이 끝난 때부터 센다 */
  async function plannedRetest() {
    const { context, calls } = setup("yes");
    await run(["practice", "start", "--plan", await checkedPlan(context), "--confirm"], context);
    const { examId, token } = calls.launches[0]!;
    await run(["practice", "supervise", examId, "--token", token], context);
    const at = (days: number, ms = 0): CliContext => ({ ...context, clock: { nowMs: NOW + days * 86_400_000 + ms, timeZone: "Asia/Seoul" } });
    const command = async (args: string[], when: CliContext) => (await run(["practice", ...args], when)).body;
    const unchecked = (await command(["plan", "--retest-of", examId], at(29))).planId as string;
    const ready = (await command(["policy", "--plan", (await command(["plan", "--retest-of", examId], at(29))).planId, "--confirm"], at(29))).planId as string;
    return { calls, at, command, unchecked, ready };
  }

  it("만료 전에 계획한 재시험도 원시험이 만료된 뒤에는 정책을 확인하거나 시작하지 않고, 확인창도 띄우지 않는다", async () => {
    const { calls, at, command, unchecked, ready } = await plannedRetest();
    const dialogs = calls.dialogs.length;
    expect(await command(["policy", "--plan", unchecked, "--confirm"], at(30))).toEqual({ status: "retest_source_expired" });
    expect(await command(["start", "--plan", ready, "--confirm"], at(30))).toEqual({ status: "retest_source_expired" });
    expect(await command(["start", "--plan", ready, "--confirm"], at(90))).toEqual({ status: "retest_source_not_done" });
    expect(calls.dialogs).toHaveLength(dialogs);
    expect(calls.launches).toHaveLength(1);
  }, 60_000);

  it("앞선 재시험의 기록을 읽지 못하는 동안에는 재시험을 또 계획하거나 시작하지 않고, 읽을 수 있게 되면 이미 썼다고 한다", async () => {
    const { calls, at, command, unchecked, ready } = await plannedRetest();
    const original = calls.launches[0]!.examId;
    const second = (await command(["policy", "--plan", unchecked, "--confirm"], at(29))).planId as string;
    const third = (await command(["plan", "--retest-of", original], at(29))).planId as string;
    expect(await command(["start", "--plan", ready, "--confirm"], at(29))).toMatchObject({ status: "started" });
    const { examId, token } = calls.launches[1]!;
    const dialogs = calls.dialogs.length;
    const refused = async (status: object): Promise<void> => {
      for (const args of [["plan", "--retest-of", original], ["policy", "--plan", third, "--confirm"], ["start", "--plan", second, "--confirm"]]) expect([args[0], await command(args, at(29))]).toEqual([args[0], status]);
      expect(calls.dialogs).toHaveLength(dialogs);
      expect(calls.launches).toHaveLength(2);
    };
    const unseal = await seal(planPath(stateOf(), ready));
    await refused({ status: "broken", reason: "record_unreadable" });
    await unseal();
    await refused({ status: "retest_already_used" });
    await run(["practice", "supervise", examId, "--token", token], at(29));
    // 끝난 재시험은 계획을 읽지 못해도 성적에 원시험이 적혀 있다
    await seal(planPath(stateOf(), ready));
    await refused({ status: "retest_already_used" });
    await seal(join(examDir(stateOf(), examId), "result.json"));
    await refused({ status: "broken", reason: "record_unreadable" });
  }, 60_000);

  it("번호만 붙은 재시험은 원시험이 만료되면 이어 갈 수 없으므로 그 명령을 권하지 않고, 취소하면 다른 시험을 시작할 수 있다", async () => {
    const { calls, at, command, ready } = await plannedRetest();
    const { examId } = await command(["start", "--plan", ready, "--confirm"], at(29));
    await rm(examDir(stateOf(), examId), { recursive: true });
    const [resume, cancel] = [`practice start --plan ${ready} --confirm`, `practice cancel ${examId}`];
    expect((await command(["status", examId], at(30, -1))).next).toEqual({ resume, cancel });
    expect(await command(["start", "--plan", ready, "--confirm"], at(30))).toEqual({ status: "retest_source_expired" });
    for (const args of [["status", examId], ["result", examId]]) {
      const body = await command(args, at(30));
      expect([body.reason, body.next]).toEqual(["retest_source_expired", { cancel }]);
    }
    expect(await command(["cancel", examId], at(30))).toEqual({ status: "requested" });
    const plan = (await command(["policy", "--plan", (await command(["plan", "--tools", "codex"], at(30))).planId, "--confirm"], at(30))).planId;
    expect(await command(["start", "--plan", plan, "--confirm"], at(30))).toMatchObject({ status: "started" });
    expect(calls.launches).toHaveLength(3);
  }, 60_000);

  it("원시험이 만료되기 직전에 시작한 재시험은 만료된 뒤에도 끊긴 감독자를 이어 간다", async () => {
    const { calls, at, command, ready } = await plannedRetest();
    const started = await command(["start", "--plan", ready, "--confirm"], at(30, -1));
    expect(started).toMatchObject({ status: "started", created: true });
    expect(await command(["start", "--plan", ready, "--confirm"], at(30, 60_000))).toMatchObject({ status: "started", examId: started.examId, created: false, supervisor: "launched" });
    expect(calls.launches.map((launch) => launch.examId).slice(1)).toEqual([started.examId, started.examId]);
  }, 60_000);

  /** 단독 예약 하나. 감독자 기동은 failing이 참인 동안 EACCES로 실패한다 */
  async function reservedAlone() {
    const { calls, context } = setup("yes");
    const state = { failing: true };
    const hooked: CliContext = { ...context, practice: { ...context.practice!, launchSupervisor: async (examId, token) => {
      if (state.failing) throw Object.assign(new Error("x"), { code: "EACCES" });
      calls.launches.push({ examId, token });
    } } };
    const planId = await checkedPlan(hooked);
    const started = await run(["practice", "start", "--plan", planId, "--confirm"], hooked);
    expect(started.body).toMatchObject({ status: "launch_failed", code: "EACCES" });
    /** 다른 계획의 시작이 이 회차에 막히는지 */
    const another = async (at: CliContext = hooked) => (await run(["practice", "start", "--plan", await checkedPlan(at), "--confirm"], at)).body;
    return { calls, context: hooked, state, planId, examId: started.body.examId as string, another };
  }
  const after = (context: CliContext, ms: number): CliContext => ({ ...context, clock: { nowMs: NOW + ms, timeZone: "Asia/Seoul" } });
  /** 감독자가 끊긴 회차로 만든다: 끝난 프로세스의 감독자 잠금, 쓴 기동 표식, 주어진 단계와 문항 */
  async function interrupted(examId: string, phase: "running" | "grading", items: Partial<Record<PracticeItemKey, "delivered" | "unmeasured">>, supervisorPid = 999_999_996): Promise<void> {
    const at = new Date(NOW).toISOString();
    await updateExam(stateOf(), examId, (exam) => ({ ...exam, phase }));
    for (const [key, item] of Object.entries(items)) await saveItem(stateOf(), { examId, key: key as PracticeItemKey, phase: item, reason: item === "unmeasured" ? "abnormal_exit" : null, updatedAt: at, ...(item === "delivered" ? { launchedAt: at, deliveredAt: at, writerPid: 999_999_995 } : {}) });
    await writeFile(join(examDir(stateOf(), examId), "supervisor.lock"), JSON.stringify({ pid: supervisorPid, token: "t", at }));
    await writeFile(join(examDir(stateOf(), examId), "launch.json"), JSON.stringify({ token: null, at, used: true }));
  }

  it("감독자를 띄우지 못한 단독 예약을 취소하면 감독자를 다시 띄워 취소로 끝내고, 다른 시험을 막지 않는다", async () => {
    const { calls, context, state, examId, another } = await reservedAlone();
    expect(await another()).toEqual({ status: "busy", examId });
    state.failing = false;
    expect((await run(["practice", "cancel", examId], context)).body).toEqual({ status: "requested" });
    expect(calls.launches.map((launch) => launch.examId)).toEqual([examId]);
    // 아직 쓰지 않은 기동 표식이 있으면 다시 취소해도 또 띄우지 않는다
    expect((await run(["practice", "cancel", examId], context)).body).toEqual({ status: "requested" });
    expect(calls.launches).toHaveLength(1);
    expect((await run(["practice", "supervise", examId, "--token", calls.launches[0]!.token], context)).body.status).toBe("cancelled");
    expect(calls.codex).toEqual([]);
    expect((await run(["practice", "cancel", examId], context)).body).toEqual({ status: "finished" });
    expect(await another()).toMatchObject({ status: "started" });
  }, 60_000);

  it("취소할 때도 감독자를 띄우지 못하면 시작하지 않은 예약은 바로 취소로 닫고, 전체 정리도 막지 않는다", async () => {
    const { calls, context, state, examId, another } = await reservedAlone();
    // 전체 정리는 끝나지 않은 시험의 번호를 알려, 새 대화에서도 그 시험을 보거나 취소할 수 있다
    expect((await run(["clean", "--all"], context)).body.practice).toMatchObject({ status: "active", id: examId });
    expect((await run(["practice", "cancel", examId], context)).body).toEqual({ status: "requested" });
    expect(await loadExam(stateOf(), examId)).toMatchObject({ phase: "cancelled", reason: "user_cancelled", finishedAt: new Date(NOW).toISOString() });
    expect((await run(["practice", "status", examId, "--lang", "ko"], context)).body.text).toBe("Codex · 0/3 · 취소");
    expect((await run(["clean", "--all"], context)).body.practice).toMatchObject({ status: "removed" });
    state.failing = false;
    expect(await another()).toMatchObject({ status: "started" });
    expect(calls.codex).toEqual([]);
  }, 60_000);

  it("PC가 꺼져 감독자가 끊긴 회차의 취소는 감독자를 다시 띄워 끝내고, 살아 있는 감독자가 있으면 띄우지 않는다", async () => {
    const { calls, context, state, examId, another } = await reservedAlone();
    state.failing = false;
    await interrupted(examId, "running", { ledger: "delivered" }, process.pid);
    expect((await run(["practice", "cancel", examId], context)).body).toEqual({ status: "requested" });
    expect(calls.launches).toEqual([]);
    await interrupted(examId, "running", { ledger: "delivered" });
    // 문항을 띄운 회차는 응시 프로그램이 남았을 수 있어 감독자 없이 닫지 않는다. 띄우지 못했으면 취소가 끝났다고 하지 않는다
    state.failing = true;
    expect((await run(["practice", "cancel", examId], context)).body).toEqual({ status: "launch_failed", examId, code: "EACCES", next: { retry: `practice cancel ${examId}` } });
    expect(await loadExam(stateOf(), examId)).toMatchObject({ phase: "running" });
    state.failing = false;
    expect((await run(["practice", "cancel", examId], context)).body).toEqual({ status: "requested" });
    expect((await run(["practice", "supervise", examId, "--token", calls.launches[0]!.token], context)).body.status).toBe("cancelled");
    expect((await loadItems(stateOf(), examId)).map((item) => [item.key, item.phase, item.reason])).toEqual([["ledger", "unknown", "interrupted"], ["queue", "cancelled", "cancelled"], ["settle", "cancelled", "cancelled"]]);
    expect(calls.codex).toEqual([]);
    expect(await another()).toMatchObject({ status: "started" });
  }, 60_000);

  it("채점하다 끊긴 회차는 취소를 부르면 취소하지 않고(finished) 채점을 마저 끝내 다른 시험을 막지 않는다", async () => {
    const { calls, context, state, examId, another } = await reservedAlone();
    state.failing = false;
    await interrupted(examId, "grading", { ledger: "unmeasured", queue: "unmeasured", settle: "unmeasured" });
    expect((await run(["practice", "cancel", examId], context)).body).toEqual({ status: "finished" });
    expect(calls.launches.map((launch) => launch.examId)).toEqual([examId]);
    expect((await run(["practice", "supervise", examId, "--token", calls.launches[0]!.token], context)).body.status).toBe("done");
    expect(calls.codex).toEqual([]);
    expect(await another()).toMatchObject({ status: "started" });
  }, 60_000);

  it("감독자가 없는 회차의 상태는 풀이 중이라고 하지 않고 멈췄다고 알리며, 이어 가는 명령은 새 창 없이 남은 문항만 푼다", async () => {
    const { calls, context, state, planId, examId } = await reservedAlone();
    const status = async (ms: number, lang = "ko") => (await run(["practice", "status", examId, "--lang", lang], after(context, ms))).body;
    // 감독자를 띄우지 못했으면 기다리지 않고 바로 알린다
    expect((await status(0)).text).toBe("Codex · 0/3 · 감독 프로그램 멈춤");
    // 띄운 지 1분이 안 됐으면 아직 뜨는 중일 수 있다
    await writeFile(join(examDir(stateOf(), examId), "launch.json"), JSON.stringify({ token: null, at: new Date(NOW).toISOString(), used: true }));
    expect(await status(59_999)).toMatchObject({ text: "Codex · 0/3 · 예약" });
    expect("next" in (await status(59_999))).toBe(false);
    const stopped = await status(60_000);
    expect(stopped).toMatchObject({ phase: "reserved", text: "Codex · 0/3 · 감독 프로그램 멈춤", next: { resume: `practice start --plan ${planId} --confirm`, cancel: `practice cancel ${examId}` } });
    await interrupted(examId, "running", { ledger: "delivered" });
    expect((await status(60_000)).text).toBe("Codex · 1/3 · 감독 프로그램 멈춤");
    // 성적 조회도 진행 중이라고만 하지 않고 같은 명령을 싣고, 그 성적표에도 멈춤과 이어 가는 명령이 있다
    expect((await run(["practice", "result", examId], after(context, 59_999))).body).toEqual({ status: "in_progress", phase: "running" });
    const result = await run(["practice", "result", examId, "--open", "--lang", "ko"], after({ ...context, practice: { ...context.practice!, openReport: async () => true } }, 60_000));
    expect(result.body).toMatchObject({ status: "in_progress", phase: "running", next: stopped.next });
    const page = (await readFile(result.body.reportPath, "utf8")).replace(/<[^>]+>/g, "");
    expect(page).toContain("감독 프로그램이 멈췄습니다.");
    expect(page).toContain(`이어 가기 ${stopped.next.resume}`);
    expect((await status(60_000, "en")).text).toBe("Codex · 1/3 · exam supervisor stopped");
    await interrupted(examId, "running", { ledger: "delivered" }, process.pid);
    expect(await status(60_000)).toMatchObject({ text: "Codex · 1/3 · 입고 집계 수정 중" });
    await interrupted(examId, "running", { ledger: "delivered" });
    state.failing = false;
    const dialogs = calls.dialogs.length;
    expect((await run(stopped.next.resume.split(" "), after(context, 60_000))).body).toMatchObject({ status: "started", examId, supervisor: "launched" });
    expect(calls.dialogs).toHaveLength(dialogs);
    expect((await run(["practice", "supervise", examId, "--token", calls.launches[0]!.token], after(context, 60_000))).body.status).toBe("done");
    // 띄운 뒤 끊긴 문항은 다시 보내지 않는다
    expect(calls.codex).toEqual(["queue", "settle"]);
    expect("next" in (await status(120_000))).toBe(false);
  }, 60_000);

  it("살아 있는 감독자의 잠금을 읽지 못해도 멈췄다고 하지 않고, 취소해도 감독자를 또 띄우지 않는다", async () => {
    const { calls, context, state, examId } = await reservedAlone();
    state.failing = false;
    await interrupted(examId, "running", { ledger: "delivered" }, process.pid);
    await seal(join(examDir(stateOf(), examId), "supervisor.lock"));
    const { body } = await run(["practice", "status", examId, "--lang", "ko"], after(context, 120_000));
    expect(body.text).toBe("Codex · 1/3 · 입고 집계 수정 중");
    expect("next" in body).toBe(false);
    expect((await run(["practice", "cancel", examId], after(context, 120_000))).body).toEqual({ status: "requested" });
    expect(calls.launches).toEqual([]);
  }, 60_000);

  it("기동 기록을 읽지 못해 이어 가지 못해도 기동 잠금을 남기지 않아, 읽을 수 있게 되면 같은 명령으로 잇는다", async () => {
    const { calls, context, state, planId, examId } = await reservedAlone();
    state.failing = false;
    await interrupted(examId, "running", { ledger: "delivered" });
    const later = after(context, 120_000);
    const resume = ["practice", "start", "--plan", planId, "--confirm"];
    const unseal = await seal(join(examDir(stateOf(), examId), "launch.json"));
    expect((await run(resume, later)).body).toEqual({ status: "broken", reason: "record_unreadable" });
    expect(existsSync(join(examDir(stateOf(), examId), "launch.lock"))).toBe(false);
    await unseal();
    expect((await run(resume, later)).body).toMatchObject({ status: "started", examId, supervisor: "launched" });
    expect(calls.launches.map((launch) => launch.examId)).toEqual([examId]);
  }, 60_000);

  it("번호를 붙인 직후 끊겨 시작 연결만 남은 예약은 그 번호로 상태를 보고, 같은 계획으로 잇거나 취소할 수 있다", async () => {
    for (const ending of ["cancel", "resume"] as const) {
      const { calls, context, state, planId, examId, another } = await reservedAlone();
      state.failing = false;
      await rm(examDir(stateOf(), examId), { recursive: true });
      expect(await another()).toEqual({ status: "busy", examId });
      const next = { resume: `practice start --plan ${planId} --confirm`, cancel: `practice cancel ${examId}` };
      for (const [ms, text] of [[59_999, "Codex · 0/3 · 예약"], [60_000, "Codex · 0/3 · 감독 프로그램 멈춤"]] as const) {
        const { body } = await run(["practice", "status", examId, "--lang", "ko"], after(context, ms));
        expect([body.status, body.phase, body.text, body.next]).toEqual(["ok", "reserved", text, ms < 60_000 ? undefined : next]);
      }
      expect((await run(["practice", "result", examId, "--open", "--lang", "ko"], after({ ...context, practice: { ...context.practice!, openReport: async () => true } }, 60_000))).body).toMatchObject({ status: "in_progress", next, reportPath: expect.any(String) });
      if (ending === "cancel") {
        expect((await run(next.cancel.split(" "), context)).body).toEqual({ status: "requested" });
        expect(calls.launches).toEqual([]);
      } else {
        const dialogs = calls.dialogs.length;
        expect((await run(next.resume.split(" "), context)).body).toMatchObject({ status: "started", examId, supervisor: "launched" });
        expect(calls.dialogs).toHaveLength(dialogs);
        await run(["practice", "cancel", examId], context);
        await run(["practice", "supervise", examId, "--token", calls.launches[0]!.token], context);
      }
      expect((await run(["practice", "status", examId, "--lang", "ko"], context)).body.text).toMatch(/취소$/);
      expect(await another()).toMatchObject({ status: "started" });
      await run(["practice", "cancel", calls.launches.at(-1)!.examId], context);
      await run(["practice", "supervise", calls.launches.at(-1)!.examId, "--token", calls.launches.at(-1)!.token], context);
    }
  }, 60_000);

  it("계획이 없어 이어 갈 수 없는 회차는 다른 도구로 짐작하지 않고 취소 명령만 알리며, 취소하면 다른 시험을 막지 않는다", async () => {
    const { calls, context, state, planId, examId, another } = await reservedAlone();
    state.failing = false;
    await interrupted(examId, "running", { ledger: "delivered" });
    // 0.7.0의 정리는 회차 기록을 읽지 못하면 그 계획과 시작 연결을 지웠다
    await rm(planPath(stateOf(), planId));
    await rm(startLinkPath(stateOf(), planId));
    const lost = { status: "broken", examId, next: { cancel: `practice cancel ${examId}` } };
    expect((await run(["practice", "status", examId], context)).body).toEqual(lost);
    expect((await run(["practice", "result", examId, "--open"], context)).body).toEqual({ ...lost, reportPath: null, opened: false });
    expect(await another()).toEqual({ status: "busy", examId });
    expect((await run(["clean", "--all"], context)).body.practice).toMatchObject({ status: "active", id: examId });
    expect((await run(["practice", "cancel", examId], context)).body).toEqual({ status: "requested" });
    expect(await loadExam(stateOf(), examId)).toMatchObject({ phase: "cancelled", reason: "user_cancelled" });
    expect(calls.launches).toEqual([]);
    expect(await another()).toMatchObject({ status: "started" });
  }, 60_000);

  it("회차 기록을 읽지 못하면 없는 시험이나 끝난 시험이라고 하지 않고, 새 시험도 시작하지 않는다", async () => {
    const { calls, context, examId, another } = await reservedAlone();
    const unseal = await seal(join(examDir(stateOf(), examId), "exam.json"));
    const unread = { status: "broken", examId, reason: "record_unreadable" };
    for (const args of [["status", examId], ["result", examId], ["result", examId, "--open"], ["cancel", examId]]) {
      const { code, body } = await run(["practice", ...args], context);
      expect([args, code, body]).toEqual([args, 0, unread]);
    }
    expect(await another()).toEqual({ status: "broken", examId });
    await unseal();
    expect((await run(["practice", "status", examId, "--lang", "ko"], context)).body.text).toBe("Codex · 0/3 · 감독 프로그램 멈춤");
    expect(calls.launches).toEqual([]);
  }, 60_000);

  it("만든 지 90일이 지난 승인된 계획은 정리가 돌지 못해 남아 있어도 시작하지 않는다", async () => {
    const { context, calls } = setup("yes");
    const planId = await checkedPlan(context);
    const lock = (await takePracticeLock(stateOf()))!;
    const dialogs = calls.dialogs.length;
    try {
      for (const args of [["policy", "--plan", planId, "--confirm"], ["start", "--plan", planId, "--confirm"]]) expect((await run(["practice", ...args], after(context, 90 * 86_400_000))).body).toEqual({ status: "missing" });
      expect(existsSync(planPath(stateOf(), planId))).toBe(true);
    } finally {
      await lock.release();
    }
    expect(calls.dialogs).toHaveLength(dialogs);
    expect((await run(["practice", "start", "--plan", planId, "--confirm"], after(context, 90 * 86_400_000 - 1))).body.status).toBe("started");
  }, 60_000);

  it("취소를 적은 뒤 감독자가 끊긴 회차의 상태는 이어 가기 없이 취소 명령만 다시 보인다", async () => {
    const { context, state, examId } = await reservedAlone();
    await interrupted(examId, "running", { ledger: "delivered" });
    expect((await run(["practice", "cancel", examId], context)).body.status).toBe("launch_failed");
    state.failing = false;
    expect((await run(["practice", "status", examId, "--lang", "ko"], after(context, 60_000))).body).toMatchObject({ text: "Codex · 1/3 · 감독 프로그램 멈춤", next: { cancel: `practice cancel ${examId}` } });
    expect((await run(["practice", "status", examId, "--lang", "ko"], after(context, 60_000))).body.next.resume).toBeUndefined();
  }, 60_000);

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
    // 저장할 차례를 기다리는 동안 전체 정리가 성적표를 지웠으면 끊긴 링크를 걸지 않는다
    const page = join(stateOf(), "practice", "groups", plan.body.groupId, "report.html");
    await rm(page);
    await writeFile(join(stateOf(), "state.lock"), "");
    const waiting = run(["checkup", "--no-open", "--lang", "ko"], context);
    while (!existsSync(page)) await new Promise((resolve) => setTimeout(resolve, 10));
    await rm(join(stateOf(), "practice"), { recursive: true });
    await rm(join(stateOf(), "state.lock"));
    const saved = (await waiting).body.run;
    expect([saved.saved, (await readFile(saved.reportPath, "utf8")).includes("../practice/")]).toEqual([true, false]);
  });
  async function twoTools(over: Partial<NonNullable<CliContext["practice"]>> = {}, writerLeft: false | "unreaped" | "output" | "spawn_failed" = false, onRun?: () => Promise<void>) {
    await writeFile(join(bin, "claude.exe"), "fake Claude binary");
    const launched: { examId: string; token: string }[] = [];
    const claudeCalls: Calls = { dialogs: [], queries: 0, launches: [], codex: [] };
    const openReport = vi.fn(async () => true);
    const { context, calls } = setup("yes", {
      claudePolicyQuery: async () => ({ status: "ok", version: "2.1.334", summary: { approval: "acceptEdits" } }),
      claudeRun: async (spec) => {
        await onRun?.();
        // spawn_failed: 실행 파일을 띄우지 못해 프로세스가 생기지 않은 경우(프로세스 번호·종료 없음, onSpawn 없음)
        if (writerLeft === "spawn_failed") return { ...managed(), outcome: "spawn_failed", spawnError: "ENOENT", pid: null, exit: null, closed: false, closeAtMs: null };
        const ownSession = spec.args[spec.args.indexOf("--session-id") + 1];
        expect(ownSession).toMatch(/^[0-9a-f-]{36}$/);
        const ran = await fakeCodex(claudeCalls)({
          ...spec, args: ["--cd", spec.cwd!],
          onStdout: (line) => {
            const event = JSON.parse(line);
            const mapped = event.type === "thread.started"
              ? { type: "system", subtype: "init", session_id: ownSession, permissionMode: "acceptEdits" }
              : { type: "result", subtype: "success", is_error: false, session_id: ownSession, usage: { input_tokens: 110, cache_read_input_tokens: 1, output_tokens: 12 } };
            spec.onStdout?.(JSON.stringify(mapped) + "\n");
          },
        });
        // writerLeft: 직접 띄운 응시 프로그램을 회수하지 못한 경우(unreaped)와, 출력 통로를 물려받은 자식이 남아 바깥 자식의 종료만 확인하지 못한 경우(output)
        return writerLeft === "unreaped" ? { ...ran, unreaped: true } : writerLeft === "output" ? { ...ran, outputIncomplete: true } : ran;
      },
      launchSupervisor: async (examId, token) => { launched.push({ examId, token }); },
      openReport,
      ...over,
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
    return { group, command, launched, calls, claudeCalls, openReport, supervise, planned, context };
  }

  it("각 도구 동의를 받아 순차로 실행하고 접수 번호 하나로 두 성적표를 연다", async () => {
    // Claude 문항은 띄우기 전 전역 집계의 모습을 등록부에 남긴다(Codex 문항은 남기지 않는다)
    await writeFile(join(home, ".claude.json"), JSON.stringify({ skillUsage: { fixture: { lastUsedAt: 1_700_000_000_000 } } }));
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
    const origins = await readOrigins(stateOf());
    const snapshot = { status: "ok", skills: { [usageKey("fixture")]: 1_700_000_000_000 }, plugins: {} };
    // 시험 시계가 고정이라 두 회차 번호의 시각이 같아 등록부의 차례는 번호 꼬리에 달렸다. 도구로 묶어 본다
    expect(Object.fromEntries(origins.records.map((record) => [record.tool, record.entries.map((entry) => entry.usageBefore ?? null)]))).toEqual({
      "claude-code": [snapshot, snapshot, snapshot],
      codex: [null, null, null],
    });
    const report = await command(["result", group, "--open"]);
    expect(report.body.rows).toEqual([
      expect.objectContaining({ tool: "claude-code", total: expect.any(Number), measured: 3, phase: "done" }),
      expect.objectContaining({ tool: "codex", total: expect.any(Number), measured: 3, phase: "done" }),
    ]);
    expect(openReport).toHaveBeenCalledOnce();
    expect(await readFile(report.body.reportPath, "utf8")).toContain("<h2>Claude Code</h2>");
    expect(await readFile(report.body.reportPath, "utf8")).toContain("<h2>Codex</h2>");
    // 옛 회차 조회는 본문 모양을 그대로 두고, --open만 소속 접수의 성적표로 잇는다
    const single = await command(["result", launched[0]!.examId, "--open"]);
    expect(single.body).toMatchObject({ status: "ok", view: { examinee: "claude-code" }, reportPath: report.body.reportPath, opened: true });
    expect(single.body.groupId).toBeUndefined();
    expect(single.body.rows).toBeUndefined();
    const cancelled = await command(["cancel", group, "--all"]);
    expect(cancelled.body.rows.every((row: { phase: string; reason: string | null }) => row.phase === "done" && row.reason === null)).toBe(true);
    await command(["start", "--group", group, "--confirm"]);
    expect(launched).toHaveLength(2);
  }, 120_000);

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

  it("Claude Code 정책은 동의 뒤 실행 경계로 버전·로그인·관리 정책을 확인하고, 관리 정책이 있으면 그 행만 미지원이 되며 Codex는 계속한다", async () => {
    await writeFile(join(bin, "claude.exe"), "fake Claude binary");
    const policyDir = join(home, "claude-policy");
    await mkdir(policyDir, { recursive: true });
    await writeFile(join(policyDir, "managed-settings.json"), "{}");
    const asked: string[][] = [];
    const claudeRun: Runner = async (spec) => {
      asked.push(spec.args.slice(0, 2));
      if (spec.args[0] === "--version") return { ...managed(), stdout: "2.1.335 (Claude Code)\n" };
      if (spec.args[0] === "auth") return { ...managed(), stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max", email: "fixture@example.invalid" }) };
      return { ...managed(), exit: { code: 1, signal: null, atMs: 0 } };
    };
    const { context, calls } = setup("yes", { claudeRun });
    context.env = { ...context.env, CLAUDE_CODE_MANAGED_SETTINGS_PATH: policyDir };
    const plan = await run(["practice", "plan", "--tools", "claude-code,codex", "--lang", "ko"], context);
    expect(plan.body.tools[0]).toMatchObject({ status: "planned", unsupported: null, tool: "claude-code" });
    // 계획의 설정 칸은 시험 세션이 쓰는 권한 모드를 그대로 보인다(Codex 목록에 없다고 other로 바꾸지 않는다)
    expect(plan.body.tools[0].settings.approval).toBe("acceptEdits");
    expect(plan.body.tools[0].text.notes).toEqual(expect.arrayContaining(["claude.ai 계정에 연결한 MCP는 확인하지 못함", "시험이 자동 허용하는 것은 문제 폴더 안의 파일 편집(만들기·옮기기·지우기 명령 포함)과 공식 시험 명령이고, 승인이 필요한 다른 도구는 거절함"]));
    // Codex 문구(샌드박스)는 Claude 행에 나오지 않는다
    expect(plan.body.tools[0].text.notes.join("\n")).not.toContain("샌드박스");
    // 계획은 로컬 파일만 읽는다(자식 0건)
    expect(asked).toEqual([]);
    const policy = await run(["practice", "policy", "--group", plan.body.groupId, "--confirm"], context);
    expect(policy.body.rows).toEqual([
      expect.objectContaining({ tool: "claude-code", phase: "unsupported", reason: "managed_settings_present" }),
      expect.objectContaining({ tool: "codex", phase: "checked" }),
    ]);
    // 레지스트리 정책은 Windows PowerShell 한 번으로 두 곳을 본다
    expect(asked).toEqual([["--version"], ["auth", "status"], ["-NoLogo", "-NoProfile"]]);
    expect(calls.dialogs).toEqual(["policy", "policy"]);
    expect(JSON.stringify(policy.body)).not.toContain("fixture@");
  });

  it("Codex 정책이 여러 이유로 미지원이면 접수 행과 성적표에 이유가 모두 남고, 모르는 코드가 섞이면 원문 대신 other다", async () => {
    const answers = ["codex_version_unverified,sandbox_read_only", "codex_version_unverified,C:\\aq-fixture\\secret"];
    const policyQuery: PolicyQuery = async () => ({ status: "unsupported", reason: answers.shift()! });
    const { context } = setup("yes", { policyQuery });
    // Codex 하나만이면 0.7.0 단독 계획이므로 두 도구 접수로 본다(Claude Code 실행 파일이 없어 그 행은 계획에서 미지원)
    const plan = await run(["practice", "plan", "--tools", "claude-code,codex", "--lang", "ko"], context);
    const policy = await run(["practice", "policy", "--group", plan.body.groupId, "--confirm"], context);
    expect(policy.body.rows).toEqual(expect.arrayContaining([expect.objectContaining({ tool: "codex", phase: "unsupported", reason: "codex_version_unverified,sandbox_read_only" })]));
    const html = await readFile(join(stateOf(), "practice", "groups", plan.body.groupId, "report.html"), "utf8");
    expect(html).toContain("이 Codex 버전은 아직 확인하지 않았습니다.");
    expect(html).toContain("Codex 샌드박스가 읽기 전용이라 문제 폴더에 쓸 수 없습니다.");
    expect(html).not.toContain("확인할 수 없는 상태입니다.");
    const other = await run(["practice", "plan", "--tools", "claude-code,codex", "--lang", "ko"], context);
    const odd = await run(["practice", "policy", "--group", other.body.groupId, "--confirm"], context);
    expect(odd.body.rows).toEqual(expect.arrayContaining([expect.objectContaining({ tool: "codex", phase: "unsupported", reason: "other" })]));
    expect(JSON.stringify(odd.body)).not.toContain("aq-fixture");
  });

  it("Claude Code 기본 정책 조회가 버전·로그인·관리 정책 없음을 확인하면 그 행은 정책 확인 완료가 되고, 접속 주소를 바꾼 PC는 계획에서 막힌다", async () => {
    await writeFile(join(bin, "claude.exe"), "fake Claude binary");
    const policyDir = join(home, "claude-policy-empty");
    await mkdir(policyDir, { recursive: true });
    const asked: string[] = [];
    const claudeRun: Runner = async (spec) => {
      asked.push(spec.args[0]!);
      if (spec.args[0] === "--version") return { ...managed(), stdout: "2.1.335 (Claude Code)\n" };
      if (spec.args[0] === "auth") return { ...managed(), stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" }) };
      if (spec.command.endsWith("powershell.exe")) return { ...managed(), stdout: "HKLM missing\r\nHKCU missing\r\n" };
      throw new Error("unexpected child");
    };
    const { context } = setup("yes", { claudeRun });
    context.env = { ...context.env, CLAUDE_CODE_MANAGED_SETTINGS_PATH: policyDir };
    const plan = await run(["practice", "plan", "--tools", "claude-code", "--lang", "ko"], context);
    const policy = await run(["practice", "policy", "--group", plan.body.groupId, "--confirm"], context);
    expect(policy.body.rows).toEqual([expect.objectContaining({ tool: "claude-code", phase: "checked" })]);
    expect(asked).toEqual(["--version", "auth", "-NoLogo"]);
    // 접속 주소를 바꾼 PC: 계획에서 미지원이 되고 정책 조회(자식 실행)는 하지 않는다
    context.env = { ...context.env, ANTHROPIC_BASE_URL: "https://proxy.example.invalid" };
    const blocked = await run(["practice", "plan", "--tools", "claude-code", "--lang", "ko"], context);
    expect(JSON.stringify(blocked.body)).toContain("custom_endpoint");
    expect(JSON.stringify(blocked.body)).not.toContain("proxy.example");
    expect(asked).toHaveLength(3);
  });
  it("시험을 확인하지 않은 Claude Code 버전이면 막지 않고 시작 확인창에서 버전과 함께 알리고, 확인한 버전이면 알리지 않는다", async () => {
    await writeFile(join(bin, "claude.exe"), "fake Claude binary");
    const shownFor = async (version: string, lang: "ko" | "en"): Promise<{ stage: string; body: string }[]> => {
      const shown: { stage: string; body: string }[] = [];
      const { context } = setup("yes", {
        dialog: async (request) => {
          shown.push({ stage: request.stage, body: request.body });
          return request.stage === "policy" ? "yes" : "no";
        },
        claudePolicyQuery: async () => ({ status: "ok", version, summary: { version } }),
      });
      const plan = await run(["practice", "plan", "--tools", "claude-code", "--lang", lang], context);
      await run(["practice", "policy", "--group", plan.body.groupId, "--confirm", "--lang", lang], context);
      await run(["practice", "start", "--group", plan.body.groupId, "--confirm", "--lang", lang], context);
      expect(shown.map((one) => one.stage)).toEqual(["policy", "start"]);
      return shown;
    };
    const ko = await shownFor("2.1.400", "ko");
    expect(ko[0]!.body).not.toContain("2.1.400");
    expect(ko[1]!.body).toContain("Claude Code 2.1.400: 이 버전으로는 시험을 확인하지 못함");
    expect((await shownFor("2.1.400", "en"))[1]!.body).toContain("Claude Code 2.1.400: the exam is not verified on this version");
    expect((await shownFor("2.1.336", "ko"))[1]!.body).not.toContain("2.1.336");
  });

  it.each([
    ["다른 모드가 먼저 온 한 출력 조각", "first"],
    ["시험 모드가 먼저 온 한 출력 조각", "second"],
    ["공개 창구가 열린 뒤", "later"],
  ] as const)("Claude 시험 세션이 다른 권한 모드를 알리면 공개 창구를 닫고 남은 문항을 띄우지 않으며 Codex는 이어 간다(%s)", async (_label, when) => {
    const seen: { openedBefore: boolean; aborted: boolean; deskOpen: boolean }[] = [];
    const { group, command, launched, calls, supervise } = await twoTools({
      claudeRun: async (spec) => {
        const session = spec.args[spec.args.indexOf("--session-id") + 1];
        const init = (mode: string) => JSON.stringify({ type: "system", subtype: "init", session_id: session, permissionMode: mode }) + "\n";
        const mark = join(spec.cwd!, MARKER_DIR, DESK_FILE);
        const deskOpen = () => existsSync(mark) && (JSON.parse(readFileSync(mark, "utf8")) as { open?: unknown }).open === true;
        spec.onSpawn?.({ pid: 999_999_995 } as ChildProcess);
        let openedBefore = false;
        if (when === "first") spec.onStdout?.(init("default") + init("acceptEdits"));
        if (when === "second") spec.onStdout?.(init("acceptEdits") + init("default"));
        if (when === "later") {
          spec.onStdout?.(init("acceptEdits"));
          for (let tries = 0; !deskOpen() && tries < 100; tries++) await new Promise((done) => setTimeout(done, 50));
          openedBefore = deskOpen();
          spec.onStdout?.(init("default"));
        }
        // 인도 기록과 창구 열기·닫기가 끝날 만큼 기다린다(고치기 전에는 이 사이에 창구가 열렸다)
        await new Promise((done) => setTimeout(done, 500));
        seen.push({ openedBefore, aborted: spec.signal?.aborted === true, deskOpen: deskOpen() });
        return managed();
      },
    });
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    expect((await supervise(0)).body.status).toBe("done");
    expect(seen).toEqual([{ openedBefore: when === "later", aborted: true, deskOpen: false }]);
    const items = await loadItems(stateOf(), launched[0]!.examId);
    expect(items.map((item) => [item.phase, item.reason])).toEqual(Array.from({ length: 3 }, () => ["unmeasured", "permission_mode_mismatch"]));
    expect(launched).toHaveLength(2);
    expect((await supervise(1)).body.status).toBe("done");
    expect(calls.codex).toEqual(["ledger", "queue", "settle"]);
    const report = await command(["result", group]);
    expect(report.body.rows[0]).toMatchObject({ tool: "claude-code", measured: 0 });
  }, 30_000);
  it("Claude 시험 세션의 출력에 세션 번호 없는 시작 이벤트가 섞이면 그 문항만 멈춰 채점하지 않고 다음 문항은 띄운다", async () => {
    const seen: { aborted: boolean; deskOpen: boolean }[] = [];
    const { group, command, launched, supervise } = await twoTools({
      claudeRun: async (spec) => {
        const session = spec.args[spec.args.indexOf("--session-id") + 1];
        const mark = join(spec.cwd!, MARKER_DIR, DESK_FILE);
        const deskOpen = () => existsSync(mark) && (JSON.parse(readFileSync(mark, "utf8")) as { open?: unknown }).open === true;
        spec.onSpawn?.({ pid: 999_999_994 } as ChildProcess);
        if (seen.length === 0) {
          const init = (extra: object) => JSON.stringify({ type: "system", subtype: "init", permissionMode: "acceptEdits", ...extra }) + "\n";
          spec.onStdout?.(init({}) + init({ session_id: session }));
        }
        await new Promise((done) => setTimeout(done, 300));
        seen.push({ aborted: spec.signal?.aborted === true, deskOpen: deskOpen() });
        return managed();
      },
    });
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    expect((await supervise(0)).body.status).toBe("done");
    expect(seen).toEqual([{ aborted: true, deskOpen: false }, { aborted: false, deskOpen: false }, { aborted: false, deskOpen: false }]);
    const items = await loadItems(stateOf(), launched[0]!.examId);
    expect(items.map((item) => [item.phase, item.reason])).toEqual([["unmeasured", "session_mismatch"], ["unmeasured", "not_delivered"], ["unmeasured", "not_delivered"]]);
  }, 30_000);
  it("도구를 적지 않은 계획은 평소 쓰는 두 도구를 한 접수로 묶는다", async () => {
    await writeFile(join(bin, "claude.exe"), "fake Claude binary");
    const { context } = setup();
    await ordinaryCodex();
    const dir = join(home, ".claude", "projects", "ordinary-fixture");
    await mkdir(dir, { recursive: true });
    const at = new Date(NOW - 60000).toISOString();
    await writeFile(join(dir, "ordinary.jsonl"), [user({ at, content: "fixture", origin: "human" }), assistant({ at, id: "reply", usage: { input: 1, output: 1 } })].join("\n") + "\n");
    const plan = await run(["practice", "plan", "--lang", "ko"], context);
    expect(plan.body).toMatchObject({ groupId: expect.stringMatching(/^g-/), recommended: ["claude-code", "codex"] });
    expect(plan.body.tools.map((row: { tool: string }) => row.tool)).toEqual(["claude-code", "codex"]);
    // Claude Code만 골라도 접수 하나로 만들고 정책 확인으로 잇는다(Codex 하나일 때만 0.7.0 단독 계획이다)
    const claudeOnly = await run(["practice", "plan", "--tools", "claude-code"], context);
    expect(claudeOnly.body).toMatchObject({ status: "planned", groupId: expect.stringMatching(/^g-/) });
    expect(claudeOnly.body.next).toBe("practice policy --group " + claudeOnly.body.groupId + " --confirm");
  });

  it("접수 행만 취소된 채 끊겨도 감독자는 그 도구의 문항을 띄우지 않고, 다른 도구는 이어 간다", async () => {
    const { group, command, launched, calls, claudeCalls, supervise } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    // 행만 취소로 저장되고 회차에는 아직 적지 못한 상태
    await updateGroupRows(stateOf(), group, (rows) => rows.map((row) => (row.tool === "claude-code" ? { ...row, status: "cancelled", reason: "user_cancelled" } : row)));
    expect((await supervise(0)).body.status).toBe("cancelled");
    expect(claudeCalls.codex).toEqual([]);
    expect(launched).toHaveLength(2);
    expect((await supervise(1)).body.status).toBe("done");
    expect(calls.codex).toEqual(["ledger", "queue", "settle"]);
  }, 30_000);

  it("감독자를 띄우기 전에 끊겨 시작 연결만 남은 예약을 취소하면 다른 도구의 시작을 막지 않는다", async () => {
    const { group, command, launched, supervise } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    const first = launched[0]!.examId;
    // 시작 연결을 게시한 뒤 회차 기록을 쓰기 전에 끊긴 상태
    await rm(join(stateOf(), "practice", "exams", first), { recursive: true, force: true });
    const cancelled = await command(["cancel", group, "--tool", "claude-code"]);
    expect(cancelled.body.cancellations).toEqual([{ tool: "claude-code", examId: first, status: "closed" }]);
    expect(cancelled.body.rows[0]).toMatchObject({ tool: "claude-code", phase: "cancelled", reason: "user_cancelled", next: null });
    await command(["start", "--group", group, "--confirm"]);
    expect(launched).toHaveLength(2);
    expect((await supervise(1)).body.status).toBe("done");
  }, 30_000);

  it("시작 연결이 없거나 깨졌거나 지금 읽히지 않아도 접수 취소는 회차 기록이 가리키는 그 회차를 취소한다", async () => {
    const { group, command, launched, supervise } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    const examId = launched[0]!.examId;
    const planId = (await loadGroup(stateOf(), group))!.rows[0]!.planId;
    const link = startLinkPath(stateOf(), planId);
    const kept = await readFile(link, "utf8");
    const cancel = async () => (await command(["cancel", group, "--tool", "claude-code"])).body.cancellations;
    const requested = { tool: "claude-code", examId, status: "requested" };
    await writeFile(link, kept.slice(0, 20));
    expect(await cancel()).toEqual([requested]);
    await writeFile(link, kept);
    const release = await seal(link, "file");
    expect(await cancel()).toEqual([requested]);
    await release();
    await rm(link);
    // 연결을 잃은 데다 회차 기록까지 지금 읽지 못하면, 행에 적힌 번호로 다시 보라고 한다
    const releaseExam = await seal(join(examDir(stateOf(), examId), "exam.json"));
    expect(await cancel()).toEqual([{ ...requested, status: "broken" }]);
    expect((await command(["status", group])).body.rows[0]).toMatchObject({ phase: "record_unreadable", next: null });
    await releaseExam();
    expect(await cancel()).toEqual([requested]);
    expect((await supervise(0)).body.status).toBe("cancelled");
  }, 30_000);

  it.each(["missing", "damaged"] as const)("시작 연결을 잃은 접수의 멈춘 회차도 보인 명령으로 이어 가고, 끝난 뒤에는 다시 시작하지 않는다(%s)", async (how) => {
    const { group, command, launched, calls, context } = await twoTools();
    await command(["policy", "--group", group, "--tool", "claude-code", "--confirm"]);
    await command(["start", "--group", group, "--tool", "claude-code", "--confirm"]);
    const planId = (await loadGroup(stateOf(), group))!.rows[0]!.planId;
    await (how === "missing" ? rm(startLinkPath(stateOf(), planId)) : writeFile(startLinkPath(stateOf(), planId), "{"));
    const later: CliContext = { ...context, clock: { nowMs: NOW + 60_000, timeZone: "Asia/Seoul" } };
    const resume = (await run(["practice", "status", group], later)).body.rows[0].next as string;
    expect(resume).toBe(`practice start --group ${group} --tool claude-code --confirm`);
    const dialogs = calls.dialogs.length;
    await run(resume.split(" "), later);
    expect(launched.map((launch) => launch.examId)).toEqual([launched[0]!.examId, launched[0]!.examId]);
    expect((await run(["practice", "supervise", launched[1]!.examId, "--token", launched[1]!.token], later)).body.status).toBe("done");
    // 행이 아직 시작한 것으로 적혀 있어도 새 회차를 만들지 않는다
    await updateGroupRows(stateOf(), group, (rows) => rows.map((row) => (row.tool === "claude-code" ? { ...row, status: "queued", examId: null } : row)));
    await run(resume.split(" "), later);
    expect(launched).toHaveLength(2);
    expect(calls.dialogs).toHaveLength(dialogs);
    expect(await readdir(join(stateOf(), "practice", "exams"))).toEqual([launched[0]!.examId]);
  }, 30_000);

  it("연결이 깨지고 회차도 만들어지지 않은 접수 행은 되지 않는 시작 대신 취소 명령을 보이고, 취소하면 닫힌다", async () => {
    const { group, command, launched } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--tool", "claude-code", "--confirm"]);
    const examId = launched[0]!.examId;
    // 번호를 붙인 직후 끊기고 그 연결의 내용까지 깨진 상태
    const planId = (await loadGroup(stateOf(), group))!.rows[0]!.planId;
    await rm(examDir(stateOf(), examId), { recursive: true });
    await writeFile(startLinkPath(stateOf(), planId), "{");
    await updateGroupRows(stateOf(), group, (rows) => rows.map((row) => (row.tool === "claude-code" ? { ...row, status: "queued", examId: null } : row)));
    const cancel = `practice cancel ${group} --tool claude-code`;
    expect((await command(["status", group])).body.rows[0]).toMatchObject({ phase: "broken", next: cancel });
    expect((await command(cancel.split(" ").slice(1))).body.cancellations).toEqual([{ tool: "claude-code", examId: null, status: "none" }]);
    expect((await command(["status", group])).body.rows[0]).toMatchObject({ phase: "cancelled", next: null });
    await command(["start", "--group", group, "--tool", "codex", "--confirm"]);
    expect(launched).toHaveLength(2);
  }, 30_000);

  it("동의 절차는 접수마다 하나씩만 돌고, 감독자가 다음 도구를 이을 때는 확인창을 띄우지 않는다", async () => {
    const { group, command, launched, calls, supervise } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    const gate = await takeFileLock(join(stateOf(), "practice", "groups", group, "consent.lock"), { waitMs: 0 });
    expect((await command(["start", "--group", group, "--confirm"])).body).toEqual({ status: "busy", groupId: group });
    await gate!.release();
    await command(["start", "--group", group, "--confirm"]);
    expect(calls.dialogs).toEqual(["policy", "policy", "start", "start"]);
    // 둘째 도구의 승인이 지금 조건과 맞지 않게 되면 감독자는 창 없이 동의를 다시 받게 둔다
    const codexPlan = (await loadGroup(stateOf(), group))!.rows[1]!.planId;
    const planFile = planPath(stateOf(), codexPlan);
    await writeFile(planFile, JSON.stringify({ ...JSON.parse(await readFile(planFile, "utf8")), approvals: { ...JSON.parse(await readFile(planFile, "utf8")).approvals, start: null } }));
    expect((await supervise(0)).body.status).toBe("done");
    expect(calls.dialogs).toHaveLength(4);
    expect(launched).toHaveLength(1);
    const waiting = await command(["status", group]);
    expect(waiting.body.rows[1]).toMatchObject({ tool: "codex", phase: "consent_required", next: `practice start --group ${group} --tool codex --confirm` });
    // 사람이 다시 시작하면 그때 확인창으로 동의를 받는다
    await command(["start", "--group", group, "--confirm"]);
    expect(calls.dialogs).toEqual(["policy", "policy", "start", "start", "start"]);
    expect(launched).toHaveLength(2);
  }, 30_000);

  /** 성적표 화면의 글. 이어 가기 명령이 있는지 본다 */
  const pageOf = async (path: string): Promise<string> => readFile(path, "utf8");

  it("비용 상한이 든 계획의 행은 집행할 수 없다고만 하고, 다시 불러도 같은 시작 명령을 권하지 않는다", async () => {
    const { command, calls, launched } = await twoTools();
    const plan = await command(["plan", "--tools", "claude-code", "--max-cost", "KRW:5000", "--lang", "ko"]);
    const group = plan.body.groupId as string;
    // 아직 아무 명령도 거절되지 않았어도 되지 않는 명령을 보이지 않고, 확인창도 띄우지 않는다
    const refused = { tool: "claude-code", phase: "cost_cap_unenforceable", next: null };
    expect(plan.body.next).toBeNull();
    expect((await command(["status", group])).body.rows).toEqual([expect.objectContaining(refused)]);
    expect((await command(["policy", "--group", group, "--confirm"])).body.rows).toEqual([expect.objectContaining(refused)]);
    const started = await command(["start", "--group", group, "--confirm"]);
    expect(started.body.rows).toEqual([expect.objectContaining(refused)]);
    expect(started.body.next).toBeUndefined();
    // 한 번 확정된 까닭은 계획을 읽지 못하는 동안에도 그대로 말한다
    expect((await withoutPlan(group, () => command(["status", group]))).body.rows).toEqual([expect.objectContaining(refused)]);
    const page = await pageOf(started.body.reportPath);
    expect(page).toContain("지정한 비용 상한을 집행할 수 없습니다.");
    expect(page).not.toContain("이어 가기");
    expect(calls.dialogs).toEqual([]);
    expect(launched).toEqual([]);
  });

  it("정책 확인 뒤 설정이 바뀐 행은 되돌리거나 새로 계획해야 한다고 하고 같은 시작 명령을 권하지 않으며, 설정을 되돌리면 다시 시작할 수 있다", async () => {
    const { group, command, calls, launched, supervise } = await twoTools();
    const config = join(home, ".codex", "config.toml");
    const original = await readFile(config, "utf8");
    await command(["policy", "--group", group, "--confirm"]);
    await writeFile(config, `model = "gpt-other"\n${original}`);
    calls.dialogs.length = 0;
    const started = await command(["start", "--group", group, "--confirm"]);
    // Claude Code는 시작하고 Codex 행만 멈춘다
    expect(calls.dialogs).toEqual(["start"]);
    expect(started.body.rows[1]).toMatchObject({ tool: "codex", phase: "stale", next: null });
    expect(started.body.next).toBeUndefined();
    const page = await pageOf(started.body.reportPath);
    expect(page).toContain("되돌리면 이어 갈 수 있고, 아니면 새 계획이 필요합니다.");
    expect(page).not.toMatch(/다시 승인해야|이어 가기/);
    await supervise(0);
    await writeFile(config, original);
    await command(["start", "--group", group, "--tool", "codex", "--confirm"]);
    expect(calls.dialogs).toEqual(["start", "start"]);
    expect(launched).toHaveLength(2);
  }, 30_000);

  it("접수의 명령은 볼 때마다 지금 설정으로 정한다. 설정이 다른 동안에는 시작을 권하지 않고, 되돌리면 앞서 거절됐어도 다시 권한다", async () => {
    const { group, command, calls, launched } = await twoTools();
    const config = join(home, ".codex", "config.toml");
    const original = await readFile(config, "utf8");
    const start = `practice start --group ${group} --tool codex --confirm`;
    const codex = async (args = ["status", group]) => (await command(args)).body.rows[1];
    await command(["policy", "--group", group, "--confirm"]);
    expect(await codex()).toMatchObject({ phase: "checked", next: start });
    await writeFile(config, `model = "gpt-other"\n${original}`);
    // 아직 시작을 부르지 않았어도 지금은 되지 않는 명령이다
    expect(await codex()).toMatchObject({ phase: "stale", next: null });
    const saved = async () => (await practiceLink(viewAt(NOW), true))!.html.replace(/<[^>]+>/g, "");
    expect(await saved()).toContain("되돌리면 이어 갈 수 있고, 아니면 새 계획이 필요합니다.");
    calls.dialogs.length = 0;
    expect((await command(start.split(" ").slice(1))).body.rows[1]).toMatchObject({ phase: "stale", next: null });
    expect(calls.dialogs).toEqual([]);
    await writeFile(config, original);
    expect(await codex(["result", group, "--open"])).toMatchObject({ phase: "checked", next: start });
    expect(await saved()).toContain(`이어 가기 ${start}`);
    await command(start.split(" ").slice(1));
    expect([calls.dialogs, launched.length]).toEqual([["start"], 1]);
  }, 30_000);

  it("설정이 잠깐 깨진 동안 정책을 확인하거나 차례가 와도 그 행을 미지원으로 굳히지 않고, 되돌리면 받은 승인으로 잇는다", async () => {
    const { group, command, calls, launched, supervise } = await twoTools();
    const config = join(home, ".codex", "config.toml");
    const original = await readFile(config, "utf8");
    const broken = { phase: "unsupported", reason: "config_unparsable", next: null };
    await writeFile(config, "model = ");
    expect((await command(["policy", "--group", group, "--confirm"])).body.rows[1]).toMatchObject(broken);
    await writeFile(config, original);
    expect((await command(["status", group])).body.rows[1]).toMatchObject({ phase: "planned", next: `practice policy --group ${group} --tool codex --confirm` });
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    await writeFile(config, "model = ");
    await supervise(0);
    expect(launched).toHaveLength(1);
    expect((await command(["status", group])).body.rows[1]).toMatchObject(broken);
    await writeFile(config, original);
    const row = (await command(["status", group])).body.rows[1];
    expect(row).toMatchObject({ phase: "queued", next: `practice start --group ${group} --tool codex --confirm` });
    calls.dialogs.length = 0;
    await command(row.next.split(" ").slice(1));
    expect([calls.dialogs, launched.length]).toEqual([[], 2]);
  }, 30_000);

  it("승인을 받고 차례를 기다리던 도구의 설정이 바뀌면 그 행은 조건이 바뀌었다고 하고, 되돌리면 새 창 없이 받은 승인으로 잇는다", async () => {
    const { group, command, calls, launched, supervise } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    const config = join(home, ".codex", "config.toml");
    const original = await readFile(config, "utf8");
    await writeFile(config, `model = "gpt-other"\n${original}`);
    await supervise(0);
    expect(launched).toHaveLength(1);
    expect((await command(["status", group])).body.rows[1]).toMatchObject({ tool: "codex", phase: "stale", next: null });
    await writeFile(config, original);
    const start = `practice start --group ${group} --tool codex --confirm`;
    expect((await command(["status", group])).body.rows[1]).toMatchObject({ phase: "queued", reason: null, next: start });
    calls.dialogs.length = 0;
    await command(start.split(" ").slice(1));
    expect([calls.dialogs, launched.length]).toEqual([[], 2]);
  }, 30_000);

  it("정책을 확인한 계획만 깨진 행은 정책 확인을 다시 권하지 않고 기록이 없다고 한다", async () => {
    const { group, command, calls } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await writeFile(planPath(stateOf(), (await loadGroup(stateOf(), group))!.rows[1]!.planId), "{");
    calls.dialogs.length = 0;
    for (const args of [["status", group], ["policy", "--group", group, "--confirm"], ["status", group]]) {
      expect((await command(args)).body.rows, args.join(" ")).toMatchObject([{ phase: "checked" }, { phase: "missing", next: null }]);
    }
    expect(calls.dialogs).toEqual([]);
  }, 30_000);

  it("같은 원시험의 재시험이 이미 시작됐으면 다른 접수의 행은 기회를 이미 썼다고 하고 시작 명령을 권하지 않는다", async () => {
    const { group, command, supervise, launched } = await twoTools();
    await command(["policy", "--group", group, "--tool", "claude-code", "--confirm"]);
    await command(["start", "--group", group, "--tool", "claude-code", "--confirm"]);
    await supervise(0);
    const original = launched[0]!.examId;
    const retests: string[] = [];
    for (let n = 0; n < 2; n++) {
      const plan = await command(["plan", "--retest-of", original, "--lang", n === 0 ? "ko" : "en"]);
      retests.push(plan.body.groupId);
      await command(["policy", "--group", plan.body.groupId, "--confirm"]);
    }
    expect((await command(["status", retests[1]!])).body.rows[0]).toMatchObject({ phase: "checked", next: `practice start --group ${retests[1]} --tool claude-code --confirm` });
    await command(["start", "--group", retests[0]!, "--confirm"]);
    expect(launched).toHaveLength(2);
    // 둘째 접수의 시작이 한 번도 거절되지 않았어도 그 명령을 보이지 않는다
    expect((await command(["status", retests[1]!])).body.rows[0]).toMatchObject({ phase: "retest_already_used", next: null });
    const unseal = await seal(planPath(stateOf(), (await loadGroup(stateOf(), retests[0]!))!.rows[0]!.planId));
    // 앞선 재시험의 계획을 읽지 못하는 동안에는 썼다고도 안 썼다고도 하지 않고, 시작하지 않는다
    const unsure = await command(["start", "--group", retests[1]!, "--confirm"]);
    expect(unsure.body.rows[0]).toMatchObject({ phase: "checked", reason: "state_unknown", next: `practice start --group ${retests[1]} --tool claude-code --confirm` });
    expect(launched).toHaveLength(2);
    await unseal();
    const refused = await command(["start", "--group", retests[1]!, "--confirm"]);
    expect(refused.body.rows).toEqual([expect.objectContaining({ phase: "retest_already_used", next: null })]);
    expect(refused.body.next).toBeUndefined();
    expect((await withoutPlan(retests[1]!, () => command(["status", retests[1]!]))).body.rows[0]).toMatchObject({ phase: "retest_already_used", next: null });
    for (const [lang, phrase] of [["ko", "원시험의 재시험 기회를 이미 썼습니다."], ["en", "The original exam&#39;s one retest has already been used."]] as const) {
      const page = await pageOf((await command(["status", retests[1]!, "--lang", lang])).body.reportPath);
      expect(page).toContain(phrase);
      expect(page).not.toMatch(/확인할 수 없는 상태|Unrecognized state|이어 가기|Continue with/);
    }
  }, 60_000);

  it("접수한 재시험을 시작하기 전에 원시험이 만료되면 그 행은 까닭만 알리고 명령을 권하지 않는다", async () => {
    const { group, command, supervise, launched, context, calls } = await twoTools();
    await command(["policy", "--group", group, "--tool", "claude-code", "--confirm"]);
    await command(["start", "--group", group, "--tool", "claude-code", "--confirm"]);
    await supervise(0);
    const at = (days: number): CliContext => ({ ...context, clock: { nowMs: NOW + days * 86_400_000, timeZone: "Asia/Seoul" } });
    const plan = await run(["practice", "plan", "--retest-of", launched[0]!.examId, "--lang", "ko"], at(29));
    const retest = plan.body.groupId as string;
    await run(["practice", "policy", "--group", retest, "--confirm"], at(29));
    const unchecked = (await run(["practice", "plan", "--retest-of", launched[0]!.examId, "--lang", "ko"], at(29))).body.groupId as string;
    const dialogs = calls.dialogs.length;
    // 어떤 명령도 거절되기 전에, 만료된 그 시각부터 정책 확인이나 시작을 권하지 않는다
    for (const id of [unchecked, retest]) expect((await run(["practice", "status", id], at(30))).body.rows).toEqual([expect.objectContaining({ phase: "retest_source_expired", next: null })]);
    expect((await run(["practice", "policy", "--group", unchecked, "--confirm"], at(30))).body.rows).toEqual([expect.objectContaining({ phase: "retest_source_expired", next: null })]);
    for (const [days, phase, phrase] of [[30, "retest_source_expired", "원시험의 자세한 성적이 만료돼 재시험할 수 없습니다."], [90, "retest_source_not_done", "재시험할 원시험이 없습니다."]] as const) {
      const refused = await run(["practice", "start", "--group", retest, "--confirm", "--lang", "ko"], at(days));
      expect(refused.body.rows).toEqual([expect.objectContaining({ phase, next: null })]);
      expect(refused.body.next).toBeUndefined();
      expect((await withoutPlan(retest, () => run(["practice", "status", retest], at(days)))).body.rows[0]).toMatchObject({ phase, next: null });
      const page = await pageOf(refused.body.reportPath);
      expect(page).toContain(phrase);
      expect(page).not.toMatch(/확인할 수 없는 상태|이어 가기/);
    }
    expect(calls.dialogs).toHaveLength(dialogs);
    expect(launched).toHaveLength(1);
  }, 60_000);

  it("접수한 재시험이 번호만 붙은 채 끊긴 뒤 원시험이 만료되면, 그 예약이 다른 시험을 막으므로 그 행에 까닭과 취소 명령을 보인다", async () => {
    const { group, command, supervise, launched, context } = await twoTools();
    await command(["policy", "--group", group, "--tool", "claude-code", "--confirm"]);
    await command(["start", "--group", group, "--tool", "claude-code", "--confirm"]);
    await supervise(0);
    const on = (days: number) => async (args: string[]) => (await run(["practice", ...args], { ...context, clock: { nowMs: NOW + days * 86_400_000, timeZone: "Asia/Seoul" } })).body;
    const retest = (await on(29)(["plan", "--retest-of", launched[0]!.examId])).groupId as string;
    await on(29)(["policy", "--group", retest, "--confirm"]);
    await on(29)(["start", "--group", retest, "--confirm"]);
    expect(launched).toHaveLength(2);
    await rm(examDir(stateOf(), launched[1]!.examId), { recursive: true });
    await updateGroupRows(stateOf(), retest, (rows) => rows.map((row) => ({ ...row, status: "queued", examId: null })));
    const later = on(30);
    const cancel = `cancel ${retest} --tool claude-code`;
    expect((await later(["status", retest])).rows).toEqual([expect.objectContaining({ phase: "retest_source_expired", next: `practice ${cancel}` })]);
    const other = (await later(["policy", "--plan", (await later(["plan", "--tools", "codex"])).planId, "--confirm"])).planId as string;
    expect((await later(["start", "--plan", other, "--confirm"])).status).toBe("busy");
    await later(cancel.split(" "));
    expect((await later(["status", retest])).rows[0]).toMatchObject({ phase: "cancelled", next: null });
    expect((await later(["start", "--plan", other, "--confirm"])).status).toBe("started");
  }, 60_000);

  it("시작하지 않은 도구의 계획이 보관 기한(90일)으로 지워진 뒤에는 그 행에 되지 않는 명령을 권하지 않고, 취소한 행은 취소로 둔다", async () => {
    const { group, command, launched, context } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    const at = (days: number): CliContext => ({ ...context, clock: { nowMs: NOW + days * 86_400_000, timeZone: "Asia/Seoul" } });
    await run(["practice", "start", "--group", group, "--tool", "claude-code", "--confirm"], at(20));
    await run(["practice", "supervise", launched[0]!.examId, "--token", launched[0]!.token], at(20));
    const row = async (days: number) => (await run(["practice", "status", group, "--lang", "ko"], at(days))).body;
    expect((await row(89)).rows[1]).toMatchObject({ tool: "codex", phase: "checked", next: `practice start --group ${group} --tool codex --confirm` });
    const gone = await row(90);
    expect(gone.rows.map((entry: { phase: string; next: string | null }) => [entry.phase, entry.next])).toEqual([["expired", null], ["missing", null]]);
    expect(gone.next).toBeUndefined();
    expect(await pageOf(gone.reportPath)).not.toContain("이어 가기");
    await run(["practice", "cancel", group, "--tool", "codex"], at(90));
    expect((await row(90)).rows[1]).toMatchObject({ tool: "codex", phase: "cancelled", next: null });
  }, 60_000);

  it("접수의 회차가 감독자 없이 멈춰 있으면 그 행에 멈춤과 이어 가는 명령을 보이고, 그 명령은 새 창 없이 감독자를 다시 띄운다", async () => {
    const { group, command, launched, calls, context } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    const at = (ms: number): CliContext => ({ ...context, clock: { nowMs: NOW + ms, timeZone: "Asia/Seoul" } });
    const status = async (ms: number) => (await run(["practice", "status", group, "--lang", "ko"], at(ms))).body;
    expect((await status(59_999)).rows[0]).toMatchObject({ phase: "reserved", reason: null, next: null });
    const stopped = await status(60_000);
    const resume = `practice start --group ${group} --tool claude-code --confirm`;
    expect(stopped.rows[0]).toMatchObject({ phase: "reserved", reason: "supervisor_stopped", next: resume });
    expect(stopped.next).toContain(resume);
    expect(await pageOf(stopped.reportPath)).toContain("감독 프로그램이 멈췄습니다.");
    const dialogs = calls.dialogs.length;
    await run(resume.split(" "), at(60_000));
    expect(launched.map((launch) => launch.examId)).toEqual([launched[0]!.examId, launched[0]!.examId]);
    expect(calls.dialogs).toHaveLength(dialogs);
    expect((await status(60_001)).rows[0]).toMatchObject({ phase: "reserved", reason: null, next: null });
  }, 30_000);

  it("멈춘 회차를 이으려 할 때 설정이 바뀌어 있으면 새 계획이 필요하다며 취소 명령을 보이고, 설정을 되돌리면 그대로 다시 이을 수 있다", async () => {
    const { group, command, launched, context } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    const at = (ms: number): CliContext => ({ ...context, clock: { nowMs: NOW + ms, timeZone: "Asia/Seoul" } });
    const settings = join(home, ".claude", "settings.json");
    await mkdir(dirname(settings), { recursive: true });
    await writeFile(settings, JSON.stringify({ model: "claude-other" }));
    const start = ["practice", "start", "--group", group, "--tool", "claude-code", "--confirm"];
    const refused = await run([...start, "--lang", "ko"], at(60_000));
    expect(launched).toHaveLength(1);
    expect(refused.body.rows[0]).toMatchObject({ phase: "reserved", reason: "stale", next: `practice cancel ${group} --tool claude-code` });
    const page = (await pageOf(refused.body.reportPath)).replace(/<[^>]+>/g, "");
    expect(page).toContain("조건이 바뀌었습니다. 되돌리면 이어 갈 수 있고, 아니면 새 계획이 필요합니다.");
    expect(page).toContain(`취소하기 practice cancel ${group} --tool claude-code`);
    await rm(settings);
    // 되돌린 뒤에는 다시 부르기 전에도 이어 가는 명령을 보인다
    expect((await run(["practice", "status", group], at(60_000))).body.rows[0]).toMatchObject({ phase: "reserved", reason: "supervisor_stopped", next: start.join(" ") });
    await run(start, at(60_000));
    expect(launched).toHaveLength(2);
    expect((await run(["practice", "status", group], at(60_001))).body.rows[0]).toMatchObject({ phase: "reserved", reason: null, next: null });
  }, 30_000);

  it("멈춘 회차를 이으려 할 때 설정이 잠깐 깨져 있어도 시작한 행으로 남아, 되돌리면 새 창 없이 잇고 그동안에도 취소할 수 있다", async () => {
    for (const ending of ["resume", "cancel"] as const) {
      const { group, command, launched, calls, context } = await twoTools();
      await command(["policy", "--group", group, "--confirm"]);
      await command(["start", "--group", group, "--confirm"]);
      const at = (ms: number): CliContext => ({ ...context, clock: { nowMs: NOW + ms, timeZone: "Asia/Seoul" } });
      const settings = join(home, ".claude", "settings.json");
      await mkdir(dirname(settings), { recursive: true });
      await writeFile(settings, "{");
      const start = ["practice", "start", "--group", group, "--tool", "claude-code", "--confirm"];
      const dialogs = calls.dialogs.length;
      const refused = await run(start, at(60_000));
      expect(refused.body.rows[0]).toMatchObject({ phase: "reserved", reason: "config_unparsable", next: `practice cancel ${group} --tool claude-code` });
      expect(launched).toHaveLength(1);
      if (ending === "cancel") {
        const cancelled = await run(["practice", "cancel", group, "--tool", "claude-code"], at(60_000));
        expect(cancelled.body.cancellations).toEqual([{ tool: "claude-code", examId: launched[0]!.examId, status: "requested" }]);
      }
      await rm(settings);
      if (ending === "resume") {
        await run(start, at(60_000));
        expect((await run(["practice", "status", group], at(60_001))).body.rows[0]).toMatchObject({ phase: "reserved", reason: null, next: null });
      }
      expect(launched.map((launch) => launch.examId)).toEqual([launched[0]!.examId, launched[0]!.examId]);
      expect(calls.dialogs).toHaveLength(dialogs);
      await run(["practice", "cancel", group, "--all"], at(60_002));
      await run(["practice", "supervise", launched[1]!.examId, "--token", launched[1]!.token], at(60_003));
    }
  }, 60_000);

  const textOf = (html: string): string => html.replace(/<[^>]+>/g, "");

  /** 감독자가 뜨지 않은 채 2분이 지난 회차 하나. setting은 그 도구의 설정을 바꾸고, 글을 주지 않으면 되돌린다 */
  async function stoppedExam(kind: "단독" | "접수" | "번호만 붙은 접수") {
    const { group, launched, calls, context } = await twoTools();
    const solo = kind === "단독";
    // 점검은 가장 최근 것을 이으므로 단독 회차는 접수보다 나중에 만든다
    const first: CliContext = { ...context, clock: { nowMs: NOW + (solo ? 1000 : 0), timeZone: "Asia/Seoul" } };
    const command = (args: string[]) => run(["practice", ...args], first);
    const file = solo ? join(home, ".codex", "config.toml") : join(home, ".claude", "settings.json");
    const original = solo ? await readFile(file, "utf8") : null;
    await mkdir(dirname(file), { recursive: true });
    const setting = async (text: string | null): Promise<void> => {
      if (text !== null) await writeFile(file, text);
      else if (original !== null) await writeFile(file, original);
      else await rm(file);
    };
    let resume = `practice start --group ${group} --tool claude-code --confirm`;
    if (solo) {
      const plan = await command(["plan", "--tools", "codex"]);
      resume = `practice start --plan ${(await command(["policy", "--plan", plan.body.planId, "--confirm"])).body.planId} --confirm`;
    } else await command(["policy", "--group", group, "--tool", "claude-code", "--confirm"]);
    await run(resume.split(" "), first);
    const { examId } = launched[0]!;
    if (kind === "번호만 붙은 접수") {
      await rm(examDir(stateOf(), examId), { recursive: true });
      await updateGroupRows(stateOf(), group, (rows) => rows.map((row) => (row.tool === "claude-code" ? { ...row, status: "queued", examId: null } : row)));
    }
    const later: CliContext = { ...context, clock: { nowMs: NOW + 120_000, timeZone: "Asia/Seoul" } };
    return {
      group, examId, launched, calls, later, setting, resume, cancel: solo ? `practice cancel ${examId}` : `practice cancel ${group} --tool claude-code`,
      changed: solo ? `model = "gpt-other"\n${original}` : JSON.stringify({ model: "claude-other" }), broken: solo ? "model = " : "{",
    };
  }

  it.each(["단독", "접수", "번호만 붙은 접수"] as const)("멈춘 회차(%s)를 회차 번호로 보아도 설정이 다르거나 깨진 동안에는 취소만 권하며 까닭을 알리고, 되돌리면 이어 가는 명령을 다시 권한다", async (kind) => {
    const { examId, launched, calls, later, setting, resume, cancel, changed, broken } = await stoppedExam(kind);
    const look = async (args: string[]) => (await run(["practice", ...args, "--lang", "ko"], later)).body;
    const dialogs = calls.dialogs.length;
    for (const [text, reason, phrase] of [[changed, "stale", "되돌리면 이어 갈 수 있고, 아니면 새 계획이 필요합니다."], [broken, "config_unparsable", "설정 파일을 해석할 수 없습니다."]] as const) {
      await setting(text);
      const status = await look(["status", examId]);
      expect([status.text.endsWith("감독 프로그램 멈춤"), status.reason, status.next]).toEqual([true, reason, { cancel }]);
      const result = await look(["result", examId, "--open"]);
      expect([result.status, result.reason, result.next]).toEqual(["in_progress", reason, { cancel }]);
      // 같은 응답이 여는 성적표와 점검 결과가 잇는 성적표도 같은 말을 한다
      for (const page of [await pageOf(result.reportPath), (await practiceLink(viewAt(NOW + 120_000), false))!.html].map(textOf)) {
        expect(page).toContain(phrase);
        expect(page).toContain(`취소하기 ${cancel}`);
        expect(page).not.toContain(resume);
      }
      // 권하지 않은 그 명령은 실제로 이어지지 않는다
      await run(resume.split(" "), later);
      expect([launched.length, calls.dialogs.length]).toEqual([1, dialogs]);
    }
    await setting(null);
    const status = await look(["status", examId]);
    expect([status.next, "reason" in status]).toEqual([{ resume, cancel }, false]);
    await run(resume.split(" "), later);
    expect([launched.map((launch) => launch.examId), calls.dialogs.length]).toEqual([[examId, examId], dialogs]);
  }, 60_000);

  it("취소를 적은 회차는 설정이 달라져 있어도, 되돌리면 이어 갈 수 있다고 하지 않는다", async () => {
    const { group, examId, later, setting, cancel, changed } = await stoppedExam("접수");
    await requestCancel(stateOf(), examId, new Date(NOW).toISOString());
    await setting(changed);
    const body = (await run(["practice", "status", group, "--lang", "ko"], later)).body;
    expect(body.rows[0]).toMatchObject({ phase: "cancelling", reason: "supervisor_stopped", next: cancel });
    expect(textOf(await pageOf(body.reportPath))).not.toContain("되돌리면");
    const single = (await run(["practice", "status", examId], later)).body;
    expect([single.next, "reason" in single]).toEqual([{ cancel }, false]);
  }, 30_000);

  it.each(["접수", "번호만 붙은 접수"] as const)("행을 취소하고 회차에 적기 전에 끊긴 회차(%s)는 회차 번호로 보아도 접수로 보아도 취소를 끝내는 명령만 권한다", async (kind) => {
    const { group, examId, later, launched, resume, cancel } = await stoppedExam(kind);
    await updateGroupRows(stateOf(), group, (rows) => rows.map((row) => (row.tool === "claude-code" ? { ...row, status: "cancelled", reason: "user_cancelled" } : row)));
    expect((await run(["practice", "status", examId], later)).body.next).toEqual({ cancel });
    const seen = (await run(["practice", "status", group, "--lang", "ko"], later)).body;
    expect(seen.rows[0]).toMatchObject({ next: cancel });
    expect(textOf(await pageOf(seen.reportPath))).toContain(`취소 끝내기 ${cancel}`);
    await run(resume.split(" "), later);
    expect(launched).toHaveLength(1);
    // 그 명령을 부르면 끝나고, 끝난 뒤에는 권할 것이 없다
    await run(cancel.split(" "), later);
    for (const { examId: id, token } of launched.slice(1)) await run(["practice", "supervise", id, "--token", token], later);
    expect((await run(["practice", "status", group], later)).body.rows[0]).toMatchObject({ phase: "cancelled", next: null });
    expect("next" in (await run(["practice", "status", examId], later)).body).toBe(false);
  }, 30_000);

  it("채점만 남기고 멈춘 회차는 설정이 달라져도 되돌리거나 새로 계획하라고 하지 않고, 채점을 마치는 명령을 권한다", async () => {
    const { group, examId, launched, later, setting, cancel, changed } = await stoppedExam("접수");
    await updateExam(stateOf(), examId, (exam) => ({ ...exam, phase: "grading" }));
    await setting(changed);
    // 앞서 이으려다 다른 까닭으로 막힌 적이 있다
    await updateGroupRows(stateOf(), group, (rows) => rows.map((row) => (row.tool === "claude-code" ? { ...row, reason: "error" } : row)));
    const single = (await run(["practice", "status", examId], later)).body;
    expect([single.phase, single.next, "reason" in single]).toEqual(["grading", { cancel }, false]);
    const { rows, reportPath } = (await run(["practice", "status", group, "--lang", "ko"], later)).body;
    expect(rows[0]).toMatchObject({ phase: "grading", reason: "supervisor_stopped", next: cancel });
    const page = textOf(await pageOf(reportPath));
    expect(page).toContain(`채점 마치기 ${cancel}`);
    expect(page).not.toContain("되돌리면");
    // 그 명령은 취소하지 않고 감독자를 다시 띄워 채점을 마친다
    expect((await run(cancel.split(" "), later)).body.cancellations).toEqual([{ tool: "claude-code", examId, status: "finished" }]);
    await run(["practice", "supervise", examId, "--token", launched.at(-1)!.token], later);
    expect((await loadExam(stateOf(), examId))!.phase).not.toMatch(/grading|cancelled/);
  }, 30_000);

  it("앞 도구의 성적이 만료돼 정리가 성적표를 다시 쓸 때도 지금 설정으로 되지 않는 시작은 권하지 않고, 되돌리면 다시 권한다", async () => {
    const { group, command, supervise, context } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--tool", "claude-code", "--confirm"]);
    await supervise(0);
    const { reportPath } = (await command(["result", group, "--open", "--lang", "ko"])).body;
    const config = join(home, ".codex", "config.toml");
    const original = await readFile(config, "utf8");
    const later: CliContext = { ...context, clock: { nowMs: NOW + 31 * 86_400_000, timeZone: "Asia/Seoul" } };
    // 정리 명령과, 다른 시험을 보며 함께 도는 정리
    for (const args of [["clean"], ["practice", "status", "2026-11-30T00-00-00-000Z-abcdef", "--lang", "ko"]]) {
      for (const [text, phrase] of [[`model = "gpt-other"\n${original}`, "되돌리면 이어 갈 수 있고"], ["model = ", "설정 파일을 해석할 수 없습니다."]] as const) {
        await writeFile(config, text);
        await run(args, later);
        const page = textOf(await pageOf(reportPath));
        expect(page, args[0]).toContain("상세 성적 만료");
        expect(page, args[0]).toContain(phrase);
        expect(page, args[0]).not.toContain("이어 가기");
      }
      await writeFile(config, original);
      await run(args, later);
      expect(textOf(await pageOf(reportPath)), args[0]).toContain(`이어 가기 practice start --group ${group} --tool codex --confirm`);
    }
  }, 60_000);

  it("가장 최근 시험의 화면을 만들 수 없어 그 앞의 접수를 이을 때도, 그 접수의 명령을 지금 설정으로 정한다", async () => {
    const { group, command, launched, context } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    const at = (ms: number): CliContext => ({ ...context, clock: { nowMs: NOW + ms, timeZone: "Asia/Seoul" } });
    const plan = (await run(["practice", "plan", "--tools", "codex"], at(1000))).body;
    const { planId } = (await run(["practice", "policy", "--plan", plan.planId, "--confirm"], at(1000))).body;
    await run(["practice", "start", "--plan", planId, "--confirm"], at(1000));
    // 진행 중이던 단독 시험의 계획을 잃으면 어느 도구의 것인지 몰라 화면이 없다
    await rm(planPath(stateOf(), planId));
    expect(launched).toHaveLength(1);
    const settings = join(home, ".claude", "settings.json");
    await mkdir(dirname(settings), { recursive: true });
    const page = async () => textOf((await practiceLink(viewAt(NOW + 120_000), true))!.html);
    expect(await page()).toContain(`이어 가기 practice start --group ${group} --tool claude-code --confirm`);
    await writeFile(settings, JSON.stringify({ model: "claude-other" }));
    expect(await page()).not.toContain("--tool claude-code");
    expect(await page()).toContain("되돌리면 이어 갈 수 있고");
  }, 30_000);

  it("접수나 다른 회차의 기록을 지금 읽지 못하면 없는 접수나 끝난 행이라고 하지 않고, 읽을 수 있게 되면 같은 명령으로 잇는다", async () => {
    const { group, command, launched, calls, context } = await twoTools();
    const single = await run(["practice", "plan", "--tools", "codex"], context);
    const checked = await run(["practice", "policy", "--plan", single.body.planId, "--confirm"], context);
    await run(["practice", "start", "--plan", checked.body.planId, "--confirm"], context);
    await command(["policy", "--group", group, "--confirm"]);
    const groupFile = join(stateOf(), "practice", "groups", group, "group.json");
    const unsealGroup = await seal(groupFile);
    const dialogs = calls.dialogs.length;
    for (const args of [["status", group], ["result", group], ["start", "--group", group, "--confirm"], ["policy", "--group", group, "--confirm"], ["cancel", group, "--all"]]) {
      expect([args, (await command(args)).body]).toEqual([args, { status: "broken", groupId: group, reason: "record_unreadable" }]);
    }
    expect(calls.dialogs).toHaveLength(dialogs);
    await unsealGroup();
    // 다른 회차가 진행 중인지 알 수 없는 동안 승인은 받아 두되 시작하지 않는다
    const unsealExam = await seal(join(examDir(stateOf(), launched[0]!.examId), "exam.json"));
    const waiting = await command(["start", "--group", group, "--confirm"]);
    const resume = `practice start --group ${group} --tool claude-code --confirm`;
    expect(waiting.body.rows[0]).toMatchObject({ tool: "claude-code", phase: "queued", reason: "state_unknown", next: resume });
    expect("waitingFor" in waiting.body.rows[0]).toBe(false);
    expect(launched).toHaveLength(1);
    await unsealExam();
    await command(["cancel", launched[0]!.examId]);
    await run(["practice", "supervise", launched[0]!.examId, "--token", launched[0]!.token], context);
    const asked = calls.dialogs.length;
    await command(resume.split(" ").slice(1));
    expect(calls.dialogs).toHaveLength(asked);
    expect(launched).toHaveLength(2);
    // 시작한 행의 회차 기록을 읽지 못하면 취소했다고 하지 않고, 읽을 수 있게 되면 취소한다
    const own = launched[1]!.examId;
    const unsealOwn = await seal(join(examDir(stateOf(), own), "exam.json"));
    expect((await command(["status", group])).body.rows[0]).toMatchObject({ phase: "record_unreadable", next: null });
    const unsure = await command(["cancel", group, "--tool", "claude-code"]);
    expect(unsure.body.cancellations).toEqual([{ tool: "claude-code", examId: own, status: "broken" }]);
    await unsealOwn();
    expect((await command(["cancel", group, "--tool", "claude-code"])).body.cancellations).toEqual([{ tool: "claude-code", examId: own, status: "requested" }]);
    // 회차 본문은 읽었는데 접수를 읽지 못하면 성적표만 쓰지 못했다고 한다
    await seal(groupFile);
    expect((await command(["result", own, "--open"])).body).toEqual({ status: "in_progress", phase: "reserved", reportPath: null, opened: false, notice: "report_unwritten" });
  }, 60_000);

  it("기다리는 접수는 번호를 붙인 직후 끊긴 예약의 번호도 알리고, 그 예약이 끝나면 기다린다고 하지 않는다", async () => {
    const { group, command, launched, context } = await twoTools();
    const single = await run(["practice", "plan", "--tools", "codex"], context);
    const checked = await run(["practice", "policy", "--plan", single.body.planId, "--confirm"], context);
    await run(["practice", "start", "--plan", checked.body.planId, "--confirm"], context);
    const examId = launched[0]!.examId;
    await rm(examDir(stateOf(), examId), { recursive: true });
    await command(["policy", "--group", group, "--confirm"]);
    expect((await command(["start", "--group", group, "--tool", "claude-code", "--confirm"])).body.rows[0]).toMatchObject({ phase: "queued", reason: "other_exam_running", waitingFor: examId });
    expect((await command(["cancel", examId])).body).toEqual({ status: "requested" });
    const free = (await command(["status", group])).body.rows[0];
    expect(free).toMatchObject({ phase: "queued", reason: null, next: `practice start --group ${group} --tool claude-code --confirm` });
    expect("waitingFor" in free).toBe(false);
  }, 30_000);

  it("계획이 없어 이어 갈 수 없는 접수의 회차는 이어 가기 없이 취소 명령만 보이고, 채점 중이었어도 취소하면 닫힌다", async () => {
    const { group, command, launched } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    const { examId } = launched[0]!;
    await updateExam(stateOf(), examId, (exam) => ({ ...exam, phase: "grading" }));
    const { planId } = (await loadExam(stateOf(), examId))!;
    await rm(planPath(stateOf(), planId));
    const cancel = `practice cancel ${group} --tool claude-code`;
    expect((await command(["status", group])).body.rows[0]).toMatchObject({ examId, phase: "broken", total: null, next: cancel });
    expect((await command(cancel.split(" ").slice(1))).body.cancellations).toEqual([{ tool: "claude-code", examId, status: "closed" }]);
    expect(await loadExam(stateOf(), examId)).toMatchObject({ phase: "cancelled", reason: "user_cancelled" });
    expect(launched).toHaveLength(1);
  }, 30_000);

  it("접수의 취소도 감독자를 띄우지 못하면 시작하지 않은 예약은 바로 취소로 닫고, 문항을 띄운 회차는 띄우지 못했다고 알린다", async () => {
    let failing = false;
    const launched: string[] = [];
    const { group, command, context } = await twoTools({ launchSupervisor: async (examId) => {
      if (failing) throw Object.assign(new Error("x"), { code: "EPERM" });
      launched.push(examId);
    } });
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    const examId = launched[0]!;
    failing = true;
    const dead = async (phase: "reserved" | "running" | "grading"): Promise<void> => {
      await updateExam(stateOf(), examId, (exam) => ({ ...exam, phase }));
      await writeFile(join(examDir(stateOf(), examId), "launch.json"), JSON.stringify({ token: null, at: new Date(NOW).toISOString(), used: true }));
    };
    await dead("running");
    const stuck = await command(["cancel", group, "--tool", "claude-code"]);
    expect(stuck.body.cancellations).toEqual([{ tool: "claude-code", examId, status: "launch_failed" }]);
    expect(await loadExam(stateOf(), examId)).toMatchObject({ phase: "running" });
    // 취소가 끝나지 않은 채 멈춘 행에는 이어 가기가 아니라 취소 명령을 다시 보인다
    const later = await run(["practice", "status", group, "--lang", "ko"], { ...context, clock: { nowMs: NOW + 60_000, timeZone: "Asia/Seoul" } });
    expect(later.body.rows[0]).toMatchObject({ phase: "cancelling", reason: "launch_failed", next: `practice cancel ${group} --tool claude-code` });
    // 채점하다 끊긴 회차는 취소하지 않고 감독자를 다시 띄워 채점을 마저 끝내게 한다. 띄우지 못한 것도 알린다
    await dead("grading");
    const failed = await command(["cancel", group, "--tool", "claude-code"]);
    expect(failed.body.cancellations).toEqual([{ tool: "claude-code", examId, status: "launch_failed" }]);
    expect(failed.body.rows[0]).toMatchObject({ phase: "cancelling", reason: "launch_failed", next: `practice cancel ${group} --tool claude-code` });
    failing = false;
    const grading = await command(["cancel", group, "--tool", "claude-code"]);
    expect(launched).toEqual([examId, examId]);
    expect(grading.body.cancellations).toEqual([{ tool: "claude-code", examId, status: "finished" }]);
    failing = true;
    await dead("reserved");
    const closed = await command(["cancel", group, "--tool", "claude-code"]);
    expect(closed.body.cancellations).toEqual([{ tool: "claude-code", examId, status: "closed" }]);
    expect(closed.body.rows[0]).toMatchObject({ phase: "cancelled", reason: "user_cancelled", next: null });
  }, 30_000);

  it("한 도구의 정책 단계 오류는 그 행에만 남고 다른 도구는 이어 간다", async () => {
    const { group, command } = await twoTools({ claudePolicyQuery: async () => { throw Object.assign(new Error("x"), { code: "EIO" }); } });
    const policy = await command(["policy", "--group", group, "--confirm"]);
    expect(policy.body.rows).toEqual([
      expect.objectContaining({ tool: "claude-code", phase: "error", next: `practice policy --group ${group} --tool claude-code --confirm` }),
      expect.objectContaining({ tool: "codex", phase: "checked", next: `practice start --group ${group} --tool codex --confirm` }),
    ]);
  });

  it("다른 회차가 진행 중이면 접수 행은 기다리고 그 회차의 번호를 넣지 않는다", async () => {
    const { group, command, launched, context } = await twoTools();
    const single = await run(["practice", "plan", "--tools", "codex"], context);
    const checked = await run(["practice", "policy", "--plan", single.body.planId, "--confirm"], context);
    await run(["practice", "start", "--plan", checked.body.planId, "--confirm"], context);
    expect(launched).toHaveLength(1);
    await command(["policy", "--group", group, "--confirm"]);
    const started = await command(["start", "--group", group, "--confirm"]);
    expect(launched).toHaveLength(1);
    expect(started.body.rows[0]).toMatchObject({ tool: "claude-code", examId: null, phase: "queued", reason: "other_exam_running", total: null });
    // 기다리는 회차의 번호를 따로 알려, 새 대화에서도 그 회차의 상태를 보거나 취소할 수 있다
    expect(started.body.rows[0].waitingFor).toBe(launched[0]!.examId);
    expect((await pageOf(started.body.reportPath)).replace(/<[^>]+>/g, "")).toContain(`기다리는 회차 ${launched[0]!.examId}`);
    const another = await command(["plan", "--tools", "claude-code", "--lang", "en"]);
    await command(["policy", "--group", another.body.groupId, "--confirm"]);
    await command(["cancel", launched[0]!.examId]);
    await run(["practice", "supervise", launched[0]!.examId, "--token", launched[0]!.token], context);
    await command(["start", "--group", group, "--confirm"]);
    // 기다리는 회차가 접수에 속하면 접수 번호다. 이 접수의 회차는 기다리는 회차가 아니다
    const waiting = await command(["start", "--group", another.body.groupId, "--confirm", "--lang", "en"]);
    expect(waiting.body.rows[0]).toMatchObject({ reason: "other_exam_running", waitingFor: group });
    expect((await pageOf(waiting.body.reportPath)).replace(/<[^>]+>/g, "")).toContain(`Waiting for ${group}`);
    expect((await command(["status", group])).body.rows.map((row: { waitingFor?: string }) => row.waitingFor)).toEqual([undefined, undefined]);
    expect((await loadGroup(stateOf(), another.body.groupId))!.rows.every((row) => row.examId === null)).toBe(true);
  }, 30_000);

  it("도구를 골라 시작하면 고르지 않은 도구의 멈춘 회차는 다시 띄우지 않고, 고른 도구는 그 회차를 기다린다", async () => {
    const { group, command, launched, calls, context } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    const later: CliContext = { ...context, clock: { nowMs: NOW + 60_000, timeZone: "Asia/Seoul" } };
    const stopped = (await run(["practice", "status", group], later)).body.rows;
    const own = (tool: string) => `practice start --group ${group} --tool ${tool} --confirm`;
    expect(stopped.map((row: { reason: string | null; next: string | null }) => [row.reason, row.next])).toEqual([["supervisor_stopped", own("claude-code")], [null, own("codex")]]);
    const dialogs = calls.dialogs.length;
    // 둘째 행이 보인 명령을 그대로 부른다. 사용자가 고르지 않은 도구가 사용량을 쓰지 않는다
    const started = (await run(own("codex").split(" "), later)).body.rows;
    expect(launched).toHaveLength(1);
    expect(started[0]).toMatchObject({ tool: "claude-code", phase: "reserved", reason: "supervisor_stopped", next: own("claude-code") });
    expect(started[1]).toMatchObject({ tool: "codex", phase: "queued", reason: "other_exam_running" });
    await run(own("claude-code").split(" "), later);
    expect(launched.map((launch) => launch.examId)).toEqual([launched[0]!.examId, launched[0]!.examId]);
    expect(calls.dialogs).toHaveLength(dialogs);
  }, 30_000);

  it("접수에 없는 도구를 고르면 확인창도 기동도 없이 그 도구가 없다고 한다", async () => {
    const { command, launched, calls, context } = await twoTools();
    const only = (await command(["plan", "--tools", "claude-code", "--lang", "ko"])).body.groupId as string;
    const later: CliContext = { ...context, clock: { nowMs: NOW + 60_000, timeZone: "Asia/Seoul" } };
    const wrong = async (step: "policy" | "start") => (await run(["practice", step, "--group", only, "--tool", "codex", "--confirm"], later)).body;
    expect(await wrong("policy")).toEqual({ status: "missing_tool" });
    expect(calls.dialogs).toEqual([]);
    await command(["policy", "--group", only, "--confirm"]);
    await command(["start", "--group", only, "--confirm"]);
    expect(await wrong("start")).toEqual({ status: "missing_tool" });
    expect(calls.dialogs).toEqual(["policy", "start"]);
    expect(launched).toHaveLength(1);
  }, 30_000);

  it("둘째 도구를 먼저 시작했다 멈춰도 그 도구를 고르거나 도구를 적지 않은 시작이 그 회차를 잇는다", async () => {
    for (const choice of [["--tool", "codex"], []]) {
      const { group, command, launched, calls, context } = await twoTools();
      await command(["policy", "--group", group, "--confirm"]);
      await command(["start", "--group", group, "--tool", "codex", "--confirm"]);
      await command(["start", "--group", group, "--tool", "claude-code", "--confirm"]);
      const later: CliContext = { ...context, clock: { nowMs: NOW + 60_000, timeZone: "Asia/Seoul" } };
      const stopped = (await run(["practice", "status", group], later)).body.rows;
      expect(stopped[0]).toMatchObject({ tool: "claude-code", phase: "queued", reason: "other_exam_running" });
      expect(stopped[1]).toMatchObject({ tool: "codex", phase: "reserved", reason: "supervisor_stopped", next: `practice start --group ${group} --tool codex --confirm` });
      const dialogs = calls.dialogs.length;
      const resumed = (await run(["practice", "start", "--group", group, ...choice, "--confirm"], later)).body.rows;
      expect(launched.map((launch) => launch.examId)).toEqual([launched[0]!.examId, launched[0]!.examId]);
      expect(resumed[1]).toMatchObject({ tool: "codex", phase: "reserved", reason: null, next: null });
      expect(calls.dialogs).toHaveLength(dialogs);
      // 다음 차례가 막히지 않게 이 접수를 끝낸다
      await run(["practice", "cancel", group, "--all"], later);
      await run(["practice", "supervise", launched[1]!.examId, "--token", launched[1]!.token], later);
    }
  }, 60_000);

  it.each(["missing", "damaged"] as const)("접수 기록을 잃은 회차는 전체 정리와 기다리는 접수, 조회가 모두 회차 번호로 안내하고 그 번호로 취소된다(%s)", async (how) => {
    const { group, command, launched, context } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--tool", "claude-code", "--confirm"]);
    const examId = launched[0]!.examId;
    const later: CliContext = { ...context, clock: { nowMs: NOW + 60_000, timeZone: "Asia/Seoul" } };
    const cleaned = async () => (await run(["clean", "--all"], later)).body.practice;
    const other = (await command(["plan", "--tools", "claude-code", "--lang", "ko"])).body.groupId as string;
    await command(["policy", "--group", other, "--confirm"]);
    await command(["start", "--group", other, "--confirm"]);
    const waiting = async () => (await run(["practice", "status", other], later)).body.rows[0];
    const record = join(stateOf(), "practice", "groups", group, "group.json");
    // 잠깐 읽지 못하는 접수는 다시 읽히므로 접수 번호 그대로다
    const release = await seal(record);
    expect(await cleaned()).toMatchObject({ status: "active", id: group });
    expect(await waiting()).toMatchObject({ reason: "other_exam_running", waitingFor: group });
    await release();
    await (how === "missing" ? rm(record) : writeFile(record, "{"));
    expect(await cleaned()).toMatchObject({ status: "active", id: examId });
    expect(await waiting()).toMatchObject({ reason: "other_exam_running", waitingFor: examId });
    // 접수 없이는 이어 갈 수 없으므로 부르면 되는 취소만 보인다
    const cancel = `practice cancel ${examId}`;
    expect((await run(["practice", "status", examId], later)).body).toMatchObject({ status: "ok", phase: "reserved", next: { cancel } });
    const result = (await run(["practice", "result", examId, "--open"], later)).body;
    expect(result.next).toEqual({ cancel });
    const page = (await readFile(result.reportPath, "utf8")).replace(/<[^>]+>/g, "");
    expect(page).toContain(`취소하기 ${cancel}`);
    expect(page).not.toContain("이어 가기");
    expect((await run(cancel.split(" "), later)).body).toEqual({ status: "requested" });
    expect((await run(["practice", "supervise", launched.at(-1)!.examId, "--token", launched.at(-1)!.token], later)).body.status).toBe("cancelled");
    expect((await cleaned()).status).toBe("removed");
  }, 30_000);

  it("접수 기록을 잃은 회차의 성적도 1교시 점검이 회차 번호의 성적표로 잇는다", async () => {
    const { group, command, supervise, launched } = await twoTools();
    await command(["policy", "--group", group, "--tool", "claude-code", "--confirm"]);
    await command(["start", "--group", group, "--tool", "claude-code", "--confirm"]);
    await supervise(0);
    const ctx = viewAt(NOW);
    expect((await practiceLink(ctx, true))?.href).toBe(`../practice/groups/${group}/report.html`);
    await writeFile(join(stateOf(), "practice", "groups", group, "group.json"), "{");
    expect((await practiceLink(ctx, true))?.href).toBe(`../practice/views/${launched[0]!.examId}.html`);
  }, 30_000);

  it("다른 회차가 끝난 뒤 같은 접수의 앞 도구를 기다리게 된 행에는 기다리는 다른 회차의 번호가 없다", async () => {
    const { group, command, launched, context } = await twoTools();
    const single = await run(["practice", "plan", "--tools", "codex"], context);
    const checked = await run(["practice", "policy", "--plan", single.body.planId, "--confirm"], context);
    await run(["practice", "start", "--plan", checked.body.planId, "--confirm"], context);
    await command(["policy", "--group", group, "--confirm"]);
    expect((await command(["start", "--group", group, "--tool", "codex", "--confirm"])).body.rows[1]).toMatchObject({ reason: "other_exam_running", waitingFor: launched[0]!.examId });
    await command(["cancel", launched[0]!.examId]);
    await run(["practice", "supervise", launched[0]!.examId, "--token", launched[0]!.token], context);
    const started = await command(["start", "--group", group, "--tool", "claude-code", "--confirm"]);
    expect(started.body.rows[0]).toMatchObject({ phase: "reserved" });
    expect(started.body.rows[1]).toMatchObject({ tool: "codex", reason: "other_exam_running" });
    expect("waitingFor" in started.body.rows[1]).toBe(false);
  }, 30_000);

  it("앞 도구의 응시 프로그램 종료를 확인하지 못하면 다음 도구를 기다리게 하고, 사람이 다시 이으면 종료를 다시 확인한다", async () => {
    // 출력 통로를 물려받은 바깥 자식만 확인하지 못한 경우(직접 띄운 응시 프로그램은 회수했다)
    const { group, command, launched, supervise } = await twoTools({}, "output");
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    expect((await supervise(0)).body.status).toBe("done");
    expect(launched).toHaveLength(1);
    const waiting = await command(["status", group]);
    expect(waiting.body.rows[0]).toMatchObject({ tool: "claude-code", exitUnconfirmed: 1 });
    // 다시 확인해도 풀리지 않는 대기라, 보이는 명령은 사용자가 그래도 이어 가겠다고 할 때 쓰는 명령이다
    expect(waiting.body.rows[1]).toMatchObject({ tool: "codex", phase: "waiting_for_cleanup", reason: "writer_exit_unconfirmed", next: `practice start --group ${group} --tool codex --confirm --accept-leftovers` });
    expect(waiting.body.next).toEqual([`practice start --group ${group} --tool codex --confirm --accept-leftovers`]);
    const waitingHtml = await readFile(waiting.body.reportPath, "utf8");
    // 명령은 인자마다 한 칸이라(좁은 화면에서 붙임표 자리에서 갈라지지 않게) 태그를 걷어 낸 글로 본다
    expect(waitingHtml.replace(/<[^>]+>/g, "")).toContain("그래도 이어 가기 practice start --group " + group + " --tool codex --confirm --accept-leftovers");
    expect(waitingHtml).toContain('<span class="arg">--accept-leftovers</span></code>');
    expect(waitingHtml).toContain("응시 프로그램 종료 미확인 1문항");
    // 감독자가 행을 고치기 전(아직 대기열)이어도, 직접 띄운 응시 프로그램이 살아 있으면 새 예약을 만들지 않는다
    const itemFile = join(stateOf(), "practice", "exams", launched[0]!.examId, "items", "ledger.json");
    const item = JSON.parse(await readFile(itemFile, "utf8"));
    expect(item).toMatchObject({ writerUnverified: true, writerPid: expect.any(Number), run: { unreaped: false } });
    await writeFile(itemFile, JSON.stringify({ ...item, writerPid: process.pid }));
    await updateGroupRows(stateOf(), group, (rows) => rows.map((row) => (row.tool === "codex" ? { ...row, status: "queued", reason: null } : row)));
    // 남은 것을 받아들인다는 인자도 직접 띄운 프로그램이 살아 있는 경우는 넘지 않는다
    const still = await command(["start", "--group", group, "--tool", "codex", "--confirm", "--accept-leftovers"]);
    expect(still.body.rows[1]).toMatchObject({ phase: "waiting_for_cleanup", reason: "earlier_writer_running" });
    expect(launched).toHaveLength(1);
    // 직접 띄운 것이 끝나도 바깥 자식을 확인하지 못했으면 몇 번을 다시 불러도 사유만 알리고, 사용자가 받아들인다는 인자를 붙여 부를 때만 잇는다
    await writeFile(itemFile, JSON.stringify(item));
    for (let tries = 0; tries < 2; tries++) {
      const told = await command(["start", "--group", group, "--confirm"]);
      expect(told.body.rows[1]).toMatchObject({ phase: "waiting_for_cleanup", reason: "writer_exit_unconfirmed" });
    }
    expect(launched).toHaveLength(1);
    await command(["start", "--group", group, "--tool", "codex", "--confirm", "--accept-leftovers"]);
    expect(launched).toHaveLength(2);
  }, 30_000);

  it("감독자는 문항 경계마다 접수 성적표를 계획의 언어로 다시 그려, 응시 중에 새로고침해도 진행이 보인다", async () => {
    let reportFile = "";
    const seen: string[] = [];
    const { group, launched, context, command } = await twoTools({}, false, async () => {
      seen.push(await readFile(reportFile, "utf8"));
    });
    reportFile = join(stateOf(), "practice", "groups", group, "report.html");
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    // 감독자는 사용자의 --lang을 받지 않는다. 시스템 언어가 영어여도 한국어로 신청한 접수는 한국어로 그린다
    const first = launched[0]!;
    expect((await run(["practice", "supervise", first.examId, "--token", first.token], { ...context, locale: "en-US" })).body.status).toBe("done");
    // 문항을 띄울 때마다 성적표에 그 직전까지 처리한 문항 수가 있다(예약 때 그린 0/3에 머물지 않는다)
    expect(seen.map((html) => /처리한 문항 (\d)\/3/.exec(html)?.[1] ?? null)).toEqual(["0", "1", "2"]);
    const final = await readFile(reportFile, "utf8");
    expect(final).toContain('<html lang="ko"');
    expect(final).not.toContain("Items processed");
  }, 30_000);

  it("감독자가 성적표 파일을 느리게 쓰는 동안에도 취소는 바로 적히고, 감독자는 그 도구의 문항을 띄우지 않는다", async () => {
    let examId = "";
    const asked: string[] = [];
    const { group, command, launched, claudeCalls, supervise } = await twoTools({
      // 감독자가 풀이 시작을 알리며 성적표를 쓰는 중(디스크가 느린 경우)에 사용자가 그 회차를 취소한다. 취소 명령과 같은 2교시 잠금 경로(기본 3초 대기)로 적는다
      beforeReportPublish: async () => {
        if (examId === "" || asked.length > 0) return;
        asked.push(await requestCancel(stateOf(), examId, new Date(NOW).toISOString()));
      },
    });
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    examId = launched[0]!.examId;
    expect((await supervise(0)).body.status).toBe("cancelled");
    expect(asked).toEqual(["requested"]);
    expect((await loadExam(stateOf(), examId))?.cancelRequestedAt).toEqual(expect.any(String));
    expect(claudeCalls.codex).toEqual([]);
  }, 30_000);

  it("1교시 점검이 2교시 성적표를 저장하는 동안에도 2교시 잠금은 비어 있어 취소·기동을 막지 않는다", async () => {
    const { group } = await twoTools();
    let free: boolean | null = null;
    const hooks = {
      beforeReportPublish: async () => {
        const lock = await takePracticeLock(stateOf(), { waitMs: 0 });
        free = lock !== null;
        await lock?.release();
      },
    };
    const link = await practiceLink({ ...viewAt(NOW), hooks }, true);
    expect(link?.href).toContain(group);
    expect(free).toBe(true);
  }, 30_000);

  it("다른 쪽이 성적표를 쓰는 중이라 게시 차례를 받지 못하면 1교시 점검은 새로 쓰지 않고, 앞서 쓴 성적표가 있을 때만 그 링크를 둔다", async () => {
    const { group, command } = await twoTools();
    const written = await command(["status", group]);
    const before = await readFile(written.body.reportPath);
    const order = await takeReportLock(stateOf(), { waitMs: 0 });
    expect(order).not.toBeNull();
    try {
      const ctx = viewAt(NOW);
      expect((await practiceLink(ctx, true))?.href).toBe(`../practice/groups/${encodeURIComponent(group)}/report.html`);
      expect(await readFile(written.body.reportPath)).toEqual(before);
      // 앞서 쓴 성적표가 없으면 갈 곳이 없어 링크를 두지 않는다
      await rm(written.body.reportPath);
      expect(await practiceLink(ctx, true)).toBeNull();
    } finally {
      await order?.release();
    }
  }, 30_000);

  it("직접 띄운 응시 프로그램이 끝났는지 알 기록이 없으면 다시 확인해도 풀리지 않으므로, 그래도 이어 가는 명령을 보이고 그 명령으로만 잇는다", async () => {
    const { group, command, launched, supervise } = await twoTools({}, "unreaped");
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    expect((await supervise(0)).body.status).toBe("done");
    const itemFile = join(stateOf(), "practice", "exams", launched[0]!.examId, "items", "ledger.json");
    const item = JSON.parse(await readFile(itemFile, "utf8"));
    expect(item).toMatchObject({ writerUnverified: true, run: { unreaped: true } });
    const next = `practice start --group ${group} --tool codex --confirm`;
    const start = async (...extra: string[]) => (await command(["start", "--group", group, "--tool", "codex", "--confirm", ...extra])).body.rows[1];
    // 살아 있는 동안은 끝나기를 기다린다. 받아들인다는 인자로도 넘지 않는다
    await writeFile(itemFile, JSON.stringify({ ...item, writerPid: process.pid }));
    for (const extra of [[], ["--accept-leftovers"]]) expect(await start(...extra)).toMatchObject({ phase: "waiting_for_cleanup", reason: "earlier_writer_running", next });
    // 그 뒤에 끝났으면 회수하지 못했던 프로그램도 끝난 것이고, 그것이 띄운 다른 프로그램만 모른다
    await writeFile(itemFile, JSON.stringify(item));
    expect(await start()).toMatchObject({ phase: "waiting_for_cleanup", reason: "writer_exit_unconfirmed", next: `${next} --accept-leftovers` });
    // 앞 회차의 기록을 지금 읽지 못한 것은 다시 보면 풀린다
    const examFile = join(examDir(stateOf(), launched[0]!.examId), "exam.json");
    for (const file of [examFile, itemFile]) {
      const unseal = await seal(file);
      expect(await start()).toMatchObject({ phase: "waiting_for_cleanup", reason: "earlier_writer_running", next });
      await unseal();
    }
    // 번호를 적기 전에 끊겼거나 문항·회차 기록을 잃었으면 끝났는지 알 길이 없다
    const unmeasured = JSON.stringify({ examId: item.examId, key: "ledger", round: 1, phase: "unknown", reason: "record_unreadable", updatedAt: item.updatedAt });
    for (const [file, text] of [[examFile, "{ broken"], [itemFile, "{ broken"], [itemFile, unmeasured], [itemFile, JSON.stringify({ ...item, writerPid: null })]] as const) {
      const before = await readFile(file, "utf8");
      await writeFile(file, text);
      expect(await start()).toMatchObject({ phase: "waiting_for_cleanup", reason: "earlier_writer_unknown", next: `${next} --accept-leftovers` });
      if (file === examFile) await writeFile(file, before);
    }
    const status = await command(["status", group]);
    expect((await readFile(status.body.reportPath, "utf8")).replace(/<[^>]+>/g, "")).toContain(`앞 도구의 응시 프로그램이 끝났는지 알 수 있는 기록이 없습니다. 아직 돌고 있을 수 있습니다.그래도 이어 가기 ${next} --accept-leftovers`);
    expect(launched).toHaveLength(1);
    await start("--accept-leftovers");
    expect(launched).toHaveLength(2);
  }, 30_000);

  it("감독자가 적어 둔 종료 미확인 사유는 앞 응답을 받지 못한 재시도로도 넘지 않고, 받아들인다는 인자는 접수 시작에만 쓴다", async () => {
    const { group, command, launched, supervise, planned } = await twoTools({}, "output");
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    expect((await supervise(0)).body.status).toBe("done");
    expect((await loadGroup(stateOf(), group))!.rows[1]).toMatchObject({ status: "waiting_for_cleanup", reason: "writer_exit_unconfirmed" });
    // 첫 응답이 사용자에게 닿지 못했어도(잠금·끊김으로 잃은 경우) 다음 시작이 그 응답을 본 것으로 치지 않는다. 저장해 둔 표시가 없어 몇 번을 불러도 같다
    for (let tries = 0; tries < 2; tries++) {
      const told = await command(["start", "--group", group, "--confirm"]);
      expect(told.body.rows[1]).toMatchObject({ phase: "waiting_for_cleanup", reason: "writer_exit_unconfirmed" });
    }
    expect(launched).toHaveLength(1);
    const planId = planned.body.tools[1].planId as string;
    for (const argv of [["policy", "--group", group, "--confirm", "--accept-leftovers"], ["start", "--plan", planId, "--confirm", "--accept-leftovers"]]) {
      expect((await command(argv)).code).toBe(64);
    }
    expect(launched).toHaveLength(1);
    // 받아들인다는 인자는 사용자가 고른 도구의 행에만 쓴다. 도구를 적지 않으면 받지 않고, 끝난 다른 도구를 적으면 기다리는 행을 잇지 않는다
    expect((await command(["start", "--group", group, "--confirm", "--accept-leftovers"])).code).toBe(64);
    const other = await command(["start", "--group", group, "--tool", "claude-code", "--confirm", "--accept-leftovers"]);
    expect(other.body.rows[1]).toMatchObject({ phase: "waiting_for_cleanup", reason: "writer_exit_unconfirmed" });
    expect(launched).toHaveLength(1);
    await command(["start", "--group", group, "--tool", "codex", "--confirm", "--accept-leftovers"]);
    expect(launched).toHaveLength(2);
  }, 30_000);

  it("앞 도구가 응시 프로그램을 띄우지도 못했으면(프로세스가 생기지 않은 기동 실패) 남은 것이 없어 다음 도구를 바로 잇는다", async () => {
    const { group, command, launched, supervise } = await twoTools({}, "spawn_failed");
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    await supervise(0);
    const itemFile = join(stateOf(), "practice", "exams", launched[0]!.examId, "items", "ledger.json");
    expect(JSON.parse(await readFile(itemFile, "utf8"))).toMatchObject({ launchedAt: expect.any(String), writerPid: null, run: { outcome: "spawn_failed", exited: false } });
    // 감독자가 끝나며 다음 도구를 띄웠다(종료 대기 없음)
    expect(launched).toHaveLength(2);
    const report = await command(["status", group]);
    expect(report.body.rows[0]).toMatchObject({ tool: "claude-code", exitUnconfirmed: 0 });
    expect(report.body.rows[1]).not.toMatchObject({ phase: "waiting_for_cleanup" });
  }, 30_000);

  it("상세 기록을 정리해도 앞 도구의 종료 증거를 남겨 정리 뒤의 재개도 기다리고, 90일이 지나 회차가 모두 지워지면 접수도 지워져 잇지 않는다", async () => {
    const { group, command, launched, supervise, context } = await twoTools({}, "output");
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    expect((await supervise(0)).body.status).toBe("done");
    const examPath = join(stateOf(), "practice", "exams", launched[0]!.examId);
    const itemFile = join(examPath, "items", "ledger.json");
    // 직접 띄운 응시 프로그램이 아직 살아 있는 것으로 둔다
    await writeFile(itemFile, JSON.stringify({ ...JSON.parse(await readFile(itemFile, "utf8")), writerPid: process.pid }));
    const at = (days: number) => ({ ...context, clock: { nowMs: NOW + days * 86_400_000, timeZone: "Asia/Seoul" } });
    // 시작 명령이 먼저 상세 기록을 정리한다(31일). 그 뒤에도 남긴 증거로 같은 판정을 한다
    for (let tries = 0; tries < 2; tries++) {
      const still = await run(["practice", "start", "--group", group, "--confirm"], at(31));
      expect(still.body.rows[1]).toMatchObject({ tool: "codex", phase: "waiting_for_cleanup", reason: "earlier_writer_running" });
    }
    await expect(readFile(itemFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(join(examPath, "writers.json"), "utf8"))).toEqual({ examId: launched[0]!.examId, evidence: [{ key: "ledger", round: 1, pid: process.pid, exited: true, unverified: true }] });
    expect(launched).toHaveLength(1);
    const gone = await run(["practice", "start", "--group", group, "--confirm"], at(95));
    await expect(readFile(join(examPath, "exam.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(gone.body.status).toBe("missing");
    expect(launched).toHaveLength(1);
  }, 30_000);

  it("채점에 들어간 회차는 접수 취소도 직접 취소처럼 끝난 것으로 두고 취소를 적지 않는다", async () => {
    const { group, command, launched } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    const file = join(stateOf(), "practice", "exams", launched[0]!.examId, "exam.json");
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), phase: "grading" }));
    expect((await command(["cancel", launched[0]!.examId])).body.status).toBe("finished");
    const cancelled = await command(["cancel", group, "--tool", "claude-code"]);
    expect(cancelled.body.cancellations).toEqual([{ tool: "claude-code", examId: launched[0]!.examId, status: "finished" }]);
    expect(cancelled.body.rows[0]).toMatchObject({ tool: "claude-code", phase: "grading" });
    expect(JSON.parse(await readFile(file, "utf8")).cancelRequestedAt).toBeNull();
    expect((await loadGroup(stateOf(), group))!.rows[0]!.status).not.toBe("cancelled");
  });

  it("한 도구의 시작이 예약 전에 실패하면 그 행에만 적고 다른 도구를 이어 띄운다", async () => {
    const { group, command, launched, context, supervise } = await twoTools();
    // 다른 회차가 도는 동안 두 도구의 시작 동의를 받아 둔다
    const single = await run(["practice", "plan", "--tools", "codex"], context);
    const checked = await run(["practice", "policy", "--plan", single.body.planId, "--confirm"], context);
    await run(["practice", "start", "--plan", checked.body.planId, "--confirm"], context);
    await command(["policy", "--group", group, "--confirm"]);
    const queued = await command(["start", "--group", group, "--confirm"]);
    expect(queued.body.rows.map((row: { phase: string }) => row.phase)).toEqual(["queued", "queued"]);
    expect((await supervise(0)).body.status).toBe("done");
    // 그 회차가 끝난 뒤 Claude 설정 위치를 읽는 순간에만 실패하게 한다(Codex 시작은 이 값을 읽지 않는다)
    const env = context.env;
    context.env = new Proxy(env, { get: (target, key) => { if (key === "CLAUDE_CONFIG_DIR") throw Object.assign(new Error("x"), { code: "EIO" }); return Reflect.get(target, key); } });
    const started = await command(["start", "--group", group, "--confirm"]);
    context.env = env;
    expect(started.body.rows[0]).toMatchObject({ tool: "claude-code", phase: "error", examId: null });
    expect(started.body.rows[1]).toMatchObject({ tool: "codex", phase: "reserved", examId: launched[1]?.examId });
    expect(launched).toHaveLength(2);
  }, 30_000);

  it("진행 중인 성적표는 예정 문항 수를 분모로 보이고, 보안 정책은 화면 스크립트의 해시만 허용한다", async () => {
    const { group, command } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    const started = await command(["start", "--group", group, "--confirm"]);
    expect(started.body.rows[0]).toMatchObject({ tool: "claude-code", phase: "reserved", progress: { done: 0, total: 3 }, next: null });
    const html = await readFile(started.body.reportPath, "utf8");
    expect(html).toContain("처리한 문항 0/3");
    const csp = html.match(/Content-Security-Policy" content="([^"]+)"/)![1]!;
    const script = html.slice(html.lastIndexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
    expect(csp).toContain(`script-src 'sha256-${createHash("sha256").update(script, "utf8").digest("base64")}'`);
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp.match(/script-src [^;]+/)![0]).not.toContain("unsafe-inline");
  });

  it("한 도구의 상세 성적만 만료되면 정리가 성적표를 지우지 않고 그 행만 요약으로 다시 그린다", async () => {
    const { group, command, launched, supervise, context } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    await supervise(0);
    await supervise(1);
    // 둘째 도구는 열흘 뒤에 끝난 것으로 둔다
    const later = new Date(NOW + 10 * 86_400_000).toISOString();
    for (const name of ["exam.json", "result.json"]) {
      const file = join(stateOf(), "practice", "exams", launched[1]!.examId, name);
      await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), finishedAt: later }));
    }
    const reportPath = join(stateOf(), "practice", "groups", group, "report.html");
    const at31 = { ...context, clock: { nowMs: NOW + 31 * 86_400_000, timeZone: "Asia/Seoul" } };
    // 다른 계획을 만드는 명령도 정리를 돌린다. 이 접수의 성적표는 지워지지 않고 다시 그려진다
    await run(["practice", "plan", "--tools", "codex"], at31);
    const html = await readFile(reportPath, "utf8");
    expect(html).toContain("상세 성적 만료");
    const status = await run(["practice", "status", group], at31);
    expect(status.body.rows).toEqual([
      expect.objectContaining({ tool: "claude-code", phase: "expired", total: null, progress: null, expiry: { detailUntil: expect.any(String), summaryUntil: expect.any(String) } }),
      expect.objectContaining({ tool: "codex", phase: "done", total: expect.any(Number) }),
    ]);
  }, 30_000);

  it("정리가 만료된 행을 뺀 성적표를 느리게 쓰는 동안에도 다른 회차의 취소는 바로 적힌다", async () => {
    let examId = "";
    let armed = false;
    const asked: string[] = [];
    const { group, command, launched, supervise, context } = await twoTools({
      // 조회 앞의 정리가 성적표를 쓰는 중(디스크가 느린 경우)에 사용자가 다른 회차를 취소한다. 취소 명령과 같은 2교시 잠금 경로(기본 3초 대기)로 적는다
      beforeReportPublish: async () => {
        if (!armed || asked.length > 0) return;
        asked.push(await requestCancel(stateOf(), examId, new Date(NOW).toISOString()));
      },
    });
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    await supervise(0);
    await supervise(1);
    // 두 도구의 상세 성적이 만료된 31일 뒤, 따로 예약해 둔 단독 회차를 취소한다
    const at31 = { ...context, clock: { nowMs: NOW + 31 * 86_400_000, timeZone: "Asia/Seoul" } };
    const plan = await run(["practice", "plan", "--tools", "codex"], at31);
    const checked = await run(["practice", "policy", "--plan", plan.body.planId, "--confirm"], at31);
    expect((await run(["practice", "start", "--plan", checked.body.planId, "--confirm"], at31)).body.status).toBe("started");
    examId = launched.at(-1)!.examId;
    armed = true;
    await run(["practice", "status", examId], at31);
    expect(asked).toEqual(["requested"]);
    expect((await loadExam(stateOf(), examId))?.cancelRequestedAt).toEqual(expect.any(String));
    expect(await readFile(join(stateOf(), "practice", "groups", group, "report.html"), "utf8")).toContain("상세 성적 만료");
  }, 30_000);

  it("끊겨 실행 요약이 없는 문항도 띄운 흔적이 있으면 사용량 분모에 센다", async () => {
    const { group, command, launched, supervise } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    await supervise(0);
    const file = join(stateOf(), "practice", "exams", launched[0]!.examId, "result.json");
    const stored = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...stored, items: stored.items.map((item: { key: string }) => (item.key === "queue" ? { ...item, run: null } : item)) }));
    const report = await command(["result", group]);
    expect(report.body.rows[0].usageItems).toEqual({ observed: 2, launched: 3 });
    expect(await readFile(report.body.reportPath, "utf8")).toContain("일부 문항만 측정(2/3문항)");
  }, 30_000);

  /** 끝난 Claude 원시험과 그 재시험을 접수로 돌리고, 점수(70점과 90점·80점)와 응시 조건을 정해 둔 값으로 바꾼다. edit는 그 회차의 파일 하나를 고친다 */
  async function claudeRetest() {
    const setup = await twoTools();
    const { group, command, launched, supervise } = setup;
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    await supervise(0);
    await supervise(1);
    const original = launched[0]!.examId;
    const planned = await command(["plan", "--retest-of", original, "--lang", "ko"]);
    expect(planned.body.tools).toEqual([expect.objectContaining({ tool: "claude-code", runs: 2 })]);
    const retestGroup = planned.body.groupId as string;
    await command(["policy", "--group", retestGroup, "--confirm"]);
    await command(["start", "--group", retestGroup, "--confirm"]);
    expect((await supervise(2)).body.status).toBe("done");
    const retest = launched[2]!.examId;
    const edit = async (examId: string, name: string, change: (value: Record<string, any>) => Record<string, unknown>): Promise<void> => {
      const file = join(stateOf(), "practice", "exams", examId, name);
      const value = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...value, ...change(value) }));
    };
    // 샌드박스와 승인 검토자 칸은 실제 Claude 응시처럼 비워 둔다(Claude Code에는 그런 설정이 없다)
    const setting = { claudeVersion: "2.1.336", model: "opus", effort: "high", sandbox: null, os: "win32", windowsSandbox: null, reviewer: null, lang: "ko", configFingerprint: "a".repeat(64), policyFingerprint: "b".repeat(64) };
    const rounds = (...totals: (number | null)[]) => totals.map((total, index) => ({ round: index + 1, tool: { total, measured: total === null ? 2 : 3, of: 3 } }));
    await edit(original, "result.json", (value) => ({ setting: { ...value.setting, ...setting }, tool: rounds(70)[0]!.tool, rounds: rounds(70) }));
    await edit(retest, "result.json", (value) => ({ setting: { ...value.setting, ...setting }, tool: rounds(90)[0]!.tool, rounds: rounds(90, 80) }));
    return { ...setup, original, retest, retestGroup, edit, rounds };
  }

  /** 성적표 화면에서 태그를 떼고 빈칸을 하나로 줄인 글(때에 따라 바꿔 보이는 글 가운데 하나) */
  const screenText = (html: string, state: string): string => new RegExp(`<template data-${state}>([\\s\\S]*?)</template>`).exec(html)![1]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  it("재시험 접수의 성적표와 조회는 1회차 점수 하나가 아니라 원시험과 재시험 두 회차의 점수를 보이고, 조건이 같은 세 번이 모두 점수가 있을 때만 중앙값을 낸다", async () => {
    const { command, original, retest, retestGroup, edit, rounds } = await claudeRetest();
    const shown = async (group = retestGroup) => {
      const { body } = await command(["result", group]);
      return { row: body.rows[0], text: screenText(await readFile(body.reportPath, "utf8"), "detail") };
    };
    const same = await shown();
    expect(same.row).toMatchObject({ tool: "claude-code", phase: "done", total: null, measured: 6, of: 6, comparison: { spread: { median: 80, min: 70, max: 90 }, reason: null } });
    expect(same.row.comparison.runs.map((run: { examId: string; round: number; total: number }) => [run.examId, run.round, run.total])).toEqual([[original, 1, 70], [retest, 1, 90], [retest, 2, 80]]);
    expect(same.text).toMatch(/^80 \/ 100 세 번의 중앙값 · 최저 70 · 최고 90 측정 문항 6\/6/);
    expect(same.text).toMatch(/원시험 · [\d. ]+ 70 \/ 100 재시험 1회차 · [\d. ]+ 90 \/ 100 재시험 2회차 · [\d. ]+ 80 \/ 100/);
    // 문항별 결과도 회차마다 나눈다
    expect(same.text).toMatch(/문항별 결과 재시험 1회차 .+ 재시험 2회차 .+/);
    // 재시험이 아닌 접수는 그대로 점수 하나다
    const plain = await shown((await readdir(join(stateOf(), "practice", "groups"))).find((name) => name !== retestGroup)!);
    expect(plain.row).toMatchObject({ total: 70, measured: 3, of: 3 });
    expect(plain.row.comparison).toBeUndefined();
    expect(plain.text).toMatch(/^70 \/ 100 측정 문항 3\/3/);

    // 총점이 없는 회차는 없는 대로 보이고 중앙값을 내지 않는다
    await edit(retest, "result.json", () => ({ rounds: rounds(90, null) }));
    const partial = await shown();
    expect(partial.row).toMatchObject({ total: null, measured: 5, of: 6, comparison: { spread: null, reason: null } });
    expect(partial.text).toMatch(/^회차별 점수 총점이 없는 회차가 있어 중앙값을 내지 않습니다\. 측정 문항 5\/6 .*재시험 2회차 · [\d. ]+ 총점 없음/);

    // 조건이 원시험과 다르면 회차마다의 점수와 까닭만 보인다
    await edit(retest, "result.json", (value) => ({ rounds: rounds(90, 80), setting: { ...value.setting, model: "sonnet" } }));
    const changed = await shown();
    expect(changed.row).toMatchObject({ total: null, comparison: { spread: null, reason: "conditions_differ" } });
    expect(changed.text).toMatch(/^회차별 점수 응시 조건이 달라 중앙값을 내지 않습니다\. .*70 \/ 100 .*90 \/ 100 .*80 \/ 100/);
  }, 60_000);

  it("원시험의 자세한 성적이 만료되면 재시험 접수의 성적표에서도 원시험 점수와 그 점수로 낸 중앙값을 뺀다", async () => {
    const { retest, retestGroup, edit, context } = await claudeRetest();
    const later = new Date(NOW + 10 * 86_400_000).toISOString();
    await edit(retest, "result.json", () => ({ finishedAt: later }));
    await edit(retest, "exam.json", () => ({ finishedAt: later }));
    const reportPath = join(stateOf(), "practice", "groups", retestGroup, "report.html");
    const at = (days: number) => ({ ...context, clock: { nowMs: NOW + days * 86_400_000, timeZone: "Asia/Seoul" } });
    await run(["practice", "result", retestGroup], at(11));
    // 열어 둔 화면은 원시험의 기한이 지나면 원시험을 뺀 모습으로 바꾼다
    const before = await readFile(reportPath, "utf8");
    expect(before).toContain(`data-original="${NOW + 30 * 86_400_000}"`);
    expect(screenText(before, "detail")).toMatch(/^80 \/ 100 세 번의 중앙값 · 최저 70/);
    expect(screenText(before, "later")).toMatch(/^회차별 점수 원시험의 자세한 성적이 없어 중앙값을 내지 않습니다\. .*재시험 1회차/);
    expect(screenText(before, "later")).not.toMatch(/70|80 \/ 100 세 번/);
    // 정리는 파일에서도 원시험 점수를 지우고 재시험 회차는 남긴다
    await run(["clean"], at(31));
    const after = await readFile(reportPath, "utf8");
    expect(after).not.toMatch(/70 \/ 100|최저 70/);
    expect(after).not.toContain("data-original");
    expect(screenText(after, "detail")).toMatch(/재시험 1회차 · [\d. ]+ 90 \/ 100 재시험 2회차 · [\d. ]+ 80 \/ 100/);
  }, 60_000);

  it("일반 정리도 만료된 행만 다시 그리고, 90일이 지나 지워진 행은 기록 없음으로 두며 남은 행의 요약 기한까지 1교시 링크를 둔다", async () => {
    const { group, command, launched, supervise, context } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    await supervise(0);
    await supervise(1);
    // 둘째 도구는 열흘 뒤에 끝난 것으로 둔다
    const later = new Date(NOW + 10 * 86_400_000).toISOString();
    for (const name of ["exam.json", "result.json"]) {
      const file = join(stateOf(), "practice", "exams", launched[1]!.examId, name);
      await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), finishedAt: later }));
    }
    const reportPath = join(stateOf(), "practice", "groups", group, "report.html");
    const at = (days: number) => ({ ...context, clock: { nowMs: NOW + days * 86_400_000, timeZone: "Asia/Seoul" } });
    await run(["clean"], at(31));
    expect(await readFile(reportPath, "utf8")).toContain("상세 성적 만료");
    // 첫 도구의 요약까지 지워지면 그 행은 기록 없음이고 다시 시작 명령도 없다. 둘째 도구의 요약 기한 안에는 1교시 링크가 남는다
    await run(["clean"], at(95));
    // 첫 도구의 계획이 지워진 뒤 다시 정리해도 성적표는 접수의 언어 그대로다
    await run(["clean"], at(96));
    const kept = await readFile(reportPath, "utf8");
    expect(kept).toContain('<html lang="ko">');
    expect(kept).toContain("상세 성적 만료");
    const status = await run(["practice", "status", group], at(95));
    expect(status.body.rows[0]).toMatchObject({ tool: "claude-code", phase: "missing", next: null });
    expect(status.body.rows[1]).toMatchObject({ tool: "codex", phase: "expired" });
    expect(status.body.next).toBeUndefined();
    const view = (days: number) => practiceLink(viewAt(NOW + days * 86_400_000), false);
    expect((await view(95))?.html).toContain("상세 성적 만료");
    await run(["clean"], at(101));
    expect(await view(101)).toBeNull();
  }, 30_000);

  it("성적·문항 파일의 사용량·설정·버전·사유가 정해 둔 모양이 아니면 조회와 성적표에 원문을 싣지 않는다", async () => {
    const { group, command, launched, supervise } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    await supervise(0);
    const examId = launched[0]!.examId;
    const secret = "C:\\Users\\someone\\secret-path";
    const resultFile = join(stateOf(), "practice", "exams", examId, "result.json");
    const stored = JSON.parse(await readFile(resultFile, "utf8"));
    await writeFile(resultFile, JSON.stringify({ ...stored, usage: { inputTokens: secret, cachedInputTokens: 0, outputTokens: 0 }, setting: { ...stored.setting, model: secret, os: secret }, suiteVersion: secret, tool: { ...stored.tool, note: secret } }));
    const itemFile = join(stateOf(), "practice", "exams", examId, "items", "ledger.json");
    await writeFile(itemFile, JSON.stringify({ ...JSON.parse(await readFile(itemFile, "utf8")), reason: secret }));
    for (const args of [["status", examId], ["result", examId], ["status", group], ["result", group]]) {
      const out = await command(args);
      expect([args.join(" "), out.text.includes("secret-path")]).toEqual([args.join(" "), false]);
    }
    const report = await command(["result", group]);
    expect(await readFile(report.body.reportPath, "utf8")).not.toContain("secret-path");
    const single = await command(["result", examId]);
    expect(single.body.view.usage).toBeNull();
    expect(single.body.view.conditions.configured).toMatchObject({ model: "other", os: "other" });
    expect(single.body.view.versions.suiteVersion).toBe("other");
    expect((await command(["status", examId])).body.items[0]).toMatchObject({ key: "ledger", reason: "other" });
  }, 30_000);

  it("만료 요약과 직접 상태 조회도 성적·문항 파일의 원문을 싣지 않는다", async () => {
    const { group, command, launched, supervise, context } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    await supervise(0);
    const examId = launched[0]!.examId;
    const examPath = join(stateOf(), "practice", "exams", examId);
    const secret = "C:\\Users\\someone\\secret-path";
    const resultFile = join(examPath, "result.json");
    // 결과 코드(outcome)는 읽을 때 검사하므로, 문자열이면 받아들이는 버전 두 칸에 원문을 넣는다
    await writeFile(resultFile, JSON.stringify({ ...JSON.parse(await readFile(resultFile, "utf8")), examRulesVersion: secret, suiteVersion: secret }));
    const itemFile = join(examPath, "items", "ledger.json");
    await writeFile(itemFile, JSON.stringify({ ...JSON.parse(await readFile(itemFile, "utf8")), phase: secret, reason: secret }));
    const status = await command(["status", examId]);
    expect(status.text).not.toContain("secret-path");
    expect(status.body.items[0]).toMatchObject({ key: "ledger", phase: "other", reason: "other" });
    // 상세 기한이 지났는데 아직 정리하지 않은 성적의 요약
    const before = await runPracticeResult(viewAt(NOW + 31 * 86_400_000), examId);
    expect(JSON.stringify(before)).not.toContain("secret-path");
    expect(before).toMatchObject({ status: "expired", summary: { examRulesVersion: "other", suiteVersion: "other", outcome: "done" } });
    // 정리가 남긴 요약 파일과 그 뒤의 조회
    const at31 = { ...context, clock: { nowMs: NOW + 31 * 86_400_000, timeZone: "Asia/Seoul" } };
    const after = await run(["practice", "result", examId], at31);
    expect(after.text).not.toContain("secret-path");
    expect(after.body).toMatchObject({ status: "expired", summary: { examId, tool: "claude-code", examRulesVersion: "other", suiteVersion: "other", outcome: "done" } });
    expect(await readFile(join(examPath, "summary.json"), "utf8")).not.toContain("secret-path");
    // 바뀐 요약 파일의 원문도 읽을 때 거른다
    const summaryFile = join(examPath, "summary.json");
    await writeFile(summaryFile, JSON.stringify({ ...JSON.parse(await readFile(summaryFile, "utf8")), suiteVersion: secret, extra: secret }));
    expect((await run(["practice", "result", examId], at31)).text).not.toContain("secret-path");
  }, 30_000);

  it("회차 기록의 시각 칸이 이 프로그램이 쓰는 모양이 아니면 깨진 기록으로 보고 직접 상태 조회에 원문을 싣지 않는다", async () => {
    const { group, command, launched } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    const examId = launched[0]!.examId;
    const file = join(stateOf(), "practice", "exams", examId, "exam.json");
    const exam = JSON.parse(await readFile(file, "utf8"));
    // 달력에 없는 날(2월 31일·평년 2월 29일·4월 31일·24시)은 모양이 같아도 Date.parse가 다음 날로 넘겨 읽으므로 받지 않는다
    for (const cancelRequestedAt of ["C:/Users/someone/secret-path", "", "2026-12-01", "2026-02-31T09:00:00.000Z", "2026-02-29T09:00:00.000Z", "2026-04-31T09:00:00.000Z", "2026-12-03T24:00:00.000Z"]) {
      await writeFile(file, JSON.stringify({ ...exam, cancelRequestedAt }));
      const status = await command(["status", examId]);
      expect(status.text).not.toContain("secret-path");
      expect(status.body).toEqual({ status: "missing" });
    }
    // 윤년의 2월 29일처럼 달력에 있는 날은 그대로 받는다
    for (const at of [new Date(NOW).toISOString(), "2028-02-29T09:00:00.000Z"]) {
      await writeFile(file, JSON.stringify({ ...exam, cancelRequestedAt: at }));
      expect((await command(["status", examId])).body).toMatchObject({ status: "ok", cancelRequestedAt: at });
    }
  });

  it("깨진 회차 기록의 원문 사유는 성적표 JSON·HTML과 옛 결과 조회에 싣지 않는다", async () => {
    const { group, command, launched } = await twoTools();
    await command(["policy", "--group", group, "--confirm"]);
    await command(["start", "--group", group, "--confirm"]);
    const file = join(stateOf(), "practice", "exams", launched[0]!.examId, "exam.json");
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), phase: "unmeasured", reason: "C:/Users/someone/secret-path", finishedAt: new Date(NOW).toISOString() }));
    const report = await command(["result", group]);
    expect(report.text).not.toContain("secret-path");
    expect(report.body.rows[0]).toMatchObject({ phase: "unmeasured", reason: "other" });
    expect(await readFile(report.body.reportPath, "utf8")).not.toContain("secret-path");
    const single = await command(["result", launched[0]!.examId]);
    expect(single.body).toEqual({ status: "unmeasured", reason: "other" });
    // Claude Code 회차의 상태 조회는 응시 도구를 밝힌다
    expect((await command(["status", launched[0]!.examId])).body.examinee).toBe("claude-code");
  });
});
