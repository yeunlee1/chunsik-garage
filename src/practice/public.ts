// 2교시 공식 공개 시험 요청: 응시자 쪽 요청(문항 폴더의 요청함·응답함)과 감독자 쪽 접수·실행·풀이 폴더 밖 영수증 장부와 그 검증
import { createHash, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import { appendFile, isHeldError, mkdir, readdir, readFile, realpath, rename, writeFile } from "../state/held.ts";
import { isItemKey, type PracticeItemKey } from "./item-keys.ts";
import { implementationFiles, runCases, type CaseStatus, type RunnerCase } from "./runner.ts";
import { snapshotAllowed } from "./submission.ts";
import { MARKER_DIR, REGRESSION_FILE, SUITE, type ItemSpec, type PublicCase, type Variant } from "./suite.ts";
import { SUITE_VERSION } from "./types.ts";

export const REQUESTS_DIR = "requests";
/** 창구가 열려 있는 동안 작업 폴더의 표식 폴더에 두는 표시(문항 표식·실제 경로·창구 프로세스) */
export const DESK_FILE = "desk.json";

interface DeskMark {
  open: boolean;
  itemToken: string;
  root: string;
  pid: number;
}

/** 같은 경로인지(대소문자·구분자를 맞춰 견준다) */
const samePath = (a: string, b: string): boolean => {
  const norm = (path: string): string => path.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};

/** 프로세스가 있는지(권한이 없어도 있으면 참) */
const processExists = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** 이 작업 폴더의 창구가 지금 열려 있고 이 문항의 것인지. 표식을 복사한 다른 폴더나 닫힌 창구면 거짓이다 */
async function deskOpen(root: string, marker: ItemMarker): Promise<boolean> {
  try {
    const mark = JSON.parse(await readFile(join(root, MARKER_DIR, DESK_FILE), "utf8")) as DeskMark;
    if (mark?.open !== true || mark.itemToken !== marker.itemToken || typeof mark.pid !== "number" || typeof mark.root !== "string") return false;
    if (!samePath(await realpath(root), mark.root)) return false;
    return processExists(mark.pid);
  } catch {
    return false;
  }
}
export const RESPONSES_DIR = "responses";
const REQUEST_ID = /^[0-9a-f]{16}$/;
/** 공개 시험 한 번의 시간 한도와 사례 하나의 한도 */
export const PUBLIC_RUN_MS = 60_000;
export const PUBLIC_CASE_MS = 10_000;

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
  status: "done" | "rejected" | "closed" | "error";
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
  // 창구가 열린 지금 문항의 폴더에서만 요청을 쓴다(지난 문항·복사한 폴더·인도 전에는 쓰지 않는다)
  if (found === null || !(await deskOpen(found.root, found.marker))) return { status: "not_in_exam" };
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

/** 영수증의 실행 결과: done(공개 사례를 모두 실행), invalid_submission(제출 폴더를 읽지 못해 실행 안 함), runner_error(실행기 장애로 결과가 온전하지 않음) */
export type ReceiptStatus = "done" | "invalid_submission" | "runner_error";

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
      status: ReceiptStatus;
      passed: number;
      total: number;
      publicPassed: number;
      publicTotal: number;
      regressionPassed: number;
      regressionTotal: number;
      regressionInvalid: number;
      /** 응답에 돌려준 사례별 결과(응답 복구와 재계산 근거) */
      cases: PublicCaseResult[];
    }
  | { kind: "close"; at: string };

export type ReceiptLine = Extract<LedgerLine, { kind: "end" }>;

export interface LedgerState {
  /** 열림·닫힘이 있고, 모든 줄의 모양·순서·짝이 맞고, 모든 시작에 끝이 있다 */
  complete: boolean;
  opened: boolean;
  closed: boolean;
  starts: number;
  receipts: ReceiptLine[];
  /** 끝이 없는 시작(실행 시작 뒤 결과가 끊긴 요청) */
  interrupted: number;
  /** 모양·순서·짝이 맞지 않는 줄이 있었다 */
  damaged: boolean;
  /** 마지막 줄의 순번(끝이 있는 시작 가운데 마지막) */
  lastEndedSeq: number | null;
  /** 끊긴 시작 가운데 가장 늦은 순번 */
  lastInterruptedSeq: number | null;
}

