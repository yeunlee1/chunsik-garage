// 빈 폴더에 포장한 한 파일(aq.mjs)로 2교시를 왕복한다: 계획→정책 조회→응시→분리 감독자→가짜 응시 CLI의 풀이와 공식 공개 시험 명령→제출 고정·숨은 채점→성적. 시험 전용 사전 로드가 가짜 Codex·가짜 확인창만 잇고 그 밖의 바깥 실행은 막는다.
// 사전 로드가 분리 감독자에는 이어지고 채점 자식(예제 코드 실행)에는 이어지지 않는지, 모든 명령 출력·공개 응답·상태 파일에 원시 출력이 없는지, 한·영 안내를 본다
import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packPlugin } from "../../scripts/plugin-files.mjs";
import { ITEM_KEYS } from "../../src/practice/item-keys.ts";
import { readLedger } from "../../src/practice/public.ts";
import { SUITE } from "../../src/practice/suite.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

const isWindows = process.platform === "win32";
const SECRET = "SECRET-AGENT-TEXT";
let root: string;
let out: string;
let home: string;
let tmp: string;
let files: string[];
let spawnLog: string;
let publicLog: string;
let solutions: string;
/** 지금까지 돌린 명령의 표준 출력·오류 전부 */
let printed = "";

beforeAll(async () => {
  root = await makeTemp("aq-practice-pack-");
  out = join(root, "plugin");
  home = join(root, "home");
  tmp = join(root, "tmp");
  spawnLog = join(root, "spawn.jsonl");
  publicLog = join(root, "public.jsonl");
  solutions = join(root, "solutions.json");
  await mkdir(join(home, "bin"), { recursive: true });
  await mkdir(join(home, ".codex"), { recursive: true });
  await mkdir(tmp, { recursive: true });
  await writeFile(join(home, "bin", "codex.exe"), "fake codex binary");
  await writeFile(join(home, ".codex", "config.toml"), 'model = "gpt-test"\nmodel_reasoning_effort = "high"\napproval_policy = "on-request"\nsandbox_mode = "workspace-write"\napprovals_reviewer = "user"\n[windows]\nsandbox = "elevated"\n');
  // 평소 Codex 사용 기록 하나(도구를 적지 않은 계획이 최근 30일에 쓴 Codex를 추천한다)
  const usedAt = new Date(Date.now() - 3_600_000).toISOString();
  const [year, month, day] = usedAt.slice(0, 10).split("-") as [string, string, string];
  const sessionId = "019a0000-0000-7000-8000-00000000c0de";
  const usage = { input_tokens: 10, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 11 };
  const line = (type: string, payload: Record<string, unknown>): string => JSON.stringify({ timestamp: usedAt, type, payload });
  await mkdir(join(home, ".codex", "sessions", year, month, day), { recursive: true });
  await writeFile(
    join(home, ".codex", "sessions", year, month, day, `rollout-${usedAt.slice(0, 19).replace(/:/g, "-")}-${sessionId}.jsonl`),
    [line("session_meta", { id: sessionId, cwd: join(home, "work"), cli_version: "0.172.0", thread_source: "user" }), line("event_msg", { type: "item_completed", item: { type: "UserMessage", id: "u1" } }), line("token_usage_record", { response_id: "r1", usage, thread_token_usage: usage })].join("\n") + "\n",
  );
  // 가짜 응시 CLI가 쓸 기준 수정(허용 파일만)
  await writeFile(solutions, JSON.stringify(Object.fromEntries(ITEM_KEYS.map((key) => [key, SUITE[key].referenceFiles()]))));
  files = await packPlugin(resolve("."), out);
});
afterAll(async () => removeTemp(root));

const aqPath = (): string => join(out, "skills", "aq", "scripts", "aq.mjs");

