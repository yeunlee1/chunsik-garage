// aq checkup의 실행(상태 열기, 입력 모으기, 평가, 결과 조립, 저장 또는 임시 폴더, 실행 기록)을 임시 홈 폴더로 시험한다(설계 7.4, 12.2, 12.3, 18.1, 19.2, 20.1, 20.2)
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCheckup, type CheckupOptions } from "../../src/commands/checkup.ts";
import { clean } from "../../src/commands/clean.ts";
import { waitingUpTo } from "../../src/state/held.ts";
import { appendHistory } from "../../src/state/history.ts";
import { resultStamp, writeReport, writeResult } from "../../src/state/reports.ts";
import { loadState, newState, saveState } from "../../src/state/state.ts";
import { assistant, user } from "../helpers/claude-lines.ts";
import { emptyPc } from "../helpers/empty-pc.ts";
import { linkDir, makeTemp, put, removeTemp, seal } from "../helpers/temp-fs.ts";

const NOW = Date.parse("2026-11-12T03:00:00Z");
const FILE_TIME = Date.parse("2026-11-11T12:00:00Z");
const STAMP = resultStamp(NOW);

let root: string;
let home: string;
let stateDir: string;
let tmp: string;
let proj: string;

async function session(folder: string, id: string, lines: string[]): Promise<string> {
  const dir = join(home, ".claude", "projects", folder);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  await writeFile(path, `${lines.join("\n")}\n`);
  await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
  return path;
}
/**
 * 다른 폴더에 같은 막힘을 만들고 같은 저장 함수를 불러 실제로 나는 오류 코드를 얻는다. 폴더 자리로 이름을 바꿀 때 Windows는 EPERM을 내는 것처럼
 * 코드는 운영체제마다 다르므로, 실행 알림이 그 단계에서 난 코드를 그대로 싣는지를 운영체제와 상관없이 견주려는 것이다
 */
async function blockedCode(block: (dir: string) => Promise<unknown>, write: (dir: string) => Promise<unknown>): Promise<string> {
  const dir = join(root, "probe-state");
  await rm(dir, { recursive: true, force: true });
  await block(dir);
  const code = await write(dir).then(
    () => "none",
    (error: NodeJS.ErrnoException) => error.code ?? "unknown",
  );
  await rm(dir, { recursive: true, force: true });
  expect(code).toMatch(/^E[A-Z]+$/);
  return code;
}
const turn = (id: string, at: string): string[] => [
  user({ at, content: "고쳐 줘", origin: "human", extra: { cwd: proj } }),
  assistant({ id, at, cwd: proj, usage: { input: 10, cacheRead: 80, cacheWrite: 10, output: 5 } }),
];
const options = (overrides: Partial<CheckupOptions> = {}): CheckupOptions => {
  let tick = 1000;
  return {
    env: {},
    homedir: home,
    tmpdir: tmp,
    platform: process.platform,
    clock: { nowMs: NOW, timeZone: "Asia/Seoul" },
    lang: "en",
    stateDir,
    save: true,
    rescan: false,
    entryFile: join(root, "repo", "src", "entry.ts"),
    managedDir: join(root, "managed"),
    now: () => (tick += 250),
    ...overrides,
  };
};

beforeEach(async () => {
  root = await makeTemp();
  home = join(root, "home");
  stateDir = join(home, ".chunsik-garage");
  tmp = join(root, "os-tmp");
  proj = join(root, "work", "proj");
  await mkdir(tmp, { recursive: true });
  await put(join(proj, ".git", "HEAD"), "ref: refs/heads/main\n");
  await put(join(home, ".claude", "CLAUDE.md"), "모든 일은 시험을 먼저 돌린 뒤에 끝났다고 말한다.\n");
  await put(join(home, ".claude", "skills", "secret-skill", "SKILL.md"), "---\nname: secret-skill\ndescription: 시험용\n---\n");
  await put(join(home, ".claude.json"), JSON.stringify({ mcpServers: { "secret-db": { command: "db-server" } } }));
  await session("p-proj", "s1", turn("a-1", "2026-11-11T01:00:00Z"));
  await session("p-proj", "s2", turn("b-1", "2026-11-10T01:00:00Z"));
});
afterEach(async () => removeTemp(root));