const isStr = (value: unknown): value is string => typeof value === "string";
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

const CASE_STATUSES = ["pass", "fail", "timeout", "error", "skipped"];

/** 영수증의 사례별 결과와 합계가 서로 맞는지(실제로 실행한 수를 증명하는지) */
function consistentEnd(line: Record<string, unknown>): boolean {
  const cases = line.cases as unknown[];
  if (!cases.every((entry) => typeof entry === "object" && entry !== null && isStr((entry as PublicCaseResult).name) && ["public", "regression"].includes((entry as PublicCaseResult).source) && CASE_STATUSES.includes((entry as PublicCaseResult).status))) return false;
  const list = cases as PublicCaseResult[];
  const pass = (source?: string) => list.filter((entry) => entry.status === "pass" && (source === undefined || entry.source === source)).length;
  const of = (source: string) => list.filter((entry) => entry.source === source).length;
  if (line.status === "invalid_submission") return list.length === 0 && line.passed === 0 && line.total === 0;
  if (line.status === "done" && (list.length === 0 || of("public") === 0 || list.some((entry) => entry.status === "error" || entry.status === "skipped"))) return false;
  return (
    line.total === list.length && line.passed === pass() && line.publicTotal === of("public") && line.publicPassed === pass("public") && line.regressionTotal === of("regression") && line.regressionPassed === pass("regression")
  );
}

function validEnd(line: Record<string, unknown>): boolean {
  return (
    isCount(line.seq) && isStr(line.requestId) && isStr(line.examId) && isItemKey(line.item) && isStr(line.suiteVersion) && isStr(line.publicVersion) && isStr(line.sourceFingerprint) &&
    isStr(line.inputFingerprint) && isStr(line.startedAt) && isStr(line.endedAt) && ["done", "invalid_submission", "runner_error"].includes(line.status as string) &&
    [line.passed, line.total, line.publicPassed, line.publicTotal, line.regressionPassed, line.regressionTotal, line.regressionInvalid].every(isCount) && Array.isArray(line.cases) && consistentEnd(line)
  );
}

/**
 * 영수증 장부를 읽어 검증한다. 첫 줄은 열림(기대한 시험·문항·버전), 시작은 순번·요청 번호가 겹치지 않고 차례로 늘며, 끝은 앞의 같은 순번·요청 번호의 시작에만 한 번 붙고,
 * 시험·문항·버전이 열림과 같고, 닫힘 뒤에는 줄이 없어야 한다. 하나라도 어긋나면 손상이다.
 */
export async function readLedger(path: string, expect?: { examId: string; item: PracticeItemKey }): Promise<LedgerState> {
  const empty: LedgerState = { complete: false, opened: false, closed: false, starts: 0, receipts: [], interrupted: 0, damaged: false, lastEndedSeq: null, lastInterruptedSeq: null };
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    // 지금 읽지 못한 장부를 없는 것으로 채점하지 않는다
    if (isHeldError(error)) throw error;
    return empty;
  }
  const state = { ...empty, receipts: [] as ReceiptLine[] };
  let damaged = false;
  let open: Extract<LedgerLine, { kind: "open" }> | null = null;
  const starts = new Map<number, string>();
  const ended = new Set<number>();
  const requestIds = new Set<string>();
  let lastSeq = 0;
  const raws = text.split("\n").filter((raw) => raw.trim() !== "");
  for (const [index, raw] of raws.entries()) {
    let line: Record<string, unknown> | null = null;
    try {
      const value: unknown = JSON.parse(raw);
      line = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
      line = null;
    }
    if (line === null || state.closed) {
      damaged = true;
      continue;
    }
    if (line.kind === "open") {
      if (index !== 0 || !isStr(line.examId) || !isItemKey(line.item) || !isStr(line.suiteVersion) || (expect !== undefined && (line.examId !== expect.examId || line.item !== expect.item))) damaged = true;
      else open = line as Extract<LedgerLine, { kind: "open" }>;
      continue;
    }
    if (open === null) {
      damaged = true;
      continue;
    }
    if (line.kind === "start") {
      if (!isCount(line.seq) || !isStr(line.requestId) || line.seq !== lastSeq + 1 || requestIds.has(line.requestId)) {
        damaged = true;
        continue;
      }
      lastSeq = line.seq;
      starts.set(line.seq, line.requestId);
      requestIds.add(line.requestId);
      continue;
    }
    if (line.kind === "end") {
      if (!validEnd(line) || starts.get(line.seq as number) !== line.requestId || ended.has(line.seq as number) || line.examId !== open.examId || line.item !== open.item || line.suiteVersion !== open.suiteVersion || line.publicVersion !== open.suiteVersion) {
        damaged = true;
        continue;
      }
      ended.add(line.seq as number);
      state.receipts.push(line as unknown as ReceiptLine);
      continue;
    }
    if (line.kind === "close") {
      state.closed = true;
      continue;
    }
    damaged = true;
  }
  const interrupted = [...starts.keys()].filter((seq) => !ended.has(seq));
  state.opened = open !== null;
  state.starts = starts.size;
  state.interrupted = interrupted.length;
  state.damaged = damaged;
  state.lastEndedSeq = ended.size === 0 ? null : Math.max(...ended);
  state.lastInterruptedSeq = interrupted.length === 0 ? null : Math.max(...interrupted);
  state.complete = state.opened && state.closed && state.interrupted === 0 && !damaged;
  return state;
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
  caseMs?: number;
  tmpRoot?: string;
  /** 시험에서 실행기를 바꿔 끼울 때 쓴다 */
  run?: typeof runCases;
}

