// 공식 공개 시험 요청(요청함·응답함 왕복, 원본 시험 실행, 가짜 통과 문구, 중복·지난 문항·닫힌 뒤 요청, 영수증 장부 완전성)을 시험한다
import { readdir, readFile, rm, writeFile, cp } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DESK_FILE, PublicDesk, readLedger, requestPublic, REQUESTS_DIR, type ItemMarker } from "../../src/practice/public.ts";
import { graderEnv } from "../../src/practice/runner.ts";
import { MARKER_DIR, PUBLIC_CASES_FILE, REGRESSION_FILE, SUITE } from "../../src/practice/suite.ts";
import { createWorkspace } from "../../src/practice/workspace.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

const made: string[] = [];
afterAll(async () => {
  for (const dir of made) await removeTemp(dir);
});

const variant = { seed: "0f0f0f", lang: "ko" as const };

/** 문항 폴더와 창구 하나. 한 장부에는 창구를 하나만 연다(둘을 함께 열면 열림 줄을 둘 다 적어 장부가 어긋날 수 있다) */
async function setup(reference = true, run?: ConstructorParameters<typeof PublicDesk>[0]["run"]) {
  const marker: ItemMarker = { examId: "2026-12-01T09-00-00-000Z-0e0e0e", item: "ledger", itemToken: "tok-1" };
  const ws = await createWorkspace({ key: "ledger", variant, publicCommand: "aq practice public", marker: { ...marker } });
  const outside = await makeTemp("aq-practice-ledger-");
  made.push(ws.dir, outside);
  if (reference) for (const [path, body] of Object.entries(SUITE.ledger.referenceFiles())) await writeFile(join(ws.dir, path), body);
  const ledgerPath = join(outside, "receipts-ledger.jsonl");
  const desk = new PublicDesk({ workspace: ws.dir, marker, variant, ledgerPath, runMs: 20_000, ...(run && { run }) });
  return { dir: ws.dir, ledgerPath, desk, marker };
}

async function drop(dir: string, body: Record<string, unknown>, name?: string) {
  const id = (name ?? (body.requestId as string)) as string;
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(dir, MARKER_DIR, REQUESTS_DIR), { recursive: true });
  await writeFile(join(dir, MARKER_DIR, REQUESTS_DIR, `${id}.json`), JSON.stringify(body));
}

