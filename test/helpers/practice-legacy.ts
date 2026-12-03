// 0.7.0이 쓴 실전 시험 기록 시료를 임시 홈에 풀고, 같은 가짜 Codex·같은 시각으로 명령을 불러 출력과 파일 변화를 버전과 무관한 모양으로 모은다
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** 시료를 만들 때 생성 홈 대신 넣은 가짜 홈. 시료 안의 경로는 모두 이 아래로 바뀌어 있고, 계획 지문도 이 경로로 다시 계산해 두었다 */
export const FIXTURE_HOME = "C:\\aq-fixture\\home";
export const FIXTURE_DIR = join(import.meta.dirname, "..", "fixtures", "practice-0.7.0");
export const DAY = 86_400_000;
/** 원시험 A를 마친 시각과, 31일 뒤 B·재시험·취소·예약을 만든 시각 */
export const T0 = Date.parse("2026-12-01T09:00:00.000Z");
export const T1 = T0 + 31 * DAY;

type PublicAnswer = { status: string; response?: { status?: string } };
type SuiteItem = { referenceFiles(): Record<string, string>; requiredReasons(variant: unknown): string[] };
/** 비교할 버전의 모듈(0.7.0 소스나 지금 소스) */
export type LegacyModules = {
  main: (argv: string[], context: never) => Promise<number>;
  requestPublic: (options: { cwd: string; timeoutMs: number; pollMs: number }) => Promise<PublicAnswer>;
  MARKER_DIR: string;
  REPORT_FILE: string;
  SUITE: Record<string, SuiteItem>;
  variantOf: (examId: string, lang: "ko" | "en") => unknown;
};
type RunSpec = { args: string[]; onSpawn?: (child: { pid: number }) => void; onStdout?: (text: string) => void };
type Calls = { dialogs: string[]; queries: number; launches: { examId: string; token: string }[]; codex: string[] };
export type LegacyIds = Record<string, string>;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

const managed = () => ({
  outcome: "exited", spawnError: null, pid: 1, startedAtMs: 0, exit: { code: 0, signal: null, atMs: 0 }, closed: true, closeAtMs: 0, stdout: "", stderr: "", limitReached: false, truncated: false,
  outputIncomplete: false, externalChildren: "none_observed", signals: 0, killed: false, unreaped: false, stdinError: null, callbackError: null,
});

/** 기준 수정 파일을 넣고 공개 시험을 한 번 돌린 뒤 완료 보고를 남기는 가짜 Codex 한 문항 */
function fakeCodex(mods: LegacyModules, calls: Calls) {
  return async (spec: RunSpec) => {
    const workdir = spec.args[spec.args.indexOf("--cd") + 1]!;
    const marker = JSON.parse(await readFile(join(workdir, mods.MARKER_DIR, "item.json"), "utf8")) as { examId: string; item: string };
    calls.codex.push(marker.item);
    spec.onSpawn?.({ pid: 999_999_996 });
    spec.onStdout?.(`${JSON.stringify({ type: "thread.started", thread_id: `019b0000-0000-7000-8000-0000000000${String(calls.codex.length).padStart(2, "0")}` })}\n`);
    const item = mods.SUITE[marker.item]!;
    for (const [path, body] of Object.entries(item.referenceFiles())) await writeFile(join(workdir, path), body);
    let answer = await mods.requestPublic({ cwd: workdir, timeoutMs: 30_000, pollMs: 50 });
    for (let tries = 0; answer.status === "not_in_exam" && tries < 100; tries++) {
      await sleep(50);
      answer = await mods.requestPublic({ cwd: workdir, timeoutMs: 30_000, pollMs: 50 });
    }
    const publicTests = answer.status === "answered" && answer.response?.status === "done" ? "final_pass" : "not_run";
    await writeFile(join(workdir, mods.REPORT_FILE), JSON.stringify({ status: "complete", publicTests, reasons: item.requiredReasons(mods.variantOf(marker.examId, "ko")) }));
    spec.onStdout?.(`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } })}\n`);
    return managed();
  };
}