const responseOf = (receipt: ReceiptLine): PublicResponse => ({
  requestId: receipt.requestId,
  status: receipt.status === "done" ? "done" : receipt.status === "invalid_submission" ? "rejected" : "error",
  reason: receipt.status === "done" ? (receipt.regressionInvalid > 0 ? "regression_cases_skipped" : null) : receipt.status,
  seq: receipt.seq,
  passed: receipt.passed,
  total: receipt.total,
  cases: receipt.cases,
});

/**
 * 감독자 쪽 공개 시험 창구. 열린 문항의 요청만 한 번씩 접수하고, 지금 소스와 입력을 복사해 정비소 원본 공개 사례와 응시자 회귀 사례를 실행한다.
 * 실행 전에 장부에 시작을, 끝나면 영수증을 적고 응답함으로 결과를 돌려준다. 닫기 시작한 뒤의 요청은 실행하지 않는다. 처리 중 오류는 던지지 않는다.
 */
export class PublicDesk {
  private readonly spec: ItemSpec;
  private readonly trusted: PublicCase[];
  private open = true;
  private seq = 0;
  private readonly handled = new Set<string>();
  private readonly ends = new Map<string, ReceiptLine>();
  private loop: NodeJS.Timeout | null = null;
  private busy: Promise<number> | null = null;
  private closing: Promise<void> | null = null;
  /** 창구 표시 쓰기의 차례(열기·닫기 쓰기가 겹치지 않게 한다) */
  private marks: Promise<void> = Promise.resolve();
  private ready: Promise<void>;

  constructor(private readonly options: DeskOptions) {
    this.spec = SUITE[options.marker.item];
    this.trusted = this.spec.publicCases(options.variant);
    this.ready = this.restore().catch(() => {
      this.open = false;
    });
  }

  /** 끊겼다 다시 연 창구면 장부에서 처리한 요청·순번·영수증과 닫힘을 되살리고, 처음이면 열림을 적는다 */
  private async restore(): Promise<void> {
    await mkdir(dirname(this.options.ledgerPath), { recursive: true });
    const marker = this.options.marker;
    const state = await readLedger(this.options.ledgerPath, { examId: marker.examId, item: marker.item });
    if (!state.opened && !state.damaged) {
      const exists = await readFile(this.options.ledgerPath).then(
        () => true,
        (error: unknown) => {
          if (isHeldError(error)) throw error;
          return false;
        },
      );
      if (!exists) {
        const open: LedgerLine = { kind: "open", examId: marker.examId, item: marker.item, suiteVersion: SUITE_VERSION, at: new Date().toISOString() };
        await appendFile(this.options.ledgerPath, `${JSON.stringify(open)}\n`);
        return;
      }
    }
    // 열림이 없거나 손상된 장부는 이어 쓰지 않는다. 닫힌 장부는 닫힌 채로 둔다
    if (!state.opened || state.damaged || state.closed) this.open = false;
    const text = await readFile(this.options.ledgerPath, "utf8");
    for (const raw of text.split("\n")) {
      try {
        const line = JSON.parse(raw) as LedgerLine | null;
        if (line?.kind === "start" && typeof line.requestId === "string") {
          this.handled.add(line.requestId);
          this.seq = Math.max(this.seq, Number(line.seq) || 0);
        }
      } catch {
        // 손상은 readLedger가 판단했다
      }
    }
    for (const receipt of state.receipts) this.ends.set(receipt.requestId, receipt);
  }

