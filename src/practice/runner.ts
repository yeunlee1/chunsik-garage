// 공개 시험과 숨은 채점이 함께 쓰는 Node 실행기: 사례마다 깨끗한 시작 저장소에 제출 구현 파일만 얹은 새 임시 폴더를 만들고 새 Node 자식으로 돌려 부모가 비교한다
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HELD_WAIT_MS, mkdir, rm, waitingUpTo, writeFile } from "../state/held.ts";
import { sameJson, type CaseVia, type ItemSpec, type Variant } from "./cases.ts";
import { HARNESS_FILE, HARNESS_SOURCE, readHarnessOutput } from "./harness.ts";
import { runManaged, type ManagedResult } from "./process.ts";
import { REGRESSION_FILE, REPORT_FILE } from "./suite.ts";

export interface RunnerCase {
  name: string;
  via: CaseVia;
  input: unknown;
  expected: unknown;
}

/** pass: 기대값과 같음, fail: 제출 코드 탓의 실패, timeout: 사례 한도 소진, error: 실행기 쪽 장애(생성 실패·출력 불완전·미회수), skipped: 마감이 지나 시작하지 못함 */
export type CaseStatus = "pass" | "fail" | "timeout" | "error" | "skipped";

/** fail의 까닭(재계산 근거) */
export type CaseDetail = "mismatch" | "exit_code" | "output_limit" | "no_result" | null;

export interface CaseResult {
  name: string;
  status: CaseStatus;
  detail: CaseDetail;
}

export interface RunReport {
  results: CaseResult[];
  passed: number;
  total: number;
  /** 실행기 장애(error)가 하나라도 있었다 */
  infrastructureError: boolean;
  startedAt: string;
  endedAt: string;
}

/** 제출에서 구현으로 얹는 파일(회귀 사례·완료 보고는 실행 대상이 아니다) */
export const implementationFiles = (spec: ItemSpec): string[] => spec.allowedFiles.filter((path) => path !== REGRESSION_FILE && path !== REPORT_FILE);

/** 채점 자식에 주는 환경. 응시 CLI의 인증값·NODE_OPTIONS를 물려주지 않는다 */
export function graderEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR"]) {
    const value = source[key];
    if (typeof value === "string" && value !== "") env[key] = value;
  }
  return env;
}

export interface RunOptions {
  spec: ItemSpec;
  variant: Variant;
  /** 제출(또는 지금 소스)의 구현 파일 바이트. 없는 파일은 시작 저장소의 것을 쓴다 */
  implementation: Record<string, Buffer>;
  cases: readonly RunnerCase[];
  /** 사례 하나의 고정 한도. 다른 사례 수가 이 시간을 바꾸지 않는다 */
  perCaseMs: number;
  /** 전체 마감(선택). 남은 시간이 사례 한도보다 적으면 그 사례부터 시작하지 않고 skipped다 */
  totalMs?: number;
  tmpRoot?: string;
  /** 시험에서 자식 실행을 바꿔 끼울 때 쓴다 */
  run?: typeof runManaged;
}

/**
 * 사례마다 새 임시 폴더에 시작 저장소의 코드 파일과 제출 구현 파일을 쓰고(앞 사례가 남긴 파일의 영향을 받지 않게), 새 Node 자식(함수는 고정 진입점, 명령줄은 bin)을 띄워 부모가 결과를 비교한다.
 * 제출 코드가 찍은 "통과" 같은 글은 보지 않는다. 끝나면 임시 폴더를 지운다. 던지지 않고, 준비 실패는 그 사례의 error로 남긴다.
 */
