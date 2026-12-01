// 2교시 공식 공개 시험 요청: 응시자 쪽 요청(문항 폴더의 요청함·응답함)과 감독자 쪽 접수·실행·풀이 폴더 밖 영수증 장부
import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import { isItemKey, type PracticeItemKey } from "./item-keys.ts";
import { runCases, implementationFiles, type CaseStatus, type RunnerCase } from "./runner.ts";
import { snapshotAllowed } from "./submission.ts";
import { MARKER_DIR, PUBLIC_CASES_FILE, REGRESSION_FILE, SUITE, type ItemSpec, type PublicCase, type Variant } from "./suite.ts";
import { SUITE_VERSION } from "./types.ts";

export const REQUESTS_DIR = "requests";
export const RESPONSES_DIR = "responses";
const REQUEST_ID = /^[0-9a-f]{16}$/;
/** 공개 시험 한 번의 시간 한도 */
export const PUBLIC_RUN_MS = 60_000;

/** 문항 폴더의 표식(.aq-practice/item.json). 감독자가 문항을 인도할 때 쓴다 */
export interface ItemMarker {
  examId: string;
  item: PracticeItemKey;
  /** 이 문항 인도의 일회용 값. 지난 문항의 요청을 가려낸다 */
  itemToken: string;
}

export interface PublicCaseResult {
  name: string;
  source: "public" | "regression";
  status: CaseStatus;
}

export interface PublicResponse {
  requestId: string;
  status: "done" | "rejected" | "closed";
  reason: string | null;
  /** 영수증 순번(실행한 요청만) */
  seq: number | null;
  passed: number;
  total: number;
  cases: PublicCaseResult[];
}

const writeAtomic = async (path: string, text: string): Promise<void> => {
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, text);
  await rename(temporary, path);
};

const isMarker = (value: unknown): value is ItemMarker => {
  const marker = value as ItemMarker | null;
  return typeof marker === "object" && marker !== null && typeof marker.examId === "string" && isItemKey(marker.item) && typeof marker.itemToken === "string" && marker.itemToken !== "";
};

/** 지금 폴더부터 위로 올라가며 문항 표식을 찾는다. 없으면 null이다 */
export async function findMarker(cwd: string): Promise<{ root: string; marker: ItemMarker } | null> {
  let current = cwd;
  for (;;) {
    try {
      const value: unknown = JSON.parse(await readFile(join(current, MARKER_DIR, "item.json"), "utf8"));
      if (isMarker(value)) return { root: current, marker: value };
      return null;
    } catch {
      // 이 폴더에는 없다
    }
    const up = dirname(current);
    if (up === current || parse(current).root === current) return null;
    current = up;
  }
}

export type ClientOutcome = { status: "answered"; response: PublicResponse } | { status: "not_in_exam" | "timeout" };

export interface ClientOptions {
  cwd: string;
  timeoutMs?: number;
  pollMs?: number;
}

/**
 * 응시자 쪽 `aq practice public`. 문항 폴더의 요청함에 요청을 다 쓴 뒤 이름을 바꿔 내고 응답함을 기다린다.
 * 요청에는 시험·문항·일회용 값·요청 번호만 담는다. 경로·명령·점수는 받지 않으며 감독자 장부에 접근하지 않는다.
 */
export async function requestPublic(options: ClientOptions): Promise<ClientOutcome> {
  const found = await findMarker(options.cwd);
  if (found === null) return { status: "not_in_exam" };
  const requestId = randomBytes(8).toString("hex");
  const requests = join(found.root, MARKER_DIR, REQUESTS_DIR);
  await mkdir(requests, { recursive: true });
  const body = { examId: found.marker.examId, item: found.marker.item, itemToken: found.marker.itemToken, requestId, at: new Date().toISOString() };
  await writeAtomic(join(requests, `${requestId}.json`), `${JSON.stringify(body)}\n`);
  const deadline = Date.now() + (options.timeoutMs ?? PUBLIC_RUN_MS + 30_000);
  const responsePath = join(found.root, MARKER_DIR, RESPONSES_DIR, `${requestId}.json`);
  for (;;) {
    try {
      const response = JSON.parse(await readFile(responsePath, "utf8")) as PublicResponse;
      if (response.requestId === requestId) return { status: "answered", response };
    } catch {
      // 아직 없다
    }
    if (Date.now() >= deadline) return { status: "timeout" };
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 200));
  }
}