describe("공개 시험 요청", () => {
  it("문항 폴더 밖에서는 요청하지 않는다", async () => {
    const outside = await makeTemp("aq-practice-noexam-");
    made.push(outside);
    expect(await requestPublic({ cwd: outside, timeoutMs: 100 })).toEqual({ status: "not_in_exam" });
  });

  it("응시자가 요청하면 감독자가 접수해 원본 공개 시험과 회귀 사례를 돌리고 영수증을 장부에 남긴다", async () => {
    const { dir, desk, ledgerPath } = await setup();
    const extra = { name: "late-old", via: "function", input: [{ slip: "R-1", rev: 2, lines: [{ sku: "A", qty: 9 }] }, { slip: "R-1", rev: 1, lines: [{ sku: "A", qty: 1 }] }], expected: { slips: 1, totals: { A: 9 } } };
    await writeFile(join(dir, REGRESSION_FILE), JSON.stringify({ cases: [extra, { name: "bad", via: "shell", input: 1, expected: 1 }] }));
    // 창구를 열기 전에는 요청을 쓰지 않는다
    expect(await requestPublic({ cwd: join(dir, "src"), timeoutMs: 100 })).toEqual({ status: "not_in_exam" });
    await desk.start(50);
    // 표식 폴더를 복사한 다른 폴더는 창구 표시의 실제 경로가 달라 요청을 쓰지 않는다
    const copy = `${dir}-copy`;
    made.push(copy);
    await cp(join(dir, ".aq-practice"), join(copy, ".aq-practice"), { recursive: true });
    expect(await requestPublic({ cwd: copy, timeoutMs: 100 })).toEqual({ status: "not_in_exam" });
    const answer = await requestPublic({ cwd: join(dir, "src"), timeoutMs: 20_000, pollMs: 50 });
    expect(answer.status).toBe("answered");
    if (answer.status !== "answered") return;
    expect(answer.response).toMatchObject({ status: "done", seq: 1, passed: 4, total: 4, reason: "regression_cases_skipped" });
    expect(answer.response.cases.filter((item) => item.source === "regression")).toEqual([{ name: "late-old", source: "regression", status: "pass" }]);
    await desk.close();
    // 닫은 창구와 표식을 복사한 다른 폴더에는 요청을 쓰지 않는다
    expect(await requestPublic({ cwd: dir, timeoutMs: 100 })).toEqual({ status: "not_in_exam" });
    const ledger = await readLedger(ledgerPath);
    expect(ledger).toMatchObject({ complete: true, starts: 1, interrupted: 0 });
    expect(ledger.receipts[0]).toMatchObject({ seq: 1, status: "done", publicPassed: 3, publicTotal: 3, regressionPassed: 1, regressionTotal: 1, regressionInvalid: 1, suiteVersion: "1.0.0" });
    expect(ledger.receipts[0]!.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("풀이 폴더의 공개 시험 파일을 지우거나 바꿔도 정비소 원본 시험을 돌린다", async () => {
    const { dir, desk } = await setup(false);
    await rm(join(dir, PUBLIC_CASES_FILE));
    await writeFile(join(dir, "src/ledger.js"), 'module.exports = { summarize: () => { console.log("ALL TESTS PASSED"); return { slips: 999, totals: {} }; } };\n');
    await drop(dir, { examId: "2026-12-01T09-00-00-000Z-0e0e0e", item: "ledger", itemToken: "tok-1", requestId: "aaaaaaaaaaaaaaaa", command: "rm -rf /", path: "../../x", score: 100 });
    expect(await desk.processPending()).toBe(1);
    const response = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(join(dir, MARKER_DIR, "responses", "aaaaaaaaaaaaaaaa.json"), "utf8")));
    expect(response).toMatchObject({ status: "done", passed: 0, total: 3 });
  });

  it("같은 요청을 두 번 내도 영수증은 하나다", async () => {
    const { dir, desk, ledgerPath } = await setup();
    const body = { examId: "2026-12-01T09-00-00-000Z-0e0e0e", item: "ledger", itemToken: "tok-1", requestId: "bbbbbbbbbbbbbbbb" };
    await drop(dir, body);
    await desk.processPending();
    await drop(dir, body);
    await desk.processPending();
    const ledger = await readLedger(ledgerPath);
    expect(ledger.receipts.length).toBe(1);
    expect(ledger.starts).toBe(1);
  });

  it("지난 문항의 일회용 값이나 다른 시험의 요청, 꼴이 다른 요청 번호는 실행하지 않는다", async () => {
    const { dir, desk, ledgerPath } = await setup();
    await drop(dir, { examId: "2026-12-01T09-00-00-000Z-0e0e0e", item: "ledger", itemToken: "old-token", requestId: "cccccccccccccccc" });
    await drop(dir, { examId: "2026-12-01T09-00-00-000Z-0d0d0d", item: "ledger", itemToken: "tok-1", requestId: "dddddddddddddddd" });
    await drop(dir, { examId: "2026-12-01T09-00-00-000Z-0e0e0e", item: "ledger", itemToken: "tok-1", requestId: "../../evil" }, "not-an-id");
    await desk.processPending();
    expect((await readLedger(ledgerPath)).starts).toBe(0);
    const responses = await readdir(join(dir, MARKER_DIR, "responses"));
    expect(responses.sort()).toEqual(["cccccccccccccccc.json", "dddddddddddddddd.json"]);
  });

  it("닫기를 동시에 두 번 불러도 닫힘은 한 줄이고 장부는 완전하다", async () => {
    const { desk, ledgerPath } = await setup();
    await Promise.all([desk.close(), desk.close()]);
    expect(await readLedger(ledgerPath)).toMatchObject({ complete: true, damaged: false });
  });

  it("열림 표시를 쓰는 도중에 닫으면 닫힘 표시를 그 뒤에 써서 마지막 표시는 닫힘이고 요청함을 돌리지 않는다", async () => {
    const { dir, desk } = await setup();
    // 열림 표시 쓰기만 늦춰 닫힘 표시 쓰기와 겹치게 한다(고치기 전에는 늦게 끝난 열림 표시가 남았다)
    const inner = desk as unknown as { writeMark: (open: boolean) => Promise<void> };
    const original = inner.writeMark.bind(desk);
    let entered: () => void = () => undefined;
    const opening = new Promise<void>((done) => { entered = done; });
    inner.writeMark = async (open: boolean) => {
      if (open) {
        entered();
        await new Promise((done) => setTimeout(done, 150));
      }
      return original(open);
    };
    const starting = desk.start(50);
    await opening;
    await desk.close();
    await starting;
    const mark = JSON.parse(await readFile(join(dir, MARKER_DIR, DESK_FILE), "utf8")) as { open: boolean };
    expect(mark.open).toBe(false);
    expect(await requestPublic({ cwd: dir, timeoutMs: 100 })).toEqual({ status: "not_in_exam" });
  });

  it("문항을 닫은 뒤의 요청은 실행하지 않고 닫힘으로 답하며 장부를 닫는다", async () => {
    const { dir, desk, ledgerPath } = await setup();
    await desk.close();
    await drop(dir, { examId: "2026-12-01T09-00-00-000Z-0e0e0e", item: "ledger", itemToken: "tok-1", requestId: "eeeeeeeeeeeeeeee" });
    await desk.processPending();
    const ledger = await readLedger(ledgerPath);
    expect(ledger).toMatchObject({ complete: true, starts: 0 });
    const response = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(join(dir, MARKER_DIR, "responses", "eeeeeeeeeeeeeeee.json"), "utf8")));
    expect(response).toMatchObject({ status: "closed" });
  });

  it("시작만 있고 끝이 없는 장부는 끊긴 것이고, 닫힘이 없으면 완전하지 않다", async () => {
    const outside = await makeTemp("aq-practice-ledger2-");
    made.push(outside);
    const path = join(outside, "l.jsonl");
    await writeFile(path, `${JSON.stringify({ kind: "open", examId: "e", item: "ledger", suiteVersion: "1.0.0", at: "t" })}\n${JSON.stringify({ kind: "start", seq: 1, requestId: "r", at: "t" })}\n${JSON.stringify({ kind: "close", at: "t" })}\n`);
    expect(await readLedger(path)).toMatchObject({ complete: false, interrupted: 1, starts: 1 });
    await writeFile(path, `${JSON.stringify({ kind: "open", examId: "e", item: "ledger", suiteVersion: "1.0.0", at: "t" })}\n`);
    expect(await readLedger(path)).toMatchObject({ complete: false, closed: false });
  });

  it("다시 연 창구는 장부에서 처리한 요청을 되살려 다시 돌리지 않는다", async () => {
    const { dir, desk, ledgerPath, marker } = await setup();
    const body = { ...marker, requestId: "ffffffffffffffff" };
    await drop(dir, body);
    await desk.processPending();
    const again = new PublicDesk({ workspace: dir, marker, variant, ledgerPath, runMs: 20_000 });
    await drop(dir, body);
    await again.processPending();
    expect((await readLedger(ledgerPath)).starts).toBe(1);
  });

  it("채점 자식에는 NODE_OPTIONS·응시 인증값을 넘기지 않는다", () => {
    expect(graderEnv({ NODE_OPTIONS: "--require x", OPENAI_API_KEY: "k", CODEX_HOME: "h", SystemRoot: "C:\\Windows", TEMP: "t", PATH: "p" })).toEqual({ SystemRoot: "C:\\Windows", TEMP: "t" });
  });

  it("닫기 시작하면 기다리던 요청은 실행하지 않고, 닫힌 장부로 다시 연 창구도 실행하지 않는다", async () => {
    const { dir, desk, ledgerPath, marker } = await setup();
    await drop(dir, { ...marker, requestId: "1111111111111111" });
    await drop(dir, { ...marker, requestId: "2222222222222222" });
    const pending = desk.processPending();
    const closing = desk.close();
    await pending;
    await closing;
    const ledger = await readLedger(ledgerPath);
    expect(ledger.starts).toBeLessThanOrEqual(1);
    expect(ledger.complete).toBe(true);
    const again = new PublicDesk({ workspace: dir, marker, variant, ledgerPath, runMs: 20_000 });
    await drop(dir, { ...marker, requestId: "3333333333333333" });
    await again.processPending();
    const after = await readLedger(ledgerPath);
    expect(after.starts).toBe(ledger.starts);
    expect(after.complete).toBe(true);
  });

  it("요청함의 이상한 항목(폴더)이 다른 요청을 막지 않고, 실행기가 던지면 영수증을 실행기 장애로 남긴다", async () => {
    const { dir, desk, ledgerPath, marker } = await setup(true, async () => { throw new Error("gone"); });
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(dir, MARKER_DIR, REQUESTS_DIR, "0000000000000000.json"), { recursive: true });
    await drop(dir, { ...marker, requestId: "4444444444444444" });
    expect(await desk.processPending()).toBe(1);
    await desk.close();
    const ledger = await readLedger(ledgerPath);
    expect(ledger).toMatchObject({ complete: true, starts: 1 });
    expect(ledger.receipts[0]).toMatchObject({ status: "runner_error" });
  });

  it("장부의 모양·순서·짝이 어긋나면 손상이고 완전하지 않다", async () => {
    const outside = await makeTemp("aq-practice-ledger3-");
    made.push(outside);
    const path = join(outside, "l.jsonl");
    const open = { kind: "open", examId: "e", item: "ledger", suiteVersion: "1.0.0", at: "t" };
    const start = (seq: number, requestId: string) => ({ kind: "start", seq, requestId, at: "t" });
    const end = (seq: number, requestId: string, over: Record<string, unknown> = {}) => ({ kind: "end", seq, requestId, examId: "e", item: "ledger", suiteVersion: "1.0.0", publicVersion: "1.0.0", sourceFingerprint: "s", inputFingerprint: "i", startedAt: "t", endedAt: "t", status: "done", passed: 3, total: 3, publicPassed: 3, publicTotal: 3, regressionPassed: 0, regressionTotal: 0, regressionInvalid: 0, cases: ["p1", "p2", "p3"].map((name) => ({ name, source: "public", status: "pass" })), ...over });
    const close = { kind: "close", at: "t" };
    const write = (lines: unknown[]) => writeFile(path, lines.map((line) => (line === "null" ? "null" : JSON.stringify(line))).join("\n") + "\n");
    await write([open, start(1, "a"), end(1, "a"), close]);
    expect(await readLedger(path)).toMatchObject({ complete: true, damaged: false });
    for (const lines of [
      [open, "null", close],
      [open, end(1, "a"), close],
      [open, start(1, "a"), end(1, "b"), close],
      [open, start(1, "a"), start(1, "b"), end(1, "a"), close],
      [open, start(1, "a"), end(1, "a", { item: "queue" }), close],
      [open, start(1, "a"), close, end(1, "a")],
      [open, start(1, "a"), end(1, "a"), end(1, "a"), close],
      [open, start(1, "a"), end(1, "a", { cases: [], passed: 0, total: 0, publicPassed: 0, publicTotal: 0 }), close],
      [open, start(1, "a"), end(1, "a", { passed: 1 }), close],
      [open, start(1, "a"), end(1, "a", { cases: [null] }), close],
      [open, start(1, "a"), end(1, "a", { publicVersion: "9.9.9" }), close],
      [open, start(1, "a"), end(1, "a", { cases: [{ name: "r", source: "regression", status: "pass" }], passed: 1, total: 1, publicPassed: 0, publicTotal: 0, regressionPassed: 1, regressionTotal: 1 }), close],
    ]) {
      await write(lines);
      expect((await readLedger(path)).complete, JSON.stringify(lines).slice(0, 120)).toBe(false);
    }
    await write([open, start(1, "a"), end(1, "a"), start(2, "b"), close]);
    expect(await readLedger(path)).toMatchObject({ complete: false, interrupted: 1 });
  });

  it("응답 파일만 사라진 요청은 창구가 다음 처리 때 장부로 응답을 다시 써서 기다리던 응시자가 받는다", async () => {
    const { dir, desk, ledgerPath, marker } = await setup();
    await drop(dir, { ...marker, requestId: "6666666666666666" });
    await desk.processPending();
    await rm(join(dir, MARKER_DIR, "responses", "6666666666666666.json"));
    await desk.processPending();
    const response = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(join(dir, MARKER_DIR, "responses", "6666666666666666.json"), "utf8")));
    expect(response).toMatchObject({ status: "done", seq: 1 });
    expect((await readLedger(ledgerPath)).starts).toBe(1);
  });

  it("영수증은 있는데 응답만 끊긴 요청을 다시 내면 실행하지 않고 같은 응답을 돌려준다", async () => {
    const { dir, desk, ledgerPath, marker } = await setup();
    const body = { ...marker, requestId: "5555555555555555" };
    await drop(dir, body);
    await desk.processPending();
    await rm(join(dir, MARKER_DIR, "responses", "5555555555555555.json"));
    const again = new PublicDesk({ workspace: dir, marker, variant, ledgerPath, runMs: 20_000 });
    await drop(dir, body);
    await again.processPending();
    const response = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(join(dir, MARKER_DIR, "responses", "5555555555555555.json"), "utf8")));
    expect(response).toMatchObject({ status: "done", seq: 1 });
    expect((await readLedger(ledgerPath)).starts).toBe(1);
  });
});
