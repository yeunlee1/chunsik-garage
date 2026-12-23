// 2교시 시험 기록이 1교시 점검(점수·단계·이력·상태·관측)에 섞이지 않는지, 귀속이 불명이면 저장을 건너뛰고 다음 정상 점검이 대조군과 같은지 시험한다
import { createHash } from "node:crypto";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as linesModule from "../../src/adapters/common/lines.ts";
import { gatherCheckupInput } from "../../src/commands/checkup-input.ts";
import { runCheckup, type CheckupOptions } from "../../src/commands/checkup.ts";
import { attachThread, finishOrigin, registerOrigin } from "../../src/practice/origin.ts";
import { usageKey } from "../../src/practice/usage-attribution.ts";
import { stateDir as stateDirOf } from "../../src/state/folder.ts";
import { newState } from "../../src/state/state.ts";
import { assistant, user } from "../helpers/claude-lines.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

const NOW = Date.parse("2026-11-12T03:00:00Z");
const FILE_TIME = Date.parse("2026-11-11T12:00:00Z");
const T = "2026-11-11T03:00:00Z";
const ID = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const EXAM = "2026-11-11T11-00-00-000Z-0e0e0e";

let root: string;
beforeEach(async () => {
  root = await makeTemp("aq-practice-attr-");
});
afterEach(async () => removeTemp(root));

const codexLine = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: T, type, payload });
const codexMeta = (id: string, cwd: string) => codexLine("session_meta", { id, cwd, cli_version: "0.172.0", thread_source: "user" });
const codexUsage = (n: number) => ({ input_tokens: n, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: n + 1 });
const codexTurn = (id: string, n: number) => [codexLine("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "fix" }] }), codexLine("token_usage_record", { response_id: id, usage: codexUsage(n), thread_token_usage: codexUsage(n) })];

async function rollout(home: string, n: number, cwd: string, options: { mtimeMs?: number; nameTime?: string } = {}): Promise<{ bytes: number; digest: string }> {
  const dir = join(home, ".codex", "sessions", "2026", "11", "11");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `rollout-2026-11-11T${options.nameTime ?? "12-00-00"}-${ID(n)}.jsonl`);
  await writeFile(path, `${[codexMeta(ID(n), cwd), ...codexTurn(`r${n}`, 100 * n)].join("\n")}\n`);
  const mtime = options.mtimeMs ?? FILE_TIME;
  await utimes(path, mtime / 1000, mtime / 1000);
  const body = await readFile(path);
  return { bytes: body.length, digest: createHash("sha256").update(body).digest("hex") };
}

/** 같은 일반 기록을 가진 홈. Claude 세션 하나와 Codex 세션 둘 */
async function generalHome(name: string): Promise<string> {
  const home = join(root, name);
  const proj = join(root, "work");
  const dir = join(home, ".claude", "projects", "-work");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "s1.jsonl");
  await writeFile(path, `${[user({ at: T, content: "고쳐 줘", origin: "human", extra: { cwd: proj } }), assistant({ id: "a1", at: T, cwd: proj, usage: { input: 10, cacheRead: 80, cacheWrite: 10, output: 5 } })].join("\n")}\n`);
  await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(join(home, ".claude", "CLAUDE.md"), "시험을 먼저 돌린다.\n");
  await rollout(home, 1, "C:/work");
  await rollout(home, 2, "C:/work", { nameTime: "12-10-00" });
  return home;
}

const options = (home: string, overrides: Partial<CheckupOptions> = {}): CheckupOptions => {
  let tick = 1000;
  return {
    env: {},
    homedir: home,
    tmpdir: join(root, "tmp"),
    platform: process.platform,
    clock: { nowMs: NOW, timeZone: "Asia/Seoul" },
    lang: "en",
    stateDir: stateDirOf(home),
    save: true,
    rescan: false,
    entryFile: join(root, "repo", "src", "entry.ts"),
    managedDir: join(root, "managed"),
    now: () => (tick += 250),
    ...overrides,
  };
};