/** 장부 한 줄 */
export type LedgerLine =
  | { kind: "open"; examId: string; item: PracticeItemKey; suiteVersion: string; at: string }
  | { kind: "start"; seq: number; requestId: string; at: string }
  | {
      kind: "end";
      seq: number;
      requestId: string;
      examId: string;
      item: PracticeItemKey;
      suiteVersion: string;
      publicVersion: string;
      sourceFingerprint: string;
      inputFingerprint: string;
      startedAt: string;
      endedAt: string;
      status: "done" | "invalid_submission";
      passed: number;
      total: number;
      publicPassed: number;
      publicTotal: number;
      regressionPassed: number;
      regressionTotal: number;
      regressionInvalid: number;
    }
  | { kind: "close"; at: string };

export type ReceiptLine = Extract<LedgerLine, { kind: "end" }>;

export interface LedgerState {
  /** 열림과 닫힘이 있고 모든 시작에 끝이 있다 */
  complete: boolean;
  opened: boolean;
  closed: boolean;
  starts: number;
  receipts: ReceiptLine[];
  /** 끝이 없는 시작(실행 시작 뒤 결과가 끊긴 요청) */
  interrupted: number;
  /** 풀리지 않는 줄이 있었다 */
  damaged: boolean;
}

/** 영수증 장부를 읽어 완전성을 판단한다 */
export async function readLedger(path: string): Promise<LedgerState> {
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch {
    return { complete: false, opened: false, closed: false, starts: 0, receipts: [], interrupted: 0, damaged: false };
  }
  const lines: LedgerLine[] = [];
  let damaged = false;
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    try {
      lines.push(JSON.parse(raw) as LedgerLine);
    } catch {
      damaged = true;
    }
  }
  const startSeqs = new Set(lines.filter((line) => line.kind === "start").map((line) => (line as { seq: number }).seq));
  const receipts = lines.filter((line): line is ReceiptLine => line.kind === "end");
  const ended = new Set(receipts.map((line) => line.seq));
  const interrupted = [...startSeqs].filter((seq) => !ended.has(seq)).length;
  const opened = lines[0]?.kind === "open";
  const closed = lines.some((line) => line.kind === "close");
  return { complete: opened && closed && interrupted === 0 && !damaged, opened, closed, starts: startSeqs.size, receipts, interrupted, damaged };
}

const fingerprintOf = (files: Record<string, Buffer | null>): string => {
  const hash = createHash("sha256");
  for (const path of Object.keys(files).sort()) {
    const body = files[path] ?? null;
    hash.update(`${path}\0${body === null ? "-" : body.length}\0`);
    if (body !== null) hash.update(body);
  }
  return hash.digest("hex");
};

/** 구현 파일(없으면 없음)의 지문. 공개 시험 영수증과 제출 고정본을 이것으로 맞댄다 */
export function sourceFingerprint(spec: ItemSpec, files: Record<string, Buffer | null | undefined>): string {
  return fingerprintOf(Object.fromEntries(implementationFiles(spec).map((path) => [path, files[path] ?? null])));
}

/** 응시자가 더한 회귀 사례를 공개 형식으로 거른다. 계약 밖 입력·모양이 다른 것은 실행하지 않고 센다 */
export function parseRegression(spec: ItemSpec, body: Buffer | null): { cases: PublicCase[]; invalid: number } {
  if (body === null) return { cases: [], invalid: 0 };
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    return { cases: [], invalid: 1 };
  }
  const raw = (value as { cases?: unknown } | null)?.cases;
  if (!Array.isArray(raw)) return { cases: [], invalid: 1 };
  const cases: PublicCase[] = [];
  let invalid = 0;
  for (const item of raw as Partial<PublicCase>[]) {
    const ok = typeof item?.name === "string" && (item.via === "function" || item.via === "cli") && "input" in item && "expected" in item && spec.validInput(item.input, item.via);
    if (ok) cases.push({ name: item.name!, via: item.via!, input: item.input, expected: item.expected });
    else invalid++;
  }
  return { cases, invalid };
}

