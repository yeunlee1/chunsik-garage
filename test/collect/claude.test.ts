// Claude Code 기록 모으기(캐시를 켜고 끈 결과의 같음, 날짜가 바뀐 경우, 진행 중인 파일, 볼 수 있는 날짜 범위, 겹친 응답)를 시험한다(설계 9.4, 9.8, 21.1 반례)
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, open, readdir, readFile, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync, utimesSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeSessionParser } from "../../src/adapters/claude/parser.ts";
import { claudeObservation } from "../../src/adapters/claude/observation.ts";
import * as locateModule from "../../src/adapters/claude/locate.ts";
import { claudeHome, listClaudeFiles } from "../../src/adapters/claude/locate.ts";
import { CLAUDE_PARSER_ID, collectClaude, collectFromList, overlappingSessions, unreadableCount, visibleFrom, type CollectOptions } from "../../src/collect/claude.ts";
import { finishOrigin, readOrigins, registerOrigin } from "../../src/practice/origin.ts";
import { cacheKeyFor, storeCached } from "../../src/state/cache.ts";
import * as linesModule from "../../src/adapters/common/lines.ts";
import { assistant, attachment, user } from "../helpers/claude-lines.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "aq 모으기 "));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const NOW = Date.parse("2026-11-12T03:00:00Z");
const FILE_TIME = Date.parse("2026-11-11T12:00:00Z");

async function session(project: string, id: string, lines: string[], mtimeMs = FILE_TIME): Promise<string> {
  const dir = join(root, ".claude", "projects", project);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  await writeFile(path, `${lines.join("\n")}\n`);
  await utimes(path, mtimeMs / 1000, mtimeMs / 1000);
  return path;
}

function options(overrides: Partial<CollectOptions> = {}): CollectOptions {
  return { env: {}, homedir: root, clock: { nowMs: NOW, timeZone: "Asia/Seoul" }, cacheDir: null, rescan: false, ...overrides };
}

const sampleLines = (prefix: string): string[] => [
  user({ at: "2026-11-11T01:00:00Z", content: "hi", origin: "human" }),
  assistant({ id: `${prefix}-1`, at: "2026-11-11T01:00:05Z", usage: { input: 1, output: 2 } }),
];