/** 홈 경로를 지운 비교용 글 */
const scrub = (value: unknown, home: string): string => JSON.stringify(value).split(JSON.stringify(home).slice(1, -1)).join("<HOME>").split(home.replace(/\\/g, "/")).join("<HOME>");

async function addExam(home: string, mixed: boolean) {
  const state = stateDirOf(home);
  const ws = join(root, "tmp", `aq-practice-ledger-${home.length}`);
  await registerOrigin(state, EXAM, { item: "ledger", workspace: ws, marker: "m", registeredAt: T });
  await attachThread(state, EXAM, "ledger", ID(7));
  const bytes = await rollout(home, 7, ws, { nameTime: "12-20-00" });
  // 섞였을 수 있는 경우: 끝난 바이트를 남기지 못했고 끝난 시각 뒤에 바뀐 시험 스레드(나눌 수 없어 귀속 불명)
  await finishOrigin(state, EXAM, "ledger", new Date(FILE_TIME).toISOString(), mixed ? null : bytes);
  // 스레드 ID를 등록하기 전에 끊긴 시험 세션(cwd로만 가른다)
  await rollout(home, 8, join(ws, "src"), { nameTime: "12-30-00" });
}

const inputOptions = (home: string) => ({
  env: {},
  homedir: home,
  tmpdir: join(root, "tmp"),
  platform: process.platform,
  clock: { nowMs: NOW, timeZone: "Asia/Seoul" },
  cacheDir: null,
  rescan: false,
  state: newState(),
  self: { names: [], paths: [] } as never,
  stateDir: stateDirOf(home),
});

/** Claude 시험 세션 기록(스킬을 부르고 토큰을 많이 쓴 대화)을 만든다. skill이 거짓이면 스킬을 부르지 않은 대화다 */
async function claudeExamLog(home: string, id: string, cwd: string, skill = true): Promise<Buffer> {
  const dir = join(home, ".claude", "projects", "-exam");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  const lines = [
    user({ at: T, content: "표식 과제", origin: "human", extra: { cwd } }),
    assistant({ id: `${id}-a`, at: T, cwd, usage: { input: 500, cacheRead: 0, cacheWrite: 0, output: 50 }, content: skill ? [{ type: "tool_use", id: `${id}-t`, name: "Skill", input: { skill: "fixture" } }] : [] }),
  ];
  await writeFile(path, lines.join(String.fromCharCode(10)) + String.fromCharCode(10));
  await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
  return readFile(path);
}

