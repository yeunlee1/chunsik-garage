// 시험 전용 사전 로드(node --import): 묶은 aq.mjs를 돌릴 때 Windows 확인창과 Codex 실행 파일만 가짜로 바꾸고, Node 자신 말고 그 밖의 바깥 실행은 막는다. 배포물에는 넣지 않는다
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const norm = (value) => String(value).replace(/\//g, "\\").toLowerCase();
const node = norm(process.execPath);
const codexExe = norm(process.env.AQ_TEST_CODEX_EXE ?? "");
const fakeCodex = process.env.AQ_TEST_FAKE_CODEX ?? "";
const answer = process.env.AQ_TEST_DIALOG ?? "No";
const log = process.env.AQ_TEST_SPAWN_LOG ?? "";
const original = childProcess.spawn;

childProcess.spawn = function spawn(command, args, options) {
  if (!Array.isArray(args)) {
    options = args;
    args = [];
  }
  const name = norm(command);
  const note = (kind) => {
    if (log !== "") appendFileSync(log, `${JSON.stringify({ kind, pid: process.pid })}\n`);
  };
  if (name === node) {
    note("node");
    return original.call(this, command, args, options);
  }
  if (codexExe !== "" && name === codexExe) {
    note("codex");
    return original.call(this, process.execPath, [fakeCodex, ...args], options);
  }
  if (name.endsWith("\\windowspowershell\\v1.0\\powershell.exe")) {
    note("dialog");
    return original.call(this, process.execPath, ["-e", `process.stdout.write(${JSON.stringify(answer)})`], { ...options, shell: false });
  }
  note("blocked");
  throw Object.assign(new Error("blocked in practice package test"), { code: "EACCES" });
};
syncBuiltinESMExports();
