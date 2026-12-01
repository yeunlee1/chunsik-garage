// 시험 기록의 출처 등록과 Codex 수집 전 가르기(일반만 A, 시험·진행 중·읽기 실패 사본을 더한 B, 일반 하나를 더한 C)를 같은 시계로 비교한다
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listCodexFiles, type StatFile } from "../../src/adapters/codex/locate.ts";
import { collectCodexFromList, type CodexCollectOptions } from "../../src/collect/codex.ts";
import { attachThread, codexExclusion, finishOrigin, insideWorkspace, readOrigins, registerOrigin } from "../../src/practice/origin.ts";
import { stateDir } from "../../src/state/folder.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

let root: string;
beforeEach(async () => {
  root = await makeTemp("aq-practice-origin-");
});
afterEach(async () => removeTemp(root));

const NOW = Date.parse("2026-11-12T03:00:00Z");
const FILE_TIME = Date.parse("2026-11-11T12:00:00Z");
const T = "2026-11-11T03:00:00Z";
const ID = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const line = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: T, type, payload });
const meta = (id: string, cwd = "C:/work", extra: Record<string, unknown> = {}) => line("session_meta", { id, cwd, cli_version: "0.172.0", thread_source: "user", ...extra });
const usage = (n: number) => ({ input_tokens: n, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: n + 1 });
const record = (id: string, n: number) => line("token_usage_record", { response_id: id, usage: usage(n), thread_token_usage: usage(n) });
const user = (text: string) => line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });

const sessions = () => join(root, ".codex", "sessions", "2026", "11", "11");
async function rollout(n: number, lines: string[], options: { mtimeMs?: number; folder?: string; nameTime?: string } = {}): Promise<string> {
  const dir = options.folder ?? sessions();
  await mkdir(dir, { recursive: true });
  const path = join(dir, `rollout-2026-11-11T${options.nameTime ?? "12-00-00"}-${ID(n)}.jsonl`);
  await writeFile(path, `${lines.join("\n")}\n`);
  const mtime = options.mtimeMs ?? FILE_TIME;
  await utimes(path, mtime / 1000, mtime / 1000);
  return path;
}

const sameTimes: StatFile = async (path) => {
  const { stat } = await import("node:fs/promises");
  const info = await stat(path);
  return { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.mtimeMs };
};
const options = (overrides: Partial<CodexCollectOptions> = {}): CodexCollectOptions => ({ env: {}, homedir: root, clock: { nowMs: NOW, timeZone: "Asia/Seoul" }, cacheDir: null, rescan: false, statFile: sameTimes, ...overrides });

async function collect(exclude?: CodexCollectOptions["exclude"], extra: Partial<CodexCollectOptions> = {}) {
  const home = join(root, ".codex");
  const list = await listCodexFiles(home, null, sameTimes);
  return collectCodexFromList(home, list, options({ exclude, ...extra }));
}

/** 비교할 일반 통계(시험 몫이 섞이면 달라지는 것) */
const general = (result: Awaited<ReturnType<typeof collect>>) => ({
  summaries: result.summaries.map((summary) => ({ id: summary.sessionId, days: summary.days })),
  files: result.read.files,
  listedBytes: result.read.listedBytes,
  bytes: result.read.bytes,
  inProgress: result.read.inProgress,
  olderThanWindow: result.read.olderThanWindow,
  unreadable: result.read.unreadableFiles.length,
  skippedCopies: result.read.skippedCopies,
  detected: result.detected,
  visibleFrom: result.visibleFrom,
});

