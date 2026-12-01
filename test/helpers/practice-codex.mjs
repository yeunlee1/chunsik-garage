// 2교시 시험용 가짜 Codex CLI. --version·app-server(JSON-RPC)·exec(JSONL)를 흉내 내고 받은 인수를 기록한다. 실제 모델·통신은 없다
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const scenario = JSON.parse(process.env.AQ_FAKE_CODEX ?? "{}");
if (process.env.AQ_FAKE_CODEX_LOG) appendFileSync(process.env.AQ_FAKE_CODEX_LOG, `${JSON.stringify(args)}\n`);
const sub = args.find((arg) => !arg.startsWith("--"));

if (sub === undefined && args.includes("--version")) {
  process.stdout.write(`codex-cli ${scenario.version ?? "0.172.0"}\n`);
  process.exit(0);
}

if (sub === "app-server") {
  if (scenario.appServer === "crash") process.exit(3);
  const rl = createInterface({ input: process.stdin });
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  if (scenario.appServer === "skip-init") {
    // 초기화 답 없이 설정·관리 답부터 보낸다
    send({ id: 1, result: { config: scenario.config ?? {} } });
    send({ id: 2, result: { requirements: null } });
  }
  rl.on("line", (line) => {
    const message = JSON.parse(line);
    if (scenario.nullLine && message.method === "initialize") process.stdout.write("null\n");
    if (message.method === "initialize" && scenario.appServer !== "skip-init") send({ id: message.id, result: scenario.initResult ?? { userAgent: "fake" } });
    else if (message.method === "config/read") send({ id: message.id, result: { config: scenario.config ?? {} } });
    else if (message.method === "configRequirements/read") send(scenario.requirementsError ? { id: message.id, error: { code: -1, message: "denied" } } : { id: message.id, result: scenario.requirementsResult ?? { requirements: scenario.requirements ?? null } });
  });
  rl.on("close", () => process.exit(scenario.exitCode ?? 0));
} else if (sub === "exec") {
  let prompt = "";
  process.stdin.on("data", (chunk) => (prompt += chunk));
  process.stdin.on("end", () => {
    const dir = args[args.indexOf("--cd") + 1];
    const mode = scenario.exec ?? "normal";
    if (mode === "early-exit") process.exit(1);
    const out = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
    out({ type: "thread.started", thread_id: scenario.threadId ?? "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000" });
    if (mode === "broken") process.stdout.write("{not json\n");
    if (mode === "odd-lines") process.stdout.write('null\n[1,2]\n{"no_type":true}\n');
    out({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "SECRET-AGENT-TEXT" } });
    process.stderr.write("SECRET-AGENT-TEXT\n");
    out({ type: "turn.started" });
    if (dir) writeFileSync(join(dir, "SOLVED.txt"), prompt.length > 0 ? "solved" : "empty");
    out({ type: "item.completed", item: { id: "i1", type: "file_change", changes: [{ path: "SOLVED.txt", kind: "add" }] } });
    if (mode === "fail") {
      out({ type: "turn.failed", error: { message: "quota" } });
      process.exit(1);
    }
    out({ type: "turn.completed", usage: { input_tokens: 1200, cached_input_tokens: 300, output_tokens: 450 } });
    if (mode === "null-tail") process.stdout.write("null");
    process.exit(0);
  });
} else {
  process.stderr.write(`fake codex: unknown args ${JSON.stringify(args)}\n`);
  process.exit(2);
}
