// 0.7.0 프로그램으로 실전 시험 기록 시료와 그 기대 출력을 다시 만든다. 기록은 경로를 가짜 홈으로 바꿔 state에, 같은 동선의 0.7.0 출력은 expected.json에 쓴다
// 소스: 배포 태그 버전-0.7.0은 묶음(aq.mjs)만 담은 배포용 트리라 package.json·src가 없다. 그 묶음을 만든 개발 커밋 8ea2dc7을 쓴다
//       (package.json 0.7.0, git rev-parse 8ea2dc7:skills/aq/scripts/aq.mjs 버전-0.7.0:skills/aq/scripts/aq.mjs 두 값이 같다)
// 실행: git worktree add --detach <폴더> 8ea2dc7 로 꺼내 그 폴더에 node_modules를 잇고,
//       node --experimental-transform-types test/fixtures/practice-0.7.0/make-fixture.mjs <폴더>
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { FIXTURE_DIR, FIXTURE_HOME, LEGACY_MODES, T0, T1, legacyHarness, listFiles, prepareLegacyHome, relocateLegacy, runLegacyMode } from "../../helpers/practice-legacy.ts";

const source = process.argv[2];
if (!source) throw new Error("usage: make-fixture.mjs <0.7.0 source folder>");
const version = JSON.parse(await readFile(join(source, "package.json"), "utf8")).version;
if (version !== "0.7.0") throw new Error(`not 0.7.0: ${version}`);
const load = (path) => import(pathToFileURL(join(source, path)).href);
const { main } = await load("src/cli.ts");
const { requestPublic } = await load("src/practice/public.ts");
const { MARKER_DIR, REPORT_FILE, SUITE } = await load("src/practice/suite.ts");
const { variantOf } = await load("src/practice/supervisor.ts");
const mods = { main, requestPublic, MARKER_DIR, REPORT_FILE, SUITE, variantOf };

const must = (cond, what, body) => {
  if (!cond) throw new Error(`${what}: ${JSON.stringify(body)}`);
};

/** 0.7.0으로 원시험 A(31일 뒤 요약만), 원시험 B와 그 재시험 계획 R, 취소한 C, 승인 전 U, 감독자를 띄우지 못한 예약 L을 만든다 */
async function generate(home) {
  await prepareLegacyHome(home);
  const { calls, context, run } = legacyHarness(mods, home);
  const ids = {};
  const checked = async (ctx) => {
    const plan = await run(["practice", "plan"], ctx);
    const policy = await run(["practice", "policy", "--plan", plan.body.planId, "--confirm"], ctx);
    must(policy.body?.status === "checked", "policy", policy.body);
    return { original: plan.body.planId, checked: policy.body.planId };
  };
  const finish = async (ctx, name) => {
    const plan = await checked(ctx);
    const started = await run(["practice", "start", "--plan", plan.checked, "--confirm"], ctx);
    must(started.body?.status === "started", `start ${name}`, started.body);
    const launch = calls.launches.at(-1);
    const done = await run(["practice", "supervise", launch.examId, "--token", launch.token], ctx);
    must(done.body?.status === "done", `supervise ${name}`, done.body);
    ids[`${name}.original`] = plan.original;
    ids[`${name}.plan`] = plan.checked;
    ids[`${name}.exam`] = launch.examId;
  };
  await finish(context(T0), "A");
  // 31일 뒤 조회하면 0.7.0이 A의 상세를 정리하고 요약만 남긴다
  const expired = await run(["practice", "result", ids["A.exam"]], context(T1));
  must(expired.body?.status === "expired", "A expired", expired.body);
  await finish(context(T1), "B");
  const retest = await run(["practice", "plan", "--retest-of", ids["B.exam"]], context(T1));
  must(retest.body?.status === "planned" && retest.body.runs === 2, "retest", retest.body);
  const retestChecked = await run(["practice", "policy", "--plan", retest.body.planId, "--confirm"], context(T1));
  must(retestChecked.body?.status === "checked", "retest policy", retestChecked.body);
  ids["R.original"] = retest.body.planId;
  ids["R.plan"] = retestChecked.body.planId;
  const cancelPlan = await checked(context(T1));
  must((await run(["practice", "start", "--plan", cancelPlan.checked, "--confirm"], context(T1))).body?.status === "started", "start C");
  const cancelLaunch = calls.launches.at(-1);
  must((await run(["practice", "cancel", cancelLaunch.examId], context(T1))).body?.status !== undefined, "cancel C");
  const cancelled = await run(["practice", "supervise", cancelLaunch.examId, "--token", cancelLaunch.token], context(T1));
  must(cancelled.body?.status === "cancelled", "supervise C", cancelled.body);
  ids["C.original"] = cancelPlan.original;
  ids["C.plan"] = cancelPlan.checked;
  ids["C.exam"] = cancelLaunch.examId;
  const pending = await run(["practice", "plan"], context(T1));
  must(pending.body?.status === "planned", "pending", pending.body);
  ids["U.plan"] = pending.body.planId;
  const failPlan = await checked(context(T1));
  const failing = context(T1, { launchSupervisor: async () => { throw Object.assign(new Error("spawn failed"), { code: "ENOENT" }); } });
  const failed = await run(["practice", "start", "--plan", failPlan.checked, "--confirm"], failing);
  must(failed.body?.status === "launch_failed", "launch failed", failed.body);
  ids["L.original"] = failPlan.original;
  ids["L.plan"] = failPlan.checked;
  ids["L.exam"] = failed.body.examId;
  return ids;
}