describe("collectClaude", () => {
  it("파일 이름이 다른 완전한 사본은 한 번만 세고 앞부분만 같은 기록은 남긴다", async () => {
    const rows = sampleLines("same");
    await session("a", "original", rows);
    await session("b", "copy", rows);
    await session("c", "continued", [...rows, ...sampleLines("extra")]);
    const cached = options({ cacheDir: join(root, "cache") });
    for (const input of [options(), cached, cached, { ...cached, rescan: true }]) {
      const result = await collectClaude(input);
      expect(result.summaries.map((s) => s.sessionId)).toEqual(["original", "continued"]);
      expect(result.overlappingSessions).toBe(2);
      expect(result.read.files).toBe(3);
    }
  });

  it("등록된 실전 세션을 빼고 이어 쓴 기록은 귀속 불명으로 남긴다", async () => {
    const stateDir = join(root, "state");
    const examId = "2026-11-11T00-00-00-000Z-abcdef";
    const path = await session("practice", "practiced", sampleLines("trial"));
    await session("ordinary", "ordinary", sampleLines("ordinary"));
    const bytes = await readFile(path);
    await registerOrigin(stateDir, examId, { item: "ledger", workspace: join(root, "fixture"), marker: "fixture", registeredAt: new Date(FILE_TIME).toISOString() }, "claude-code", "practiced");
    await finishOrigin(stateDir, examId, "ledger", new Date(FILE_TIME).toISOString(), { bytes: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") });
    const practice = await readOrigins(stateDir);
    const clean = await collectClaude({ ...options(), practice });
    expect(clean.summaries.map(value => value.sessionId)).toEqual(["ordinary"]);
    expect(clean.practice).toEqual({ excluded: 1, uncertain: false, examSkills: {} });

    await appendFile(path, sampleLines("continued").join("\n") + "\n");
    const continued = await collectClaude({ ...options(), practice });
    expect(continued.summaries.map(value => value.sessionId)).toEqual(["ordinary"]);
    expect(continued.practice).toEqual({ excluded: 1, uncertain: true, examSkills: {} });
  });

  it("진행 중인 실전 세션은 빼기만 하고 귀속 불명으로 두지 않는다", async () => {
    const stateDir = join(root, "state");
    const examId = "2026-11-11T00-00-00-000Z-abcdef";
    await session("practice", "running", sampleLines("trial"));
    await session("ordinary", "ordinary", sampleLines("ordinary"));
    await registerOrigin(stateDir, examId, { item: "ledger", workspace: join(root, "fixture"), marker: "aq-exam-run", registeredAt: new Date(FILE_TIME - 60_000).toISOString() }, "claude-code", "running");
    const result = await collectClaude({ ...options(), practice: await readOrigins(stateDir) });
    expect(result.summaries.map(value => value.sessionId)).toEqual(["ordinary"]);
    expect(result.practice).toEqual({ excluded: 1, uncertain: false, examSkills: {} });
  });

  it("이름이 다른 사본도 문항 폴더나 첫 안내 표식으로 가르고 읽은 양에 넣지 않는다", async () => {
    const stateDir = join(root, "state");
    const examId = "2026-11-11T00-00-00-000Z-abcdef";
    const workspace = join(root, "문항 폴더");
    const registeredAt = FILE_TIME - 60 * 60_000;
    await registerOrigin(stateDir, examId, { item: "ledger", workspace, marker: "aq-exam-token", registeredAt: new Date(registeredAt).toISOString() }, "claude-code", "original-id");
    const noCwd = (line: string): string => {
      const value = JSON.parse(line) as Record<string, unknown>;
      delete value.cwd;
      return JSON.stringify(value);
    };
    await session("renamed", "copied", [
      user({ at: "2026-11-11T01:00:00Z", content: "과제", origin: "human", extra: { cwd: join(workspace, "src") } }),
      assistant({ id: "copy-1", at: "2026-11-11T01:00:05Z", usage: { input: 1, output: 2 }, cwd: join(workspace, "src") }),
    ]);
    await session("marked", "marked", [
      user({ at: "2026-11-11T01:00:00Z", content: [{ type: "text", text: "표식 aq-exam-token 과제" }], origin: "human" }),
      noCwd(assistant({ id: "marked-1", at: "2026-11-11T01:00:05Z", usage: { input: 1, output: 2 } })),
    ]);
    // 표식이 도구 결과에만 있으면 사람 입력이 아니라 시험으로 보지 않는다
    await session("quoted", "quoted", [
      user({ at: "2026-11-11T01:00:00Z", content: [{ type: "tool_result", tool_use_id: "t1", content: "aq-exam-token" }] }),
      noCwd(assistant({ id: "quoted-1", at: "2026-11-11T01:00:05Z", usage: { input: 1, output: 2 } })),
    ]);
    // 같은 폴더여도 등록하기 한참 전에 바뀐 기록은 시험이 아니다
    await session("earlier", "earlier", [assistant({ id: "earlier-1", at: "2026-11-11T01:00:05Z", usage: { input: 1, output: 2 }, cwd: workspace })], registeredAt - 10 * 60_000);
    await session("ordinary", "ordinary", sampleLines("ordinary"));
    const practice = await readOrigins(stateDir);
    const result = await collectClaude({ ...options(), practice });
    expect(result.summaries.map(value => value.sessionId).sort()).toEqual(["earlier", "ordinary", "quoted"]);
    expect(result.practice).toEqual({ excluded: 2, uncertain: false, examSkills: {} });
    const plain = await collectClaude(options());
    expect(plain.summaries).toHaveLength(5);
    expect(result.read.files).toBe(plain.read.files - 2);
    expect(result.read.listedBytes).toBeLessThan(plain.read.listedBytes);
    expect(result.read.bytes).toBeLessThan(plain.read.bytes);
    // 캐시에서 꺼낸 요약도 같게 가른다
    const cacheDir = join(root, "cache");
    await collectClaude({ ...options({ cacheDir }), practice });
    const cached = await collectClaude({ ...options({ cacheDir }), practice });
    expect(cached.read.fromCache).toBe(3);
    expect(cached.summaries.map(value => value.sessionId).sort()).toEqual(["earlier", "ordinary", "quoted"]);
    expect(cached.practice).toEqual({ excluded: 2, uncertain: false, examSkills: {} });
  });

  it("시험 기록(이름·폴더·첫 안내 표식으로 가른 것)에서 쓴 스킬 이름을 그 문항마다 모으고(캐시에서 꺼낸 요약도), 일반 세션의 스킬은 넣지 않는다", async () => {
    const stateDir = join(root, "state");
    const examId = "2026-11-11T00-00-00-000Z-abcdef";
    const workspace = join(root, "문항 폴더");
    const skillCall = (id: string, skill: string, cwd?: string) =>
      assistant({ id, at: "2026-11-11T01:00:05Z", usage: { input: 1, output: 2 }, ...(cwd === undefined ? {} : { cwd }), content: [{ type: "tool_use", id: `${id}-t`, name: "Skill", input: { skill } }] });
    const noCwd = (line: string): string => {
      const value = JSON.parse(line) as Record<string, unknown>;
      delete value.cwd;
      return JSON.stringify(value);
    };
    const registeredAt = new Date(FILE_TIME - 60 * 60_000).toISOString();
    await registerOrigin(stateDir, examId, { item: "ledger", workspace, marker: "aq-exam-skill", registeredAt }, "claude-code", "named");
    await registerOrigin(stateDir, examId, { item: "queue", workspace: join(root, "둘째 문항"), marker: "aq-exam-queue", registeredAt }, "claude-code", "queue-id");
    await session("practice", "named", [user({ at: "2026-11-11T01:00:00Z", content: "과제", origin: "human" }), skillCall("named-1", "exam-a")]);
    await session("renamed", "copied", [user({ at: "2026-11-11T01:00:00Z", content: "과제", origin: "human", extra: { cwd: workspace } }), skillCall("copy-1", "exam-b", workspace)]);
    // cwd가 없고 첫 안내에 둘째 문항의 표식이 있는 사본은 그 문항의 근거다
    await session("marked", "marked", [user({ at: "2026-11-11T01:00:00Z", content: [{ type: "text", text: "표식 aq-exam-queue 과제" }], origin: "human" }), noCwd(skillCall("marked-1", "exam-d"))]);
    await session("ordinary", "ordinary", [user({ at: "2026-11-11T01:00:00Z", content: "hi", origin: "human" }), skillCall("ordinary-1", "general-c")]);
    const practice = await readOrigins(stateDir);
    const cacheDir = join(root, "cache");
    const examSkills = { [`${examId}/ledger/1`]: ["exam-a", "exam-b"], [`${examId}/queue/1`]: ["exam-d"] };
    for (const run of [1, 2]) {
      const result = await collectClaude({ ...options({ cacheDir }), practice });
      expect([run, result.summaries.map((value) => value.sessionId), result.practice]).toEqual([run, ["ordinary"], { excluded: 3, uncertain: false, examSkills }]);
      // 둘째에는 캐시에서 꺼낸다. 캐시에서 꺼낸 시험 요약(사본)은 읽은 양에 세지 않아 일반 세션 하나만 센다
      if (run === 2) expect(result.read.fromCache).toBe(1);
    }
  });

  it("가리키는 문항이 하나로 정해지지 않는 사본(폴더와 표식이 다른 문항, 두 문항에 겹친 폴더·표식, 뒤쪽 입력의 다른 표식, 탐색 한도에 잘린 첫 입력들)은 빼되 어느 문항의 근거로도 쓰지 않는다", async () => {
    const stateDir = join(root, "state");
    const first = "2026-11-11T00-00-00-000Z-abcdef";
    const second = "2026-11-11T01-00-00-000Z-fedcba";
    const registeredAt = new Date(FILE_TIME - 60 * 60_000).toISOString();
    const [wsA, wsB, wsC] = [join(root, "문항 A"), join(root, "문항 B"), join(root, "문항 C")];
    await registerOrigin(stateDir, first, { item: "ledger", workspace: wsA, marker: "aq-exam-aaa", registeredAt }, "claude-code", "sa");
    await registerOrigin(stateDir, first, { item: "queue", workspace: wsB, marker: "aq-exam-bbb", registeredAt }, "claude-code", "sb");
    await registerOrigin(stateDir, first, { item: "settle", workspace: wsC, marker: "aq-exam-dup", registeredAt }, "claude-code", "sc");
    // 다른 시험의 문항이 같은 폴더·같은 표식을 쓴다(겹친 열쇠)
    await registerOrigin(stateDir, second, { item: "ledger", workspace: wsC, marker: "aq-exam-dup", registeredAt }, "claude-code", "sd");
    const copy = async (id: string, text: string, skill: string, cwd: string | null, later: { text: string; padding?: number } | null = null) => {
      const head = user({ at: "2026-11-11T01:00:00Z", content: [{ type: "text", text }], origin: "human", ...(cwd === null ? {} : { extra: { cwd } }) });
      const call = assistant({ id: `${id}-1`, at: "2026-11-11T01:00:05Z", usage: { input: 1, output: 2 }, ...(cwd === null ? {} : { cwd }), content: [{ type: "tool_use", id: `${id}-t`, name: "Skill", input: { skill } }] });
      const value = JSON.parse(call) as Record<string, unknown>;
      if (cwd === null) delete value.cwd;
      const tail = later === null ? [] : [
        ...Array.from({ length: later.padding ?? 0 }, () => JSON.stringify({ type: "padding", timestamp: "2026-11-11T01:00:06Z", text: "x".repeat(100_000) })),
        user({ at: "2026-11-11T01:00:10Z", content: [{ type: "text", text: later.text }], origin: "human", ...(cwd === null ? {} : { extra: { cwd } }) }),
      ];
      await session("copies", id, [head, JSON.stringify(value), ...tail]);
    };
    await copy("mixed", "표식 aq-exam-aaa 과제", "skill-mixed", wsB);
    await copy("shared-folder", "과제", "skill-shared-folder", wsC);
    await copy("shared-marker", "표식 aq-exam-dup 과제", "skill-shared-marker", null);
    await copy("by-marker", "표식 aq-exam-bbb 과제", "skill-by-marker", null);
    await copy("by-folder", "표식 aq-exam-aaa 과제", "skill-by-folder", wsA);
    // 둘째 사람 입력에 다른 문항의 표식이 있다
    await copy("split-marker", "표식 aq-exam-bbb 과제", "skill-split-marker", wsB, { text: "표식 aq-exam-aaa" });
    // 첫 안내 뒤가 표식 탐색 한도(8MiB)보다 길어 둘째 입력의 다른 표식을 보지 못한다
    await copy("cut-off", "표식 aq-exam-aaa 과제", "skill-cut-off", wsA, { text: "표식 aq-exam-bbb", padding: 85 });
    // 문항 폴더의 긴 사본인데 앞부분에서 본 첫 입력에는 표식이 없고, 다른 문항의 표식은 한도 뒤에 있다
    await copy("cut-off-plain", "과제", "skill-cut-off-plain", wsA, { text: "표식 aq-exam-bbb", padding: 85 });
    // 폴더가 적히지 않은 긴 사본도 한도 뒤의 다른 표식을 보지 못해 첫 표식만으로 문항을 정하지 않는다
    await copy("cut-off-marker", "표식 aq-exam-aaa 과제", "skill-cut-off-marker", null, { text: "표식 aq-exam-bbb", padding: 85 });
    await session("ordinary", "ordinary", sampleLines("ordinary"));
    const result = await collectClaude({ ...options(), practice: await readOrigins(stateDir) });
    expect(result.summaries.map((value) => value.sessionId)).toEqual(["ordinary"]);
    expect(result.practice).toEqual({ excluded: 9, uncertain: false, examSkills: { [`${first}/ledger/1`]: ["skill-by-folder"], [`${first}/queue/1`]: ["skill-by-marker"] } });
  });

  it("종료 지문이 없는 시험 기록과 하위 세션은 끝난 시각 뒤에 바뀌었을 때만 귀속 불명이다", async () => {
    const stateDir = join(root, "state");
    const examId = "2026-11-11T00-00-00-000Z-abcdef";
    const ended = FILE_TIME;
    const main = await session("practice", "finished", sampleLines("trial"), ended - 5_000);
    const subDir = join(root, ".claude", "projects", "practice", "finished", "subagents");
    await mkdir(subDir, { recursive: true });
    const sub = join(subDir, "agent-1.jsonl");
    await writeFile(sub, sampleLines("sub").join("\n") + "\n");
    const touch = (path: string, at: number) => utimes(path, at / 1000, at / 1000);
    await touch(sub, ended - 5_000);
    await registerOrigin(stateDir, examId, { item: "ledger", workspace: join(root, "fixture"), marker: "aq-exam-fin", registeredAt: new Date(ended - 60 * 60_000).toISOString() }, "claude-code", "finished");
    await finishOrigin(stateDir, examId, "ledger", new Date(ended).toISOString());
    const practice = await readOrigins(stateDir);
    expect((await collectClaude({ ...options(), practice })).practice).toEqual({ excluded: 2, uncertain: false, examSkills: {} });
    await touch(sub, ended + 60_000);
    expect((await collectClaude({ ...options(), practice })).practice).toEqual({ excluded: 2, uncertain: true, examSkills: {} });
    await touch(sub, ended - 5_000);
    await touch(main, ended + 60_000);
    expect((await collectClaude({ ...options(), practice })).practice).toEqual({ excluded: 2, uncertain: true, examSkills: {} });
  });

  it("워크플로가 부른 하위 에이전트의 기록도 센다. 부모가 시험 세션이면 크기를 보지 못한 것까지 시험 기록이다", async () => {
    const stateDir = join(root, "state");
    const flow = (id: string): string => join("p", id, "subagents", "workflows", "wf_1");
    for (const id of ["ordinary", "exam"]) await session("p", id, sampleLines(id));
    await session(flow("ordinary"), "agent-1", sampleLines("a"));
    await session(flow("exam"), "agent-2", sampleLines("b"));
    const unseen = await session(flow("exam"), "agent-3", sampleLines("c"));
    const kinds = (result: Awaited<ReturnType<typeof collectClaude>>): unknown[] => result.summaries.map((value) => [value.sessionId, value.kind, value.parentSessionId]);
    const every = await collectClaude(options());
    expect(kinds(every)).toEqual([["exam", "main", null], ["agent-2", "sub", "exam"], ["agent-3", "sub", "exam"], ["ordinary", "main", null], ["agent-1", "sub", "ordinary"]]);
    await registerOrigin(stateDir, "2026-11-11T00-00-00-000Z-abcdef", { item: "ledger", workspace: join(root, "fixture"), marker: "aq-exam-flow", registeredAt: new Date(FILE_TIME).toISOString() }, "claude-code", "exam");
    const listFiles = locateModule.listClaudeFiles;
    const spy = vi.spyOn(locateModule, "listClaudeFiles").mockImplementation(async (...args) => {
      const list = await listFiles(...args);
      return { ...list, files: list.files.filter((file) => file.path !== unseen), unreadableFiles: [unseen] };
    });
    try {
      const result = await collectClaude({ ...options(), practice: await readOrigins(stateDir) });
      expect(kinds(result)).toEqual([["ordinary", "main", null], ["agent-1", "sub", "ordinary"]]);
      expect(result.practice).toEqual({ excluded: 3, uncertain: false, examSkills: {} });
      expect(result.read.unreadableFiles).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("구간보다 오래된 시험 기록은 오래된 파일 수에 세지 않는다", async () => {
    const old = NOW - 40 * 24 * 60 * 60_000;
    await session("practice", "old-exam", sampleLines("old"), old);
    await session("ordinary", "old-plain", sampleLines("plain"), old);
    const home = claudeHome({}, root);
    const bound = NOW - 35 * 24 * 60 * 60_000;
    expect((await listClaudeFiles(home, bound)).olderThanWindow).toBe(2);
    expect((await listClaudeFiles(home, bound, (id) => id === "old-exam")).olderThanWindow).toBe(1);
  });

  it("캐시를 켜고 끈 결과가 글자 하나 다르지 않다", async () => {
    await session("p-b", "s2", sampleLines("b"));
    await session("p-a", "s1", sampleLines("a"));
    const cacheDir = join(root, "state", "cache");
    const plain = await collectClaude(options());
    const first = await collectClaude(options({ cacheDir }));
    const second = await collectClaude(options({ cacheDir }));
    expect(second.read.fromCache).toBe(2);
    expect(JSON.stringify(second.summaries)).toBe(JSON.stringify(plain.summaries));
    expect(JSON.stringify(first.summaries)).toBe(JSON.stringify(plain.summaries));
    expect(plain.summaries.map((s) => s.sessionId)).toEqual(["s1", "s2"]);
  });
  it("첫 읽기에서 파일이 끝났으면 그 뒤 되돌아와도 쓰는 중이어서 빈 요약을 온전한 파일의 열쇠로 캐시에 넣지 않고, 앞부분만 읽은 것이라 읽지 못한 파일로도 세어 관측이 빠짐없지 않다", async () => {
    const lines = sampleLines("a");
    const path = await session("p", "s1", lines);
    const body = `${lines.join("\n")}\n`;
    const cacheDir = join(root, "state", "cache");
    const realReadLines = linesModule.readLines;
    // 줄 읽기의 첫 읽기만 가려내려고 한 번에 17바이트씩 읽게 한다(캐시 열쇠의 지문 읽기와 길이가 다르다)
    const linesSpy = vi.spyOn(linesModule, "readLines").mockImplementation((file, nowMs, sink, readOptions) => realReadLines(file, nowMs, sink, { ...readOptions, chunkBytes: 17 }));
    const probe = await open(path, "r");
    const proto: { read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }> } = Object.getPrototypeOf(probe);
    await probe.close();
    const read = proto.read;
    let ended = false;
    const readSpy = vi.spyOn(proto, "read").mockImplementation(async function (this: unknown, buffer: Buffer, offset: number, length: number, position: number) {
      if (!ended && position === 0 && length === 17) {
        ended = true;
        await truncate(path, 0);
        const result = await read.call(this, buffer, offset, length, position);
        expect(result.bytesRead).toBe(0);
        await writeFile(path, body);
        await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
        return result;
      }
      return read.call(this, buffer, offset, length, position);
    });
    let first: Awaited<ReturnType<typeof collectClaude>>;
    try {
      first = await collectClaude(options({ cacheDir }));
    } finally {
      readSpy.mockRestore();
      linesSpy.mockRestore();
    }
    expect(ended).toBe(true);
    expect(first.read.inProgress).toBe(1);
    expect(first.read.unreadableFiles).toEqual([path]);
    // 읽지 못한 바이트는 읽은 바이트(0)가 아니라 목록의 파일 크기다
    expect(first.read).toMatchObject({ bytes: 0, listedBytes: Buffer.byteLength(body), unreadableFileBytes: Buffer.byteLength(body) });
    expect(claudeObservation(first.summaries, unreadableCount(first.read), "mcp").complete).toBe(false);
    const plain = await collectClaude(options());
    const again = await collectClaude(options({ cacheDir }));
    expect(again.read.fromCache).toBe(0);
    expect(JSON.stringify(again.summaries)).toBe(JSON.stringify(plain.summaries));
    expect(plain.summaries.flatMap((summary) => Object.values(summary.days)).reduce((sum, day) => sum + day.tokens.input, 0)).toBe(1);
  });
  it("1~4단계 버전(해석 버전 1)이 넣었을 수 있는 캐시는 꺼내지 않고 다시 읽는다(읽는 동안 줄었다 되돌아온 파일의 앞부분만 읽은 요약이나 첫 읽기에서 끝나 빈 요약을 온전한 파일의 열쇠로 넣은 것. 주 세션과 하위 세션)", async () => {
    expect(CLAUDE_PARSER_ID).not.toBe("claude-code@1");
    const lines = [...sampleLines("a"), assistant({ id: "a-2", at: "2026-11-11T01:00:09Z", usage: { input: 3, output: 4 } })];
    const responses = (result: Awaited<ReturnType<typeof collectClaude>>) => result.summaries.flatMap((summary) => Object.values(summary.days)).reduce((sum, day) => sum + day.responses, 0);
    // 이름, 프로젝트 폴더 아래 경로, 예전 요약이 읽은 줄 수(0이면 첫 읽기에서 끝난 빈 요약)
    const cases: Array<[string, string[], number]> = [
      ["주 세션, 앞부분", ["s1.jsonl"], 2],
      ["주 세션, 빈 요약", ["s1.jsonl"], 0],
      ["하위 세션, 앞부분", ["parent", "subagents", "agent-1.jsonl"], 2],
      ["하위 세션, 빈 요약", ["parent", "subagents", "agent-1.jsonl"], 0],
    ];
    for (const [name, parts, read] of cases) {
      rmSync(join(root, ".claude"), { recursive: true, force: true });
      rmSync(join(root, "state"), { recursive: true, force: true });
      const path = join(root, ".claude", "projects", "p", ...parts);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, `${lines.join("\n")}\n`);
      await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
      const [file] = (await listClaudeFiles(claudeHome({}, root), null)).files;
      // 열쇠는 온전한 파일의 것, 요약은 앞 몇 줄만 읽은 것
      const key = (await cacheKeyFor(file!, "claude-code@1", "Asia/Seoul"))!;
      const parser = new ClaudeSessionParser({ sessionId: file!.sessionId, kind: file!.kind, parentSessionId: file!.parentSessionId, timeZone: "Asia/Seoul" });
      for (const text of lines.slice(0, read)) parser.line(text);
      const front = parser.finish(null, false);
      const cacheDir = join(root, "state", "cache");
      await storeCached(join(cacheDir, "claude-code"), { key, summary: front, bytesRead: read === 0 ? 0 : Buffer.byteLength(`${lines.slice(0, read).join("\n")}\n`) });
      const plain = await collectClaude(options());
      const cached = await collectClaude(options({ cacheDir }));
      expect(responses(plain), name).toBe(2);
      expect(cached.read.fromCache, name).toBe(0);
      expect(responses(cached), name).toBe(2);
      expect(JSON.stringify(cached.summaries), name).toBe(JSON.stringify(plain.summaries));
      // 다시 읽은 것을 지금 버전의 열쇠로 넣어, 다음 실행은 캐시에서 꺼낸다
      const again = await collectClaude(options({ cacheDir }));
      expect(again.read.fromCache, name).toBe(1);
      expect(JSON.stringify(again.summaries), name).toBe(JSON.stringify(plain.summaries));
    }
  });
  it("캐시 열쇠를 만든 뒤 열기 전에 바뀌었다가 읽은 뒤 되돌아온 파일은, 그때 읽은 요약을 원래 열쇠로 넣지 않는다(크기가 줄어든 것, 같은 크기로 내용과 수정 시각이 바뀐 것)", async () => {
    const a = assistant({ id: "a", at: "2026-11-11T01:00:01Z", usage: { input: 10, output: 1 } });
    const b = assistant({ id: "b", at: "2026-11-11T01:00:02Z", usage: { input: 20, output: 1 } });
    const input = (result: Awaited<ReturnType<typeof collectClaude>>) => result.summaries.flatMap((summary) => Object.values(summary.days)).reduce((sum, day) => sum + day.tokens.input, 0);
    // 이름, 원래 내용, 열기 직전에 바꿀 내용, 그때의 수정 시각
    const cases: Array<[string, string, string, number]> = [
      ["크기가 줄어듦", `${a}\n${b}\n`, `${a}\n`, FILE_TIME],
      ["같은 크기로 내용과 수정 시각이 바뀜", `${a}\n`, `${b}\n`, FILE_TIME + 10_000],
    ];
    for (const [name, original, changed, changedTime] of cases) {
      rmSync(join(root, ".claude"), { recursive: true, force: true });
      rmSync(join(root, "state"), { recursive: true, force: true });
      const path = join(root, ".claude", "projects", "p", "s1.jsonl");
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, original);
      await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
      const real = linesModule.readLines;
      let reads = 0;
      // 열쇠를 만든 뒤 줄 읽기가 열기 직전에 바꾸고, 읽은 뒤 원래 바이트와 수정 시각으로 되돌린다
      const spy = vi.spyOn(linesModule, "readLines").mockImplementation(async (file, nowMs, sink, readOptions) => {
        if (file !== path || ++reads !== 1) return real(file, nowMs, sink, readOptions);
        await writeFile(file, changed);
        await utimes(file, changedTime / 1000, changedTime / 1000);
        const outcome = await real(file, nowMs, sink, readOptions);
        await writeFile(file, original);
        await utimes(file, FILE_TIME / 1000, FILE_TIME / 1000);
        return outcome;
      });
      const cacheDir = join(root, "state", "cache");
      try {
        await collectClaude(options({ cacheDir }));
      } finally {
        spy.mockRestore();
      }
      expect(reads, name).toBe(1);
      const next = await collectClaude(options({ cacheDir }));
      const plain = await collectClaude(options());
      expect(JSON.stringify(next.summaries), name).toBe(JSON.stringify(plain.summaries));
      expect(input(next), name).toBe(Buffer.byteLength(original) === Buffer.byteLength(`${a}\n`) ? 10 : 30);
    }
  });
  it("날짜가 하루 지나도, 같은 시계로 캐시를 쓴 결과와 캐시 없이 읽은 결과가 같다", async () => {
    await session("p", "s1", sampleLines("a"));
    const cacheDir = join(root, "state", "cache");
    await collectClaude(options({ cacheDir }));
    const tomorrow = { nowMs: NOW + 24 * 3600 * 1000, timeZone: "Asia/Seoul" };
    const cached = await collectClaude(options({ cacheDir, clock: tomorrow }));
    const fresh = await collectClaude(options({ clock: tomorrow }));
    expect(cached.read.fromCache).toBe(1);
    expect(JSON.stringify(cached.summaries)).toBe(JSON.stringify(fresh.summaries));
  });
  it("수정 시각이 평가 시각에서 2초 안쪽인 파일은 쓰되 캐시에 넣지 않는다", async () => {
    await session("p", "s1", sampleLines("a"), NOW - 1000);
    const cacheDir = join(root, "state", "cache");
    const first = await collectClaude(options({ cacheDir }));
    const second = await collectClaude(options({ cacheDir }));
    expect(first.read.inProgress).toBe(1);
    // 쓰는 중이어도 연 크기까지 다 읽었으면 읽지 못한 파일이 아니다
    expect(first.read.unreadableFiles).toEqual([]);
    expect(claudeObservation(first.summaries, unreadableCount(first.read), "mcp").complete).toBe(true);
    expect(second.read.fromCache).toBe(0);
    expect(second.summaries).toHaveLength(1);
  });
  it("목록을 본 뒤 커졌거나 수정 시각이 바뀐 파일도 읽는 동안 줄어 덜 읽었으면 읽지 못한 파일이고, 목록을 본 뒤 줄었어도 연 크기까지 다 읽었으면 읽지 못한 파일이 아니다", async () => {
    const lines = sampleLines("a");
    const first = `${lines.join("\n")}\n`;
    const more = `${assistant({ id: "a-2", at: "2026-11-11T01:00:09Z", usage: { input: 3, output: 4 } })}\n`;
    const home = claudeHome({}, root);
    const realReadLines = linesModule.readLines;
    // 이름, 목록을 본 뒤 열기 전에 바꾸기, 연 직후 앞 사용자 줄 끝까지 줄여 덜 읽게 하는지
    const cases: Array<[string, (path: string) => Promise<void>, boolean]> = [
      ["목록 뒤 커짐", async (path) => {
        await appendFile(path, more);
        await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
      }, true],
      ["목록 뒤 수정 시각 바뀜", (path) => utimes(path, (FILE_TIME + 10_000) / 1000, (FILE_TIME + 10_000) / 1000), true],
      ["목록 뒤 줄어듦", async (path) => {
        await truncate(path, Buffer.byteLength(`${lines[0]}\n`));
        await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
      }, false],
    ];
    for (const [name, change, cut] of cases) {
      rmSync(join(root, ".claude"), { recursive: true, force: true });
      const path = await session("p", "s1", lines);
      const list = await listClaudeFiles(home, null);
      await change(path);
      let opened = false;
      const shrink = async (): Promise<void> => {
        opened = true;
        await truncate(path, Buffer.byteLength(`${lines[0]}\n`));
        await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
      };
      const spy = vi.spyOn(linesModule, "readLines").mockImplementation((file, nowMs, sink, readOptions) => realReadLines(file, nowMs, sink, file === path && cut ? { ...readOptions, afterOpen: shrink } : readOptions));
      let result: Awaited<ReturnType<typeof collectFromList>>;
      try {
        result = await collectFromList(home, list, options());
      } finally {
        spy.mockRestore();
      }
      expect(opened, name).toBe(cut);
      if (cut) expect(result.read.inProgress, name).toBe(1);
      expect(result.read.unreadableFiles, name).toEqual(cut ? [path] : []);
      expect(result.read.unreadableFileBytes, name).toBe(cut ? Buffer.byteLength(first) : 0);
      expect(claudeObservation(result.summaries, unreadableCount(result.read), "mcp").complete, name).toBe(!cut);
    }
  });
  it("읽는 동안 줄어 덜 읽은 파일은 끝이 줄바꿈 없는 완전한 줄이거나, 깨진 줄이 몇 개 있거나, 절반 넘게 깨졌어도 읽지 못한 파일 하나로 한 번만 세고, 그때까지 읽은 숫자는 쓴다", async () => {
    const a = assistant({ id: "a-1", at: "2026-11-11T01:00:01Z", usage: { input: 1, output: 1 } });
    const b = assistant({ id: "a-2", at: "2026-11-11T01:00:02Z", usage: { input: 2, output: 1 } });
    const c = assistant({ id: "a-3", at: "2026-11-11T01:00:03Z", usage: { input: 3, output: 1 } });
    const broken = "{broken";
    const realReadLines = linesModule.readLines;
    // 이름, 파일 내용, 연 직후 남길 앞부분, 그때까지 읽은 응답 수(끝 조각도 완전한 줄이면 센다)
    const cases: Array<[string, string, string, number]> = [
      ["끝이 줄바꿈 없는 완전한 줄", `${a}\n${b}\n${c}\n`, `${a}\n${b}`, 2],
      ["끝이 잘린 줄", `${a}\n${b}\n${c}\n`, `${a}\n${b.slice(0, -1)}`, 1],
      ["깨진 줄이 하나", `${a}\n${b}\n${broken}\n${c}\n`, `${a}\n${b}\n${broken}\n`, 2],
      ["절반 넘게 깨짐", `${broken}\n${broken}\n${a}\n`, `${broken}\n${broken}\n`, 0],
    ];
    for (const [name, text, keep, count] of cases) {
      rmSync(join(root, ".claude"), { recursive: true, force: true });
      const dir = join(root, ".claude", "projects", "p");
      await mkdir(dir, { recursive: true });
      const path = join(dir, "s1.jsonl");
      await writeFile(path, text);
      await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
      let cut = false;
      const shrink = async (): Promise<void> => {
        cut = true;
        await truncate(path, Buffer.byteLength(keep));
        await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
      };
      const spy = vi.spyOn(linesModule, "readLines").mockImplementation((file, nowMs, sink, readOptions) => realReadLines(file, nowMs, sink, file === path && !cut ? { ...readOptions, afterOpen: shrink } : readOptions));
      let result: Awaited<ReturnType<typeof collectClaude>>;
      try {
        result = await collectClaude(options());
      } finally {
        spy.mockRestore();
      }
      expect(cut, name).toBe(true);
      // 읽지 못한 것과 쓰는 중은 따로 센다
      expect(result.read, name).toMatchObject({ unreadableFiles: [path], unreadableFileBytes: Buffer.byteLength(text), listedBytes: Buffer.byteLength(text), bytes: Buffer.byteLength(keep), inProgress: 1 });
      if (name === "끝이 잘린 줄") expect(result.summaries[0]!.missing.tailFragments, name).toBe(1);
      expect(result.summaries.flatMap((summary) => Object.values(summary.days)).reduce((sum, day) => sum + day.responses, 0), name).toBe(count);
      expect(claudeObservation(result.summaries, unreadableCount(result.read), "mcp").complete, name).toBe(false);
    }
  });
  it("읽는 동안 줄어 덜 읽은 파일은 하위 세션이어도, 너무 긴 줄이 있어도 읽지 못한 파일이다(너무 긴 줄과 덜 읽음은 따로 안다)", async () => {
    const a = assistant({ id: "a-1", at: "2026-11-11T01:00:01Z", usage: { input: 1, output: 1 } });
    const b = assistant({ id: "a-2", at: "2026-11-11T01:00:02Z", usage: { input: 2, output: 1 } });
    const long = `{"x":"${"x".repeat(5000)}"}`;
    // 이름, 프로젝트 폴더 아래 경로, 파일 내용, 연 직후 남길 앞부분, 너무 긴 줄의 상한, 세션 종류
    const cases: Array<[string, string[], string, string, number | undefined, string]> = [
      ["하위 세션", ["parent", "subagents", "agent-1.jsonl"], `${a}\n${b}\n`, `${a}\n`, undefined, "sub"],
      ["너무 긴 줄", ["s1.jsonl"], `${a}\n${long}\n${b}\n`, `${a}\n${long}\n`, 2000, "main"],
    ];
    const realReadLines = linesModule.readLines;
    for (const [name, parts, text, keep, maxLineBytes, kind] of cases) {
      rmSync(join(root, ".claude"), { recursive: true, force: true });
      const path = join(root, ".claude", "projects", "p", ...parts);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, text);
      await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
      let cut = false;
      const spy = vi.spyOn(linesModule, "readLines").mockImplementation((file, nowMs, sink, readOptions) =>
        realReadLines(file, nowMs, sink, {
          ...readOptions,
          ...(maxLineBytes === undefined ? {} : { maxLineBytes }),
          ...(file === path && !cut
            ? {
                afterOpen: async () => {
                  cut = true;
                  await truncate(file, Buffer.byteLength(keep));
                  await utimes(file, FILE_TIME / 1000, FILE_TIME / 1000);
                },
              }
            : {}),
        }),
      );
      let result: Awaited<ReturnType<typeof collectClaude>>;
      try {
        result = await collectClaude(options());
      } finally {
        spy.mockRestore();
      }
      expect(cut, name).toBe(true);
      expect(result.summaries[0]!.kind, name).toBe(kind);
      if (maxLineBytes !== undefined) expect(result.summaries[0]!.missing.tooLongLines, name).toBe(1);
      expect(result.read, name).toMatchObject({ unreadableFiles: [path], inProgress: 1 });
    }
  });
  it("읽는 동안 줄어 덜 읽은 파일이 여럿이면 읽지 못한 바이트는 그 파일들의 크기를, 읽은 바이트는 실제로 읽은 양을 더한다", async () => {
    const a = assistant({ id: "a-1", at: "2026-11-11T01:00:01Z", usage: { input: 1, output: 1 } });
    const b = assistant({ id: "a-2", at: "2026-11-11T01:00:02Z", usage: { input: 2, output: 1 } });
    const c = assistant({ id: "a-3", at: "2026-11-11T01:00:03Z", usage: { input: 3, output: 1 } });
    // 파일마다 내용과 연 직후 남길 앞부분(크기가 서로 다르다)
    const files: Array<[string, string, string]> = [
      ["s1", `${a}\n${b}\n`, `${a}\n`],
      ["s2", `${a}\n${b}\n${c}\n`, `${a}\n${b}\n`],
    ];
    const keepOf = new Map<string, string>();
    for (const [id, text, keep] of files) {
      const dir = join(root, ".claude", "projects", "p");
      await mkdir(dir, { recursive: true });
      const path = join(dir, `${id}.jsonl`);
      await writeFile(path, text);
      await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
      keepOf.set(path, keep);
    }
    const realReadLines = linesModule.readLines;
    const cut = new Set<string>();
    const spy = vi.spyOn(linesModule, "readLines").mockImplementation((file, nowMs, sink, readOptions) => {
      const keep = keepOf.get(file);
      if (keep === undefined || cut.has(file)) return realReadLines(file, nowMs, sink, readOptions);
      return realReadLines(file, nowMs, sink, {
        ...readOptions,
        afterOpen: async () => {
          cut.add(file);
          await truncate(file, Buffer.byteLength(keep));
          await utimes(file, FILE_TIME / 1000, FILE_TIME / 1000);
        },
      });
    });
    let result: Awaited<ReturnType<typeof collectClaude>>;
    try {
      result = await collectClaude(options());
    } finally {
      spy.mockRestore();
    }
    expect(cut.size).toBe(2);
    expect(result.read).toMatchObject({
      inProgress: 2,
      unreadableFiles: [...keepOf.keys()],
      unreadableFileBytes: files.reduce((sum, [, text]) => sum + Buffer.byteLength(text), 0),
      bytes: files.reduce((sum, [, , keep]) => sum + Buffer.byteLength(keep), 0),
    });
  });
  it("목록에서 크기나 수정 시각을 보지 못한 파일과 읽다가 덜 읽은 파일을 합친 읽지 못한 파일은 전체 경로 차례로 낸다", async () => {
    const first = await session("p", "a", sampleLines("a"));
    const last = await session("p", "z", sampleLines("z"));
    const home = claudeHome({}, root);
    const listed = await listClaudeFiles(home, null);
    // z 파일은 목록에서 크기나 수정 시각을 보지 못한 것으로 넘긴다
    const list = { ...listed, files: listed.files.filter((file) => file.path !== last), unreadableFiles: [last] };
    const realReadLines = linesModule.readLines;
    let cut = false;
    const shrink = async (): Promise<void> => {
      cut = true;
      await truncate(first, 0);
      await utimes(first, FILE_TIME / 1000, FILE_TIME / 1000);
    };
    const spy = vi.spyOn(linesModule, "readLines").mockImplementation((file, nowMs, sink, readOptions) => realReadLines(file, nowMs, sink, file === first && !cut ? { ...readOptions, afterOpen: shrink } : readOptions));
    let result: Awaited<ReturnType<typeof collectFromList>>;
    try {
      result = await collectFromList(home, list, options());
    } finally {
      spy.mockRestore();
    }
    expect(cut).toBe(true);
    expect(result.read.unreadableFiles).toEqual([first, last]);
    // 작업 폴더가 적힌 줄까지 읽지 못했다
    expect([...result.unplaced].sort()).toEqual([first, last]);
  });
  it("수정 시각이 평가 시각에서 2초 안쪽이거나 평가 시각보다 뒤여도, 읽는 동안 줄어 덜 읽은 파일은 읽지 못한 파일이다(쓰는 중과 덜 읽음은 따로 안다)", async () => {
    const lines = sampleLines("a");
    const body = `${lines.join("\n")}\n`;
    const realReadLines = linesModule.readLines;
    // 이름, 파일의 수정 시각
    const times: Array<[string, number]> = [["1초 전", NOW - 1000], ["평가 시각보다 1초 뒤", NOW + 1000]];
    for (const [name, mtime] of times) {
      rmSync(join(root, ".claude"), { recursive: true, force: true });
      const path = await session("p", "s1", lines, mtime);
      let cut = false;
      // 연 직후 앞 사용자 줄 끝까지 줄인 채 둔다
      const shrink = async (): Promise<void> => {
        cut = true;
        await truncate(path, Buffer.byteLength(`${lines[0]}\n`));
        await utimes(path, mtime / 1000, mtime / 1000);
      };
      const spy = vi.spyOn(linesModule, "readLines").mockImplementation((file, nowMs, sink, readOptions) => realReadLines(file, nowMs, sink, file === path && !cut ? { ...readOptions, afterOpen: shrink } : readOptions));
      let result: Awaited<ReturnType<typeof collectClaude>>;
      try {
        result = await collectClaude(options());
      } finally {
        spy.mockRestore();
      }
      expect(cut, name).toBe(true);
      expect(result.read.inProgress, name).toBe(1);
      expect(result.read.unreadableFiles, name).toEqual([path]);
      expect(result.read.unreadableFileBytes, name).toBe(Buffer.byteLength(body));
      expect(claudeObservation(result.summaries, unreadableCount(result.read), "mcp").complete, name).toBe(false);
    }
  });
  it("연 뒤에 덧붙은 파일은 연 크기까지 다 읽었으니 쓰는 중일 뿐, 읽지 못한 파일이 아니고 관측도 빠짐없다(덧붙은 것은 다음 모으기에서 읽는다)", async () => {
    const path = await session("p", "s1", sampleLines("a"));
    const cacheDir = join(root, "state", "cache");
    const realReadLines = linesModule.readLines;
    let appended = false;
    // 파일을 연 직후 뒤에 덧붙이고 수정 시각을 되돌린다(읽은 뒤의 크기가 연 크기보다 크다)
    const grow = async (): Promise<void> => {
      appended = true;
      await appendFile(path, `${assistant({ id: "a-2", at: "2026-11-11T01:00:09Z", usage: { input: 3, output: 4 } })}\n`);
      await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
    };
    const spy = vi.spyOn(linesModule, "readLines").mockImplementation((file, nowMs, sink, readOptions) => realReadLines(file, nowMs, sink, file === path && !appended ? { ...readOptions, afterOpen: grow } : readOptions));
    let grown: Awaited<ReturnType<typeof collectClaude>>;
    try {
      grown = await collectClaude(options({ cacheDir }));
    } finally {
      spy.mockRestore();
    }
    expect(appended).toBe(true);
    expect(grown.read.inProgress).toBe(1);
    expect(grown.read.unreadableFiles).toEqual([]);
    expect(claudeObservation(grown.summaries, unreadableCount(grown.read), "mcp").complete).toBe(true);
    const again = await collectClaude(options({ cacheDir }));
    expect(again.read).toMatchObject({ fromCache: 0, inProgress: 0, unreadableFiles: [] });
    expect(JSON.stringify(again.summaries)).toBe(JSON.stringify((await collectClaude(options())).summaries));
    expect(JSON.stringify(again.summaries)).not.toBe(JSON.stringify(grown.summaries));
  });
  it("목록을 얻은 뒤 덧쓴 파일은 캐시를 꺼내지 않아 캐시를 켜고 끈 결과가 같다(쓰는 동안 수정 시각이 머물러도 크기로 안다)", async () => {
    const path = await session("p", "s1", sampleLines("a"));
    const cacheDir = join(root, "state", "cache");
    const before = await collectClaude(options({ cacheDir }));
    const home = claudeHome({}, root);
    const list = await listClaudeFiles(home, null);
    await appendFile(path, `${assistant({ id: "a-2", at: "2026-11-11T01:00:09Z", usage: { input: 3, output: 4 } })}\n`);
    await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
    const cached = await collectFromList(home, list, options({ cacheDir }));
    const plain = await collectFromList(home, list, options());
    expect(cached.read.fromCache).toBe(0);
    // 목록과 다른 크기로 열었어도 연 크기까지 다 읽었으니 읽지 못한 파일이 아니다
    expect(cached.read.unreadableFiles).toEqual([]);
    expect(plain.read.unreadableFiles).toEqual([]);
    expect(JSON.stringify(plain.summaries)).not.toBe(JSON.stringify(before.summaries));
    expect(JSON.stringify(cached.summaries)).toBe(JSON.stringify(plain.summaries));
  });
  it("해석하는 사이 같은 크기와 수정 시각으로 바뀐 내용은 예전 열쇠로 캐시에 넣지 않는다(넣기 직전에 열쇠를 다시 만든다)", async () => {
    const pad = JSON.stringify({ type: "padding", timestamp: "2026-11-11T01:00:00Z", text: "x".repeat(1_200_000) });
    const linesOf = (n: number) => [user({ at: "2026-11-11T01:00:00Z", content: "hi", origin: "human" }), pad, assistant({ id: "a1", at: "2026-11-11T01:00:05Z", usage: { input: n, output: 1 } })];
    const contentOf = (n: number) => `${linesOf(n).join("\n")}\n`;
    expect(contentOf(10).length).toBe(contentOf(20).length);
    const path = await session("p", "s1", linesOf(10));
    const input = (result: Awaited<ReturnType<typeof collectClaude>>) => result.summaries.reduce((sum, summary) => sum + Object.values(summary.days).reduce((acc, day) => acc + day.tokens.input, 0), 0);
    const cacheDir = join(root, "state", "cache");
    const parse = ClaudeSessionParser.prototype.line;
    let changed = false;
    // 첫 줄을 해석할 때 같은 크기의 다른 내용으로 바꾸고 수정 시각을 되돌린다. 뒤쪽 응답은 바뀐 내용에서 읽힌다
    const spy = vi.spyOn(ClaudeSessionParser.prototype, "line").mockImplementation(function (this: ClaudeSessionParser, ...args: Parameters<ClaudeSessionParser["line"]>) {
      if (!changed) {
        changed = true;
        writeFileSync(path, contentOf(20));
        utimesSync(path, FILE_TIME / 1000, FILE_TIME / 1000);
      }
      return parse.apply(this, args);
    });
    let first: Awaited<ReturnType<typeof collectClaude>>;
    try {
      first = await collectClaude(options({ cacheDir }));
    } finally {
      spy.mockRestore();
    }
    expect(changed).toBe(true);
    expect(input(first)).toBe(20);
    await writeFile(path, contentOf(10));
    await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
    const cached = await collectClaude(options({ cacheDir }));
    const plain = await collectClaude(options());
    expect(input(plain)).toBe(10);
    expect(JSON.stringify(cached.summaries)).toBe(JSON.stringify(plain.summaries));
  });
  for (const [name, rescan, removeAfterRead] of [["--rescan으로 다시 읽을 때", true, false], ["재확인 때 파일이 없어졌을 때", false, true]] as const) {
    it(`넣기 직전 재확인은 ${name}도 해석한 내용과 다른 열쇠로 넣지 않는다`, async () => {
      const filler = JSON.stringify({ type: "padding", timestamp: "2026-11-11T01:00:00Z", text: "x".repeat(10_000) });
      const linesOf = (n: number) => [user({ at: "2026-11-11T01:00:00Z", content: "hi", origin: "human" }), filler, assistant({ id: "a1", at: "2026-11-11T01:00:05Z", usage: { input: n, output: 1 } })];
      const contentOf = (n: number) => `${linesOf(n).join("\n")}\n`;
      expect(contentOf(10).length).toBe(contentOf(20).length);
      const path = await session("p", "s1", linesOf(10));
      const input = (result: Awaited<ReturnType<typeof collectClaude>>) => result.summaries.reduce((sum, summary) => sum + Object.values(summary.days).reduce((acc, day) => acc + day.tokens.input, 0), 0);
      const cacheDir = join(root, "state", "cache");
      const probe = await open(path, "r");
      const proto: { read(...args: unknown[]): Promise<unknown> } = Object.getPrototypeOf(probe);
      await probe.close();
      const read = proto.read;
      let reads = 0;
      // 캐시 열쇠가 앞뒤 지문을 다 읽은 직후에 같은 크기의 B로 바꾸고 수정 시각을 되돌려, 해석은 B를 읽게 한다
      const readSpy = vi.spyOn(proto, "read").mockImplementation(async function (this: unknown, ...args: unknown[]) {
        const result = await read.apply(this, args);
        if (++reads === 2) {
          writeFileSync(path, contentOf(20));
          utimesSync(path, FILE_TIME / 1000, FILE_TIME / 1000);
        }
        return result;
      });
      const finish = ClaudeSessionParser.prototype.finish;
      const finishSpy = vi.spyOn(ClaudeSessionParser.prototype, "finish").mockImplementation(function (this: ClaudeSessionParser, ...args: Parameters<ClaudeSessionParser["finish"]>) {
        const summary = finish.apply(this, args);
        if (removeAfterRead) rmSync(path);
        return summary;
      });
      try {
        expect(input(await collectClaude(options({ cacheDir, rescan })))).toBe(20);
      } finally {
        readSpy.mockRestore();
        finishSpy.mockRestore();
      }
      await writeFile(path, contentOf(10));
      await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
      const cached = await collectClaude(options({ cacheDir }));
      const plain = await collectClaude(options());
      expect(input(plain)).toBe(10);
      expect(JSON.stringify(cached.summaries)).toBe(JSON.stringify(plain.summaries));
    });
  }
  it("수집 구간보다 오래된 파일이 있으면 수집 구간 전체를 볼 수 있다. 없으면 가장 이른 기록의 날짜부터다", async () => {
    await session("p", "s1", sampleLines("a"));
    const without = await collectClaude(options());
    expect(without.visibleFrom).toBe("2026-11-11");
    await session("p", "old", sampleLines("o"), Date.parse("2026-01-01T00:00:00Z"));
    const withOld = await collectClaude(options());
    expect(withOld.read.olderThanWindow).toBe(1);
    expect(withOld.visibleFrom).toBe("2026-10-09");
  });
  it("rescan은 수정 시각으로 거르지 않는다", async () => {
    await session("p", "s1", sampleLines("a"));
    await session("p", "old", sampleLines("o"), Date.parse("2026-01-01T00:00:00Z"));
    const result = await collectClaude(options({ rescan: true }));
    expect(result.summaries.map((s) => s.sessionId)).toEqual(["old", "s1"]);
  });
  it("같은 응답이 다른 세션 파일에 복사돼 있으면 겹친 세션 수를 센다", async () => {
    await session("p", "s1", sampleLines("same"));
    await session("p", "s2", [...sampleLines("same"), ...sampleLines("continued")]);
    await session("p", "s3", sampleLines("other"));
    const result = await collectClaude(options());
    expect(result.overlappingSessions).toBe(2);
  });
  it("절반 넘게 깨진 파일은 읽지 못한 파일로 세고, 캐시를 써도 같다", async () => {
    await session("p", "bad", ["{broken", "{broken", ...sampleLines("x").slice(0, 1)]);
    await session("p", "good", sampleLines("g"));
    const cacheDir = join(root, "state", "cache");
    const first = await collectClaude(options({ cacheDir }));
    const second = await collectClaude(options({ cacheDir }));
    for (const result of [first, second]) {
      expect(result.read.unreadableFiles.map((path) => path.endsWith("bad.jsonl"))).toEqual([true]);
      expect(result.read.unreadableFileBytes).toBeGreaterThan(0);
      expect(result.read.listedBytes).toBeGreaterThan(result.read.unreadableFileBytes);
      expect(result.read.unreadableFiles.length).toBeLessThanOrEqual(result.read.files);
      expect(claudeObservation(result.summaries, unreadableCount(result.read), "skill").complete).toBe(false);
    }
    expect(second.read.fromCache).toBe(2);
  });
  it("projects를 읽지 못하면 찾았지만 읽지 못한 것으로 내고 관측은 미확인이다", async () => {
    await mkdir(join(root, ".claude"), { recursive: true });
    await writeFile(join(root, ".claude", "projects"), "not a folder");
    const result = await collectClaude(options());
    expect(result.detected).toBe(true);
    expect(result.read.unreadableDirs).toEqual([join(root, ".claude", "projects")]);
    expect(result.read.unreadableFiles).toEqual([]);
    expect(claudeObservation(result.summaries, unreadableCount(result.read), "mcp").complete).toBe(false);
  });
  it("읽지 못한 폴더는 파일과 따로 넘겨, 파일 수 기준 비율이 1을 넘지 않는다", async () => {
    await session("good", "s1", sampleLines("a"));
    for (const project of ["bad-1", "bad-2"]) {
      await mkdir(join(root, ".claude", "projects", project, "s9"), { recursive: true });
      await writeFile(join(root, ".claude", "projects", project, "s9", "subagents"), "not a folder");
    }
    const result = await collectClaude(options());
    expect(result.read.files).toBe(1);
    expect(result.read.unreadableFiles).toEqual([]);
    expect(result.read.unreadableDirs).toHaveLength(2);
    expect(result.read.unreadableFiles.length / result.read.files).toBe(0);
    expect(claudeObservation(result.summaries, unreadableCount(result.read), "skill").complete).toBe(false);
  });
  it("기록에서 안 작업 폴더 모두와, 읽지 못해 작업 폴더를 모르는 주 세션의 기록과 폴더를 낸다. 캐시를 써도 같다", async () => {
    const line = (extra: Record<string, unknown> = {}): string => user({ at: "2026-11-11T01:00:00Z", content: "hi", origin: "human", extra });
    const sub = join("p", "s2", "subagents");
    // 응답이 없거나 절반 넘게 깨졌거나 하위 세션이어도 적힌 작업 폴더는 안다
    await session("p", "s1", [line({ cwd: "C:/work/a" })]);
    await session("p", "s2", [line({ cwd: "C:/work/b" }), "{broken", "{broken"]);
    await session(sub, "agent-1", [line({ cwd: "C:/work/c" })]);
    const lost = [
      await session("p", "s3", ["{broken", line()]),
      await session("p", "s4", [`{"cwd":"C:/work/d","x":"${"x".repeat(linesModule.MAX_LINE_BYTES)}"}`, line()]),
      await session("p", "s5", [line()]),
      await session("p", "s6", [line()]),
    ];
    // 쓰는 중이라 끝나지 않은 줄에 적혀 있을 수 있다
    await writeFile(lost[2]!, `${line()}\n{"cwd":"C:/wo`);
    await utimes(lost[2]!, NOW / 1000, NOW / 1000);
    // 끝까지 읽었는데 적혀 있지 않은 것과 하위 세션은 모르는 기록이 아니다
    await session("p", "s7", [line()]);
    await session(sub, "agent-2", ["{broken"]);
    const home = claudeHome({}, root);
    const at = (...parts: string[]): string => join(home, "projects", ...parts);
    const listed = await listClaudeFiles(home, null);
    // s6과 하위 세션 하나는 목록에 든 뒤 열지 못하고, s8과 하위 세션 둘은 크기를 보지 못한 것으로, 프로젝트 폴더 하나와 하위 세션의 폴더들은 목록을 읽지 못한 것으로 넘긴다
    const gone = await session(sub, "agent-3", [line()]);
    const list = { ...(await listClaudeFiles(home, null)), unreadableFiles: [at("p", "s8.jsonl"), at(sub, "agent-4.jsonl"), at(sub, "workflows", "wf_1", "agent-5.jsonl")], unreadableDirs: [at("q"), at(sub), at(sub, "workflows"), at(sub, "workflows", "wf_1")] };
    expect(list.files).toHaveLength(listed.files.length + 1);
    await rm(lost[3]!);
    await rm(gone);
    for (const cacheDir of [null, join(root, "state", "cache"), join(root, "state", "cache")]) {
      const { folders, unplaced } = await collectFromList(home, list, options({ cacheDir }));
      expect(folders).toEqual(["C:/work/a", "C:/work/b", "C:/work/c"]);
      expect([...unplaced].sort()).toEqual([...lost, at("p", "s8.jsonl"), at("q")].sort());
    }
  });
  it("볼 수 있는 날짜 범위는 세지 않는 종류의 줄 날짜도 본다", async () => {
    await session("p", "s1", ['{"type":"api-request","timestamp":"2026-10-20T05:00:00Z"}', ...sampleLines("a")]);
    const result = await collectClaude(options());
    expect(result.visibleFrom).toBe("2026-10-20");
  });
  it("요약의 차례를 섞어도 볼 수 있는 날짜 범위와 겹친 세션 수가 같다", async () => {
    await session("p", "s1", sampleLines("same"));
    await session("p", "s2", [...sampleLines("same"), ...sampleLines("continued")]);
    await session("q", "s3", ['{"type":"api-request","timestamp":"2026-10-25T05:00:00Z"}', ...sampleLines("other")]);
    const result = await collectClaude(options());
    const reversed = [...result.summaries].reverse();
    const rotated = [...result.summaries.slice(1), result.summaries[0]!];
    for (const order of [reversed, rotated]) {
      expect(visibleFrom(order, 0, "2026-10-09")).toBe(result.visibleFrom);
      expect(overlappingSessions(order)).toBe(result.overlappingSessions);
    }
    expect(result.overlappingSessions).toBe(2);
  });
  it("수집 구간 밖의 줄에 더 높은 버전이 있으면 그것이 세션 버전이고, 캐시를 써도 같다", async () => {
    await session("p", "s1", [assistant({ id: "old", at: "2026-09-01T00:00:00Z", version: "2.1.300" }), ...sampleLines("a").map((line) => line.replace('"2.1.300"', '"2.1.99"'))]);
    const cacheDir = join(root, "state", "cache");
    const plain = await collectClaude(options());
    await collectClaude(options({ cacheDir }));
    const cached = await collectClaude(options({ cacheDir }));
    expect(plain.summaries[0]!.version).toBe("2.1.300");
    expect(cached.read.fromCache).toBe(1);
    expect(JSON.stringify(cached.summaries)).toBe(JSON.stringify(plain.summaries));
  });
  it("모양이 깨진 캐시는 다시 읽어 캐시 없이 읽은 결과와 같다", async () => {
    await session("p", "s1", sampleLines("a"));
    const cacheDir = join(root, "state", "cache");
    await collectClaude(options({ cacheDir }));
    const folder = join(cacheDir, "claude-code");
    const [name] = await readdir(folder);
    const entry = JSON.parse(await readFile(join(folder, name!), "utf8")) as Record<string, unknown>;
    await writeFile(join(folder, name!), JSON.stringify({ ...entry, summary: {} }));
    const again = await collectClaude(options({ cacheDir }));
    const plain = await collectClaude(options());
    expect(again.read.fromCache).toBe(0);
    expect(JSON.stringify(again.summaries)).toBe(JSON.stringify(plain.summaries));
  });
  it("캐시의 읽은 바이트나 개수 칸이 성립하지 않는 수면 다시 읽어 캐시 없이 읽은 결과와 같다(음수 바이트, 음수 응답)", async () => {
    await session("p", "s1", sampleLines("a"));
    const cacheDir = join(root, "state", "cache");
    await collectClaude(options({ cacheDir }));
    const folder = join(cacheDir, "claude-code");
    const [name] = await readdir(folder);
    const file = join(folder, name!);
    const entry = JSON.parse(await readFile(file, "utf8")) as { bytesRead: number; summary: Record<string, any> };
    const plain = await collectClaude(options());
    const date = Object.keys(entry.summary.days)[0]!;
    const broken = [
      { ...entry, bytesRead: -1 },
      { ...entry, summary: { ...entry.summary, days: { ...entry.summary.days, [date]: { ...entry.summary.days[date], responses: -1 } } } },
    ];
    for (const [index, value] of broken.entries()) {
      await writeFile(file, JSON.stringify(value));
      const again = await collectClaude(options({ cacheDir }));
      expect(again.read.fromCache, `${index}`).toBe(0);
      expect(again.read.bytes, `${index}`).toBe(plain.read.bytes);
      expect(JSON.stringify(again.summaries), `${index}`).toBe(JSON.stringify(plain.summaries));
    }
  });
  it("크기를 보지 못한 파일은 파일 수 분모와 읽지 못한 파일에 넣고, 바이트에는 넣지 않으며, 관측은 미확인이다", async () => {
    for (const id of ["s1", "s2", "s3"]) await session("p", id, sampleLines(id));
    const home = claudeHome({}, root);
    const list = await listClaudeFiles(home, null);
    const unknown = join(home, "projects", "p", "s4.jsonl");
    const result = await collectFromList(home, { ...list, unreadableFiles: [unknown] }, options());
    expect(result.read.files).toBe(4);
    expect(result.read.unreadableFiles).toEqual([unknown]);
    expect(result.read.unknownSizeFiles).toBe(1);
    expect(result.read.unreadableFileBytes).toBe(0);
    expect(result.read.unreadableDirs).toEqual([]);
    expect(result.read.listedBytes).toBe(list.files.reduce((sum, file) => sum + file.size, 0));
    expect(result.read.unreadableFiles.length / result.read.files).toBe(0.25);
    expect(claudeObservation(result.summaries, unreadableCount(result.read), "mcp").complete).toBe(false);
  });
  it("훅의 오류 글은 실제 캐시 파일에도 남지 않는다", async () => {
    const secret = "unique-hook-cache-text-9b2c";
    await session("p", "s1", [
      ...sampleLines("a"),
      attachment("2026-11-11T01:00:06Z", { type: "hook_blocking_error", hookEvent: "PreToolUse", blockingError: { blockingError: `denied ${secret}`, command: "x" } }),
    ]);
    const cacheDir = join(root, "state", "cache");
    const result = await collectClaude(options({ cacheDir }));
    expect(result.summaries[0]!.days["2026-11-11"]!.hooks).toEqual({ PreToolUse: { runs: 0, failures: 0, unclassifiedBlocks: 1 } });
    const folder = join(cacheDir, "claude-code");
    const names = await readdir(folder);
    expect(names.length).toBe(1);
    for (const name of names) expect(await readFile(join(folder, name), "utf8")).not.toContain(secret);
  });
  it("파일 목록의 차례가 달라도 요약·관측·버전·읽은 양이 같다", async () => {
    await session("p-b", "s2", sampleLines("b"));
    await session("p-a", "s1", sampleLines("a"));
    await session("p-c", "s3", ['{"type":"api-request","timestamp":"2026-10-25T05:00:00Z"}', ...sampleLines("c")]);
    const home = claudeHome({}, root);
    const list = await listClaudeFiles(home, null);
    const normal = await collectFromList(home, list, options());
    const reversed = await collectFromList(home, { ...list, files: [...list.files].reverse() }, options());
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(normal));
    expect(normal.summaries.map((s) => s.sessionId)).toEqual(["s1", "s2", "s3"]);
  });
  it("다른 작업 폴더에서 연 다음 세션의 처음 목록에 앞 세션의 스킬이 없어도 세션 안에서 다시 실린 것으로 적지 않는다", async () => {
    await session("p-1", "s1", [
      attachment("2026-11-11T00:00:00Z", { type: "skill_listing", isInitial: true, names: ["review"] }),
      ...sampleLines("a").map((line) => line.replace('"C:/work/proj"', '"C:/work/one"')),
    ]);
    await session("p-2", "s2", [
      attachment("2026-11-11T02:00:00Z", { type: "skill_listing", isInitial: true, names: [] }),
      ...sampleLines("b").map((line) => line.replace('"C:/work/proj"', '"C:/work/two"')),
    ]);
    const result = await collectClaude(options());
    const [one, two] = result.summaries;
    expect(one!.cwd).toBe("C:/work/one");
    expect(two!.cwd).toBe("C:/work/two");
    expect(one!.initialSkills).toEqual(["review"]);
    expect(two!.initialSkills).toEqual([]);
    for (const day of Object.values(two!.days)) expect(day.reloadedSkills).toEqual([]);
  });
  it("기록 폴더가 없으면 찾지 못한 것이고 요약이 비어 있다", async () => {
    const result = await collectClaude(options());
    expect(result.detected).toBe(false);
    expect(result.summaries).toEqual([]);
    expect(result.visibleFrom).toBeNull();
  });
});