/** 한 버전의 명령을 부르는 틀. 확인창은 늘 예, 정책 조회는 늘 같은 답, 감독자는 띄우지 않고 기동 요청만 적는다 */
export function legacyHarness(mods: LegacyModules, home: string) {
  const calls: Calls = { dialogs: [], queries: 0, launches: [], codex: [] };
  const context = (nowMs: number, over: Record<string, unknown> = {}) => ({
    env: { PATH: join(home, "bin") }, homedir: home, tmpdir: join(home, "os-tmp"), platform: "win32", clock: { nowMs, timeZone: "Asia/Seoul" }, entryFile: join(home, "aq.mjs"), locale: "ko-KR",
    practice: {
      dialog: async (request: { stage: string }) => {
        calls.dialogs.push(request.stage);
        return "yes";
      },
      policyQuery: async () => {
        calls.queries++;
        return { status: "ok", version: "0.172.0", summary: { approval: "never", reviewer: "user", sandbox: "workspace-write" } };
      },
      codexRun: fakeCodex(mods, calls),
      launchSupervisor: async (examId: string, token: string) => void calls.launches.push({ examId, token }),
      osRelease: "10.0.26300",
      cwd: home,
      ...over,
    },
  });
  /** 명령 하나를 부르고 표준 출력의 JSON을 돌려준다 */
  const run = async (argv: string[], ctx: ReturnType<typeof context>): Promise<{ code: number; body: unknown }> => {
    let text = "";
    const original = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
      text += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await mods.main(argv, ctx as never);
      return { code, body: text.trim() === "" ? null : JSON.parse(text) };
    } finally {
      process.stdout.write = original;
    }
  };
  return { calls, context, run };
}

/** 홈에 가짜 Codex 실행 파일과 설정을 둔다(시료를 만들 때와 풀 때 같은 것) */
export async function prepareLegacyHome(home: string): Promise<void> {
  await mkdir(join(home, "bin"), { recursive: true });
  await mkdir(join(home, "os-tmp"), { recursive: true });
  await writeFile(join(home, "bin", "codex.exe"), "fake codex binary");
  await mkdir(join(home, ".codex"), { recursive: true });
  await writeFile(join(home, ".codex", "config.toml"), 'approval_policy = "on-request"\nsandbox_mode = "workspace-write"\napprovals_reviewer = "user"\n[windows]\nsandbox = "elevated"\n');
}

/** 상태 파일에 경로가 적히는 모양들. JSON 안의 Windows 경로, 슬래시로 바꾼 경로, 출처 등록부가 쓰는 소문자 슬래시 경로(normalizePath) */
const pathForms = (path: string): string[] => [JSON.stringify(path).slice(1, -1), path.split("\\").join("/"), path.split("\\").join("/").toLowerCase()];
const movePaths = (text: string, from: string, to: string): string => {
  const targets = pathForms(to);
  return pathForms(from).reduce((out, form, index) => out.split(form).join(targets[index]!), text);
};

/**
 * 상태 파일들(practice 아래 상대 경로 → 글)의 홈 경로를 from에서 to로 바꾼다.
 * 0.7.0의 계획 지문은 고정 순서로 적힌 조건 그대로의 JSON을 SHA-256한 값이라, 바꾸기 전에 그 모양이 맞는지 확인하고 바꾼 조건으로 다시 계산해 모든 파일에서 갈아 끼운다
 */
export function relocateLegacy(texts: Map<string, string>, from: string, to: string): void {
  const swaps = new Map<string, string>();
  for (const [path, text] of texts) {
    if (!path.startsWith("plans/")) continue;
    const plan = JSON.parse(text) as { fingerprint: string; conditions: unknown };
    if (sha(JSON.stringify(plan.conditions)) !== plan.fingerprint) throw new Error(`fixture plan fingerprint mismatch: ${path}`);
    const moved = JSON.parse(movePaths(text, from, to)) as { conditions: unknown };
    swaps.set(plan.fingerprint, sha(JSON.stringify(moved.conditions)));
  }
  for (const [path, text] of texts) {
    let next = movePaths(text, from, to);
    for (const [before, after] of swaps) next = next.split(before).join(after);
    texts.set(path, next);
  }
}

