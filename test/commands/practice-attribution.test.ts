// 2교시 시험 기록이 1교시 점검(점수·단계·이력·상태·관측)에 섞이지 않는지, 귀속이 불명이면 저장을 건너뛰고 다음 정상 점검이 대조군과 같은지 시험한다
import { createHash } from "node:crypto";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gatherCheckupInput } from "../../src/commands/checkup-input.ts";
import { runCheckup, type CheckupOptions } from "../../src/commands/checkup.ts";
import { attachThread, finishOrigin, registerOrigin } from "../../src/practice/origin.ts";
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

describe("1교시 점검과 2교시 시험 기록", () => {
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