describe("저장하는 점검", () => {
  it("결과 파일, 결과 화면, 이력 한 줄, 상태(마지막 점검 시각과 관측 기록), 캐시를 남기고 요약과 실행 기록을 낸다", async () => {
    const outcome = await runCheckup(options());
    const resultPath = join(stateDir, "reports", `${STAMP}.json`);
    const reportPath = join(stateDir, "reports", `${STAMP}.html`);
    expect(outcome.run).toEqual({ durationMs: 250, cachedFiles: 0, saved: true, reportPath, resultPath, notices: [], text: { notices: [] } });
    expect(JSON.parse(await readFile(resultPath, "utf8"))).toEqual(outcome.result);
    // 결과 화면은 HTML 한 파일이고 경로를 담지 않는다(이 시험의 홈은 임시 폴더 아래다)
    const html = await readFile(reportPath, "utf8");
    expect(html.startsWith("<!doctype html>")).toBe(true);
    for (const form of [root, root.replaceAll("\\", "/")]) expect(html).not.toContain(form);
    const history = (await readFile(join(stateDir, "history.jsonl"), "utf8")).trim().split("\n");
    expect(history).toHaveLength(1);
    expect(JSON.parse(history[0]!)).toMatchObject({ at: "2026-11-12T03:00:00.000Z", rulesVersion: "3.0.0" });
    const state = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8"));
    expect(state.lastCheckupAt).toBe("2026-11-12T03:00:00.000Z");
    expect(state.installs.length).toBeGreaterThan(0);
    expect(state.installs.every((record: { appeared: boolean }) => record.appeared === false)).toBe(true);
    expect((await readdir(join(stateDir, "cache", "claude-code"))).length).toBe(2);
    expect(outcome.summary).toMatchObject({ aq: outcome.result.score.aq, reportPath });
  });

  it("연달아 두 번 돌리면 이력은 두 줄이고, 두 번째는 캐시를 쓰며 평가 결과는 글자 하나 다르지 않다. 무작위 값과 관측 기록을 이어 쓴다", async () => {
    const first = await runCheckup(options());
    const salt = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8")).salt;
    const second = await runCheckup(options());
    expect(second.run.cachedFiles).toBe(2);
    expect(JSON.stringify(second.result)).toBe(JSON.stringify(first.result));
    expect((await readFile(join(stateDir, "history.jsonl"), "utf8")).trim().split("\n")).toHaveLength(2);
    const state = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8"));
    expect(state.salt).toBe(salt);
    expect((await readdir(join(stateDir, "reports"))).sort()).toEqual([`${STAMP}.html`, `${STAMP}.json`]);
  });

  it("상태 파일이 깨졌으면 새 상태로 시작해 알리고, 저장할 때 새 상태로 덮어쓴다", async () => {
    await put(join(stateDir, "state.json"), "{broken");
    const outcome = await runCheckup(options());
    expect(outcome.result.notices.map((notice) => notice.kind)).toContain("state_reset");
    const state = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8"));
    expect(state).toMatchObject({ schema: 1, lastCheckupAt: "2026-11-12T03:00:00.000Z" });
  });

  it("상태 파일을 읽을 때만 막혔어도 깨졌다고 하거나 새 상태로 덮지 않아, 관측 기록·알림 설정·그대로 두기로 한 항목이 남는다", async () => {
    const path = join(stateDir, "state.json");
    const kept = { ...newState(), lastCheckupAt: "2026-11-01T03:00:00.000Z", installs: [{ key: "k", firstSeen: "2026-10-01", appeared: true }], notify: { on: true, lang: "ko" as const, names: [] }, ignoredRules: ["S2" as const] };
    await saveState(stateDir, kept);
    // 읽는 동안만 같은 이름의 폴더로 막고, 상태를 연 뒤 처음 시계를 볼 때 되돌린다
    renameSync(path, `${path}.sealed`);
    mkdirSync(path);
    const clock = {
      timeZone: "Asia/Seoul",
      get nowMs() {
        if (existsSync(`${path}.sealed`)) (rmdirSync(path), renameSync(`${path}.sealed`, path));
        return NOW;
      },
    };
    const outcome = await runCheckup(options({ clock }));
    expect(outcome.run.notices).toEqual([{ kind: "save_failed", step: "state", code: "EISDIR" }]);
    expect(outcome.result.notices.map((notice) => notice.kind)).not.toContain("state_reset");
    expect(await loadState(stateDir)).toEqual({ status: "ok", state: kept });
  });

  it("점검이 도는 동안 바꾼 알림과 그대로 두기로 한 항목이 점검의 저장 뒤에도 남는다", async () => {
    await saveState(stateDir, { ...newState(), notify: { on: true, lang: "ko", names: [] }, ignoredRules: ["S2"] });
    // 상태를 연 뒤 처음 시계를 볼 때 다른 명령이 저장한 것처럼 바꾼다
    let changed = false;
    const clock = {
      timeZone: "Asia/Seoul",
      get nowMs() {
        const path = join(stateDir, "state.json");
        if (!changed) writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), notify: { on: false, lang: "ko", names: [] }, ignoredRules: ["F1", "E1"] }));
        changed = true;
        return NOW;
      },
    };
    expect((await runCheckup(options({ clock }))).run.saved).toBe(true);
    expect(await loadState(stateDir)).toMatchObject({ status: "ok", state: { lastCheckupAt: "2026-11-12T03:00:00.000Z", notify: { on: false }, ignoredRules: ["E1", "F1"] } });
    // 그 사이 모두 다시 넣은 것도 되살리지 않는다
    changed = false;
    const cleared = {
      timeZone: "Asia/Seoul",
      get nowMs() {
        const path = join(stateDir, "state.json");
        if (!changed) writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ignoredRules: undefined }));
        changed = true;
        return NOW;
      },
    };
    expect((await runCheckup(options({ clock: cleared }))).run.saved).toBe(true);
    const after = await loadState(stateDir);
    expect(after.status === "ok" && after.state.ignoredRules).toBeUndefined();
  });

  it.each([
    ["지우기만 했으면", null],
    ["지운 뒤 알림을 새로 켰으면", { on: true, lang: "en", names: [] }],
  ] as const)("점검이 도는 동안 모두 지웠으면 지우기 전의 알림, 그대로 두기로 한 항목, 관측 기록이 점검의 저장으로 돌아오지 않는다: %s", async (_, chosen) => {
    await runCheckup(options({ clock: { timeZone: "Asia/Seoul", nowMs: NOW - 10 * 86_400_000 } }));
    const before = await loadState(stateDir);
    if (before.status !== "ok") throw new Error(before.status);
    expect(before.state.installs!.map((record) => record.firstSeen)).toContain("2026-11-02");
    await saveState(stateDir, { ...before.state, notify: { on: true, lang: "ko", names: [] }, ignoredRules: ["S2"] });
    // 상태를 연 뒤 처음 시계를 볼 때 다른 명령이 모두 지운 것처럼 지운다. 그 뒤에 고른 것이 있으면 새 상태 파일이 생긴다
    let cleaned = false;
    const clock = {
      timeZone: "Asia/Seoul",
      get nowMs() {
        const path = join(stateDir, "state.json");
        if (!cleaned) (rmSync(path), chosen === null ? undefined : writeFileSync(path, JSON.stringify({ ...newState(), notify: chosen })));
        cleaned = true;
        return NOW;
      },
    };
    expect((await runCheckup(options({ clock }))).run.saved).toBe(true);
    const after = await loadState(stateDir);
    if (after.status !== "ok") throw new Error(after.status);
    // 이름 목록과 그것을 지은 폴더는 점검이 새로 적는다
    expect(after.state.notify === null ? null : { ...after.state.notify, names: [], home: undefined, global: undefined }).toEqual(chosen);
    expect(after.state.ignoredRules).toBeUndefined();
    expect(new Set(after.state.installs!.map((record) => record.firstSeen))).toEqual(new Set(["2026-11-12"]));
    // 무작위 값은 이번 점검이 설치를 가린 것과 같아야 다음 점검이 이어 본다
    expect(after.state.installs!.map((record) => record.key)).toEqual(before.state.installs!.map((record) => record.key));
    expect(after.state.salt).toBe(before.state.salt);
  });

  it("점검 두 번이 함께 도는 동안 모두 지웠으면 뒤에 끝난 점검도 지우기 전의 관측 기록을 되살리지 않는다", async () => {
    await runCheckup(options({ clock: { timeZone: "Asia/Seoul", nowMs: NOW - 10 * 86_400_000 } }));
    const path = join(stateDir, "state.json");
    const before = readFileSync(path, "utf8");
    // 두 점검이 모두 상태를 연 뒤(처음 시계를 볼 때) 다른 명령이 지운 것처럼 지운다
    let opened = 0;
    const clock = (at: number) => {
      let first = true;
      return {
        timeZone: "Asia/Seoul",
        get nowMs() {
          if (first && ++opened === 2) {
            expect(readFileSync(path, "utf8")).toBe(before);
            rmSync(path);
          }
          first = false;
          return at;
        },
      };
    };
    const outcomes = await Promise.all([NOW, NOW + 1000].map((at) => runCheckup(options({ clock: clock(at) }))));
    expect(outcomes.map((outcome) => outcome.run.saved)).toEqual([true, true]);
    const after = await loadState(stateDir);
    if (after.status !== "ok") throw new Error(after.status);
    expect(new Set(after.state.installs!.map((record) => record.firstSeen))).toEqual(new Set(["2026-11-12"]));
    expect(after.state.installs!.map((record) => record.key)).toEqual((JSON.parse(before) as { installs: { key: string }[] }).installs.map((record) => record.key));
  });

  it("점검의 저장과 전체 정리가 겹쳐도 결과 파일, 결과 화면, 이력, 상태는 모두 남거나 모두 지워진다", async () => {
    // 다른 명령이 차례를 쥔 동안 점검과 전체 정리가 함께 기다린다
    await put(join(stateDir, "state.lock"), "");
    const checkup = runCheckup(options());
    const files = [`reports/${STAMP}.json`, `reports/${STAMP}.html`, "history.jsonl", "state.json"].map((name) => join(stateDir, name));
    for (let waited = 0; waited < 40 && !existsSync(files[0]!); waited++) await new Promise((resolve) => setTimeout(resolve, 10));
    const cleaning = clean(stateDir, "all", { environment: emptyPc(home) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    rmSync(join(stateDir, "state.lock"));
    expect([(await checkup).run.saved, (await cleaning).failed]).toEqual([true, []]);
    expect(new Set(files.map((path) => existsSync(path))).size).toBe(1);
  });

  it("저장하는 차례가 오지 않으면 상태 폴더에 결과 파일도 남기지 않고 저장하지 않은 점검으로 알린다", async () => {
    await put(join(stateDir, "state.lock"), "");
    const { run } = await waitingUpTo(20, () => runCheckup(options({ lang: "ko" })));
    expect([run.saved, run.notices, run.resultPath]).toEqual([false, [{ kind: "save_failed", step: "result", code: "ELOCKED" }], join(tmp, `chunsik-garage-result-${STAMP}.json`)]);
    expect((await readdir(stateDir)).sort()).toEqual(["cache", "state.lock"]);
  });

  it("넣은 웹 채팅 내보내기의 목록을 지금 읽지 못했으면 깨졌다고 하지 않고, 웹 채팅을 빼고 셌다고 알린다", async () => {
    const path = join(stateDir, "web-exports.json");
    await put(path, JSON.stringify({ schema: 1, exports: [{ tool: "web-chatgpt", path: join(root, "chatgpt.zip"), addedAt: "2026-11-10T00:00:00.000Z" }] }));
    await seal(path);
    const outcome = await runCheckup(options({ lang: "ko" }));
    expect(outcome.run.notices).toEqual([{ kind: "read_failed", what: "web_exports", code: "EISDIR" }]);
    expect(outcome.run.text.notices).toEqual(["넣은 웹 채팅 내보내기의 목록을 읽지 못해(EISDIR) 웹 채팅을 빼고 셌습니다. 잠시 뒤 다시 점검하세요."]);
    expect(outcome.result.notices.map((notice) => notice.kind)).not.toContain("web_exports_reset");
  });

  it("결과 폴더에는 최근 20번의 점검만 남고, 원본이 없어진 캐시 항목은 지운다", async () => {
    for (let index = 0; index < 21; index++) await put(join(stateDir, "reports", `${resultStamp(NOW - (index + 1) * 60_000)}.json`), "{}");
    await runCheckup(options());
    const reports = await readdir(join(stateDir, "reports"));
    // 한 점검의 결과 화면과 평가 결과 파일은 한 번으로 센다. 이번 점검의 두 파일과 앞선 19번이 남는다
    expect(reports).toHaveLength(21);
    expect(reports).toContain(`${STAMP}.json`);
    expect(reports).toContain(`${STAMP}.html`);
    await rm(join(home, ".claude", "projects", "p-proj", "s2.jsonl"));
    await runCheckup(options());
    expect((await readdir(join(stateDir, "cache", "claude-code"))).length).toBe(1);
  });

  it("상태 폴더에 쓰지 못하면 남은 저장을 멈추고 결과 파일을 OS 임시 폴더에 쓴다. 실패로 끝나지 않는다", async () => {
    await put(stateDir, "not a folder");
    // 실행 알림은 실제 파일 오류 코드를 그대로 싣는다. 같은 자리에 상태 폴더를 만들 때 나는 코드와 같다
    const expected = await mkdir(stateDir, { recursive: true }).then(
      () => "none",
      (error: NodeJS.ErrnoException) => error.code,
    );
    expect(expected).toMatch(/^E[A-Z]+$/);
    const outcome = await runCheckup(options());
    expect(outcome.run.saved).toBe(false);
    expect(outcome.run.resultPath).toBe(join(tmp, `chunsik-garage-result-${STAMP}.json`));
    expect(outcome.run.notices).toEqual([{ kind: "save_failed", step: "result", code: expected }]);
    expect(JSON.parse(await readFile(outcome.run.resultPath!, "utf8"))).toEqual(outcome.result);
    // 상태 폴더 자리에 파일이 있으면 상태 파일이 있을 수 없다. 깨진 것이 아니라 없는 것이다
    expect(outcome.result.notices.map((notice) => notice.kind)).not.toContain("state_reset");
  });

  it("상태를 쓰다가 막히면 이력을 쓰지 않고 정리도 하지 않는다. 쓴 결과 파일은 남고 임시 파일은 남지 않는다", async () => {
    await mkdir(join(stateDir, "state.json"), { recursive: true });
    for (let index = 0; index < 21; index++) await put(join(stateDir, "reports", `${resultStamp(NOW - (index + 1) * 60_000)}.json`), "{}");
    const outcome = await runCheckup(options());
    expect(outcome.run.saved).toBe(false);
    expect(outcome.run.notices).toEqual([{ kind: "save_failed", step: "state", code: "EISDIR" }]);
    expect(outcome.run.resultPath).toBe(join(stateDir, "reports", `${STAMP}.json`));
    expect(JSON.parse(await readFile(outcome.run.resultPath!, "utf8"))).toEqual(outcome.result);
    await expect(readFile(join(stateDir, "history.jsonl"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(join(stateDir, "reports"))).toHaveLength(22);
    expect((await readdir(stateDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("이력을 쓰다가 막히면 결과와 상태는 남고 저장하지 않은 것으로 알린다", async () => {
    await mkdir(join(stateDir, "history.jsonl"), { recursive: true });
    const expected = await blockedCode(
      (dir) => mkdir(join(dir, "history.jsonl"), { recursive: true }),
      (dir) => appendHistory(dir, { at: "2026-11-12T03:00:00.000Z", aq: null, axes: { setup: null, efficiency: null, fit: null, intensity: null }, missingAxes: [], rulesVersion: "2.0.0" }),
    );
    const outcome = await runCheckup(options());
    expect(outcome.run.saved).toBe(false);
    expect(outcome.run.notices).toEqual([{ kind: "save_failed", step: "history", code: expected }]);
    expect(JSON.parse(await readFile(join(stateDir, "state.json"), "utf8")).lastCheckupAt).toBe("2026-11-12T03:00:00.000Z");
    expect(outcome.run.resultPath).toBe(join(stateDir, "reports", `${STAMP}.json`));
  });

  it("결과 파일 자리가 막혀 있으면 결과를 OS 임시 폴더에 쓰고 결과 폴더에 임시 파일을 남기지 않는다", async () => {
    await mkdir(join(stateDir, "reports", `${STAMP}.json`), { recursive: true });
    const expected = await blockedCode(
      (dir) => mkdir(join(dir, "reports", `${STAMP}.json`), { recursive: true }),
      (dir) => writeResult(dir, STAMP, {}),
    );
    const outcome = await runCheckup(options());
    expect(outcome.run.notices).toEqual([{ kind: "save_failed", step: "result", code: expected }]);
    expect(outcome.run.resultPath).toBe(join(tmp, `chunsik-garage-result-${STAMP}.json`));
    expect(await readdir(join(stateDir, "reports"))).toEqual([`${STAMP}.json`]);
  });

  it("결과 폴더에 이번 점검보다 뒤 시각의 결과가 20번 있어도(시계가 뒤로 갔다) 방금 쓴 결과는 남는다", async () => {
    for (let index = 0; index < 20; index++) await put(join(stateDir, "reports", `${resultStamp(NOW + (index + 1) * 60_000)}.json`), "{}");
    const outcome = await runCheckup(options());
    expect(outcome.run.saved).toBe(true);
    expect(JSON.parse(await readFile(outcome.run.resultPath!, "utf8"))).toEqual(outcome.result);
    expect(await readdir(join(stateDir, "reports"))).toHaveLength(21);
  });

  it("결과 폴더가 링크면 정리하지 않고 링크라서 하지 않은 정리로 알린다. 저장은 끝난다", async () => {
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere, { recursive: true });
    await linkDir(elsewhere, join(stateDir, "reports"));
    for (let index = 0; index < 21; index++) await put(join(elsewhere, `${resultStamp(NOW - (index + 1) * 60_000)}.json`), "{}");
    const outcome = await runCheckup(options());
    expect(outcome.run.saved).toBe(true);
    expect(outcome.run.notices).toEqual([{ kind: "prune_skipped", what: "reports", link: "reports" }]);
    expect(await readdir(elsewhere)).toHaveLength(23);
  });
});

describe("결과 화면", () => {
  it("결과 폴더에 쓰지 못하면 OS 임시 폴더에 쓰고 알린다. 저장은 끝난다", async () => {
    await mkdir(join(stateDir, "reports", `${STAMP}.html`), { recursive: true });
    const expected = await blockedCode(
      (dir) => mkdir(join(dir, "reports", `${STAMP}.html`), { recursive: true }),
      (dir) => writeReport(dir, STAMP, "<p>"),
    );
    const outcome = await runCheckup(options());
    expect(outcome.run.saved).toBe(true);
    expect(outcome.run.notices).toEqual([{ kind: "report_failed", code: expected }]);
    expect(outcome.run.reportPath).toBe(join(tmp, `chunsik-garage-report-${STAMP}.html`));
    expect(outcome.summary.reportPath).toBe(outcome.run.reportPath);
  });

  it("회차는 이력의 줄 수이고, 저장하지 않은 점검은 저장 안 함이다", async () => {
    await runCheckup(options());
    const second = await runCheckup(options({ lang: "ko" }));
    expect(await readFile(second.run.reportPath!, "utf8")).toContain('<span lang="ko" data-l="ko">2회</span>');
    const unsaved = await runCheckup(options({ save: false }));
    expect(await readFile(unsaved.run.reportPath!, "utf8")).toContain('<dd class="tx"><span lang="en" data-l="en">Not saved</span>');
  });

  it("여는 함수를 주면 쓴 결과 화면을 열고, 열지 못하면 알린다", async () => {
    const opened: string[] = [];
    const ok = await runCheckup(options({ open: async (path) => (opened.push(path), true) }));
    expect(opened).toEqual([ok.run.reportPath]);
    expect(ok.run.notices).toEqual([]);
    const failed = await runCheckup(options({ open: async () => false }));
    expect(failed.run.notices).toEqual([{ kind: "report_unopened" }]);
    expect(failed.run.text.notices).toEqual(["Could not open the report page in a browser. Open the file at the report path."]);
  });

  it("결과 화면을 쓰지 못했으면 열지 않는다", async () => {
    const opened: string[] = [];
    const outcome = await runCheckup(options({ save: false, tmpdir: join(root, "missing", "tmp"), open: async (path) => (opened.push(path), true) }));
    expect(outcome.run.reportPath).toBeNull();
    expect(opened).toEqual([]);
  });
});

describe("저장하지 않는 점검", () => {
  it("상태 폴더에 아무것도 쓰지 않고 캐시도 쓰지 않는다. 결과 파일은 OS 임시 폴더에 쓴다", async () => {
    const outcome = await runCheckup(options({ save: false }));
    expect(outcome.run).toEqual({ durationMs: 250, cachedFiles: 0, saved: false, reportPath: join(tmp, `chunsik-garage-report-${STAMP}.html`), resultPath: join(tmp, `chunsik-garage-result-${STAMP}.json`), notices: [{ kind: "not_saved" }], text: { notices: ["This run does not save, so nothing was written to the state folder. It did not use the cache and is not added to the score history."] } });
    await expect(readdir(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(outcome.run.resultPath!, "utf8"))).toEqual(outcome.result);
  });

  it("지난 상태 파일은 읽어 관측 기록과 무작위 값을 쓰지만 고치지 않는다", async () => {
    await runCheckup(options());
    const before = await readFile(join(stateDir, "state.json"), "utf8");
    const outcome = await runCheckup(options({ save: false, clock: { nowMs: NOW + 86_400_000, timeZone: "Asia/Seoul" } }));
    expect(await readFile(join(stateDir, "state.json"), "utf8")).toBe(before);
    expect(outcome.result.notices.map((notice) => notice.kind)).not.toContain("state_reset");
  });

  it("상태 파일을 지금 읽지 못했으면 관측 기록 없이 점검했다고 알린다", async () => {
    await saveState(stateDir, newState());
    await seal(join(stateDir, "state.json"));
    const outcome = await runCheckup(options({ save: false }));
    expect(outcome.run.notices).toEqual([{ kind: "read_failed", what: "state", code: "EISDIR" }, { kind: "not_saved" }]);
  });

  it("임시 폴더에도 쓰지 못하면 결과 파일 없이 요약만 내고 알린다", async () => {
    const outcome = await runCheckup(options({ save: false, tmpdir: join(root, "missing", "tmp") }));
    expect(outcome.run.resultPath).toBeNull();
    expect(outcome.run.reportPath).toBeNull();
    expect(outcome.run.notices).toEqual([{ kind: "not_saved" }, { kind: "result_unwritten", code: "ENOENT" }, { kind: "report_unwritten", code: "ENOENT" }]);
  });
});

describe("요약과 실행 기록", () => {
  it("요약과 실행 기록에는 스킬·서버·프로젝트의 이름이 들어가지 않는다", async () => {
    const outcome = await runCheckup(options());
    const printed = JSON.stringify({ summary: { ...outcome.summary, reportPath: null }, run: { ...outcome.run, resultPath: null, reportPath: null } });
    expect(printed).not.toContain("secret");
    expect(printed).not.toContain("proj");
  });
});
