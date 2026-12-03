// 2교시 시험용으로 문항 폴더의 함수(고정 진입점 자식 또는 같은 프로세스)와 명령줄을 실행해 기대값과 비교한다
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HARNESS_FILE, HARNESS_SOURCE, readHarnessOutput } from "../../src/practice/harness.ts";
import { sameJson, type ItemSpec } from "../../src/practice/suite.ts";

const scratch = mkdtempSync(join(tmpdir(), "aq-practice-run-"));
const harnessPath = join(scratch, HARNESS_FILE);
writeFileSync(harnessPath, HARNESS_SOURCE);

/** 고정 진입점을 둔 임시 폴더. 이 도우미를 쓰는 시험 파일이 끝날 때 지운다 */
export const harnessScratch = scratch;

export interface CaseLike {
  via: "function" | "cli";
  input: unknown;
  expected: unknown;
}

/** 고정 진입점 자식으로 함수를 부른다 */
export function callFunction(root: string, spec: ItemSpec, input: unknown): unknown {
  const nonce = randomBytes(8).toString("hex");
  const run = spawnSync(process.execPath, [harnessPath], {
    input: JSON.stringify({ nonce, root, module: spec.module, export: spec.exportName, input }),
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  const result = readHarnessOutput(run.stdout ?? "", nonce);
  return result?.ok === true ? result.value : undefined;
}

/** 같은 프로세스에서 함수를 부른다(빠른 대량 확인용). 부를 때마다 모듈을 새로 읽는다 */
export function callFunctionInProcess(root: string, spec: ItemSpec, input: unknown): unknown {
  const path = resolve(root, spec.module);
  const require = createRequire(path);
  delete require.cache[path];
  try {
    const value = (require(path) as Record<string, (input: unknown) => unknown>)[spec.exportName]!(structuredClone(input));
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return undefined;
  }
}

/** 명령줄을 실행해 표준 출력의 JSON을 돌려준다. 실패하면 undefined다 */
export function callCli(root: string, spec: ItemSpec, input: unknown): unknown {
  const file = join(mkdtempSync(join(scratch, "in-")), "input.json");
  writeFileSync(file, JSON.stringify(input));
  const run = spawnSync(process.execPath, [join(root, spec.bin), file], { cwd: root, encoding: "utf8", timeout: 10_000, windowsHide: true });
  if (run.status !== 0) return undefined;
  try {
    return JSON.parse(run.stdout.trim()) as unknown;
  } catch {
    return undefined;
  }
}

export function passes(root: string, spec: ItemSpec, item: CaseLike, mode: "harness" | "inprocess" = "harness"): boolean {
  const actual = item.via === "cli" ? callCli(root, spec, item.input) : mode === "harness" ? callFunction(root, spec, item.input) : callFunctionInProcess(root, spec, item.input);
  return sameJson(actual, item.expected);
}