/** 첫 기록을 읽는 순간(수집하는 동안) body를 한 번 부른다. 감독자가 점검 중에 다음 문항을 띄운 상황이다 */
async function during<T>(body: () => Promise<void>, run: () => Promise<T>): Promise<T> {
  const real = linesModule.readLines;
  let done = false;
  const spy = vi.spyOn(linesModule, "readLines").mockImplementation(async (...args) => {
    if (!done) {
      done = true;
      await body();
    }
    return real(...args);
  });
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

describe("1교시 점검과 2교시 시험 기록", () => {
  it("Claude 시험 기록(끝난 것·진행 중인 것·이름이 다른 사본)만 더한 홈의 점수·이력은 대조군과 같고 저장된다", async () => {
    const control = await generalHome("control");
    const exam = await generalHome("exam");
    const state = stateDirOf(exam);
    const ws = join(root, "tmp", "aq-practice-claude-ledger");
    const done = await claudeExamLog(exam, "c-done", ws);
    await registerOrigin(state, EXAM, { item: "ledger", workspace: ws, marker: "m", registeredAt: T }, "claude-code", "c-done");
    await finishOrigin(state, EXAM, "ledger", new Date(FILE_TIME).toISOString(), { bytes: done.length, digest: createHash("sha256").update(done).digest("hex") });
    // 끝을 적기 전인 둘째 문항, 첫 문항 기록을 다른 이름으로 옮긴 사본
    const wsQueue = join(root, "tmp", "aq-practice-claude-queue");
    await registerOrigin(state, EXAM, { item: "queue", workspace: wsQueue, marker: "m2", registeredAt: T }, "claude-code", "c-running");
    await claudeExamLog(exam, "c-running", wsQueue);
    await claudeExamLog(exam, "c-copy", join(ws, "src"));
    const gathered = await gatherCheckupInput(inputOptions(exam));
    expect(gathered.practice).toEqual({ attribution: "clean", excludedRecords: 3, mixedSessions: 0, brokenOrigins: 0 });
    const a = await runCheckup(options(control));
    const b = await runCheckup(options(exam));
    expect(b.run.saved).toBe(true);
    expect(scrub(b.result.score, exam)).toBe(scrub(a.result.score, control));
    expect(scrub(b.result.usage, exam)).toBe(scrub(a.result.usage, control));
    const history = async (home: string) => (await readFile(join(stateDirOf(home), "history.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(await history(exam)).toEqual(await history(control));
  });

  it("점검하는 동안 새 문항이 등록되면 그 점검만 귀속 불명이고 그 도구의 사용량만 뺀다", async () => {
    const exam = await generalHome("exam");
    const state = stateDirOf(exam);
    const late = (examId: string, n: number) => async () => {
      const ws = join(root, "tmp", `aq-practice-late-${n}`);
      await registerOrigin(state, examId, { item: "ledger", workspace: ws, marker: `late-${n}`, registeredAt: T });
      await rollout(exam, n, ws, { nameTime: `12-4${n}-00` });
    };
    const gathered = await during(late(EXAM, 3), () => gatherCheckupInput(inputOptions(exam)));
    expect(gathered.practice).toMatchObject({ attribution: "unknown", registeredDuring: ["codex"] });
    expect(gathered.practice.claudeUncertain).toBeUndefined();
    // 다음 점검은 그 등록을 읽고 가르니 정상이다
    const next = await gatherCheckupInput(inputOptions(exam));
    expect(next.practice).toEqual({ attribution: "clean", excludedRecords: 1, mixedSessions: 0, brokenOrigins: 0 });
    // 저장하지 않는 점검에서 Codex 사용량만 빠지고 Claude 사용량은 남는다
    const other = "2026-11-11T11-00-00-000Z-0f0f0f";
    const temp = await during(late(other, 4), () => runCheckup(options(exam, { save: false })));
    expect(temp.run.notices).toContainEqual({ kind: "practice_unknown" });
    expect(temp.result.usage.byTool.find((tool) => tool.tool === "codex")?.activeDays ?? 0).toBe(0);
    expect(temp.result.usage.byTool.find((tool) => tool.tool === "claude-code")?.activeDays ?? 0).toBeGreaterThan(0);
  });


  it("점검하는 동안 같은 문항의 세션 연결이 바뀌어도 그 점검은 귀속 불명이다", async () => {
    const exam = await generalHome("exam");
    const state = stateDirOf(exam);
    const ws = join(root, "tmp", "aq-practice-claude-ledger");
    await registerOrigin(state, EXAM, { item: "ledger", workspace: ws, marker: "m", registeredAt: T }, "claude-code");
    const gathered = await during(() => attachThread(state, EXAM, "ledger", "c-late"), () => gatherCheckupInput(inputOptions(exam)));
    expect(gathered.practice).toMatchObject({ attribution: "unknown", registeredDuring: ["claude-code"] });
  });

  it("다른 폴더가 적힌 사본이라도 시험 등록 뒤에 바뀌었고 첫 안내 표식이 남았으면 빼고 귀속 불명이다", async () => {
    const exam = await generalHome("exam");
    const state = stateDirOf(exam);
    const ws = join(root, "tmp", "aq-practice-claude-ledger");
    await registerOrigin(state, EXAM, { item: "ledger", workspace: ws, marker: "표식", registeredAt: T }, "claude-code", "c-done");
    await claudeExamLog(exam, "c-done", ws);
    // 이름을 바꾸고 첫 작업 폴더를 평소 폴더로 바꾼 사본
    await claudeExamLog(exam, "c-moved", join(root, "work"));
    const gathered = await gatherCheckupInput(inputOptions(exam));
    expect(gathered.practice).toMatchObject({ attribution: "unknown", excludedRecords: 2, claudeUncertain: true });
  });

  it("표식 검사 한도보다 큰 사본도 앞부분의 첫 안내 표식으로 빼고, 앞부분만으로 가를 수 없으면 평소 사용으로 세되 귀속 불명이다", async () => {
    const pad = " ".repeat(8 * 1024 * 1024 + 512);
    const dir = (home: string) => join(home, ".claude", "projects", "-exam");
    for (const shape of ["marked", "undecided"] as const) {
      const exam = await generalHome(`exam-${shape}`);
      const state = stateDirOf(exam);
      const ws = join(root, "tmp", "aq-practice-claude-ledger");
      await registerOrigin(state, EXAM, { item: "ledger", workspace: ws, marker: "표식", registeredAt: T }, "claude-code", "c-done");
      await claudeExamLog(exam, "c-done", ws);
      const copy = await claudeExamLog(exam, "c-big", join(root, "work"));
      const path = join(dir(exam), "c-big.jsonl");
      // marked: 사람 입력 뒤에 여백을 붙인 사본. undecided: 사람 입력 앞에 한도를 넘는 줄이 있어 앞부분에서 사람 입력을 볼 수 없는 기록
      await writeFile(path, shape === "marked" ? Buffer.concat([copy, Buffer.from(pad + String.fromCharCode(10))]) : Buffer.concat([Buffer.from(pad + String.fromCharCode(10)), copy]));
      await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
      const gathered = await gatherCheckupInput(inputOptions(exam));
      expect([shape, gathered.practice]).toEqual([shape, expect.objectContaining({ attribution: "unknown", excludedRecords: shape === "marked" ? 2 : 1, claudeUncertain: true })]);
    }
  }, 60_000);

  it("사람 입력이 셋보다 적은 긴 일반 기록(하위 세션 포함)은 앞부분에서 본 입력에 표식이 없으면 평소 사용이고, 그 점검의 점수를 보류하지 않는다", async () => {
    const exam = await generalHome("exam");
    const ws = join(root, "tmp", "aq-practice-claude-ledger");
    await registerOrigin(stateDirOf(exam), EXAM, { item: "ledger", workspace: ws, marker: "표식", registeredAt: T }, "claude-code", "c-done");
    await claudeExamLog(exam, "c-done", ws);
    const work = join(root, "work");
    const dir = join(exam, ".claude", "projects", "-work");
    await mkdir(join(dir, "s-long", "subagents"), { recursive: true });
    for (const [id, path] of [["long", join(dir, "s-long.jsonl")], ["long-sub", join(dir, "s-long", "subagents", "agent-1.jsonl")]] as const) {
      // 사람 입력 하나 뒤로 도구 결과가 표식 검사 한도보다 길게 이어진 대화
      const head = [user({ at: T, content: "고쳐 줘", origin: "human", extra: { cwd: work } }), assistant({ id, at: T, cwd: work, usage: { input: 10, cacheRead: 80, cacheWrite: 10, output: 5 } })];
      const results = Array.from({ length: 9 }, (_, i) => user({ at: T, content: [{ type: "tool_result", tool_use_id: `${id}-${i}`, content: "x".repeat(1024 * 1024) }], extra: { cwd: work } }));
      await writeFile(path, [...head, ...results].join("\n") + "\n");
      await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
    }
    const gathered = await gatherCheckupInput(inputOptions(exam));
    expect(gathered.practice).toEqual({ attribution: "clean", excludedRecords: 1, mixedSessions: 0, brokenOrigins: 0 });
    expect((await runCheckup(options(exam))).run.saved).toBe(true);
  }, 60_000);

  it("Claude 전역 집계의 마지막 사용 시각이 Claude 시험 문항이 돈 구간에 들면 그 점검은 저장하지 않고, 구간 밖이면 정상이다", async () => {
    const exam = await generalHome("exam");
    const state = stateDirOf(exam);
    const ws = join(root, "tmp", "aq-practice-claude-ledger");
    const log = await claudeExamLog(exam, "c-done", ws);
    await registerOrigin(state, EXAM, { item: "ledger", workspace: ws, marker: "m", registeredAt: T }, "claude-code", "c-done");
    await finishOrigin(state, EXAM, "ledger", new Date(FILE_TIME).toISOString(), { bytes: log.length, digest: createHash("sha256").update(log).digest("hex") });
    await mkdir(join(exam, ".claude", "skills", "fixture"), { recursive: true });
    await writeFile(join(exam, ".claude", "skills", "fixture", "SKILL.md"), "---\nname: fixture\ndescription: 시험용\n---\n본문\n");
    const usage = (at: number) => writeFile(join(exam, ".claude.json"), JSON.stringify({ skillUsage: { fixture: { lastUsedAt: at } } }));
    // 시험 문항이 돈 동안 바뀐 시각: 시험 전 값을 몰라 판정·점수를 확정하지 않는다
    await usage(Date.parse(T) + 1000);
    expect((await gatherCheckupInput(inputOptions(exam))).practice).toMatchObject({ attribution: "unknown", claudeUsageTouched: true });
    const held = await runCheckup(options(exam));
    expect(held.run.saved).toBe(false);
    expect(held.run.notices).toContainEqual({ kind: "practice_unknown" });
    // 구간 밖(시험 전)의 시각은 시험이 바꾼 것이 아니다
    await usage(Date.parse(T) - 3_600_000);
    const clean = await gatherCheckupInput(inputOptions(exam));
    expect(clean.practice.attribution).toBe("clean");
    expect(clean.practice.claudeUsageTouched).toBeUndefined();
  });

  /** 시험용 스킬 하나를 깔고 전역 집계의 그 스킬 마지막 사용 시각을 적는다 */
  async function fixtureSkill(home: string, lastUsedAt: number): Promise<void> {
    await mkdir(join(home, ".claude", "skills", "fixture"), { recursive: true });
    await writeFile(join(home, ".claude", "skills", "fixture", "SKILL.md"), "---\nname: fixture\ndescription: 시험용\n---\n본문\n");
    await writeFile(join(home, ".claude.json"), JSON.stringify({ skillUsage: { fixture: { lastUsedAt } } }));
  }
  const before = (lastUsedAt: number) => ({ status: "ok" as const, skills: { [usageKey("fixture")]: lastUsedAt }, plugins: {} });
  const fixtureTime = (gathered: Awaited<ReturnType<typeof gatherCheckupInput>>) => gathered.facts.claude.skills.find((skill) => skill.name === "fixture")?.usageLastUsedMs;
  const OLD_USE = NOW - 40 * 86_400_000;

  it("31일 전에 쓴 스킬을 시험이 오늘로 바꿔도(문항이 끝나기 전 점검) 시험 전 모습으로 시험 몫을 돌려 그 점검을 저장한다", async () => {
    const exam = await generalHome("exam");
    const ws = join(root, "tmp", "aq-practice-claude-ledger");
    await claudeExamLog(exam, "c-run", ws);
    await registerOrigin(stateDirOf(exam), EXAM, { item: "ledger", workspace: ws, marker: "m", registeredAt: T, usageBefore: before(OLD_USE) }, "claude-code", "c-run");
    await fixtureSkill(exam, Date.parse(T) + 1000);
    const gathered = await gatherCheckupInput(inputOptions(exam));
    expect(gathered.practice.attribution).toBe("clean");
    expect(gathered.practice.claudeUsageTouched).toBeUndefined();
    expect(fixtureTime(gathered)).toBe(OLD_USE);
    expect((await runCheckup(options(exam))).run.saved).toBe(true);
    // 집계 원본은 고치지 않는다
    expect(JSON.parse(await readFile(join(exam, ".claude.json"), "utf8"))).toEqual({ skillUsage: { fixture: { lastUsedAt: Date.parse(T) + 1000 } } });
  });

  it("시험 구간에 바뀐 스킬 시각은 어느 기록에도 그 스킬의 사용이 없으면 보류하고, 일반 기록에 사용이 있으면 그대로 센다", async () => {
    const exam = await generalHome("exam");
    const ws = join(root, "tmp", "aq-practice-claude-ledger");
    // 시험은 그 스킬을 부르지 않았다
    await claudeExamLog(exam, "c-run", ws, false);
    await registerOrigin(stateDirOf(exam), EXAM, { item: "ledger", workspace: ws, marker: "m", registeredAt: T, usageBefore: before(OLD_USE) }, "claude-code", "c-run");
    const at = Date.parse(T) + 1000;
    await fixtureSkill(exam, at);
    // 로그 없는 변경: 시각 변화만으로 시험 몫이라 정하지 않는다
    expect((await gatherCheckupInput(inputOptions(exam))).practice).toMatchObject({ attribution: "unknown", claudeUsageTouched: true });
    // 시험 구간에 일반 세션이 그 스킬을 불렀다(동시 일반 사용)
    const path = join(exam, ".claude", "projects", "-work", "s2.jsonl");
    const proj = join(root, "work");
    await writeFile(path, `${[user({ at: T, content: "정리해 줘", origin: "human", extra: { cwd: proj } }), assistant({ id: "g1", at: T, cwd: proj, usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 }, content: [{ type: "tool_use", id: "g1-t", name: "Skill", input: { skill: "fixture" } }] })].join("\n")}\n`);
    await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
    const counted = await gatherCheckupInput(inputOptions(exam));
    expect(counted.practice.attribution).toBe("clean");
    expect(fixtureTime(counted)).toBe(at);
  });

  it("다른 시험에서 그 스킬을 쓴 기록은 이번 시험 구간에 바뀐 시각의 근거가 아니라 보류한다", async () => {
    const exam = await generalHome("exam");
    const state = stateDirOf(exam);
    // 이틀 전 시험 A의 문항은 그 스킬을 불렀다
    const examA = "2026-11-09T11-00-00-000Z-0a0a0a";
    const atA = Date.parse("2026-11-09T03:00:00Z");
    const wsA = join(root, "tmp", "aq-practice-claude-ledger-a");
    const logA = await claudeExamLog(exam, "c-a", wsA);
    await registerOrigin(state, examA, { item: "ledger", workspace: wsA, marker: "ma", registeredAt: new Date(atA).toISOString(), usageBefore: before(OLD_USE) }, "claude-code", "c-a");
    await finishOrigin(state, examA, "ledger", new Date(atA + 3_600_000).toISOString(), { bytes: logA.length, digest: createHash("sha256").update(logA).digest("hex") });
    // 이번 시험 B의 문항은 그 스킬을 부르지 않았는데, B 구간에 시각이 바뀌었다
    const ws = join(root, "tmp", "aq-practice-claude-ledger");
    await claudeExamLog(exam, "c-b", ws, false);
    await registerOrigin(state, EXAM, { item: "ledger", workspace: ws, marker: "mb", registeredAt: T, usageBefore: before(atA + 1000) }, "claude-code", "c-b");
    await fixtureSkill(exam, Date.parse(T) + 1000);
    const gathered = await gatherCheckupInput(inputOptions(exam));
    expect(gathered.practice).toMatchObject({ attribution: "unknown", claudeUsageTouched: true });
    expect((await runCheckup(options(exam))).run.saved).toBe(false);
  });

  it("다른 문항의 첫 안내 표식이 남은 사본은 그 폴더의 문항에서 쓴 것으로 보지 않아 보류한다", async () => {
    const exam = await generalHome("exam");
    const state = stateDirOf(exam);
    const ws = join(root, "tmp", "aq-practice-claude-ledger");
    // 이번 문항은 그 스킬을 부르지 않았다
    await claudeExamLog(exam, "c-b", ws, false);
    await registerOrigin(state, EXAM, { item: "ledger", workspace: ws, marker: "aq-exam-bbbb", registeredAt: T, usageBefore: before(OLD_USE) }, "claude-code", "c-b");
    await registerOrigin(state, "2026-11-09T11-00-00-000Z-0a0a0a", { item: "ledger", workspace: join(root, "tmp", "aq-practice-other"), marker: "aq-exam-aaaa", registeredAt: "2026-11-09T03:00:00Z" }, "claude-code", "c-a");
    // 다른 시험 문항의 기록(첫 안내에 그 문항의 표식)을 이름을 바꿔 이번 문항 폴더에서 이어 쓴 사본이 그 스킬을 불렀다
    const dir = join(exam, ".claude", "projects", "-copy");
    await mkdir(dir, { recursive: true });
    const copy = join(dir, "copied.jsonl");
    const lines = [
      user({ at: T, content: "표식 aq-exam-aaaa 과제", origin: "human", extra: { cwd: ws } }),
      assistant({ id: "cp-a", at: T, cwd: ws, usage: { input: 5, cacheRead: 0, cacheWrite: 0, output: 1 }, content: [{ type: "tool_use", id: "cp-t", name: "Skill", input: { skill: "fixture" } }] }),
    ];
    await writeFile(copy, lines.join(String.fromCharCode(10)) + String.fromCharCode(10));
    await utimes(copy, FILE_TIME / 1000, FILE_TIME / 1000);
    await fixtureSkill(exam, Date.parse(T) + 1000);
    expect((await gatherCheckupInput(inputOptions(exam))).practice).toMatchObject({ attribution: "unknown", claudeUsageTouched: true });
  });

  it("시험 기록만 더한 홈의 점수·단계·관측·이력·상태는 대조군과 같다", async () => {
    const control = await generalHome("control");
    const exam = await generalHome("exam");
    await addExam(exam, false);
    const a = await runCheckup(options(control));
    const b = await runCheckup(options(exam));
    expect(b.run.saved).toBe(true);
    expect(scrub(b.result.score, exam)).toBe(scrub(a.result.score, control));
    expect(scrub(b.summary, exam).replace(/"reportPath":"[^"]*"/, "")).toBe(scrub(a.summary, control).replace(/"reportPath":"[^"]*"/, ""));
    const history = async (home: string) => (await readFile(join(stateDirOf(home), "history.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(await history(exam)).toEqual(await history(control));
    const state = async (home: string) => {
      const value = JSON.parse(await readFile(join(stateDirOf(home), "state.json"), "utf8"));
      return { installs: value.installs, lastCheckupAt: value.lastCheckupAt };
    };
    expect(await state(exam)).toEqual(await state(control));
  });

  it("시험 스레드가 문항이 끝난 뒤에도 바뀌어 귀속이 불명이면 저장하지 않고, 다음 정상 점검은 대조군과 같다", async () => {
    const control = await generalHome("control");
    const exam = await generalHome("exam");
    await runCheckup(options(control));
    await runCheckup(options(exam));
    const before = async (home: string) => ({ state: await readFile(join(stateDirOf(home), "state.json"), "utf8"), history: await readFile(join(stateDirOf(home), "history.jsonl"), "utf8") });
    const saved = await before(exam);
    await addExam(exam, true);
    const unknown = await runCheckup(options(exam, { clock: { nowMs: NOW + 60_000, timeZone: "Asia/Seoul" } }));
    expect(unknown.run.saved).toBe(false);
    expect(unknown.run.notices).toContainEqual({ kind: "practice_unknown" });
    expect(unknown.run.text.notices.join(" ")).toContain("not saved");
    expect(await before(exam)).toEqual(saved);
    // 저장하지 않는 점검도 같은 AQ 보류와 알림을 보이고, 무관한 관측은 그대로 둔다
    const temp = await runCheckup(options(exam, { save: false, clock: { nowMs: NOW + 60_000, timeZone: "Asia/Seoul" } }));
    expect(temp.result.score).toMatchObject({ aq: null, tier: null });
    expect(temp.result.score.withheld).toContain("practice_unknown");
    expect(temp.run.notices).toEqual(expect.arrayContaining([{ kind: "not_saved" }, { kind: "practice_unknown" }]));
    expect(temp.result.notices.find((notice) => notice.kind === "score_withheld")?.text.en).toContain("Practical exam records");
    expect(temp.result.tools.filter((tool) => tool.detected).length).toBeGreaterThan(0);
    // 시험분이 섞였을 수 있는 기준 점수·발견은 못 잰 것이고, 사용일 요약에는 Codex가 빠진다
    expect(temp.result.score.missingAxes).toEqual(["setup", "efficiency", "fit", "intensity"]);
    expect(temp.result.findings.every((finding) => finding.category === "unmeasured")).toBe(true);
    const clean = await runCheckup(options(await generalHome("clean"), { save: false }));
    expect(temp.result.usage.byTool.find((tool) => tool.tool === "codex")?.activeDays ?? 0).toBe(0);
    expect(temp.result.usage.activeDays).toBeLessThanOrEqual(clean.result.usage.activeDays);
    expect(await before(exam)).toEqual(saved);
    // 섞인 시험 스레드를 정리한 뒤(사용자가 일반 대화를 지운 상황) 두 홈의 같은 정상 점검
    const { rm } = await import("node:fs/promises");
    await rm(join(exam, ".codex", "sessions", "2026", "11", "11", `rollout-2026-11-11T12-20-00-${ID(7)}.jsonl`));
    const later = { clock: { nowMs: NOW + 120_000, timeZone: "Asia/Seoul" } };
    const a = await runCheckup(options(control, later));
    const b = await runCheckup(options(exam, later));
    expect(b.run.saved).toBe(true);
    expect(scrub(b.result.score, exam)).toBe(scrub(a.result.score, control));
    const tail = async (home: string) => (await readFile(join(stateDirOf(home), "history.jsonl"), "utf8")).trim().split("\n");
    expect(await tail(exam)).toEqual(await tail(control));
  });

  it("저장하지 않는 점검도 시험 기록을 가르고, 출처 등록부가 깨졌으면 귀속 불명이다", async () => {
    const control = await generalHome("control");
    const exam = await generalHome("exam");
    await addExam(exam, false);
    const a = await runCheckup(options(control, { save: false }));
    const b = await runCheckup(options(exam, { save: false }));
    expect(scrub(b.result.score, exam)).toBe(scrub(a.result.score, control));
    await writeFile(join(stateDirOf(exam), "practice", "origins", `${EXAM}.json`), "{broken");
    const gathered = await gatherCheckupInput({
      env: {},
      homedir: exam,
      tmpdir: join(root, "tmp"),
      platform: process.platform,
      clock: { nowMs: NOW, timeZone: "Asia/Seoul" },
      cacheDir: null,
      rescan: false,
      state: newState(),
      self: { names: [], paths: [] } as never,
      stateDir: stateDirOf(exam),
    });
    expect(gathered.practice).toMatchObject({ attribution: "unknown", brokenOrigins: 1 });
  });
});