export async function runCases(options: RunOptions): Promise<RunReport> {
  const startedAt = new Date().toISOString();
  const files: Record<string, string | Buffer> = { ...options.spec.startFiles(options.variant) };
  for (const path of implementationFiles(options.spec)) {
    const body = options.implementation[path];
    if (body !== undefined) files[path] = body;
  }
  const env = graderEnv();
  const results: CaseResult[] = [];
  const deadline = options.totalMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + options.totalMs;
  for (const item of options.cases) {
    // 사례마다 같은 한도를 준다. 남은 시간이 한도보다 적으면 깎아서 돌리지 않고 시작하지 않은 것(skipped)으로 둔다
    if (deadline - Date.now() < options.perCaseMs) {
      results.push({ name: item.name, status: "skipped", detail: null });
      continue;
    }
    results.push({ name: item.name, ...(await runOne(options, files, env, item, options.perCaseMs)) });
  }
  return {
    results,
    passed: results.filter((result) => result.status === "pass").length,
    total: results.length,
    infrastructureError: results.some((result) => result.status === "error"),
    startedAt,
    endedAt: new Date().toISOString(),
  };
}

/** 실행 결과를 사례 상태로: 생성 실패·출력 불완전·미회수는 실행기 장애, 시간 초과는 timeout, 출력 한도·종료 코드·불일치는 제출 탓의 실패 */
function judge(run: ManagedResult): { status: CaseStatus; detail: CaseDetail } | null {
  if (run.outcome === "spawn_failed" || run.outputIncomplete || run.unreaped || run.outcome === "callback_error" || run.outcome === "cancelled" || run.stdinError !== null) return { status: "error", detail: null };
  if (run.outcome === "timeout") return { status: "timeout", detail: null };
  if (run.outcome === "output_limit" || run.truncated) return { status: "fail", detail: "output_limit" };
  if (run.exit?.code !== 0) return { status: "fail", detail: "exit_code" };
  return null;
}

async function runOne(options: RunOptions, files: Record<string, string | Buffer>, env: Record<string, string>, item: RunnerCase, timeoutMs: number): Promise<{ status: CaseStatus; detail: CaseDetail }> {
  const run = options.run ?? runManaged;
  let root: string | null = null;
  try {
    root = await mkdtemp(join(options.tmpRoot ?? tmpdir(), "aq-practice-run-"));
    const repo = join(root, "repo");
    const scratch = join(root, "scratch");
    for (const [path, body] of Object.entries(files)) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), body);
    }
    await mkdir(scratch, { recursive: true });
    if (item.via === "function") {
      const harness = join(scratch, HARNESS_FILE);
      await writeFile(harness, HARNESS_SOURCE);
      const nonce = randomBytes(12).toString("hex");
      const result = await run({
        command: process.execPath,
        args: [harness],
        env,
        cwd: scratch,
        stdin: JSON.stringify({ nonce, root: repo, module: options.spec.module, export: options.spec.exportName, input: item.input }),
        timeoutMs,
        closeGraceMs: 2000,
      });
      const verdict = judge(result);
      if (verdict !== null) return verdict;
      const output = readHarnessOutput(result.stdout, nonce);
      if (output === null) return { status: "fail", detail: "no_result" };
      return output.ok && sameJson(output.value, item.expected) ? { status: "pass", detail: null } : { status: "fail", detail: "mismatch" };
    }
    const input = join(scratch, "input.json");
    await writeFile(input, JSON.stringify(item.input));
    const result = await run({ command: process.execPath, args: [join(repo, options.spec.bin), input], env, cwd: repo, timeoutMs, closeGraceMs: 2000 });
    const verdict = judge(result);
    if (verdict !== null) return verdict;
    try {
      return sameJson(JSON.parse(result.stdout.trim()) as unknown, item.expected) ? { status: "pass", detail: null } : { status: "fail", detail: "mismatch" };
    } catch {
      return { status: "fail", detail: "no_result" };
    }
  } catch {
    return { status: "error", detail: null };
  } finally {
    const made = root;
    if (made !== null) await waitingUpTo(HELD_WAIT_MS, () => rm(made, { recursive: true, force: true })).catch(() => undefined);
  }
}