/** 이 PC의 경로·이름이 남지 않았는지 본다(시료는 공개 저장소에 들어간다). 대소문자는 가리지 않는다 */
function assertAnonymous(name, text, homes) {
  const user = userInfo().username;
  const forms = [...homes, homedir(), tmpdir()].flatMap((path) => [path, JSON.stringify(path).slice(1, -1), path.split("\\").join("/")]);
  forms.push(`\\${user}\\`, `/${user}/`);
  const lower = text.toLowerCase();
  for (const form of forms) if (lower.includes(form.toLowerCase())) throw new Error(`private path left in ${name}: ${form}`);
}

const home = await mkdtemp(join(tmpdir(), "aq-practice-fixture-"));
try {
  const ids = await generate(home);
  const state = join(home, ".chunsik-garage");
  const outside = (await listFiles(state)).filter((path) => !path.startsWith("practice/"));
  must(outside.length === 0, "files outside practice", outside);
  const texts = new Map();
  for (const path of await listFiles(join(state, "practice"))) {
    must(path !== "lock" && !path.endsWith(".tmp") && !path.endsWith(".break"), "leftover lock", path);
    texts.set(path, await readFile(join(state, "practice", path), "utf8"));
  }
  relocateLegacy(texts, home, FIXTURE_HOME);
  for (const [path, text] of texts) assertAnonymous(path, text, [home]);
  await rm(join(FIXTURE_DIR, "state"), { recursive: true, force: true });
  for (const [path, text] of texts) {
    await mkdir(join(FIXTURE_DIR, "state", path, ".."), { recursive: true });
    await writeFile(join(FIXTURE_DIR, "state", path), text);
  }
  await writeFile(join(FIXTURE_DIR, "ids.json"), `${JSON.stringify(ids, null, 2)}\n`);
  console.log(`state: ${texts.size} files`);
} finally {
  await rm(home, { recursive: true, force: true });
}

// 0.7.0으로 같은 동선을 돌린 출력이 지금 코드의 기대값이다
const expected = {};
const runs = [];
for (const mode of LEGACY_MODES) {
  const at = await mkdtemp(join(tmpdir(), "aq-practice-fixture-"));
  runs.push(at);
  try {
    expected[mode] = await runLegacyMode(mods, at, mode);
  } finally {
    await rm(at, { recursive: true, force: true });
  }
}
const text = `${JSON.stringify(expected, null, 2)}\n`;
assertAnonymous("expected.json", text, runs);
await writeFile(join(FIXTURE_DIR, "expected.json"), text);
console.log(`expected: ${Object.keys(expected).join(", ")}`);
process.exit(0);
