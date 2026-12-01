// 제출 코드의 함수를 새 Node 자식에서 부르는 고정 CommonJS 진입점과 그 출력 읽기(묶음에 동적 가져오기를 두지 않으려고 글로 써서 실행한다)
export const HARNESS_FILE = "aq-harness.cjs";
const RESULT_TAG = "AQRESULT:";

/**
 * 표준 입력으로 { nonce, root, module, export, input }을 받아 root의 모듈을 require하고 함수 결과를 표준 출력의 표시 줄로 쓴다.
 * 표시 줄은 부모가 준 일회용 값(nonce)을 담아, 제출 코드가 찍은 글과 섞여도 부모가 자기 줄만 고른다.
 */
export const HARNESS_SOURCE = `"use strict";
const path = require("path");
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { raw += chunk; });
process.stdin.on("end", () => {
  let job;
  try { job = JSON.parse(raw); } catch (error) { process.exit(3); }
  const nonce = String(job.nonce);
  let result;
  try {
    const target = require(path.resolve(job.root, job.module));
    const fn = target && target[job.export];
    if (typeof fn !== "function") result = { ok: false, error: "missing_export" };
    else result = { ok: true, value: fn(job.input) };
  } catch (error) {
    result = { ok: false, error: (error && error.name) || "Error" };
  }
  let text;
  try { text = JSON.stringify(result); } catch (error) { text = JSON.stringify({ ok: false, error: "unserializable" }); }
  if (text === undefined) text = JSON.stringify({ ok: false, error: "unserializable" });
  process.stdout.write("\\n" + ${JSON.stringify(RESULT_TAG)} + nonce + ":" + text + "\\n", () => process.exit(0));
});
`;

export interface HarnessJob {
  nonce: string;
  root: string;
  module: string;
  export: string;
  input: unknown;
}

export type HarnessResult = { ok: true; value: unknown } | { ok: false; error: string };

/** 표준 출력에서 이 nonce의 마지막 결과 줄을 찾는다. 없거나 풀리지 않으면 null이다 */
export function readHarnessOutput(stdout: string, nonce: string): HarnessResult | null {
  const tag = `${RESULT_TAG}${nonce}:`;
  const lines = stdout.split(/\r?\n/).filter((line) => line.startsWith(tag));
  if (lines.length !== 1) return null;
  try {
    const parsed = JSON.parse(lines[0]!.slice(tag.length)) as { ok?: unknown; value?: unknown; error?: unknown };
    if (parsed.ok === true) return "value" in parsed ? { ok: true, value: parsed.value } : { ok: false, error: "no_value" };
    if (parsed.ok === false && typeof parsed.error === "string") return { ok: false, error: parsed.error };
    return null;
  } catch {
    return null;
  }
}
