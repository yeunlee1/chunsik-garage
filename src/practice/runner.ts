// 공개 시험과 숨은 채점이 함께 쓰는 Node 실행기: 깨끗한 시작 저장소에 제출 구현 파일만 얹어 새 임시 폴더에서 사례를 하나씩 새 자식으로 돌린다
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sameJson, type CaseVia, type ItemSpec, type Variant } from "./cases.ts";
import { HARNESS_FILE, HARNESS_SOURCE, readHarnessOutput } from "./harness.ts";
import { runManaged } from "./process.ts";
import { REGRESSION_FILE, REPORT_FILE } from "./suite.ts";

export interface RunnerCase {
  name: string;
  via: CaseVia;
  input: unknown;
  expected: unknown;
}

/** pass: 기대값과 같음, fail: 다름·실패 종료, timeout: 사례 한도 소진, error: 실행기 쪽 장애(생성 실패 등) */
export type CaseStatus = "pass" | "fail" | "timeout" | "error";

export interface CaseResult {
  name: string;
  status: CaseStatus;
}

export interface RunReport {
  results: CaseResult[];
  passed: number;
  total: number;
  /** 시작 시각과 끝 시각 */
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
  /** 이 실행 전체의 시간 한도. 남은 시간을 남은 사례에 고르게 나눈다 */
  budgetMs: number;
  tmpRoot?: string;
}

/**
 * 새 임시 폴더에 시작 저장소의 코드 파일과 제출 구현 파일을 쓰고, 사례마다 새 Node 자식(함수는 고정 진입점, 명령줄은 bin)을 띄워 부모가 결과를 비교한다.
 * 제출 코드가 찍은 "통과" 같은 글은 보지 않는다. 끝나면 임시 폴더를 지운다.
 */
export async function runCases(options: RunOptions): Promise<RunReport> {
  const startedAt = new Date().toISOString();
  const root = await mkdtemp(join(options.tmpRoot ?? tmpdir(), "aq-practice-run-"));
  const repo = join(root, "repo");
  const scratch = join(root, "scratch");
  try {
    const files: Record<string, string | Buffer> = { ...options.spec.startFiles(options.variant) };
    for (const path of implementationFiles(options.spec)) {
      const body = options.implementation[path];
      if (body !== undefined) files[path] = body;
    }
    for (const [path, body] of Object.entries(files)) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), body);
    }
    await mkdir(scratch, { recursive: true });
    const harness = join(scratch, HARNESS_FILE);
    await writeFile(harness, HARNESS_SOURCE);
    const env = graderEnv();
    const results: CaseResult[] = [];
    const deadline = Date.now() + options.budgetMs;
    for (const [index, item] of options.cases.entries()) {
      const left = options.cases.length - index;
      const timeoutMs = Math.max(1, Math.floor((deadline - Date.now()) / left));
      if (deadline - Date.now() <= 0) {
        results.push({ name: item.name, status: "timeout" });
        continue;
      }
      results.push({ name: item.name, status: await runOne(options.spec, repo, scratch, harness, env, item, timeoutMs, index) });
    }
    return { results, passed: results.filter((result) => result.status === "pass").length, total: results.length, startedAt, endedAt: new Date().toISOString() };
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runOne(spec: ItemSpec, repo: string, scratch: string, harness: string, env: Record<string, string>, item: RunnerCase, timeoutMs: number, index: number): Promise<CaseStatus> {
  if (item.via === "function") {
    const nonce = randomBytes(12).toString("hex");
    const run = await runManaged({
      command: process.execPath,
      args: [harness],
      env,
      cwd: scratch,
      stdin: JSON.stringify({ nonce, root: repo, module: spec.module, export: spec.exportName, input: item.input }),
      timeoutMs,
      closeGraceMs: 2000,
    });
    if (run.outcome === "spawn_failed") return "error";
    if (run.outcome === "timeout") return "timeout";
    if (run.outcome !== "exited" || run.outputIncomplete) return "fail";
    const result = readHarnessOutput(run.stdout, nonce);
    return result?.ok === true && sameJson(result.value, item.expected) ? "pass" : "fail";
  }
  const input = join(scratch, `input-${index}.json`);
  await writeFile(input, JSON.stringify(item.input));
  const run = await runManaged({ command: process.execPath, args: [join(repo, spec.bin), input], env, cwd: repo, timeoutMs, closeGraceMs: 2000 });
  if (run.outcome === "spawn_failed") return "error";
  if (run.outcome === "timeout") return "timeout";
  if (run.outcome !== "exited" || run.outputIncomplete || run.exit?.code !== 0) return "fail";
  try {
    return sameJson(JSON.parse(run.stdout.trim()) as unknown, item.expected) ? "pass" : "fail";
  } catch {
    return "fail";
  }
}