export interface DeskOptions {
  workspace: string;
  marker: ItemMarker;
  variant: Variant;
  /** 풀이 폴더 밖의 영수증 장부(JSONL) */
  ledgerPath: string;
  runMs?: number;
  tmpRoot?: string;
}

/**
 * 감독자 쪽 공개 시험 창구. 열린 문항의 요청만 한 번씩 접수하고, 지금 소스와 입력을 복사해 정비소 원본 공개 사례와 응시자 회귀 사례를 실행한다.
 * 실행 전에 장부에 시작을, 끝나면 영수증을 적고 응답함으로 결과를 돌려준다. 닫힌 뒤의 요청은 실행하지 않는다.
 */
export class PublicDesk {
  private readonly spec: ItemSpec;
  private readonly trusted: PublicCase[];
  private open = true;
  private seq = 0;
  private readonly handled = new Set<string>();
  private loop: NodeJS.Timeout | null = null;
  private busy: Promise<number> | null = null;
  private ready: Promise<void>;

  constructor(private readonly options: DeskOptions) {
    this.spec = SUITE[options.marker.item];
    this.trusted = this.spec.publicCases(options.variant);
    this.ready = this.restore();
  }

  /** 끊겼다 다시 연 창구면 장부에서 처리한 요청과 순번을 되살리고, 처음이면 열림을 적는다 */
  private async restore(): Promise<void> {
    await mkdir(dirname(this.options.ledgerPath), { recursive: true });
    const state = await readLedger(this.options.ledgerPath);
    if (!state.opened) {
      const open: LedgerLine = { kind: "open", examId: this.options.marker.examId, item: this.options.marker.item, suiteVersion: SUITE_VERSION, at: new Date().toISOString() };
      await appendFile(this.options.ledgerPath, `${JSON.stringify(open)}\n`);
      return;
    }
    const text = await readFile(this.options.ledgerPath, "utf8");
    for (const raw of text.split("\n")) {
      try {
        const line = JSON.parse(raw) as LedgerLine;
        if (line.kind === "start") {
          this.handled.add(line.requestId);
          this.seq = Math.max(this.seq, line.seq);
        }
      } catch {
        // 깨진 줄은 readLedger가 센다
      }
    }
  }

  private dir(name: string): string {
    return join(this.options.workspace, MARKER_DIR, name);
  }

  private async respond(response: PublicResponse): Promise<void> {
    await mkdir(this.dir(RESPONSES_DIR), { recursive: true });
    await writeAtomic(join(this.dir(RESPONSES_DIR), `${response.requestId}.json`), `${JSON.stringify(response)}\n`);
  }

  /** 지금 요청함에 있는 요청을 차례로 처리하고 처리한(응답한) 수를 돌려준다 */
  async processPending(): Promise<number> {
    if (this.busy !== null) return this.busy;
    this.busy = this.drain().finally(() => {
      this.busy = null;
    });
    return this.busy;
  }

  private async drain(): Promise<number> {
    await this.ready;
    let names: string[];
    try {
      names = (await readdir(this.dir(REQUESTS_DIR))).filter((name) => name.endsWith(".json")).sort();
    } catch {
      return 0;
    }
    let count = 0;
    for (const name of names) {
      const path = join(this.dir(REQUESTS_DIR), name);
      const requestId = name.slice(0, -".json".length);
      let request: Record<string, unknown> | null = null;
      try {
        request = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      } catch {
        request = null;
      }
      await rm(path, { force: true });
      if (!REQUEST_ID.test(requestId) || request === null || request.requestId !== requestId) continue;
      count++;
      if (this.handled.has(requestId)) continue;
      this.handled.add(requestId);
      const empty = { requestId, seq: null, passed: 0, total: 0, cases: [] };
      if (!this.open) {
        await this.respond({ ...empty, status: "closed", reason: "item_closed" });
        continue;
      }
      const marker = this.options.marker;
      if (request.examId !== marker.examId || request.item !== marker.item || request.itemToken !== marker.itemToken) {
        await this.respond({ ...empty, status: "rejected", reason: "stale_item" });
        continue;
      }
      await this.respond(await this.execute(requestId));
    }
    return count;
  }