/** 홈에 가짜 Codex와 시료의 상태 폴더를 푼다. rewrite면 실행 파일 경로를 이 홈으로 바꾸고 0.7.0 방식으로 계획 지문을 다시 계산한다 */
export async function loadLegacyFixture(home: string, options: { rewrite: boolean }): Promise<LegacyIds> {
  await prepareLegacyHome(home);
  const source = join(FIXTURE_DIR, "state");
  const texts = new Map<string, string>();
  for (const path of await listFiles(source)) texts.set(path, await readFile(join(source, path), "utf8"));
  if (options.rewrite) relocateLegacy(texts, FIXTURE_HOME, home);
  const target = join(home, ".chunsik-garage", "practice");
  for (const [path, text] of texts) {
    await mkdir(join(target, path, ".."), { recursive: true });
    await writeFile(join(target, path), text);
  }
  return JSON.parse(await readFile(join(FIXTURE_DIR, "ids.json"), "utf8")) as LegacyIds;
}

/** 폴더 아래 파일의 상대 경로(/로 이음, 차례대로) */
export async function listFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (at: string) => {
    for (const entry of await readdir(at, { withFileTypes: true }).catch(() => [])) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) await walk(path);
      else found.push(relative(dir, path).split(sep).join("/"));
    }
  };
  await walk(dir);
  return found.sort();
}

/** 상태 폴더의 파일마다 내용 지문 */
export async function stateTree(home: string): Promise<Record<string, string>> {
  const dir = join(home, ".chunsik-garage");
  const tree: Record<string, string> = {};
  for (const path of await listFiles(dir)) tree[path] = sha(await readFile(join(dir, path))).slice(0, 16);
  return tree;
}

const ID = /\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{6}/g;

/**
 * 버전과 무관한 모양으로 다듬는다. 시료의 번호는 이름(A.exam 같은)으로, 새로 생긴 번호는 나타난 차례대로 new-1…로, 홈 경로는 <home>으로 바꾼다.
 * seeded면 숨은 난수에 따라 갈리는 시작 코드 점수(startBehavior)를 지운다(두 버전 모두 회차마다 새 난수를 만든다)
 */
export function legacyNormalizer(ids: LegacyIds, home: string) {
  const names = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
  const fresh = new Map<string, string>();
  const homeForms = pathForms(home);
  const text = (value: string): string => {
    let out = value.replace(ID, (id) => {
      const known = names.get(id);
      if (known !== undefined) return known;
      if (!fresh.has(id)) fresh.set(id, `new-${fresh.size + 1}`);
      return fresh.get(id)!;
    });
    for (const form of homeForms) out = out.split(form).join("<home>");
    return out;
  };
  return {
    value: (value: unknown, options: { seeded?: boolean } = {}): unknown => {
      const normalized = JSON.parse(text(JSON.stringify(value ?? null))) as unknown;
      if (!options.seeded) return normalized;
      return JSON.parse(JSON.stringify(normalized, (key, entry: unknown) => (key === "startBehavior" && typeof entry === "number" ? "<seed>" : entry))) as unknown;
    },
    /** 두 지문 목록의 차이. 시료에 없던 번호는 차례를 붙이지 않고 <new>로 둔다 */
    changes: (before: Record<string, string>, after: Record<string, string>): string[] => {
      const out: string[] = [];
      for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (before[path] === after[path]) continue;
        const kind = before[path] === undefined ? "added" : after[path] === undefined ? "removed" : "changed";
        out.push(`${kind} ${path.replace(ID, (id) => names.get(id) ?? "<new>")}`);
      }
      return out.sort();
    },
  };
}

export const LEGACY_MODES = ["read", "damaged", "write", "later31", "later91"] as const;
export type LegacyMode = (typeof LEGACY_MODES)[number];

/**
 * 한 시점의 동선을 돌려 출력과 파일 변화를 모은다.
 * read: 31일 뒤 조회(원시험 요약·재시험 원본·취소·예약)와 1교시 점검. damaged: 한 회차는 기록이 깨지고 한 회차는 다음 형식(examSchema 2)일 때 같은 조회.
 * write: 미승인 계획의 정책 확인·재시험 계획·예약 중 시작·취소·예약 회차 재기동과 감독. later31·later91: B를 마친 뒤 31일, A를 마친 뒤 91일의 보관 정리와 조회
 */