describe("출처 등록부", () => {
  it("문항을 등록하고 스레드 ID·끝을 보강하며, 없는 홈은 읽기만 한다", async () => {
    const dir = stateDir(root);
    expect(await readOrigins(dir)).toEqual({ records: [], broken: [] });
    const examId = "2026-12-01T09-00-00-000Z-0a0a0a";
    await registerOrigin(dir, examId, { item: "ledger", workspace: join(root, "ws"), marker: "m1", registeredAt: T });
    await attachThread(dir, examId, "ledger", ID(9));
    await finishOrigin(dir, examId, "ledger", "2026-11-11T13:00:00Z");
    const index = await readOrigins(dir);
    expect(index.records[0]!.entries[0]).toMatchObject({ item: "ledger", threadId: ID(9), endedAt: "2026-11-11T13:00:00Z" });
    const exclusion = codexExclusion(index);
    expect([...exclusion.threadIds]).toEqual([ID(9)]);
    expect(insideWorkspace(join(root, "ws", "src"), exclusion.workspaces)).toBe(true);
    expect(insideWorkspace(`${join(root, "ws")}-other`, exclusion.workspaces)).toBe(false);
  });
});

describe("수집 전 가르기", () => {
  async function generalOnly() {
    await rollout(1, [meta(ID(1)), user("hello"), record("r1", 100)]);
    await rollout(2, [meta(ID(2)), user("work"), record("r2", 200)], { nameTime: "12-10-00" });
  }

  it("A=B: 시험·진행 중 시험·읽지 못하는 시험 사본·스레드 ID 전에 끊긴 시험을 더해도 일반 통계는 같고, C는 일반분만 는다", async () => {
    await generalOnly();
    const examWs = join(root, "tmp", "aq-practice-ledger-abc");
    const exclusion = { threadIds: new Set([ID(7), ID(8)]), workspaces: [examWs.replace(/\\/g, "/").toLowerCase()], endedAtMs: new Map([[ID(7), FILE_TIME + 60_000]]) };
    const a = general(await collect(exclusion));

    await rollout(7, [meta(ID(7), examWs), user("exam"), record("r7", 900)], { nameTime: "12-20-00" });
    // 진행 중인 시험(지금 쓰는 중)
    await rollout(8, [meta(ID(8), examWs), user("exam2"), record("r8", 800)], { nameTime: "12-30-00", mtimeMs: NOW - 500 });
    // 같은 시험 스레드의 읽지 못하는 사본(보관 폴더)
    const archive = join(root, ".codex", "archived_sessions");
    await rollout(7, ["{broken"], { folder: archive, nameTime: "12-20-00" });
    // 스레드 ID를 등록하기 전에 끊긴 시험(cwd로만 가른다)
    await rollout(9, [meta(ID(9), join(examWs, "src")), user("exam3"), record("r9", 700)], { nameTime: "12-40-00" });
    const bResult = await collect(exclusion);
    expect(general(bResult)).toEqual(a);
    expect(bResult.practice).toEqual({ excludedRecords: 3, mixedSessions: 0 });

    await rollout(3, [meta(ID(3)), user("more"), record("r3", 300)], { nameTime: "12-50-00" });
    const c = general(await collect(exclusion));
    expect(c.files).toBe(a.files + 1);
    expect(c.summaries.map((summary) => summary.id)).toEqual([...a.summaries.map((summary) => summary.id), ID(3)].sort());
    expect(c.bytes).toBeGreaterThan(a.bytes);
  });

  it("요약만 거르면 B의 파일 수·바이트가 달라진다(가르기 없이 모은 대조)", async () => {
    await generalOnly();
    const a = general(await collect());
    await rollout(7, [meta(ID(7), "C:/exam"), user("exam"), record("r7", 900)], { nameTime: "12-20-00" });
    const b = general(await collect());
    expect(b.files).toBe(a.files + 1);
    expect(b.bytes).toBeGreaterThan(a.bytes);
  });

  it("문항이 끝난 뒤에도 바뀐 시험 스레드는 섞였을 수 있어 귀속 불명으로 센다", async () => {
    await generalOnly();
    await rollout(7, [meta(ID(7), "C:/exam"), user("exam"), record("r7", 900), user("later general use")], { nameTime: "12-20-00", mtimeMs: FILE_TIME + 3_600_000 });
    const result = await collect({ threadIds: new Set([ID(7)]), workspaces: [], endedAtMs: new Map([[ID(7), FILE_TIME]]) });
    expect(result.practice.mixedSessions).toBe(1);
  });

  it("끝났을 때 바이트를 알면 옮기기·속성 바꾸기(시각만 늦음)는 섞임이 아니고 커졌을 때만 섞임이다", async () => {
    await generalOnly();
    const path = await rollout(7, [meta(ID(7), "C:/exam"), user("exam"), record("r7", 900)], { nameTime: "12-20-00", mtimeMs: FILE_TIME + 3_600_000 });
    const { stat } = await import("node:fs/promises");
    const size = (await stat(path)).size;
    const same = await collect({ threadIds: new Set([ID(7)]), workspaces: [], endedAtMs: new Map([[ID(7), FILE_TIME]]), endBytes: new Map([[ID(7), size]]) });
    expect(same.practice.mixedSessions).toBe(0);
    const grown = await collect({ threadIds: new Set([ID(7)]), workspaces: [], endedAtMs: new Map([[ID(7), FILE_TIME]]), endBytes: new Map([[ID(7), size - 5]]) });
    expect(grown.practice.mixedSessions).toBe(1);
  });

  it("이름만 같은 일반 폴더(문항 폴더의 형제)는 시험으로 보지 않는다", async () => {
    const examWs = "c:/tmp/aq-practice-ledger-abc";
    await rollout(4, [meta(ID(4), "C:/tmp/aq-practice-ledger-abcdef"), user("general"), record("r4", 100)]);
    const result = await collect({ threadIds: new Set(), workspaces: [examWs], endedAtMs: new Map() });
    expect(result.read.files).toBe(1);
    expect(result.practice.excludedRecords).toBe(0);
  });

  it("시험 기록만 있으면 이 도구를 평소 쓴 것으로 보지 않는다", async () => {
    await rollout(7, [meta(ID(7), "C:/exam"), user("exam"), record("r7", 900)]);
    const result = await collect({ threadIds: new Set([ID(7)]), workspaces: [], endedAtMs: new Map() });
    expect(result.detected).toBe(false);
    expect(result.summaries).toEqual([]);
  });

  it("시험 부모를 이어받은 일반 하위 세션은 부모 지문으로 겹친 앞부분을 빼고 일반으로 센다", async () => {
    const parentLines = [meta(ID(7), "C:/exam"), user("exam prompt"), record("r7", 900)];
    await rollout(7, parentLines, { nameTime: "12-20-00" });
    await rollout(5, [meta(ID(5), "C:/work", { thread_source: "subagent", parent_thread_id: ID(7) }), ...parentLines.slice(1), record("r5", 50)], { nameTime: "12-25-00" });
    const result = await collect({ threadIds: new Set([ID(7)]), workspaces: [], endedAtMs: new Map() });
    expect(result.summaries.map((summary) => summary.sessionId)).toEqual([ID(5)]);
    expect(result.parentRecordMissing).toBe(0);
    expect(result.read.files).toBe(1);
  });

  it("캐시에서 꺼낸 요약과 --rescan에서도 같은 출처 판단을 한다", async () => {
    await rollout(1, [meta(ID(1)), user("hello"), record("r1", 100)]);
    await rollout(9, [meta(ID(9), "C:/tmp/aq-practice-queue-xyz"), user("exam"), record("r9", 700)], { nameTime: "12-40-00" });
    const exclusion = { threadIds: new Set<string>(), workspaces: ["c:/tmp/aq-practice-queue-xyz"], endedAtMs: new Map<string, number>() };
    const cacheDir = join(root, "state", "cache");
    const first = general(await collect(exclusion, { cacheDir }));
    const cached = await collect(exclusion, { cacheDir });
    expect(cached.read.fromCache).toBeGreaterThan(0);
    expect(general(cached)).toEqual(first);
    expect(general(await collect(exclusion, { cacheDir, rescan: true })).summaries).toEqual(first.summaries);
    expect(first.files).toBe(1);
  });
});