  private dir(name: string): string {
    return join(this.options.workspace, MARKER_DIR, name);
  }

  private async respond(response: PublicResponse): Promise<void> {
    try {
      await mkdir(this.dir(RESPONSES_DIR), { recursive: true });
      await writeAtomic(join(this.dir(RESPONSES_DIR), `${response.requestId}.json`), `${JSON.stringify(response)}\n`);
    } catch {
      // 응답을 못 써도 장부가 근거다
    }
  }

  /** 지금 요청함에 있는 요청을 차례로 처리하고 처리한(응답한) 수를 돌려준다. 거절하지 않는다 */
  async processPending(): Promise<number> {
    if (this.busy !== null) return this.busy;
    this.busy = this.drain()
      .catch(() => 0)
      .finally(() => {
        this.busy = null;
      });
    return this.busy;
  }

  private async drain(): Promise<number> {
    await this.ready;
    // 영수증은 있는데 응답이 없는 요청(응답 쓰기가 끊긴 것)은 다시 실행하지 않고 장부의 결과로 응답을 다시 쓴다
    for (const receipt of this.ends.values()) {
      try {
        await readFile(join(this.dir(RESPONSES_DIR), `${receipt.requestId}.json`));
      } catch {
        await this.respond(responseOf(receipt));
      }
    }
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
        const value: unknown = JSON.parse(await readFile(path, "utf8"));
        request = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
        await rm(path, { force: true });
      } catch {
        // 폴더 같은 이상한 항목은 건너뛰고 다른 요청을 처리한다
        continue;
      }
      if (!REQUEST_ID.test(requestId) || request === null || request.requestId !== requestId) continue;
      count++;
      if (this.handled.has(requestId)) {
        // 이미 처리한 요청: 영수증이 있으면 같은 응답을 다시 쓴다(응답만 끊긴 경우), 실행은 다시 하지 않는다
        const receipt = this.ends.get(requestId);
        if (receipt !== undefined) await this.respond(responseOf(receipt));
        continue;
      }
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
    const base = { kind: "end" as const, seq, requestId, examId: this.options.marker.examId, item: this.options.marker.item, suiteVersion: SUITE_VERSION, publicVersion: SUITE_VERSION, startedAt };
    const finishWith = async (end: ReceiptLine): Promise<PublicResponse> => {
      await appendFile(this.options.ledgerPath, `${JSON.stringify(end)}\n`);
      this.ends.set(requestId, end);
      return responseOf(end);
    };
    const zero = { passed: 0, total: 0, publicPassed: 0, publicTotal: 0, regressionPassed: 0, regressionTotal: 0, regressionInvalid: 0, cases: [] as PublicCaseResult[] };
    const allowed = [...implementationFiles(this.spec), REGRESSION_FILE];
    const snapshot = await snapshotAllowed(this.options.workspace, allowed);
    if (snapshot.status !== "ok") return finishWith({ ...base, ...zero, sourceFingerprint: "-", inputFingerprint: "-", endedAt: new Date().toISOString(), status: "invalid_submission" });
    const bodies = Object.fromEntries(snapshot.entries.map(({ entry, body }) => [entry.path, body]));
    const implementation: Record<string, Buffer> = {};
    for (const path of implementationFiles(this.spec)) if (bodies[path]) implementation[path] = bodies[path]!;
    const regression = parseRegression(this.spec, bodies[REGRESSION_FILE] ?? null);
    const cases: RunnerCase[] = [...this.trusted, ...regression.cases];
    const fingerprints = { sourceFingerprint: sourceFingerprint(this.spec, bodies), inputFingerprint: fingerprintOf({ [REGRESSION_FILE]: bodies[REGRESSION_FILE] ?? null }) };
    const run = this.options.run ?? runCases;
    let report: Awaited<ReturnType<typeof runCases>>;
    try {
      report = await run({ spec: this.spec, variant: this.options.variant, implementation, cases, perCaseMs: this.options.caseMs ?? PUBLIC_CASE_MS, totalMs: this.options.runMs ?? PUBLIC_RUN_MS, tmpRoot: this.options.tmpRoot });
    } catch {
      return finishWith({ ...base, ...zero, ...fingerprints, endedAt: new Date().toISOString(), status: "runner_error" });
    }
    const results: PublicCaseResult[] = report.results.map((result, index) => ({ name: result.name, source: index < this.trusted.length ? "public" : "regression", status: result.status }));
    const incomplete = report.infrastructureError || results.some((result) => result.status === "skipped");
    return finishWith({
      ...base,
      ...fingerprints,
      endedAt: new Date().toISOString(),
      status: incomplete ? "runner_error" : "done",
      passed: report.passed,
      total: report.total,
      publicPassed: results.filter((result) => result.source === "public" && result.status === "pass").length,
      publicTotal: this.trusted.length,
      regressionPassed: results.filter((result) => result.source === "regression" && result.status === "pass").length,
      regressionTotal: regression.cases.length,
      regressionInvalid: regression.invalid,
      cases: results,
    });
  }

  /** 창구 열림 표시를 쓰고 요청함을 주기적으로 본다. 닫는 중이면 열지 않는다 */
  async start(pollMs = 200): Promise<void> {
    if (this.loop !== null || this.closing !== null) return;
    await this.markInOrder(true);
    if (this.closing !== null) return;
    this.loop = setInterval(() => {
      void this.processPending();
    }, pollMs);
  }

  /**
   * 창구 표시를 차례로 쓴다. 차례가 왔을 때 닫기가 시작됐으면 열림 대신 닫힘을 쓴다.
   * 닫기 쓰기는 늘 앞선 쓰기가 끝난 뒤에 하므로 마지막 표시는 닫힘이다(열기 쓰기가 닫기 쓰기보다 늦게 끝나 열림이 남던 경합을 막는다)
   */
  private markInOrder(open: boolean): Promise<void> {
    const step = this.marks.then(() => this.writeMark(open && this.closing === null));
    this.marks = step.catch(() => undefined);
    return step;
  }

  /** 창구 열림 표시를 쓴다(닫으면 open이 거짓이다) */
  private async writeMark(open: boolean): Promise<void> {
    const mark: DeskMark = { open, itemToken: this.options.marker.itemToken, root: await realpath(this.options.workspace), pid: process.pid };
    await mkdir(this.dir(""), { recursive: true });
    const temp = join(this.dir(""), `${DESK_FILE}.${randomBytes(4).toString("hex")}.tmp`);
    await writeFile(temp, JSON.stringify(mark));
    await rename(temp, join(this.dir(""), DESK_FILE));
  }

  /**
   * 새 요청을 닫는다. 들어오는 즉시 새 실행을 막고, 진행 중인 실행은 끝까지 기다린 뒤, 남은 요청에는 닫힘으로 답하고 장부에 닫힘을 적는다.
   */
  close(): Promise<void> {
    this.closing ??= this.closeOnce();
    return this.closing;
  }

  private async closeOnce(): Promise<void> {
    this.open = false;
    if (this.loop !== null) clearInterval(this.loop);
    this.loop = null;
    await this.markInOrder(false).catch(() => undefined);
    await this.ready;
    if (this.busy !== null) await this.busy;
    await this.processPending();
    const state = await readLedger(this.options.ledgerPath, { examId: this.options.marker.examId, item: this.options.marker.item });
    if (state.opened && !state.closed) {
      const close: LedgerLine = { kind: "close", at: new Date().toISOString() };
      await appendFile(this.options.ledgerPath, `${JSON.stringify(close)}\n`).catch(() => undefined);
    }
  }
}