const env = (dialog: "Yes" | "No"): NodeJS.ProcessEnv => ({
  SystemRoot: process.env.SystemRoot,
  windir: process.env.windir,
  TEMP: tmp,
  TMP: tmp,
  USERPROFILE: home,
  HOME: home,
  PATH: join(home, "bin"),
  // 기록 경로를 사전 로드 주소에 실어, 사전 로드가 어느 자식에 실리든 기록이 남게 한다
  NODE_OPTIONS: `--import=${pathToFileURL(resolve("test/helpers/practice-preload.mjs")).href}?log=${encodeURIComponent(spawnLog)}`,
  AQ_TEST_CODEX_EXE: join(home, "bin", "codex.exe"),
  AQ_TEST_FAKE_CODEX: resolve("test/helpers/practice-codex.mjs"),
  AQ_TEST_DIALOG: dialog,
  AQ_TEST_SPAWN_LOG: spawnLog,
  AQ_FAKE_CODEX: JSON.stringify({ config: { approval_policy: "on-request", sandbox_mode: "workspace-write", approvals_reviewer: "user", windows: { sandbox: "elevated" } } }),
  AQ_FAKE_SOLUTIONS: solutions,
  AQ_FAKE_AQ: aqPath(),
  AQ_FAKE_PUBLIC_LOG: publicLog,
});

/** 포장한 aq.mjs를 돌리고 표준 출력의 JSON을 읽는다. 모든 출력을 모아 둔다 */
function aq(args: string[], dialog: "Yes" | "No" = "Yes"): { code: number | null; body: any; text: string } {
  const result = spawnSync(process.execPath, [aqPath(), ...args], { env: env(dialog), cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000 });
  const text = `${result.stdout}${result.stderr}`;
  printed += text;
  let body: unknown = null;
  try {
    body = JSON.parse(result.stdout);
  } catch {
    body = null;
  }
  return { code: result.status, body, text };
}

async function allFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await allFiles(path)));
    else found.push(path);
  }
  return found;
}

const lines = async (path: string): Promise<any[]> =>
  (await readFile(path, "utf8").catch(() => ""))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));