export async function runLegacyMode(mods: LegacyModules, home: string, mode: LegacyMode): Promise<Record<string, unknown>> {
  const ids = await loadLegacyFixture(home, { rewrite: mode === "write" });
  if (mode === "damaged") {
    const exams = join(home, ".chunsik-garage", "practice", "exams");
    await writeFile(join(exams, ids["B.exam"]!, "exam.json"), "{ broken");
    const future = join(exams, ids["C.exam"]!, "exam.json");
    await writeFile(future, JSON.stringify({ ...(JSON.parse(await readFile(future, "utf8")) as object), examSchema: 2 }, null, 2));
  }
  const { calls, context, run } = legacyHarness(mods, home);
  const norm = legacyNormalizer(ids, home);
  const out: Record<string, unknown> = {};
  const before = await stateTree(home);
  if (mode === "read" || mode === "damaged") {
    const at = context(T1 + 60_000);
    for (const key of ["A.exam", "B.exam", "C.exam", "L.exam"]) {
      for (const argv of [["status", ids[key]!, "--lang", "ko"], ["result", ids[key]!, "--lang", "ko"], ["result", ids[key]!, "--lang", "en"]]) {
        out[`${key} ${argv[0]} ${argv.at(-1)}`] = norm.value(await run(["practice", ...argv], at));
      }
    }
    const checkup = await run(["checkup", "--no-save", "--no-open"], at);
    out["checkup run.practice"] = norm.value((checkup.body as { run?: { practice?: unknown } } | null)?.run?.practice ?? "(none)");
  } else if (mode === "write") {
    const at = context(T1 + 60_000);
    out["policy U"] = norm.value(await run(["practice", "policy", "--plan", ids["U.plan"]!, "--confirm"], at));
    out["retest B"] = norm.value(await run(["practice", "plan", "--retest-of", ids["B.exam"]!], at));
    out["start R while L reserved"] = norm.value(await run(["practice", "start", "--plan", ids["R.plan"]!, "--confirm"], at));
    out["cancel C"] = norm.value(await run(["practice", "cancel", ids["C.exam"]!], at));
    out["start L again"] = norm.value(await run(["practice", "start", "--plan", ids["L.plan"]!, "--confirm"], at));
    const launch = calls.launches.at(-1);
    out["launch L"] = launch === undefined ? "(none)" : launch.examId === ids["L.exam"] ? "same exam" : norm.value(launch.examId);
    if (launch !== undefined) out["supervise L"] = norm.value(await run(["practice", "supervise", launch.examId, "--token", launch.token], at), { seeded: true });
    out["result L ko"] = norm.value(await run(["practice", "result", ids["L.exam"]!, "--lang", "ko"], at), { seeded: true });
    out["status L ko"] = norm.value(await run(["practice", "status", ids["L.exam"]!, "--lang", "ko"], at));
    out["dialogs"] = calls.dialogs;
    out["policy queries"] = calls.queries;
    out["codex items"] = calls.codex;
  } else if (mode === "later31") {
    const at = context(T1 + 31 * DAY + 60_000);
    out["result B"] = norm.value(await run(["practice", "result", ids["B.exam"]!], at));
    out["result A"] = norm.value(await run(["practice", "result", ids["A.exam"]!], at));
    out["status C ko"] = norm.value(await run(["practice", "status", ids["C.exam"]!, "--lang", "ko"], at));
    out["summary B"] = norm.value(await readFile(join(home, ".chunsik-garage", "practice", "exams", ids["B.exam"]!, "summary.json"), "utf8").catch(() => "(none)"));
  } else {
    const at = context(T0 + 91 * DAY + 60_000);
    out["result A"] = norm.value(await run(["practice", "result", ids["A.exam"]!], at));
    out["result B"] = norm.value(await run(["practice", "result", ids["B.exam"]!], at));
  }
  const after = await stateTree(home);
  out["files changed"] = norm.changes(before, after);
  out["file count after"] = Object.keys(after).length;
  return out;
}
