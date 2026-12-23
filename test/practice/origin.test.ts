// 시험 기록의 출처 등록과 Codex 수집 전 가르기(일반만 A, 시험·진행 중·읽기 실패 사본을 더한 B, 일반 하나를 더한 C)를 같은 시계로 비교한다
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listCodexFiles, type StatFile } from "../../src/adapters/codex/locate.ts";
import { collectCodexFromList, type CodexCollectOptions } from "../../src/collect/codex.ts";
import { attachThread, codexExclusion, finishOrigin, insideWorkspace, readOrigins, registerOrigin } from "../../src/practice/origin.ts";
import { stateDir } from "../../src/state/folder.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

/** 떼어 둔 기록 앞부분의 폴더를 지우는 시도를 이만큼 실패시키고, 끝내 지운 폴더를 모은다 */
const disk = vi.hoisted(() => ({ blocked: 0, removed: [] as string[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const watched: typeof real.rm = async (path, options) => {
    if (!String(path).includes("aq-codex-prefix-")) return real.rm(path, options);
    if (disk.blocked > 0) {
      disk.blocked--;
      throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
    }
    await real.rm(path, options);
    disk.removed.push(String(path));
  };
  return { ...real, rm: watched };
});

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

  it("Claude 문항을 띄우기 전 전역 집계의 모습을 남기고, 그 모양이 틀리면 등록부를 읽지 못한 것으로 본다", async () => {
    const dir = stateDir(root);
    const examId = "2026-12-01T09-00-00-000Z-0b0b0b";
    const usageBefore = { status: "ok" as const, skills: { ["a".repeat(64)]: 1_700_000_000_000, ["b".repeat(64)]: null }, plugins: {} };
    await registerOrigin(dir, examId, { item: "ledger", workspace: join(root, "ws"), marker: "m1", registeredAt: T, usageBefore }, "claude-code", "c1");
    await finishOrigin(dir, examId, "ledger", "2026-11-11T13:00:00Z");
    expect((await readOrigins(dir)).records[0]!.entries[0]!.usageBefore).toEqual(usageBefore);
    const path = join(dir, "practice", "origins", `${examId}.json`);
    const stored = JSON.parse(await readFile(path, "utf8")) as { entries: Record<string, unknown>[] };
    for (const bad of [
      { ...usageBefore, status: "fine" },
      { ...usageBefore, skills: { "skill-name": 1 } },
      { ...usageBefore, plugins: { ["c".repeat(64)]: "yesterday" } },
      { ...usageBefore, skills: [] },
      { status: "ok", skills: {} },
      null,
    ]) {
      await writeFile(path, JSON.stringify({ ...stored, entries: [{ ...stored.entries[0], usageBefore: bad }] }));
      expect(await readOrigins(dir)).toEqual({ records: [], broken: [examId] });
    }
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

  it("끝났을 때 바이트를 알면 시각만 늦은 것은 섞임이 아니고, 이어 쓴 일반 대화는 앞부분을 빼고 일반으로 센다", async () => {
    await generalOnly();
    const path = await rollout(7, [meta(ID(7), "C:/exam"), user("exam"), record("r7", 900)], { nameTime: "12-20-00", mtimeMs: FILE_TIME + 3_600_000 });
    const { stat, appendFile } = await import("node:fs/promises");
    const size = (await stat(path)).size;
    const digest = createHash("sha256").update(await readFile(path)).digest("hex");
    const exclusion = { threadIds: new Set([ID(7)]), workspaces: [], endedAtMs: new Map([[ID(7), FILE_TIME]]), endBytes: new Map([[ID(7), size]]), endDigest: new Map([[ID(7), digest]]) };
    const same = await collect(exclusion);
    expect(same.practice).toEqual({ excludedRecords: 1, mixedSessions: 0 });
    expect(same.summaries.map((summary) => summary.sessionId)).not.toContain(ID(7));
    await appendFile(path, `${user("general follow-up")}\n${record("r7b", 50)}\n`);
    // 떼어 둔 앞부분(대화 내용)을 지우는 순간 잠깐 막혀도 임시 폴더에 남기지 않는다
    disk.blocked = 2;
    const grown = await collect(exclusion);
    expect([disk.blocked, disk.removed.length]).toEqual([0, 1]);
    expect(grown.practice.mixedSessions).toBe(0);
    const tail = grown.summaries.find((summary) => summary.sessionId === ID(7));
    expect(tail).toBeDefined();
    const responses = Object.values(tail!.days).reduce((sum, day) => sum + day.responses, 0);
    expect(responses).toBe(1);
    expect(grown.read.files).toBe(same.read.files + 1);
  });

  it("본문 ID로만 찾은 시험 스레드도 끝난 바이트 뒤의 일반분을 살리고, 일반분만 세며 도구를 쓴 것으로 본다", async () => {
    const examLines = [meta(ID(7), "C:/exam"), user("exam"), record("r7", 900)];
    const path = await rollout(27, examLines, { nameTime: "12-20-00" });
    const { stat, appendFile } = await import("node:fs/promises");
    const size = (await stat(path)).size;
    const digest = createHash("sha256").update(await readFile(path)).digest("hex");
    await appendFile(path, `${user("later general")}\n${record("r7c", 40)}\n`);
    const result = await collect({ threadIds: new Set([ID(7)]), workspaces: [], endedAtMs: new Map(), endBytes: new Map([[ID(7), size]]), endDigest: new Map([[ID(7), digest]]) });
    expect(result.detected).toBe(true);
    const tail = result.summaries.find((summary) => summary.sessionId === ID(7));
    expect(Object.values(tail!.days).reduce((sum, day) => sum + day.responses, 0)).toBe(1);
    expect(result.read.listedBytes).toBe((await stat(path)).size - size);
  });

  it("끝난 앞부분이 그 뒤에 바뀌었거나(끼워 넣은 줄) 작아졌으면 경계를 믿지 않고 귀속 불명이다", async () => {
    const lines = [meta(ID(7), "C:/exam"), user("exam"), record("r7", 900)];
    const path = await rollout(7, lines, { nameTime: "12-20-00" });
    const { stat, writeFile: write } = await import("node:fs/promises");
    const size = (await stat(path)).size;
    const digest = createHash("sha256").update(await readFile(path)).digest("hex");
    const exclusion = { threadIds: new Set([ID(7)]), workspaces: [], endedAtMs: new Map([[ID(7), FILE_TIME]]), endBytes: new Map([[ID(7), size]]), endDigest: new Map([[ID(7), digest]]) };
    // 실제 일반 사용 없이 첫 메타 뒤에 정보 줄만 끼워 넣어 파일이 커진 경우
    await write(path, `${[lines[0], line("event_msg", { type: "info", message: "x" }), ...lines.slice(1)].join("\n")}\n`);
    const inserted = await collect(exclusion);
    expect(inserted.practice.mixedSessions).toBe(1);
    expect(inserted.summaries.map((summary) => summary.sessionId)).not.toContain(ID(7));
    // 작아진 경우
    await write(path, `${lines.slice(0, 2).join("\n")}\n`);
    expect((await collect(exclusion)).practice.mixedSessions).toBe(1);
    // 지문이 없는 경계는 쓰지 않는다(등록부에서 읽을 때도 지문이 있을 때만 경계를 쓴다)
    const noDigest = codexExclusion({ records: [{ examId: "x", tool: "codex", entries: [{ item: "ledger", workspace: "C:/w", marker: "m", registeredAt: "2026-11-11T00:00:00.000Z", threadId: ID(9), endedAt: null, endBytes: 10 }] }], broken: [] });
    expect([noDigest.endBytes?.size, noDigest.endDigest?.size]).toEqual([1, 0]);
    // 지문 없이 바이트만 아는 기록이 커지면 나누지 않고 불명이다
    const plain = await rollout(9, [meta(ID(9), "C:/exam"), user("exam"), record("r9", 300)], { nameTime: "12-40-00" });
    const plainSize = (await stat(plain)).size;
    await write(plain, `${[meta(ID(9), "C:/exam"), user("exam"), record("r9", 300)].join("\n")}\n${user("general")}\n`);
    expect((await collect({ threadIds: new Set([ID(9)]), workspaces: [], endedAtMs: new Map(), endBytes: new Map([[ID(9), plainSize]]) })).practice.mixedSessions).toBe(1);
    // 같은 크기로 다시 쓴 기록은 지문으로 가른다
    await write(path, `${lines.join("\n")}\n`);
    const original = await readFile(path);
    const sameSize = Buffer.from(original);
    sameSize[sameSize.length - 3] = sameSize[sameSize.length - 3] === 0x31 ? 0x32 : 0x31;
    await write(path, sameSize);
    expect((await collect(exclusion)).practice.mixedSessions).toBe(1);
    await write(path, original);
    expect((await collect(exclusion)).practice.mixedSessions).toBe(0);
  });

  it("표식은 앞쪽 사용자 입력에서만 찾고 어시스턴트 출력에 인용된 것은 보지 않는다", async () => {
    const assistantLine = line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "quoting aq-exam-marker-999" }] });
    await rollout(31, [line("session_meta", { id: ID(31), cli_version: "0.172.0", thread_source: "user" }), user("my usual work"), assistantLine, record("r31", 100)]);
    const result = await collect({ threadIds: new Set(), workspaces: [], endedAtMs: new Map(), markers: ["aq-exam-marker-999"] });
    expect(result.summaries.map((summary) => summary.sessionId)).toEqual([ID(31)]);
  });

  it("본문의 세션 ID가 등록된 시험 스레드면 파일 이름이 달라도 시험이다", async () => {
    await generalOnly();
    const a = general(await collect({ threadIds: new Set([ID(7)]), workspaces: [], endedAtMs: new Map() }));
    await rollout(17, [meta(ID(7), "C:/exam"), user("exam copy"), record("r17", 400)], { nameTime: "12-50-00" });
    const b = general(await collect({ threadIds: new Set([ID(7)]), workspaces: [], endedAtMs: new Map() }));
    expect(b).toEqual(a);
  });

  it("스레드 ID 없이 끊긴 시험: 등록보다 먼저 만든 같은 폴더의 일반 기록은 일반이고, cwd가 없으면 첫 안내 표식으로 가른다", async () => {
    const ws = "c:/tmp/aq-practice-ledger-xyz";
    await rollout(21, [meta(ID(21), ws), user("before registration"), record("r21", 100)], { nameTime: "11-00-00", mtimeMs: FILE_TIME - 3_600_000 });
    await rollout(22, [line("session_meta", { id: ID(22), cli_version: "0.172.0", thread_source: "user" }), user("aq-exam-marker-123 fix the ledger"), record("r22", 100)], { nameTime: "12-05-00" });
    const result = await collect({ threadIds: new Set(), workspaces: [ws], endedAtMs: new Map(), workspaceSince: new Map([[ws, FILE_TIME - 60_000]]), markers: ["aq-exam-marker-123"] });
    expect(result.summaries.map((summary) => summary.sessionId)).toEqual([ID(21)]);
    expect(result.practice.excludedRecords).toBe(1);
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
