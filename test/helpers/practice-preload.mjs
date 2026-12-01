// 시험 전용 사전 로드(node --import): 묶은 aq.mjs를 돌릴 때 Windows 확인창과 Codex 실행 파일만 가짜로 바꾸고, Node 자신 말고 그 밖의 바깥 실행(spawn·spawnSync·execFile·execFileSync·exec·execSync)은 막는다. 어느 프로세스에 실렸는지와 띄운 것을 기록한다. 배포물에는 넣지 않는다
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const norm = (value) => String(value).replace(/\//g, "\\").toLowerCase();
const node = norm(process.execPath);
const codexExe = norm(process.env.AQ_TEST_CODEX_EXE ?? "");
const fakeCodex = process.env.AQ_TEST_FAKE_CODEX ?? "";
const answer = process.env.AQ_TEST_DIALOG ?? "No";
// 기록 경로는 이 사전 로드의 주소(?log=)에서 먼저 읽는다. 환경 변수가 빠진 자식에 사전 로드만 이어져도 실린 사실이 남는다
const log = new URL(import.meta.url).searchParams.get("log") ?? process.env.AQ_TEST_SPAWN_LOG ?? "";
const write = (entry) => {
  if (log !== "") appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
};

// 이 사전 로드가 실린 프로세스(감독자에는 이어지고 채점 자식에는 이어지지 않아야 한다)
write({ kind: "loaded", script: basename(process.argv[1] ?? ""), sub: process.argv.slice(2, 4).join(" ") });

const blocked = () => Object.assign(new Error("blocked in practice package test"), { code: "EACCES" });

/** 띄울 것을 정한다: Node는 그대로, Codex는 가짜 Codex로, 확인창은 정해 둔 답으로. 그 밖은 막는다 */
function route(command, args, options) {
  const name = norm(command);
  if (name === node) {
    write({ kind: "node", script: basename(String(args[0] ?? "")) });
    return { command, args, options };
  }
  if (codexExe !== "" && name === codexExe) {
    write({ kind: "codex", sub: String(args.find((arg) => !String(arg).startsWith("-")) ?? "") });
    return { command: process.execPath, args: [fakeCodex, ...args], options };
  }
  if (name.endsWith("\\windowspowershell\\v1.0\\powershell.exe")) {
    write({ kind: "dialog" });
    // 가짜 확인창 자식에는 사전 로드를 넘기지 않는다
    return { command: process.execPath, args: ["-e", `process.stdout.write(${JSON.stringify(answer)})`], options: { ...options, shell: false, env: { ...(options.env ?? process.env), NODE_OPTIONS: "" } } };
  }
  write({ kind: "blocked", command: basename(String(command)) });
  return null;
}

const wrap = (original) =>
  function routed(command, args, options) {
    if (!Array.isArray(args)) {
      options = args;
      args = [];
    }
    const target = route(command, args, options ?? {});
    if (target === null) throw blocked();
    return original.call(this, target.command, target.args, target.options);
  };

childProcess.spawn = wrap(childProcess.spawn);
childProcess.spawnSync = wrap(childProcess.spawnSync);
childProcess.execFile = wrap(childProcess.execFile);
childProcess.execFileSync = wrap(childProcess.execFileSync);
// 셸 명령은 모두 막는다
childProcess.exec = function exec() {
  write({ kind: "blocked", command: "exec" });
  throw blocked();
};
childProcess.execSync = function execSync() {
  write({ kind: "blocked", command: "execSync" });
  throw blocked();
};
syncBuiltinESMExports();