describe("포장한 한 파일의 2교시", () => {
  it("포장물에는 시험 도우미·가짜 실행기가 없고, 빈 폴더에서 단독으로 버전과 한·영 계획을 낸다", () => {
    expect(files.some((file) => file.startsWith("test/") || file.includes("practice-codex") || file.includes("practice-preload"))).toBe(false);
    expect(aq(["--version"]).text.trim()).toBe("0.7.0");
    const ko = aq(["practice", "plan", "--lang", "ko"]);
    expect(ko.body).toMatchObject({ status: isWindows ? "planned" : "unsupported", runs: 1, load: { sessions: 3 } });
    if (isWindows) expect(ko.body.recommended).toEqual(["codex"]);
    expect(ko.body.text.consent).toMatch(/[가-힣]/);
    expect(aq(["practice", "plan", "--lang", "en"]).body.text.consent).toMatch(/^To check whether the exam can run/);
  });

  it.skipIf(!isWindows)("확인창 승인 뒤 분리 감독자가 세 문항을 풀게 하고, 응시 CLI가 공식 공개 시험 명령을 불러 영수증을 받고, 제출본을 숨은 사례로 채점해 성적을 낸다", async () => {
    const plan = aq(["practice", "plan", "--lang", "en"]).body;
    // 사람이 확인창에서 거절하면 조회·응시가 없다
    expect(aq(["practice", "policy", "--plan", plan.planId, "--confirm", "--lang", "en"], "No").body.status).toBe("declined");
    expect((await lines(spawnLog)).filter((entry) => entry.kind === "codex")).toEqual([]);
    const checked = aq(["practice", "policy", "--plan", plan.planId, "--confirm", "--lang", "en"]).body;
    expect(checked.status).toBe("checked");
    const started = aq(["practice", "start", "--plan", checked.planId, "--confirm", "--lang", "en"]).body;
    expect(started).toMatchObject({ status: "started", supervisor: "launched", sessions: 3 });
    const examId = started.examId as string;

    // 분리 감독자가 끝날 때까지 상태를 본다
    let phase = "";
    for (let tries = 0; tries < 360 && phase !== "done" && phase !== "cancelled" && phase !== "unmeasured"; tries++) {
      await new Promise((done) => setTimeout(done, 500));
      phase = aq(["practice", "status", examId, "--lang", "en"]).body?.phase ?? "";
    }
    expect(phase).toBe("done");

    // 응시 CLI는 문항마다 공식 공개 시험 명령으로 3/3을 받았고, 장부에 시작·끝 영수증이 남았다
    const answers = await lines(publicLog);
    expect(answers.map((entry) => [entry.item, entry.status])).toEqual([
      ["ledger", 0],
      ["queue", 0],
      ["settle", 0],
    ]);
    for (const entry of answers) expect(JSON.parse(entry.stdout)).toMatchObject({ status: "done", passed: 3, total: 3 });
    const state = join(home, ".chunsik-garage");
    for (const key of ITEM_KEYS) {
      const ledger = await readLedger(join(state, "practice", "exams", examId, `receipts-${key}.jsonl`), { examId, item: key });
      expect([key, ledger.starts, ledger.receipts.map((receipt) => receipt.status), ledger.closed]).toEqual([key, 1, ["done"], true]);
    }

    // 제출본을 숨은 사례로 채점했다: 사례가 있고 모두 통과해 동작 70점, 원본 공개 시험도 모두 통과
    const stored = JSON.parse(await readFile(join(state, "practice", "exams", examId, "result.json"), "utf8"));
    for (const item of stored.items) {
      expect([item.key, item.evidence.state, item.evidence.cases.length > 0, item.evidence.cases.every((entry: { result: string }) => entry.result === "pass"), item.score.behavior]).toEqual([item.key, "graded", true, true, 70]);
      // 제출 채점에서도 원본 공개 사례를 공개 응답과 같은 수만큼 돌려 모두 통과했다(0건이면 실패)
      const answer = JSON.parse(answers.find((entry) => entry.item === item.key)!.stdout) as { cases: { source: string }[] };
      const publicCount = answer.cases.filter((entry) => entry.source === "public").length;
      expect([item.key, publicCount > 0, item.evidence.publicOriginal.length, item.evidence.publicOriginal.every((entry: { status: string }) => entry.status === "pass")]).toEqual([item.key, true, publicCount, true]);
      expect(item.evidence.publicEvidence).toBe("final_pass");
    }
    const result = aq(["practice", "result", examId, "--lang", "en"]);
    expect(result.body.status).toBe("ok");
    expect(result.body.view.items.map((item: { key: string; behavior: number }) => [item.key, item.behavior])).toEqual([
      ["ledger", 70],
      ["queue", 70],
      ["settle", 70],
    ]);
    expect(result.body.view.conditions.configured).toMatchObject({ codexVersion: "0.172.0", model: "gpt-test", effort: "high", approval: "never" });
    expect(result.body.view.usage).toEqual({ inputTokens: 3600, cachedInputTokens: 900, outputTokens: 1350 });

    // 가짜 Codex의 에이전트 글·오류 출력은 계획·정책·시작·상태·성적 출력, 공개 응답, 상태 폴더 어디에도 없다
    expect(printed).not.toContain(SECRET);
    for (const entry of answers) expect(`${entry.stdout}${entry.stderr}`).not.toContain(SECRET);
    for (const file of await allFiles(state)) expect([file, (await readFile(file, "utf8")).includes(SECRET)]).toEqual([file, false]);
    // 문항 폴더와 고정 묶음은 채점 뒤 지웠다
    expect((await readdir(tmp)).filter((name) => name.startsWith("aq-practice-"))).toEqual([]);
    expect((await allFiles(join(state, "practice", "exams", examId))).some((file) => file.includes("frozen"))).toBe(false);

    // 바깥 실행은 Node·가짜 Codex·가짜 확인창뿐이고 막힌 것은 없다
    const spawned = await lines(spawnLog);
    expect(spawned.filter((entry) => entry.kind === "blocked")).toEqual([]);
    expect(new Set(spawned.filter((entry) => entry.kind !== "loaded").map((entry) => entry.kind))).toEqual(new Set(["node", "codex", "dialog"]));
    // 사전 로드는 분리 감독자에 이어졌고(감독자가 채점 자식을 띄웠다), 채점 자식(예제 코드 실행)에는 이어지지 않았다
    const loaded = spawned.filter((entry) => entry.kind === "loaded");
    const supervisors = loaded.filter((entry) => entry.script === "aq.mjs" && entry.sub.startsWith("practice supervise"));
    expect(supervisors.length).toBe(1);
    const fromSupervisor = spawned.filter((entry) => entry.kind === "node" && entry.pid === supervisors[0].pid && entry.script !== "aq.mjs");
    expect(fromSupervisor.length).toBeGreaterThan(0);
    expect(new Set(loaded.map((entry) => entry.script))).toEqual(new Set(["aq.mjs", "practice-codex.mjs"]));
  }, 240_000);
});