describe("너무 긴 줄의 사용 흔적 표지(0.3.0, 다른 PC 피드백 7번)", () => {
  it("수집기는 너무 긴 줄에서 찾은 표지를 파서에 넘겨, MCP 호출 표지가 든 긴 줄만 MCP 판정을 막고 표지가 없는 긴 줄은 스킬 판정을 막지 않는다", async () => {
    const pad = "p".repeat(200);
    await session("p-long", "s1", [
      ...sampleLines("a"),
      JSON.stringify({ type: "user", timestamp: "2026-11-11T01:01:00Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: pad }] } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-11-11T01:02:00Z", message: { id: "m-2", role: "assistant", content: [{ type: "tool_use", id: "t-2", name: "mcp__db__query", input: { q: pad } }] } }),
    ]);
    const realReadLines = linesModule.readLines;
    const spy = vi.spyOn(linesModule, "readLines").mockImplementation((file, nowMs, sink, readOptions) => realReadLines(file, nowMs, sink, { ...readOptions, maxLineBytes: 150 }));
    let result: Awaited<ReturnType<typeof collectClaude>>;
    try {
      result = await collectClaude(options());
    } finally {
      spy.mockRestore();
    }
    const summary = result.summaries.find((s) => s.sessionId === "s1")!;
    // 보기 줄 가운데에도 150바이트를 넘는 것이 있어 긴 줄은 둘보다 많을 수 있다. 표지가 든 것은 mcp__ 줄 하나뿐이다
    expect(summary.missing.tooLongLines).toBeGreaterThanOrEqual(2);
    expect([summary.missing.tooLongSkillLines, summary.missing.tooLongMcpLines]).toEqual([0, 1]);
    expect(claudeObservation(result.summaries, 0, "skill").complete).toBe(true);
    expect(claudeObservation(result.summaries, 0, "mcp")).toEqual({ complete: false, reasons: ["too-long-lines"] });
  });
  it("콜론과 쉼표 뒤에 빈칸이 있는 JSON이어도 긴 줄의 스킬·MCP 사용 흔적을 찾는다. 짧은 줄로 읽으면 같은 줄을 사용으로 센다(0.3.0 짝 3차 필수 1번)", async () => {
    // 줄바꿈 없이 빈칸만 넣은 유효한 JSON이다. 글 안의 줄바꿈은 \n으로 적히므로 이 바꾸기는 꾸밈 줄바꿈만 건드린다
    const spaced = (value: unknown): string => JSON.stringify(value, null, 1).replace(/\n\s*/g, " ");
    const pad = "p".repeat(200);
    const lines = [
      ...sampleLines("a"),
      spaced({ type: "assistant", timestamp: "2026-11-11T01:02:00Z", message: { id: "m-2", role: "assistant", content: [{ type: "tool_use", id: "t-2", name: "Skill", input: { skill: "live-skill", note: pad } }] } }),
      spaced({ type: "assistant", timestamp: "2026-11-11T01:03:00Z", message: { id: "m-3", role: "assistant", content: [{ type: "tool_use", id: "t-3", name: "mcp__live-db__query", input: { q: pad } }] } }),
      // MCP 호출은 결과 줄로 센다(짝 7·8차). 결과 줄은 짧다
      JSON.stringify({ type: "user", timestamp: "2026-11-11T01:03:30Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-3", content: "ok" }] } }),
      spaced({ type: "assistant", timestamp: "2026-11-11T01:04:00Z", attributionSkill: "other-skill", attributionMcpServer: "other-db", message: { id: "m-4", role: "assistant", content: [{ type: "text", text: pad }] } }),
      spaced({ type: "attachment", timestamp: "2026-11-11T01:05:00Z", attachment: { type: "invoked_skills", skills: [{ name: "third-skill", note: pad }] } }),
    ];
    expect(lines[2]).toContain('"name": "Skill"');
    await session("p-spaced", "s1", lines);
    const realReadLines = linesModule.readLines;
    const spy = vi.spyOn(linesModule, "readLines").mockImplementation((file, nowMs, sink, readOptions) => realReadLines(file, nowMs, sink, { ...readOptions, maxLineBytes: 150 }));
    let result: Awaited<ReturnType<typeof collectClaude>>;
    try {
      result = await collectClaude(options());
    } finally {
      spy.mockRestore();
    }
    const summary = result.summaries.find((s) => s.sessionId === "s1")!;
    // Skill 호출, attributionSkill, invoked_skills가 든 긴 줄 셋과 mcp__ 호출, attributionMcpServer가 든 긴 줄 둘이다
    expect([summary.missing.tooLongSkillLines, summary.missing.tooLongMcpLines]).toEqual([3, 2]);
    expect(claudeObservation(result.summaries, 0, "skill")).toEqual({ complete: false, reasons: ["too-long-lines"] });
    expect(claudeObservation(result.summaries, 0, "mcp")).toEqual({ complete: false, reasons: ["too-long-lines"] });
    // 상한 안에서 읽으면 같은 줄을 사용으로 센다. 그래서 긴 줄에서 놓치면 쓰는 것을 안 쓴다고 보게 된다
    const plain = (await collectClaude(options())).summaries.find((s) => s.sessionId === "s1")!;
    const day = plain.days["2026-11-11"]!;
    expect(day.skillSignals["live-skill"]?.tool).toBe(1);
    expect(day.mcpCalls["live-db"]).toBe(1);
  });
  it("영문자를 유니코드 이스케이프로 적은 긴 줄의 스킬·MCP 사용 흔적도 찾는다. 짧은 줄로 읽으면 같은 줄을 사용으로 센다(0.3.0 짝 4차 필수 1번)", async () => {
    // 역빗금 u와 16진 네 자리로 적은 글자. 시험 글에 이스케이프를 그대로 적지 않으려고 실행 중에 만든다
    const u = (ch: string): string => `${String.fromCharCode(92)}u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
    const pad = "p".repeat(200);
    const skill = JSON.stringify({ type: "assistant", timestamp: "2026-11-11T01:02:00Z", message: { id: "m-2", role: "assistant", content: [{ type: "tool_use", id: "t-2", name: "Skill", input: { skill: "live-skill", note: pad } }] } }).replace('"Skill"', `"${u("S")}kill"`);
    const mcp = JSON.stringify({ type: "assistant", timestamp: "2026-11-11T01:03:00Z", message: { id: "m-3", role: "assistant", content: [{ type: "tool_use", id: "t-3", name: "mcp__live-db__query", input: { q: pad } }] } }).replace('"mcp__', `"${u("m")}cp__`);
    expect([JSON.parse(skill).message.content[0].name, JSON.parse(mcp).message.content[0].name]).toEqual(["Skill", "mcp__live-db__query"]);
    expect([skill.includes('"Skill"'), mcp.includes('"mcp__')]).toEqual([false, false]);
    // MCP 호출은 결과 줄로 센다(짝 7·8차). 결과 줄은 짧다
    const result3 = JSON.stringify({ type: "user", timestamp: "2026-11-11T01:03:30Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-3", content: "ok" }] } });
    await session("p-escaped", "s1", [...sampleLines("a"), skill, mcp, result3]);
    const realReadLines = linesModule.readLines;
    const spy = vi.spyOn(linesModule, "readLines").mockImplementation((file, nowMs, sink, readOptions) => realReadLines(file, nowMs, sink, { ...readOptions, maxLineBytes: 150 }));
    let result: Awaited<ReturnType<typeof collectClaude>>;
    try {
      result = await collectClaude(options());
    } finally {
      spy.mockRestore();
    }
    const summary = result.summaries.find((s) => s.sessionId === "s1")!;
    expect([summary.missing.tooLongSkillLines, summary.missing.tooLongMcpLines]).toEqual([1, 1]);
    expect(claudeObservation(result.summaries, 0, "skill")).toEqual({ complete: false, reasons: ["too-long-lines"] });
    expect(claudeObservation(result.summaries, 0, "mcp")).toEqual({ complete: false, reasons: ["too-long-lines"] });
    const plain = (await collectClaude(options())).summaries.find((s) => s.sessionId === "s1")!;
    const day = plain.days["2026-11-11"]!;
    expect(day.skillSignals["live-skill"]?.tool).toBe(1);
    expect(day.mcpCalls["live-db"]).toBe(1);
  });
});