  private async execute(requestId: string): Promise<PublicResponse> {
    const seq = ++this.seq;
    const startedAt = new Date().toISOString();
    const start: LedgerLine = { kind: "start", seq, requestId, at: startedAt };
    await appendFile(this.options.ledgerPath, `${JSON.stringify(start)}\n`);
    const allowed = [...implementationFiles(this.spec), REGRESSION_FILE];
    const snapshot = await snapshotAllowed(this.options.workspace, allowed);
    const base = {
      kind: "end" as const,
      seq,
      requestId,
      examId: this.options.marker.examId,
      item: this.options.marker.item,
      suiteVersion: SUITE_VERSION,
      publicVersion: SUITE_VERSION,
      startedAt,
    };
    if (snapshot.status !== "ok") {
      const end: LedgerLine = { ...base, sourceFingerprint: "-", inputFingerprint: "-", endedAt: new Date().toISOString(), status: "invalid_submission", passed: 0, total: 0, publicPassed: 0, publicTotal: 0, regressionPassed: 0, regressionTotal: 0, regressionInvalid: 0 };
      await appendFile(this.options.ledgerPath, `${JSON.stringify(end)}\n`);
      return { requestId, status: "rejected", reason: snapshot.status, seq, passed: 0, total: 0, cases: [] };
    }
    const bodies = Object.fromEntries(snapshot.entries.map(({ entry, body }) => [entry.path, body]));
    const implementation: Record<string, Buffer> = {};
    for (const path of implementationFiles(this.spec)) if (bodies[path]) implementation[path] = bodies[path]!;
    const regression = parseRegression(this.spec, bodies[REGRESSION_FILE] ?? null);
    const cases: RunnerCase[] = [...this.trusted, ...regression.cases];
    const report = await runCases({ spec: this.spec, variant: this.options.variant, implementation, cases, budgetMs: this.options.runMs ?? PUBLIC_RUN_MS, tmpRoot: this.options.tmpRoot });
    const results: PublicCaseResult[] = report.results.map((result, index) => ({ name: result.name, source: index < this.trusted.length ? "public" : "regression", status: result.status }));
    const publicPassed = results.filter((result) => result.source === "public" && result.status === "pass").length;
    const regressionPassed = results.filter((result) => result.source === "regression" && result.status === "pass").length;
    const end: LedgerLine = {
      ...base,
      sourceFingerprint: sourceFingerprint(this.spec, bodies),
      inputFingerprint: fingerprintOf({ [REGRESSION_FILE]: bodies[REGRESSION_FILE] ?? null }),
      endedAt: new Date().toISOString(),
      status: "done",
      passed: report.passed,
      total: report.total,
      publicPassed,
      publicTotal: this.trusted.length,
      regressionPassed,
      regressionTotal: regression.cases.length,
      regressionInvalid: regression.invalid,
    };
    await appendFile(this.options.ledgerPath, `${JSON.stringify(end)}\n`);
    return { requestId, status: "done", reason: regression.invalid > 0 ? "regression_cases_skipped" : null, seq, passed: report.passed, total: report.total, cases: results };
  }

  /** 요청함을 주기적으로 본다 */
  start(pollMs = 200): void {
    if (this.loop !== null) return;
    this.loop = setInterval(() => {
      void this.processPending();
    }, pollMs);
  }

  /**
   * 새 요청을 닫는다. 진행 중인 실행은 끝까지 기다리고, 닫힌 뒤 남은 요청에는 닫힘으로 답한 뒤 장부에 닫힘을 적는다.
   */
  async close(): Promise<void> {
    if (this.loop !== null) clearInterval(this.loop);
    this.loop = null;
    if (this.busy !== null) await this.busy.catch(() => 0);
    this.open = false;
    await this.processPending();
    const close: LedgerLine = { kind: "close", at: new Date().toISOString() };
    await appendFile(this.options.ledgerPath, `${JSON.stringify(close)}\n`);
  }

  /** 공개 사례 원본 파일의 이름(안내용) */
  static readonly publicCasesFile = PUBLIC_CASES_FILE;
}
