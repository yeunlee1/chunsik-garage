// 빈 폴더에 포장한 한 파일(aq.mjs)로 2교시를 왕복한다: 계획→정책 조회→응시→분리 감독자→공개·숨은 채점→성적. 시험 전용 사전 로드가 가짜 Codex·가짜 확인창만 잇고 그 밖의 바깥 실행은 막는다. 원시 출력 유출 0건과 한·영 안내를 본다
import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packPlugin } from "../../scripts/plugin-files.mjs";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

const isWindows = process.platform === "win32";
let root: string;
let out: string;
let home: string;
let tmp: string;
let files: string[];
let spawnLog: string;

beforeAll(async () => {
  root = await makeTemp("aq-practice-pack-");
  out = join(root, "plugin");
  home = join(root, "home");
  tmp = join(root, "tmp");
  spawnLog = join(root, "spawn.jsonl");
  await mkdir(join(home, "bin"), { recursive: true });
  await mkdir(join(home, ".codex"), { recursive: true });
  await mkdir(tmp, { recursive: true });
  await writeFile(join(home, "bin", "codex.exe"), "fake codex binary");
  await writeFile(join(home, ".codex", "config.toml"), 'model = "gpt-test"\nmodel_reasoning_effort = "high"\napproval_policy = "on-request"\nsandbox_mode = "workspace-write"\napprovals_reviewer = "user"\n[windows]\nsandbox = "elevated"\n');
  files = await packPlugin(resolve("."), out);
});
afterAll(async () => removeTemp(root));

const env = (dialog: "Yes" | "No"): NodeJS.ProcessEnv => ({
  SystemRoot: process.env.SystemRoot,
  windir: process.env.windir,
  TEMP: tmp,
  TMP: tmp,
  USERPROFILE: home,
  HOME: home,
  PATH: join(home, "bin"),
  NODE_OPTIONS: `--import=${pathToFileURL(resolve("test/helpers/practice-preload.mjs")).href}`,
  AQ_TEST_CODEX_EXE: join(home, "bin", "codex.exe"),
  AQ_TEST_FAKE_CODEX: resolve("test/helpers/practice-codex.mjs"),
  AQ_TEST_DIALOG: dialog,
  AQ_TEST_SPAWN_LOG: spawnLog,
  AQ_FAKE_CODEX: JSON.stringify({ config: { approval_policy: "on-request", sandbox_mode: "workspace-write", approvals_reviewer: "user", windows: { sandbox: "elevated" } } }),
});

/** 포장한 aq.mjs를 돌리고 표준 출력의 JSON을 읽는다 */
function aq(args: string[], dialog: "Yes" | "No" = "Yes"): { code: number | null; body: any; text: string } {
  const result = spawnSync(process.execPath, [join(out, "skills", "aq", "scripts", "aq.mjs"), ...args], { env: env(dialog), cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000 });
  const text = `${result.stdout}${result.stderr}`;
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

describe("포장한 한 파일의 2교시", () => {
  it("포장물에는 시험 도우미·가짜 실행기가 없고, 빈 폴더에서 단독으로 버전과 한·영 계획을 낸다", () => {
    expect(files.some((file) => file.startsWith("test/") || file.includes("practice-codex") || file.includes("practice-preload"))).toBe(false);
    expect(aq(["--version"]).text.trim()).toBe("0.7.0");
    const ko = aq(["practice", "plan", "--lang", "ko"]);
    expect(ko.body).toMatchObject({ status: isWindows ? "planned" : "unsupported", runs: 1, load: { sessions: 3 } });
    expect(ko.body.text.consent).toMatch(/[가-힣]/);
    expect(aq(["practice", "plan", "--lang", "en"]).body.text.consent).toMatch(/^To check whether the exam can run/);
  });

  it.skipIf(!isWindows)("확인창 승인 뒤 분리 감독자가 세 문항을 가짜 Codex로 풀게 하고 숨은 채점까지 해 성적을 내며, 원시 출력은 어디에도 남지 않는다", async () => {
    const plan = aq(["practice", "plan", "--lang", "en"]).body;
    // 사람이 확인창에서 거절하면 조회·응시가 없다
    expect(aq(["practice", "policy", "--plan", plan.planId, "--confirm", "--lang", "en"], "No").body.status).toBe("declined");
    const checked = aq(["practice", "policy", "--plan", plan.planId, "--confirm", "--lang", "en"]).body;
    expect(checked.status).toBe("checked");
    const started = aq(["practice", "start", "--plan", checked.planId, "--confirm", "--lang", "en"]).body;
    expect(started).toMatchObject({ status: "started", supervisor: "launched", sessions: 3 });
    const examId = started.examId as string;

    // 분리 감독자가 끝날 때까지 상태를 본다
    let phase = "";
    for (let tries = 0; tries < 240 && phase !== "done" && phase !== "cancelled" && phase !== "unmeasured"; tries++) {
      await new Promise((done) => setTimeout(done, 500));
      phase = aq(["practice", "status", examId, "--lang", "en"]).body?.phase ?? "";
    }
    expect(phase).toBe("done");
    const result = aq(["practice", "result", examId, "--lang", "en"]);
    expect(result.body.status).toBe("ok");
    expect(result.body.view.items.map((item: { key: string }) => item.key)).toEqual(["ledger", "queue", "settle"]);
    expect(result.body.view.conditions.configured).toMatchObject({ codexVersion: "0.172.0", model: "gpt-test", effort: "high", approval: "never" });
    expect(result.body.view.usage).toEqual({ inputTokens: 3600, cachedInputTokens: 900, outputTokens: 1350 });

    // 가짜 Codex의 에이전트 글·오류 출력은 상태 폴더와 명령 출력 어디에도 없다
    const state = join(home, ".chunsik-garage");
    for (const file of await allFiles(state)) expect([file, (await readFile(file, "utf8")).includes("SECRET-AGENT-TEXT")]).toEqual([file, false]);
    expect(result.text).not.toContain("SECRET-AGENT-TEXT");
    // 문항 폴더와 고정 묶음은 채점 뒤 지웠다
    expect((await readdir(tmp)).filter((name) => name.startsWith("aq-practice-"))).toEqual([]);
    expect((await allFiles(join(state, "practice", "exams", examId))).some((file) => file.includes("frozen"))).toBe(false);

    // 바깥 실행은 Node·가짜 Codex·가짜 확인창뿐이고 막힌 것은 없다
    const spawned = (await readFile(spawnLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { kind: string });
    expect(spawned.filter((entry) => entry.kind === "blocked")).toEqual([]);
    expect(new Set(spawned.map((entry) => entry.kind))).toEqual(new Set(["node", "codex", "dialog"]));
  }, 180_000);
});
