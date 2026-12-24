// aq tune apply·verify·undo를 임시 홈 폴더로 시험한다. 점검이 관측 기록을 남긴 뒤 계획하고, 그 계획대로 바꾸고, 확인하고, 되돌린다(설계 7.4, 16.4~16.7, 「6단계 2부 계획 전 결정」)
import { cp, mkdir, readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as zstdModule from "../../src/adapters/codex/zstd.ts";
import { runCheckup, type CheckupOptions } from "../../src/commands/checkup.ts";
import { runTunePlan } from "../../src/commands/tune-plan.ts";
import { runTuneApply, runTuneUndo, runTuneVerify, type TuneRunOptions } from "../../src/commands/tune-run.ts";
import { fingerprintOf } from "../../src/tune/items.ts";
import { practiceDir } from "../../src/practice/state.ts";
import { StateBusy } from "../../src/state/held.ts";
import { writeWebExports } from "../../src/state/web-exports.ts";
import { FOLDERS_FILE } from "../../src/tune/folders.ts";
import { listWorks, loadWork, saveWork, takeLock } from "../../src/tune/work.ts";
import { assistant, user } from "../helpers/claude-lines.ts";
import { linkDir, makeTemp, put, removeTemp, seal } from "../helpers/temp-fs.ts";

const NOW = Date.parse("2026-11-12T03:00:00Z");
const DAY = 86_400_000;
const FILE_TIME = Date.parse("2026-11-11T12:00:00Z");
const ORIGINAL = '{\n  "permissions": {}\n}\n';
const ITEM = "A3:claude-code:idle-db";

let root: string;
let home: string;
let stateDir: string;
let settings: string;

const common = () => ({ env: {}, homedir: home, tmpdir: join(root, "os-tmp"), platform: process.platform, lang: "ko" as const, stateDir, rescan: false, entryFile: join(root, "repo", "src", "entry.ts"), managedDir: join(root, "managed") });
const run = (overrides: Partial<TuneRunOptions> = {}): TuneRunOptions => ({ ...common(), clock: { nowMs: NOW, timeZone: "Asia/Seoul" }, random: () => "fed321", ...overrides });
/** 20일 전의 점검이 그 서버의 관측 기록을 남기고, 지금 계획을 저장한다 */
async function planned(): Promise<string> {
  await runCheckup({ ...common(), clock: { nowMs: NOW - 20 * DAY, timeZone: "Asia/Seoul" }, save: true } satisfies CheckupOptions);
  const plan = await runTunePlan({ ...common(), clock: { nowMs: NOW, timeZone: "Asia/Seoul" }, save: true, random: () => "abc123" });
  expect(plan.plan.items.map((item) => item.id)).toEqual([ITEM]);
  return plan.plan.planId!;
}

beforeEach(async () => {
  root = await makeTemp();
  home = join(root, "home");
  stateDir = join(home, ".chunsik-garage");
  settings = join(home, ".claude", "settings.json");
  const proj = join(root, "work", "proj");
  await mkdir(join(root, "os-tmp"), { recursive: true });
  await put(join(proj, ".git", "HEAD"), "ref: refs/heads/main\n");
  await put(settings, ORIGINAL);
  await put(join(home, ".claude.json"), JSON.stringify({ mcpServers: { "idle-db": { command: "db-server", env: { TOKEN: "secret-value" } } } }));
  for (const [id, at] of [["s1", "2026-11-11T01:00:00Z"], ["s2", "2026-11-10T01:00:00Z"]] as const) {
    const dir = join(home, ".claude", "projects", "p-proj");
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${id}.jsonl`);
    await writeFile(path, `${[user({ at, content: "고쳐 줘", origin: "human", extra: { cwd: proj } }), assistant({ id: `${id}-a`, at, cwd: proj, usage: { input: 10, cacheRead: 80, cacheWrite: 10, output: 5 } })].join("\n")}\n`);
    await utimes(path, FILE_TIME / 1000, FILE_TIME / 1000);
  }
});
afterEach(async () => removeTemp(root));

describe("계획부터 되돌리기까지", () => {
  it("계획대로 바꾸고 기록을 남긴다. 확인하면 꺼져 있고, 되돌리면 그 항목만 빠진다", async () => {
    const planId = await planned();
    const applied = await runTuneApply({ ...run(), planId, itemIds: [ITEM] });
    expect(applied.work.items.map((item) => [item.id, item.state, item.before, item.after])).toEqual([[ITEM, "written", { present: false }, { present: true }]]);
    expect(await readFile(settings, "utf8")).toBe('{\n  "permissions": {},\n  "deniedMcpServers": [\n    { "serverName": "idle-db" }\n  ]\n}\n');
    expect(applied.run.text.items[ITEM]).toBe("바꿨습니다.");
    expect(applied.run.notices.map((notice) => notice.kind)).toEqual(["new-session"]);
    // 기록에는 설정의 다른 값이 들지 않는다
    const record = await readFile(join(stateDir, "tune", `${applied.work.workId}.json`), "utf8");
    expect(record).not.toContain("secret-value");
    expect(applied.work.files[0]!.candidate).toBe(fingerprintOf(await readFile(settings)));

    const verified = await runTuneVerify({ ...run({ random: () => "000001" }), workId: applied.work.workId });
    expect(verified.run.results).toEqual([{ id: ITEM, kept: true, stillOn: false }]);
    expect((await loadWork(stateDir, applied.work.workId))!.items[0]!.state).toBe("verified");

    const undone = await runTuneUndo({ ...run({ random: () => "000002" }), workId: applied.work.workId, itemIds: [] });
    expect(undone.work.items.map((item) => [item.state, item.before, item.after])).toEqual([["written", { present: true }, { present: false }]]);
    expect(await readFile(settings, "utf8")).toBe('{\n  "permissions": {},\n  "deniedMcpServers": []\n}\n');
    expect(undone.run.text.items[ITEM]).toBe("되돌렸습니다.");
    expect((await loadWork(stateDir, applied.work.workId))!.items[0]!.state).toBe("undone");
  });

  it("작업 ID 없이 되돌리면 아직 되돌릴 것이 남은 가장 최근 적용을 되돌리고, 남은 것이 없으면 오류로 끝낸다(0.1.1)", async () => {
    const planId = await planned();
    const applied = await runTuneApply({ ...run(), planId, itemIds: [ITEM] });
    // 같은 항목을 바꾼 더 이른 적용과, 다른 적용을 되돌린 더 늦은 기록을 둔다. 되돌림 기록은 고르지 않는다
    const older = { ...structuredClone(applied.work), workId: "2026-11-12T02-00-00-000Z-aaaaaa", createdAt: "2026-11-12T02:00:00.000Z" };
    const later = { ...structuredClone(applied.work), workId: "2026-11-12T04-00-00-000Z-bbbbbb", createdAt: "2026-11-12T04:00:00.000Z", kind: "undo" as const, planId: null, of: "2026-11-12T01-00-00-000Z-cccccc" };
    await saveWork(stateDir, older);
    await saveWork(stateDir, later);
    expect((await loadWork(stateDir, older.workId))?.kind).toBe("apply");
    expect((await loadWork(stateDir, later.workId))?.kind).toBe("undo");

    const first = await runTuneUndo({ ...run({ random: () => "000002" }), workId: null, itemIds: [] });
    expect(first.work.of).toBe(applied.work.workId);
    expect(first.run.text.items[ITEM]).toBe("되돌렸습니다.");
    expect(await readFile(settings, "utf8")).toBe('{\n  "permissions": {},\n  "deniedMcpServers": []\n}\n');
    expect((await loadWork(stateDir, applied.work.workId))!.items[0]!.state).toBe("undone");

    // 가장 최근 적용을 다 되돌렸으니 그 앞의 적용을 고른다. 이미 원래 값이라 쓰지 않고, 그 적용도 되돌림으로 적는다
    const second = await runTuneUndo({ ...run({ random: () => "000003" }), workId: null, itemIds: [] });
    expect(second.work.of).toBe(older.workId);
    expect([second.work.items[0]!.state, second.work.items[0]!.reason]).toEqual(["not_applied", "already-set"]);
    expect(second.run.text.items[ITEM]).toBe("이미 그 값이라 바꾸지 않았습니다.");
    expect(await readFile(settings, "utf8")).toBe('{\n  "permissions": {},\n  "deniedMcpServers": []\n}\n');
    expect((await loadWork(stateDir, older.workId))!.items[0]!.state).toBe("undone");

    await expect(runTuneUndo({ ...run({ random: () => "000004" }), workId: null, itemIds: [] })).rejects.toMatchObject({ code: "nothing-to-undo" });
  });

  it("가장 최근 작업의 기록을 지금 읽지 못하면 그 앞의 정비를 대신 되돌리지 않는다. 더 오래된 기록을 못 읽는 것은 상관없다", async () => {
    const planId = await planned();
    const applied = await runTuneApply({ ...run(), planId, itemIds: [ITEM] });
    const older = { ...structuredClone(applied.work), workId: "2026-11-12T02-00-00-000Z-aaaaaa", createdAt: "2026-11-12T02:00:00.000Z" };
    await saveWork(stateDir, older);
    const written = await readFile(settings, "utf8");
    const latest = await seal(join(stateDir, "tune", `${applied.work.workId}.json`));
    await expect(runTuneUndo({ ...run({ random: () => "000002" }), workId: null, itemIds: [] })).rejects.toMatchObject({ code: "EISDIR" });
    expect(await readFile(settings, "utf8")).toBe(written);
    await latest();
    await seal(join(stateDir, "tune", `${older.workId}.json`));
    expect((await runTuneUndo({ ...run({ random: () => "000003" }), workId: null, itemIds: [] })).work.of).toBe(applied.work.workId);
  });

  it("최근 정비를 사용자가 직접 되돌려 놓았으면 그 정비를 되돌림으로 적고, 다음 번호 없는 되돌리기는 그 앞 정비를 되돌린다(0.1.1 짝 검토)", async () => {
    const planId = await planned();
    const recent = await runTuneApply({ ...run(), planId, itemIds: [ITEM] });
    // 더 이른 정비가 다른 서버를 꺼 두었다. 기록의 이름을 그 서버로 바꿔 둔다
    const other = ITEM.replace("idle-db", "other-db");
    const older = { ...JSON.parse(JSON.stringify(recent.work).replaceAll("idle-db", "other-db")), workId: "2026-11-12T02-00-00-000Z-aaaaaa", createdAt: "2026-11-12T02:00:00.000Z" };
    await saveWork(stateDir, older);
    expect((await loadWork(stateDir, older.workId))?.items.map((item) => item.id)).toEqual([other]);
    // 사용자가 최근 정비의 서버만 직접 다시 켰다. 더 이른 정비의 서버는 아직 꺼져 있다
    await writeFile(settings, '{\n  "permissions": {},\n  "deniedMcpServers": [\n    { "serverName": "other-db" }\n  ]\n}\n');

    const first = await runTuneUndo({ ...run({ random: () => "000002" }), workId: null, itemIds: [] });
    expect(first.work.of).toBe(recent.work.workId);
    expect(first.run.text.items[ITEM]).toBe("이미 그 값이라 바꾸지 않았습니다.");
    expect((await loadWork(stateDir, recent.work.workId))!.items[0]!.state).toBe("undone");
    expect(await readFile(settings, "utf8")).toBe('{\n  "permissions": {},\n  "deniedMcpServers": [\n    { "serverName": "other-db" }\n  ]\n}\n');

    const second = await runTuneUndo({ ...run({ random: () => "000003" }), workId: null, itemIds: [] });
    expect(second.work.of).toBe(older.workId);
    expect(second.run.text.items[other]).toBe("되돌렸습니다.");
    expect(await readFile(settings, "utf8")).toBe('{\n  "permissions": {},\n  "deniedMcpServers": []\n}\n');
    await expect(runTuneUndo({ ...run({ random: () => "000004" }), workId: null, itemIds: [] })).rejects.toMatchObject({ code: "nothing-to-undo" });
  });

  it("계획 뒤 설정 파일이 바뀌었으면 바꾸지 않고 다시 계획하라고 알린다", async () => {
    const planId = await planned();
    await writeFile(settings, '{\n  "permissions": {"allow": []}\n}\n');
    const applied = await runTuneApply({ ...run(), planId, itemIds: [ITEM] });
    expect(applied.work.items.map((item) => [item.state, item.reason])).toEqual([["not_applied", "changed-since-plan"]]);
    expect(applied.run.notices.map((notice) => notice.kind)).toEqual(["replan"]);
    expect(await readFile(settings, "utf8")).toBe('{\n  "permissions": {"allow": []}\n}\n');
  });
});

describe("셋팅을 지금 읽지 못할 때", () => {
  const local = (): string => join(root, "work", "proj", ".claude", "settings.local.json");
  const sealed = async (): Promise<() => Promise<void>> => {
    await put(local(), "{}\n");
    return seal(local());
  };

  it("적용은 더는 후보가 아니라고 하지 않고 확인하지 못했다고 한다. 풀리면 같은 계획으로 적용된다", async () => {
    const planId = await planned();
    const open = await sealed();
    const refused = await runTuneApply({ ...run(), planId, itemIds: [ITEM] });
    expect(refused.work.items.map((item) => [item.state, item.reason])).toEqual([["not_applied", "not-judged"]]);
    expect(refused.run.text).toEqual({ items: { [ITEM]: "지금 읽지 못한 기록이나 셋팅이 있어 여전히 안 쓰는지 확인하지 못해 바꾸지 않았습니다. 잠시 뒤 다시 적용하고, 그래도 같으면 다시 계획해 까닭을 보세요." }, notices: [] });
    expect(await readFile(settings, "utf8")).toBe(ORIGINAL);
    await open();
    expect((await runTuneApply({ ...run({ random: () => "000002" }), planId, itemIds: [ITEM] })).work.items[0]!.state).toBe("written");
  });

  it("확인은 바꾼 파일을 읽지 못한 것을 값이 달라진 것으로 보지 않는다", async () => {
    const { workId } = (await runTuneApply({ ...run(), planId: await planned(), itemIds: [ITEM] })).work;
    const openSettings = await seal(settings);
    const unread = await runTuneVerify({ ...run(), workId });
    expect(unread.run.results).toEqual([{ id: ITEM, kept: null, reason: "unreadable", stillOn: null }]);
    expect(unread.run.text).toEqual({ items: { [ITEM]: "설정 파일을 지금 읽지 못해 확인하지 못했습니다. 잠시 뒤 다시 확인하세요." }, notices: [] });
    await openSettings();
    expect((await runTuneVerify({ ...run(), workId })).run.results).toEqual([{ id: ITEM, kept: true, stillOn: false }]);
  });

  it("막은 서버의 확인은 다른 층의 설정이나 기록을 읽지 못해도 끝난다. 막는 목록은 어느 층에 적어도 모든 층에 든다", async () => {
    const { workId } = (await runTuneApply({ ...run(), planId: await planned(), itemIds: [ITEM] })).work;
    await sealed();
    await seal(join(home, ".claude", "projects"), "dir");
    await writeFile(join(home, ".claude.json"), "{");
    const { run: outcome, work } = await runTuneVerify({ ...run(), workId });
    expect([outcome.results, outcome.notices, work.items[0]!.state]).toEqual([[{ id: ITEM, kept: true, stillOn: false }], [], "verified"]);
  });
});

describe("적용할 때와 다른 설정 폴더에서 한 확인", () => {
  it("다른 폴더의 셋팅으로 꺼졌다고도 켜졌다고도 하지 않고 어디서 다시 볼지 알린다. 같은 폴더를 다른 표기나 링크로 부른 것은 같은 폴더다", async () => {
    const { workId } = (await runTuneApply({ ...run(), planId: await planned(), itemIds: [ITEM] })).work;
    const claude = join(home, ".claude");
    const seen = async (env: Record<string, string>) => {
      const { work, run: result } = await runTuneVerify({ ...run({ env }), workId });
      return [result.results[0]!.kept, result.results[0]!.stillOn, result.text.notices, work.items[0]!.state];
    };
    const moved = [true, null, [`Claude Code의 설정 폴더가 적용할 때와 달라 꺼져 있는지 보지 못했습니다. ${claude} 폴더를 쓰는 환경에서 다시 확인하세요.`], "written"];
    // 그 서버가 없는 폴더, 같은 이름의 서버가 켜져 있는 폴더
    for (const servers of [{}, { "idle-db": { command: "another-server" } }]) {
      const other = join(root, `claude-${Object.keys(servers).length}`);
      await cp(join(claude, "projects"), join(other, "projects"), { recursive: true, preserveTimestamps: true });
      await put(join(other, ".claude.json"), JSON.stringify({ mcpServers: servers }));
      expect(await seen({ CLAUDE_CONFIG_DIR: other })).toEqual(moved);
      // 그 폴더의 셋팅까지 읽지 못해도 할 일은 적용한 폴더에서 다시 보는 것 하나다
      await writeFile(join(other, ".claude.json"), "{");
      expect(await seen({ CLAUDE_CONFIG_DIR: other })).toEqual(moved);
    }
    await linkDir(claude, join(root, "claude-link"));
    for (const same of [join(root, "claude-link"), `${claude}/`]) expect(await seen({ CLAUDE_CONFIG_DIR: same })).toEqual([true, false, [], "verified"]);
  });
});

describe("바꾼 뒤 설정 파일의 꼴이 달라졌을 때", () => {
  const BOM = "\uFEFF";

  it("확인은 값으로 가른다. 바이트 순서 표시만 붙은 것은 그대로이고, 내용이 깨진 것은 달라졌다고 하지 않고 해석하지 못했다고 하며, 실제로 빠진 것만 달라졌다고 한다", async () => {
    const { workId } = (await runTuneApply({ ...run(), planId: await planned(), itemIds: [ITEM] })).work;
    const written = await readFile(settings, "utf8");
    const seen = async (text: string) => {
      await writeFile(settings, text);
      const { run: result, work } = await runTuneVerify({ ...run(), workId });
      return [result.results[0], result.text.items[ITEM], work.items[0]!.state];
    };
    const broken = [{ id: ITEM, kept: null, reason: "unparsable", stillOn: null }, "설정 파일의 내용을 해석하지 못해 확인하지 못했습니다. 파일을 고친 뒤 다시 확인하세요.", "written"];
    for (const text of ["{", `${BOM}{`, `${written}// 메모\n`, "[]"]) expect(await seen(text), JSON.stringify(text)).toEqual(broken);
    // 글이 없는 설정은 도구가 빈 설정으로 읽어, 끈 서버가 다시 켜진다
    const changed = [{ id: ITEM, kept: false, stillOn: true }, "바꾼 값이 그 뒤에 달라졌습니다. 지금 설정을 확인하세요.", "written"];
    for (const text of ['{ "deniedMcpServers": {} }', written.replace("idle-db", "other-db"), "", "\n"]) expect(await seen(text), JSON.stringify(text)).toEqual(changed);
    expect(await seen(`${BOM}${written}`)).toEqual([{ id: ITEM, kept: true, stillOn: false }, "그대로 꺼져 있습니다.", "verified"]);
    expect(await seen(written)).toEqual([{ id: ITEM, kept: true, stillOn: false }, "그대로 꺼져 있습니다.", "verified"]);
  });

  it("되돌리기는 고칠 수 없는 꼴이면 까닭과 함께 적용하기 전 값으로 직접 되돌리라고 한다", async () => {
    const { workId } = (await runTuneApply({ ...run(), planId: await planned(), itemIds: [ITEM] })).work;
    const written = await readFile(settings, "utf8");
    let count = 2;
    const undo = async (text: string) => {
      await writeFile(settings, text);
      const { work, run: result } = await runTuneUndo({ ...run({ random: () => `00000${++count}` }), workId, itemIds: [] });
      expect(await readFile(settings, "utf8")).toBe(text);
      return [work.items[0]!.state, work.items[0]!.reason, result.text.items[ITEM]];
    };
    expect(await undo(`${BOM}${written}`)).toEqual(["rejected", "byte-order-mark", "설정 파일이 바이트 순서 표시로 시작해 자동으로 고치지 않습니다. 적용하기 전 값으로 직접 되돌리세요."]);
    expect(await undo("{")).toEqual(["rejected", "not-json-object", "설정 파일이 표준 JSON이 아니어서(주석이 든 JSON도 그렇습니다) 자동으로 고치지 않습니다. 적용하기 전 값으로 직접 되돌리세요."]);
    // 다시 고칠 수 있는 꼴이 되면 같은 작업을 되돌릴 수 있다
    await writeFile(settings, written);
    expect((await runTuneUndo({ ...run({ random: () => "000009" }), workId, itemIds: [] })).work.items[0]!.state).toBe("written");
    expect(await readFile(settings, "utf8")).not.toContain("idle-db");
  });

  it("안내대로 직접 되돌려 놓았으면 파일의 꼴이 그대로여도 되돌린 것으로 적어, 번호 없는 되돌리기가 그 앞 정비로 간다", async () => {
    const { workId } = (await runTuneApply({ ...run(), planId: await planned(), itemIds: [ITEM] })).work;
    const written = await readFile(settings, "utf8");
    let count = 2;
    const undo = async (text: string) => {
      await writeFile(settings, text);
      return (await runTuneUndo({ ...run({ random: () => `00000${++count}` }), workId: null, itemIds: [] })).run.text.items[ITEM];
    };
    expect(await undo(`${BOM}${written}`)).toContain("적용하기 전 값으로 직접 되돌리세요.");
    expect(await undo(`${BOM}${ORIGINAL}`)).toBe("이미 그 값이라 바꾸지 않았습니다.");
    expect((await loadWork(stateDir, workId))!.items[0]!.state).toBe("undone");
    await expect(undo(ORIGINAL)).rejects.toMatchObject({ code: "nothing-to-undo" });
  });

  it("설정 파일이 비었으면 끈 값도 없는 것이라, 번호 없는 되돌리기가 파일을 그대로 두고 되돌린 것으로 적는다", async () => {
    const { workId } = (await runTuneApply({ ...run(), planId: await planned(), itemIds: [ITEM] })).work;
    await writeFile(settings, " \n");
    const { work, run: result } = await runTuneUndo({ ...run({ random: () => "000003" }), workId: null, itemIds: [] });
    expect([work.of, work.items[0]!.reason, result.text.items[ITEM]]).toEqual([workId, "already-set", "이미 그 값이라 바꾸지 않았습니다."]);
    expect([await readFile(settings, "utf8"), (await loadWork(stateDir, workId))!.items[0]!.state]).toEqual([" \n", "undone"]);
  });

  it("바꾼 바로 뒤에 본 0바이트는 다른 프로그램이 파일을 비우고 쓰는 중일 수 있어 정하지 않는다. 다음 명령이 다시 본다", async () => {
    const emptied = { afterReplace: async (path: string) => writeFile(path, "") };
    const { work } = await runTuneApply({ ...run({ io: emptied }), planId: await planned(), itemIds: [ITEM] });
    expect([work.items[0]!.state, work.items[0]!.reason]).toEqual(["written", "unconfirmed"]);
    let count = 2;
    // 그 프로그램이 쓰기를 마치니 끈 값이 남아 있다
    const undo = async (io: TuneRunOptions["io"] = {}) => {
      await writeFile(settings, JSON.stringify({ deniedMcpServers: [{ serverName: "idle-db" }] }));
      const { work: undone } = await runTuneUndo({ ...run({ random: () => `00000${++count}`, io }), workId: null, itemIds: [] });
      return [undone.of, undone.items[0]!.state, undone.items[0]!.reason];
    };
    expect(await undo(emptied)).toEqual([work.workId, "written", "unconfirmed"]);
    expect(await undo()).toEqual([work.workId, "written", null]);
    expect([await readFile(settings, "utf8"), (await loadWork(stateDir, work.workId))!.items[0]!.state]).toEqual([expect.not.stringContaining("idle-db"), "undone"]);
  });
});

describe("적용하는 순간에 다른 프로그램이 같은 파일을 쓸 때", () => {
  it("바꾼 바로 뒤에 옛 내용으로 다시 쓰였으면 적용한 것으로 적지 않고 다시 계획하라고 한다. 되돌릴 것도 없다", async () => {
    const io = { afterReplace: async (path: string) => writeFile(path, ORIGINAL) };
    const { work, run: result } = await runTuneApply({ ...run({ io }), planId: await planned(), itemIds: [ITEM] });
    expect([work.items[0]!.state, result.text.items[ITEM], result.notices]).toEqual(["not_applied", "바꾼 바로 뒤에 다른 프로그램이 그 값을 다시 써서 지금은 적용된 상태가 아닙니다. 다시 계획하세요.", [{ kind: "replan" }]]);
    await expect(runTuneUndo({ ...run({ random: () => "000002" }), workId: null, itemIds: [] })).rejects.toMatchObject({ code: "nothing-to-undo" });
  });
});

describe("되돌리는 순간에 다른 프로그램이 같은 파일을 쓸 때", () => {
  it("바꾸기 전이거나 바꾼 뒤 끈 값이 돌아왔으면 다시 되돌리라고 하고, 다른 것만 바뀌었으면 지금 설정을 보라고 한다. 되돌리기 번호로는 되지 않는 확인을 권하지 않는다", async () => {
    const { workId } = (await runTuneApply({ ...run(), planId: await planned(), itemIds: [ITEM] })).work;
    const written = await readFile(settings, "utf8");
    let count = 2;
    const undo = async (io: TuneRunOptions["io"]) => {
      const { work, run: result } = await runTuneUndo({ ...run({ random: () => `00000${++count}`, io }), workId, itemIds: [] });
      return { id: work.workId, item: result.text.items[ITEM], notice: result.text.notices[0] };
    };
    const rewrite = async (path: string): Promise<void> => writeFile(path, `${written}\n`);
    expect(await undo({ beforeRecheck: rewrite })).toMatchObject({ item: "바꾸기 바로 앞에서 파일이 바뀌어 바꾸지 않았습니다. 다시 되돌리세요.", notice: undefined });
    // 권한 대로 다시 했는데 이번에는 되돌린 바로 뒤에 다른 프로그램이 쓴다
    expect(await undo({ afterReplace: rewrite })).toMatchObject({ item: "되돌린 바로 뒤에 다른 프로그램이 그 값을 다시 써서 지금은 되돌린 상태가 아닙니다. 다시 되돌리세요.", notice: undefined });
    const again = await undo({ afterReplace: async (path) => writeFile(path, `${await readFile(path, "utf8")}\n`) });
    expect(again).toMatchObject({ item: "되돌렸습니다.", notice: `${settings}를 되돌린 뒤 다른 프로그램이 다시 썼습니다. 지금 설정을 확인하세요.` });
    await expect(runTuneVerify({ ...run(), workId: again.id })).rejects.toMatchObject({ code: "work-not-found" });
  });

  /** 서버를 하나씩 끈 두 정비. 번호 없는 되돌리기의 결과를 [되돌린 정비, 항목의 문장, 막힌 채 남은 서버]로 낸다 */
  async function twice() {
    const recent = (await runTuneApply({ ...run(), planId: await planned(), itemIds: [ITEM] })).work;
    const older = { ...JSON.parse(JSON.stringify(recent).replaceAll("idle-db", "other-db")), workId: "2026-11-12T02-00-00-000Z-aaaaaa", createdAt: "2026-11-12T02:00:00.000Z" };
    await saveWork(stateDir, older);
    const both = (await readFile(settings, "utf8")).replace('{ "serverName": "idle-db" }', '{ "serverName": "other-db" },\n    { "serverName": "idle-db" }');
    await writeFile(settings, both);
    const denied = async () => (JSON.parse(await readFile(settings, "utf8")) as { deniedMcpServers: { serverName: string }[] }).deniedMcpServers.map((entry) => entry.serverName);
    let count = 2;
    const undo = async (io: TuneRunOptions["io"] = {}) => {
      const { work, run: result } = await runTuneUndo({ ...run({ random: () => `00000${++count}`, io }), workId: null, itemIds: [] });
      return [work.of, Object.values(result.text.items)[0]];
    };
    const states = async () => Promise.all([recent.workId, older.workId].map(async (id) => (await loadWork(stateDir, id))!.items[0]!.state));
    return { recent: recent.workId, older: older.workId, both, denied, undo, states };
  }

  it("바꾼 뒤 끈 값이 돌아왔으면 그 정비는 되돌림이 아니다. 번호 없이 다시 되돌리면 그 앞의 정비가 아니라 같은 정비를 되돌린다", async () => {
    const { recent, older, both, denied, undo, states } = await twice();
    // 편집기가 열어 둔 옛 내용을 되돌린 바로 뒤에 저장한다
    expect(await undo({ afterReplace: async (path) => writeFile(path, both) })).toEqual([recent, "되돌린 바로 뒤에 다른 프로그램이 그 값을 다시 써서 지금은 되돌린 상태가 아닙니다. 다시 되돌리세요."]);
    expect([await denied(), await states()]).toEqual([["other-db", "idle-db"], ["written", "written"]]);
    expect(await undo()).toEqual([recent, "되돌렸습니다."]);
    expect([await denied(), await states()]).toEqual([["other-db"], ["undone", "written"]]);
    expect(await undo()).toEqual([older, "되돌렸습니다."]);
    expect([await denied(), await states()]).toEqual([[], ["undone", "undone"]]);
  });

  it.each([["그대로면 그 앞의 정비를 되돌린다", false], ["끈 값이 돌아왔으면 같은 정비를 다시 되돌린다", true]])("바꾼 뒤 다시 읽지 못했으면 다음 명령이 지금 값을 보고 정한다: %s", async (_, back) => {
    const { recent, older, both, denied, undo, states } = await twice();
    let open = async (): Promise<void> => undefined;
    expect(await undo({ afterReplace: async (path) => void (open = await seal(path)) })).toEqual([recent, "되돌렸습니다."]);
    expect(await states()).toEqual(["written", "written"]);
    await open();
    if (back) await writeFile(settings, both);
    expect(await undo()).toEqual([back ? recent : older, "되돌렸습니다."]);
    expect([await denied(), await states()]).toEqual(back ? [["other-db"], ["undone", "written"]] : [[], ["undone", "undone"]]);
  });
});

const unseen = (tool: string, ...paths: string[]): string => `${tool}의 기록이나 셋팅 가운데 읽지 못한 것이 있어(${paths.join(", ")}) 다른 설정 층에서도 꺼져 있는지 보지 못했습니다. 읽을 수 있게 되면 다시 확인하세요.`;
const zstd = (text: string): Buffer => (zlib as unknown as { zstdCompressSync(data: Buffer): Buffer }).zstdCompressSync(Buffer.from(text));
const record = async (path: string, content: string | Buffer, at = FILE_TIME): Promise<string> => {
  await put(path, content);
  await utimes(path, at / 1000, at / 1000);
  return path;
};

/** Codex 주 세션 하나의 기록. 작업 폴더는 첫 줄에만 있다 */
const codexRecord = (cwd: string, index: number) => {
  const id = `0a0a0a0a-0000-7000-8000-00000000000${index}`;
  const line = (day: string, type: string, payload: object): string => JSON.stringify({ timestamp: `${day}T01:00:00.000Z`, type, payload });
  // 20일 전의 점검도 그 프로젝트를 보게 그 앞에도 쓴 기록이다
  const used = (day: string, count: number): string => {
    const usage = (times: number) => ({ input_tokens: 10 * times, cached_input_tokens: 4 * times, output_tokens: 5 * times, total_tokens: 15 * times });
    return line(day, "token_usage_record", { response_id: `r${index}-${count}`, usage: usage(1), thread_token_usage: usage(count) });
  };
  const lines = [line("2026-10-21", "session_meta", { id, cwd, cli_version: "0.166.0", thread_source: "user" }), used("2026-10-21", 1), used("2026-11-11", 2)];
  const dir = join(home, ".codex", "sessions", "2026", "10", `2${index}`);
  const path = join(dir, `rollout-2026-10-2${index}T01-00-00-${id}.jsonl`);
  return { dir, path, lines, write: (text: string | Buffer = `${lines.join("\n")}\n`, suffix = "", at = FILE_TIME) => record(`${path}${suffix}`, text, at) };
};
type CodexRecord = ReturnType<typeof codexRecord>;
/** 작업 폴더를 알 수 없게 망가진 Codex 기록. 읽지 못한 파일이나 폴더의 경로를 낸다 */
const LOST_CODEX: [string, (hidden: CodexRecord) => Promise<string>, (() => () => void)?][] = [
  ["쓰는 중이라 작업 폴더가 든 첫 줄이 아직 끝나지 않았다", ({ lines, write }) => write(lines[0]!.slice(0, 90), "", NOW)],
  ["작업 폴더가 든 첫 줄이 풀리지 않는다", ({ lines: [meta, ...used], write }) => write(`${[meta!.slice(0, 90), ...used].join("\n")}\n`)],
  ["압축한 기록이 깨져 아무것도 풀리지 않는다", ({ write }) => write(Buffer.from("깨진 압축"), ".zst")],
  ["이 Node.js가 압축을 풀지 못해 열지 않았다", ({ lines, write }) => write(`${lines.join("\n")}\n`, ".zst"), () => {
    const unpack = vi.spyOn(zstdModule, "zstdAvailable").mockReturnValue(false);
    return () => unpack.mockRestore();
  }],
  ["기록을 둔 폴더를 읽지 못한다", async ({ dir, write }) => {
    await write();
    await seal(dir, "dir");
    return dir;
  }],
];
const verifying = (workId: string) => async (env: Record<string, string> = {}) => {
  const { run: outcome } = await runTuneVerify({ ...run({ env }), workId });
  return [outcome.results[0]!.stillOn, outcome.text.notices, (await loadWork(stateDir, workId))!.items[0]!.state];
};

describe("프로젝트가 다시 켠 Codex 서버", () => {
  const CODEX_ITEM = "A4:codex:idle";
  const REOPEN = "[mcp_servers.idle]\nenabled = true\n";
  const layerOf = (name: string): string => join(root, "work", name, ".codex", "config.toml");

  /** 안 쓰는 서버를 끈 PC. 신뢰한 둘째 프로젝트(again)의 설정이 그 서버를 다시 켠다. 그 프로젝트의 기록(hidden)은 아직 없다 */
  async function reopened() {
    const trusted = ["again", "third"].map((name) => join(root, "work", name));
    for (const path of trusted) await put(join(path, ".git", "HEAD"), "ref: refs/heads/main\n");
    await put(layerOf("again"), REOPEN);
    const config = join(home, ".codex", "config.toml");
    await put(config, `${trusted.map((path) => `[projects.${JSON.stringify(path)}]\ntrust_level = "trusted"\n`).join("\n")}\n[mcp_servers.idle]\ncommand = "idle-server"\n`);
    await codexRecord(join(root, "work", "proj"), 0).write();
    await runCheckup({ ...common(), clock: { nowMs: NOW - 20 * DAY, timeZone: "Asia/Seoul" }, save: true } satisfies CheckupOptions);
    const { plan } = await runTunePlan({ ...common(), clock: { nowMs: NOW, timeZone: "Asia/Seoul" }, save: true, random: () => "abc123" });
    expect(plan.items.map((item) => item.id)).toContain(CODEX_ITEM);
    const { work } = await runTuneApply({ ...run(), planId: plan.planId!, itemIds: [CODEX_ITEM] });
    expect(work.items.map((item) => item.state)).toEqual(["written"]);
    return { hidden: codexRecord(trusted[0]!, 1), config, workId: work.workId, verify: verifying(work.workId) };
  }

  it("되돌리기 바로 앞이나 바로 뒤에 다른 프로그램이 원래 값도 끈 값도 아닌 값을 썼으면 다시 되돌리라고 하지 않는다. 다시 되돌려도 덮어쓰지 않는다", async () => {
    const { config, workId } = await reopened();
    const turnOn = async (path: string): Promise<void> => writeFile(path, (await readFile(path, "utf8")).replace('command = "idle-server"\n', 'command = "idle-server"\nenabled = true\n'));
    let count = 2;
    const undo = async (io: TuneRunOptions["io"] = {}) => {
      const { work, run: outcome } = await runTuneUndo({ ...run({ random: () => `00000${++count}`, io }), workId, itemIds: [] });
      return [outcome.text.items[CODEX_ITEM], outcome.notices, work.items[0]!.state];
    };
    const changed = ["적용한 뒤 그 값이 바뀌어 덮어쓰지 않았습니다. 지금 값을 보고 직접 정하세요.", [], "not_applied"];
    const applied = await readFile(config, "utf8");
    expect(await undo({ afterReplace: turnOn })).toEqual(["되돌린 바로 뒤에 다른 프로그램이 다른 값을 썼습니다. 지금 값을 보고 직접 정하세요.", [], "not_applied"]);
    expect(await undo()).toEqual(changed);
    expect(await readFile(config, "utf8")).toContain('command = "idle-server"\nenabled = true\n');
    // 바꾸기 바로 앞에서 쓴 것도 같다
    await writeFile(config, applied);
    expect(await undo({ beforeRecheck: async (path) => writeFile(path, applied.replace("enabled = false", "enabled = true")) })).toEqual(changed);
    expect(await undo()).toEqual(changed);
    expect(await readFile(config, "utf8")).toBe(applied.replace("enabled = false", "enabled = true"));
  });

  it.each(LOST_CODEX)("신뢰한 프로젝트는 그 기록이 없거나 읽지 못해도 모두 보고 판정한다: %s", async (_, damage, prepare) => {
    const restore = prepare?.();
    try {
      const { hidden, verify } = await reopened();
      expect(await verify()).toEqual([true, [], "written"]);
      await damage(hidden);
      expect(await verify()).toEqual([true, [], "written"]);
      await put(layerOf("again"), "");
      expect(await verify()).toEqual([false, [], "verified"]);
    } finally {
      restore?.();
    }
  });

  it.each<[string, (path: string) => Promise<unknown>]>([
    ["풀리지 않는다", (path) => put(path, "[mcp_servers")],
    ["열지 못한다", (path) => seal(path)],
  ])("신뢰한 프로젝트의 설정을 읽지 못하면 꺼져 있다고 적지 않고 그 파일을 알린다. 켜진 곳을 따로 찾았으면 켜진 것이다: %s", async (_, damage) => {
    const { hidden, verify } = await reopened();
    await hidden.write();
    await damage(layerOf("again"));
    expect(await verify()).toEqual([null, [unseen("Codex", layerOf("again"))], "written"]);
    await put(layerOf("third"), REOPEN);
    expect(await verify()).toEqual([true, [], "written"]);
  });

  it("다른 CODEX_HOME에서 꺼져 있는 같은 이름의 서버로 꺼졌다고 적지 않는다", async () => {
    const { verify } = await reopened();
    const [own, other] = [join(home, ".codex"), join(root, "codex-other")];
    await cp(join(own, "sessions"), join(other, "sessions"), { recursive: true, preserveTimestamps: true });
    await put(join(other, "config.toml"), '[mcp_servers.idle]\ncommand = "another-server"\nenabled = false\n');
    expect(await verify({ CODEX_HOME: other })).toEqual([null, [`Codex의 설정 폴더가 적용할 때와 달라 꺼져 있는지 보지 못했습니다. ${own} 폴더를 쓰는 환경에서 다시 확인하세요.`], "written"]);
    expect(await verify({ CODEX_HOME: `${own}/` })).toEqual([true, [], "written"]);
  });
});

describe("프로젝트가 다시 켠 스킬", () => {
  const SKILL_ITEM = "A1:claude-code:idle";
  const WORK_ID = "2026-11-12T02-00-00-000Z-abcabc";
  const again = (): string => join(root, "work", "again");
  const layer = (): string => join(again(), ".claude", "settings.json");
  const sessions = (): string => join(home, ".claude", "projects", "p-again");
  const chats = (): string => join(home, ".gemini", "tmp", "again");
  const verify = (env: Record<string, string> = {}) => verifying(WORK_ID)(env);
  const turnOff = () => put(layer(), "{}");
  const opened = (cwd: string): string => user({ at: "2026-11-11T01:00:00Z", content: "열어만 봤다", origin: "human", extra: { cwd } });
  const claudeSession = (text = `${opened(again())}\n`, at = FILE_TIME) => record(join(sessions(), "s3.jsonl"), text, at);
  const geminiSession = async (text = `${JSON.stringify({ sessionId: "g-1", projectHash: "again", startTime: "2026-11-11T04:00:00.000Z", kind: "main" })}\n`) => {
    await put(join(chats(), ".project_root"), again());
    return record(join(chats(), "chats", "session-2026-11-11T04-00-g1000000.jsonl"), text);
  };
  const codexSession = (): CodexRecord => codexRecord(again(), 1);

  // 안 쓰는 스킬을 끈 PC. 둘째 프로젝트(again)의 설정이 그 스킬을 다시 켠다. 그 프로젝트의 기록은 아직 없다
  beforeEach(async () => {
    await put(join(again(), ".git", "HEAD"), "ref: refs/heads/main\n");
    await put(layer(), '{"skillOverrides":{"idle":"on"}}');
    await put(join(home, ".claude", "skills", "idle", "SKILL.md"), "---\nname: idle\ndescription: 안 쓰는 스킬\n---\n본문\n");
    await put(settings, '{"skillOverrides":{"idle":"off"}}');
    const item = { id: SKILL_ITEM, unit: "A1", tool: "claude-code", target: "idle", file: settings, key: { kind: "json-entry", parent: "skillOverrides", name: "idle" }, before: { present: false }, after: { present: true, value: "off" }, state: "written", reason: null } as const;
    // 0.7.0이 쓴 기록이라 작업 폴더의 목록이 없다
    await saveWork(stateDir, { workId: WORK_ID, kind: "apply", planId: null, of: null, createdAt: "2026-11-12T02:00:00.000Z", appVersion: "0.7.0", items: [item], files: [] });
  });

  /** 읽지 못한 뒤에 다시 읽히게 할 때와 다시 읽지 못하게 할 때 쓰게, 그 도구의 기록을 처음으로 돌린다 */
  const clear = async (): Promise<void> => {
    for (const path of [sessions(), join(home, ".codex", "sessions"), chats()]) for (const kept of [path, `${path}.sealed`]) await rm(kept, { recursive: true, force: true });
  };
  const LOST: [string, string, () => Promise<string>, () => Promise<unknown>, (() => () => void)?][] = [
    ["Claude Code", "쓰는 중이라 첫 줄이 아직 끝나지 않았다", () => claudeSession(opened(again()).slice(0, 90), NOW), () => claudeSession()],
    ["Claude Code", "작업 폴더가 든 줄이 풀리지 않는다", () => claudeSession(`${opened(again()).slice(0, 90)}\n`), () => claudeSession()],
    ...LOST_CODEX.map(([title, damage, prepare]): (typeof LOST)[number] => ["Codex", title, () => damage(codexSession()), () => codexSession().write(), prepare]),
  ];
  it.each(LOST)("어느 도구의 것이든 작업 폴더를 모르는 기록이 있으면 꺼져 있다고 적지 않고 그 파일을 알린다. 한 번 본 프로젝트는 그 뒤에 기록을 읽지 못해도 다시 본다: %s, %s", async (tool, _, damage, repair, prepare) => {
    const lost = await (async () => {
      const restore = prepare?.();
      try {
        const path = await damage();
        expect(await verify()).toEqual([null, [unseen(tool, path)], "written"]);
        return path;
      } finally {
        restore?.();
      }
    })();
    await clear();
    await repair();
    expect(await verify()).toEqual([true, [], "written"]);
    await clear();
    expect(await verify()).toEqual([true, [], "written"]);
    const restore = prepare?.();
    try {
      await damage();
      expect(await verify()).toEqual([true, [], "written"]);
      await turnOff();
      expect(await verify()).toEqual([null, [unseen(tool, lost)], "written"]);
    } finally {
      restore?.();
    }
    await clear();
    expect(await verify()).toEqual([false, [], "verified"]);
  });

  it("기록 폴더를 통째로 읽지 못한 도구가 여럿이면 도구마다 알린다", async () => {
    const folders = [join(home, ".claude", "projects"), join(home, ".gemini", "tmp")];
    await geminiSession();
    const open = [await seal(folders[0]!, "dir"), await seal(folders[1]!, "dir")];
    expect(await verify()).toEqual([null, [unseen("Claude Code", folders[0]!), unseen("Gemini CLI", folders[1]!)], "written"]);
    for (const undo of open) await undo();
    expect(await verify()).toEqual([true, [], "written"]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["Claude Code, 아직 응답이 없다", () => claudeSession()],
    ["Claude Code, 쓰는 중이라 뒤의 줄이 끝나지 않았다", () => claudeSession(`${opened(again())}\n{"type":"assist`, NOW)],
    ["Claude Code, 절반 넘게 풀리지 않는다", () => claudeSession(`${[opened(again()), "{", "{"].join("\n")}\n`)],
    ["Codex, 아직 응답이 없다", () => codexSession().write(`${codexSession().lines[0]!}\n`)],
    ["Codex, 쓰는 중이라 뒤의 줄이 끝나지 않았다", () => codexSession().write(`${codexSession().lines[0]!}\n${codexSession().lines[1]!.slice(0, 90)}`, "", NOW)],
    ["Codex, 절반 넘게 풀리지 않는다", () => codexSession().write(`${[codexSession().lines[0]!, "{", "{"].join("\n")}\n`)],
    ["Codex, 압축한 기록이 중간에 끊겨 앞부분만 읽었다", () => {
      const { lines: [meta, ...used], write } = codexSession();
      return zstdModule.zstdAvailable() ? write(Buffer.concat([zstd(`${meta}\n`), zstd(`${used.join("\n")}\n`).subarray(0, 40)]), ".zst") : write();
    }],
    ["Gemini CLI, 기록이 풀리지 않는다", () => geminiSession("{\n{\n")],
  ])("작업 폴더를 아는 기록은 다 읽지 못했어도 그 프로젝트를 보고 판정한다: %s", async (_, write) => {
    await write();
    expect(await verify()).toEqual([true, [], "written"]);
    await turnOff();
    expect(await verify()).toEqual([false, [], "verified"]);
  });

  it("하위 세션의 기록과, 작업 폴더가 없는 웹 채팅의 내보내기는 읽지 못해도 판정을 막지 않는다", async () => {
    await turnOff();
    await claudeSession();
    await record(join(sessions(), "s3", "subagents", "agent-x.jsonl"), "{\n");
    await put(join(sessions(), "s4", "subagents"), "폴더가 아니다");
    await writeWebExports(stateDir, [{ tool: "web-chatgpt", path: join(root, "export.zip"), addedAt: new Date(NOW).toISOString() }]);
    await put(join(root, "export.zip"), "not a zip");
    expect(await verify()).toEqual([false, [], "verified"]);
  });

  it.each<[string, () => string, string]>([
    ["프로젝트 설정", layer, "{"],
    ["로컬 설정", () => join(again(), ".claude", "settings.local.json"), "{"],
    ["관리 정책", () => join(root, "managed", "managed-settings.json"), "{"],
  ])("%s을 읽지 못하면 꺼져 있다고 적지 않고 그 파일을 알린다", async (_, path, text) => {
    await turnOff();
    await claudeSession();
    await put(path(), text);
    expect(await verify()).toEqual([null, [unseen("Claude Code", path())], "written"]);
  });

  // 설정 폴더를 정하지 않으면 홈의 것, 기본 폴더라도 정해 쓰면 그 폴더 안의 것이다
  const globalFiles = () => [join(home, ".claude.json"), join(home, ".claude", ".claude.json")] as const;
  const environments = (): Record<string, string>[] => [{}, { CLAUDE_CONFIG_DIR: join(home, ".claude") }];

  it.each([0, 1])("기록이 없는 프로젝트도 Claude Code의 전역 파일에 적혀 있으면 어느 자리의 것이든 본다. 그 파일을 읽지 못하면 꺼져 있다고 적지 않고 그 파일을 알린다: %i", async (which) => {
    const list = globalFiles()[which]!;
    for (const env of environments()) {
      await put(list, "{");
      expect(await verify(env)).toEqual([null, [unseen("Claude Code", list)], "written"]);
      const open = await seal(list);
      expect(await verify(env)).toEqual([null, [unseen("Claude Code", list)], "written"]);
      await open();
    }
    await put(list, JSON.stringify({ projects: { [again()]: {}, "work/relative": {} } }));
    for (const env of environments()) {
      await rm(join(stateDir, FOLDERS_FILE), { force: true });
      expect(await verify(env)).toEqual([true, [], "written"]);
    }
    await turnOff();
    expect(await verify()).toEqual([false, [], "verified"]);
  });

  it("플러그인의 설치 기록에만 적힌 프로젝트도 본다. 그 기록을 읽지 못하면 꺼져 있다고 적지 않고 그 파일을 알린다", async () => {
    const installed = join(home, ".claude", "plugins", "installed_plugins.json");
    await put(installed, "{");
    expect(await verify()).toEqual([null, [unseen("Claude Code", installed)], "written"]);
    await put(installed, JSON.stringify({ version: 2, plugins: { "tool@market": [{ scope: "project", projectPath: again(), installPath: join(root, "tool") }] } }));
    expect(await verify()).toEqual([true, [], "written"]);
    await turnOff();
    expect(await verify()).toEqual([false, [], "verified"]);
  });

  it("전역 파일에서 한 번 안 프로젝트는 그 목록에서 빠지거나 그 파일을 읽지 못하게 된 뒤에도 본다", async () => {
    const [list] = globalFiles();
    await put(list, JSON.stringify({ projects: { [again()]: {} } }));
    expect(await verify()).toEqual([true, [], "written"]);
    for (const text of ["{}", "{"]) {
      await put(list, text);
      for (const env of environments()) expect(await verify(env)).toEqual([true, [], "written"]);
    }
    await turnOff();
    expect(await verify()).toEqual([null, [unseen("Claude Code", list)], "written"]);
  });

  it("떼어 낸 작업 사본에서만 연 저장소는 본 저장소를 가리키는 파일을 읽지 못하면 그 파일을 알린다. 한 번 본 뒤에는 그 파일을 읽지 못해도, 그 사본을 지우거나 옮겨도 본다", async () => {
    const [copy, git] = [join(root, "work", "copy"), join(again(), ".git", "worktrees", "copy")];
    const pointer = join(git, "commondir");
    await put(pointer, "../..\n");
    await put(join(copy, ".git"), `gitdir: ${git}\n`);
    await claudeSession(`${opened(copy)}\n`);
    let open = await seal(pointer);
    expect(await verify()).toEqual([null, [unseen("Claude Code", pointer)], "written"]);
    await open();
    expect(await verify()).toEqual([true, [], "written"]);
    open = await seal(pointer);
    expect(await verify()).toEqual([true, [], "written"]);
    await open();
    await rename(copy, join(root, "work", "moved"));
    expect(await verify()).toEqual([true, [], "written"]);
    await turnOff();
    expect(await verify()).toEqual([false, [], "verified"]);
  });

  it("안 작업 폴더의 목록이 풀리지 않으면 꺼져 있다고 적지 않고 그 파일을 알리며, 덮어쓰지 않는다. 지금 읽지 못하면 그만둔다", async () => {
    const list = join(stateDir, FOLDERS_FILE);
    await turnOff();
    for (const text of ["{", "[]", '{"folders":[1]}']) {
      await put(list, text);
      expect(await verify()).toEqual([null, [unseen("Claude Code", list)], "written"]);
      expect(await readFile(list, "utf8")).toBe(text);
    }
    const open = await seal(list);
    await expect(verify()).rejects.toThrow(StateBusy);
    await open();
    await rm(list);
    expect(await verify()).toEqual([false, [], "verified"]);
  });

  it("이번에 본 작업 폴더를 남기지 못하면 확인됨으로 적지 않고 저장하지 못했다고 알린다", async () => {
    await turnOff();
    // 임시 파일의 자리에 폴더가 있어 쓰지 못한다
    const blocked = join(stateDir, `${FOLDERS_FILE}.${process.pid}.tmp`);
    await mkdir(blocked, { recursive: true });
    const { run: outcome } = await runTuneVerify({ ...run(), workId: WORK_ID });
    expect([outcome.results[0]!.stillOn, outcome.notices]).toEqual([false, [{ kind: "record-unsaved", code: expect.stringMatching(/^E[A-Z]+$/) }]]);
    expect((await loadWork(stateDir, WORK_ID))!.items[0]!.state).toBe("written");
    await rm(blocked, { recursive: true });
    expect(await verify()).toEqual([false, [], "verified"]);
  });

  it("전에 본 프로젝트는 그 기록이 없는 기록 폴더를 쓰는 환경에서도 다시 본다", async () => {
    await codexSession().write();
    const other = { CODEX_HOME: join(root, "codex-other") };
    expect(await verify(other)).toEqual([false, [], "verified"]);
    expect(await verify()).toEqual([true, [], "verified"]);
    expect(await verify(other)).toEqual([true, [], "verified"]);
  });

  it("안 작업 폴더는 상태 폴더의 목록에만 둔다. 앞 버전이 통째로 출력하는 작업 기록에도, 명령의 출력에도 넣지 않는다", async () => {
    await claudeSession();
    const outcomes = [await runTuneVerify({ ...run(), workId: WORK_ID }), await runTuneUndo({ ...run({ random: () => "000008" }), workId: WORK_ID, itemIds: [] })];
    const proj = join(root, "work", "proj");
    expect(JSON.parse(await readFile(join(stateDir, FOLDERS_FILE), "utf8"))).toEqual({ folders: [again(), proj] });
    const records = await Promise.all((await readdir(join(stateDir, "tune"))).filter((name) => name.startsWith("2026-")).map((name) => readFile(join(stateDir, "tune", name), "utf8")));
    expect(records).toHaveLength(2);
    for (const path of [again(), proj]) for (const text of [JSON.stringify(outcomes), ...records]) expect(text).not.toContain(JSON.stringify(path).slice(1, -1));
  });
});

describe("스킬과 플러그인을 끈 정비", () => {
  // 스킬은 폴더를 만든 지 14일이 넘어야 후보가 된다. 시험이 방금 만든 폴더라 시계를 먼 뒤에 둔다
  const LATER = Date.parse("2040-11-12T03:00:00Z");
  const at = (nowMs: number) => ({ clock: { nowMs, timeZone: "Asia/Seoul" } });
  const SKILL = "A1:claude-code:idle";
  const PLUGIN = "A2:claude-code:pack@skills-dir";
  const skills = () => join(home, ".claude", "skills");
  const folders = () => [join(root, "work", "proj"), join(root, "work", "seen")] as const;
  let made = 0;
  const random = (): string => String(++made).padStart(6, "0");
  const plan = async () => (await runTunePlan({ ...common(), ...at(LATER), save: true, random })).plan;
  const apply = async (itemIds: string[]) => runTuneApply({ ...run({ ...at(LATER), random }), planId: (await plan()).planId!, itemIds });

  beforeEach(async () => {
    const [used, seen] = folders();
    const text = (name: string): string => `---\nname: ${name}\ndescription: 안 쓰는 스킬\n---\n본문\n`;
    await put(join(skills(), "idle", "SKILL.md"), text("idle"));
    await put(join(skills(), "pack", ".claude-plugin", "plugin.json"), '{"name":"pack"}');
    await put(join(skills(), "pack", "skills", "tidy", "SKILL.md"), text("tidy"));
    const time = "2040-11-11T01:00:00Z";
    const asked = (cwd: string): string => user({ at: time, content: "고쳐 줘", origin: "human", extra: { cwd } });
    await record(join(home, ".claude", "projects", "p-proj", "s8.jsonl"), `${[asked(used), assistant({ id: "a-8", at: time, cwd: used, usage: { input: 10, output: 5 } })].join("\n")}\n`, LATER - DAY);
    // 응답이 없어 점검의 프로젝트 목록에 들지 않는 세션
    await record(join(home, ".claude", "projects", "p-seen", "s9.jsonl"), `${asked(seen)}\n`, LATER - DAY);
    await watched();
  });

  /** 정비하기 20일 전에 점검했다. 그때부터 지켜본 설치다 */
  const watched = () => runCheckup({ ...common(), ...at(LATER - 20 * DAY), save: true } satisfies CheckupOptions);
  const saved = async (): Promise<string[] | null> => readFile(join(stateDir, FOLDERS_FILE), "utf8").then((text) => (JSON.parse(text) as { folders: string[] }).folders, () => null);

  it("적용할 때 알던 작업 폴더를 목록에 남긴다. 서버만 막은 적용과 그 확인은 남기지 않고, 모두 작업 기록과 출력에는 싣지 않는다", async () => {
    expect((await plan()).items.map((item) => item.id).sort()).toEqual([SKILL, PLUGIN, ITEM]);
    const [used, seen] = folders();
    const listed = join(root, "work", "listed");
    await put(join(home, ".claude", ".claude.json"), JSON.stringify({ projects: { [listed]: {} } }));
    for (const [id, known] of [[ITEM, null], [SKILL, [listed, used, seen]], [PLUGIN, [listed, used, seen]]] as const) {
      await rm(join(stateDir, FOLDERS_FILE), { force: true });
      const applied = await apply([id]);
      const { workId } = applied.work;
      expect(applied.work.items.map((item) => item.state)).toEqual(["written"]);
      expect(await saved()).toEqual(known);
      const verified = await runTuneVerify({ ...run(at(LATER)), workId });
      expect([verified.run.results, verified.run.notices]).toEqual([[{ id, kept: true, stillOn: false }], []]);
      expect(await saved()).toEqual(known);
      for (const text of [JSON.stringify([applied, verified]), JSON.stringify(await loadWork(stateDir, workId))]) for (const path of [seen, listed]) expect(text).not.toContain(JSON.stringify(path).slice(1, -1));
    }
  });

  it("떼어 낸 작업 사본에서만 연 저장소도 적용할 때 남긴다. 확인하기 전에 그 사본을 지워도 그 저장소가 다시 켠 것을 본다", async () => {
    const [[used, seen], main] = [folders(), join(root, "work", "main")];
    const git = join(main, ".git", "worktrees", "seen");
    await put(join(git, "commondir"), "../..\n");
    await put(join(seen, ".git"), `gitdir: ${git}\n`);
    await put(join(main, ".claude", "settings.json"), '{"skillOverrides":{"idle":"on"},"enabledPlugins":{"pack@skills-dir":true}}');
    const { workId } = (await apply([SKILL, PLUGIN])).work;
    expect(await saved()).toEqual([main, used, seen]);
    await rm(seen, { recursive: true });
    const { results, notices } = (await runTuneVerify({ ...run(at(LATER)), workId })).run;
    expect([results.map(({ stillOn }) => stillOn), notices]).toEqual([[true, true], []]);
  });

  it("바꾸지 않은 스킬과 플러그인은 확인할 것이 없어 작업 폴더를 남기지 않는다", async () => {
    const { planId } = await plan();
    await put(settings, `\uFEFF${ORIGINAL}`);
    const applied = await runTuneApply({ ...run({ ...at(LATER), random }), planId: planId!, itemIds: [SKILL, PLUGIN] });
    expect(applied.work.items.map((item) => item.state)).toEqual(["rejected", "rejected"]);
    await runTuneVerify({ ...run(at(LATER)), workId: applied.work.workId });
    expect(await saved()).toBeNull();
    // 되돌린 것도 더 확인할 것이 없다
    await put(settings, ORIGINAL);
    const { workId } = (await apply([SKILL])).work;
    await runTuneUndo({ ...run({ ...at(LATER), random }), workId, itemIds: [] });
    await rm(join(stateDir, FOLDERS_FILE));
    await runTuneVerify({ ...run(at(LATER)), workId });
    expect(await saved()).toBeNull();
  });

  it("알던 작업 폴더를 남기지 못하면 아무것도 바꾸지 않는다. 풀리지 않는 목록은 덮어쓰지 않고 적용한다", async () => {
    const list = join(stateDir, FOLDERS_FILE);
    const { planId } = await plan();
    const again = () => runTuneApply({ ...run({ ...at(LATER), random }), planId: planId!, itemIds: [SKILL] });
    await mkdir(list, { recursive: true });
    await expect(again()).rejects.toThrow(StateBusy);
    // 작업 기록도 남기지 않는다. 남기면 다음 계획이 끝나지 않은 작업이 있다고 한다
    expect([await readFile(settings, "utf8"), await listWorks(stateDir)]).toEqual([ORIGINAL, []]);
    await rm(list, { recursive: true });
    await put(list, "{");
    expect((await again()).work.items.map((item) => item.state)).toEqual(["written"]);
    expect(await readFile(list, "utf8")).toBe("{");
  });

  it("이름이 든 파일을 읽지 못하면 다른 곳에서 켜졌어도 꺼져 있다고 하지 않고 그 파일을 알린다", async () => {
    // 플러그인의 이름은 폴더가 아니라 매니페스트에 있고, 프로젝트의 스킬은 폴더의 이름이 다르다
    await rename(join(skills(), "pack"), join(skills(), "pack-main"));
    await watched();
    const manifest = join(skills(), "pack-main", ".claude-plugin", "plugin.json");
    const { workId } = (await apply([SKILL, PLUGIN])).work;
    const verify = async () => {
      const { results, notices } = (await runTuneVerify({ ...run(at(LATER)), workId })).run;
      return [...results.map(({ stillOn }) => stillOn), ...notices.flatMap((notice) => (notice.kind === "unjudged" ? notice.paths : [notice.kind]))];
    };
    const project = join(folders()[0], ".claude");
    const renamed = join(project, "skills", "idle-main", "SKILL.md");
    await put(renamed, "---\nname: idle\n---\n");
    await put(join(project, "settings.json"), '{"skillOverrides":{"idle":"on"},"enabledPlugins":{"pack@skills-dir":true}}');
    expect(await verify()).toEqual([true, true]);
    await put(manifest, "{");
    expect(await verify()).toEqual([true, null, manifest]);
    // 이름을 정할 수 없는 꼴이다. 그 스킬을 켠 것은 다른 이름으로 적었다
    await put(renamed, "---\nname: >\n  idle\n---\n");
    await put(join(project, "settings.json"), '{"skillOverrides":{"idle-main":"on"},"enabledPlugins":{"pack@skills-dir":true}}');
    expect(await verify()).toEqual([null, null, renamed, manifest]);
    await put(manifest, '{"name":"pack"}');
    expect(await verify()).toEqual([null, true, renamed]);
    await put(renamed, "---\nname: other\n---\n");
    await put(join(project, "settings.json"), "{}");
    expect(await verify()).toEqual([false, false]);
  });

  it("계획한 뒤 다 판정하지 못하게 돼 빠진 항목은 더는 후보가 아니라고 하지 않는다. 풀리면 같은 계획으로 적용된다", async () => {
    const { planId } = await plan();
    const again = async (...itemIds: string[]) => (await runTuneApply({ ...run({ ...at(LATER), random }), planId: planId!, itemIds })).work.items.map((item) => item.reason ?? item.state);
    const manifest = join(skills(), "pack", ".claude-plugin", "plugin.json");
    // 구성을 모르는 플러그인은 스킬과 플러그인에 걸리고, 서버와는 상관없다
    await put(manifest, "{");
    expect(await again(SKILL, PLUGIN)).toEqual(["not-judged", "not-judged"]);
    await put(manifest, '{"name":"pack"}');
    // 플러그인에 든 스킬의 이름을 모르면 그 플러그인도 쓰는지 모른다
    const open = await seal(join(skills(), "pack", "skills", "tidy", "SKILL.md"));
    expect(await again(SKILL, PLUGIN)).toEqual(["not-judged", "not-judged"]);
    await open();
    // 다른 곳의 이름을 모르는 스킬은 플러그인과 상관없다. 그 사이 쓴 플러그인은 더는 후보가 아니다
    await put(join(skills(), "odd", "SKILL.md"), "---\nname: >\n  odd\n---\n");
    const used = { type: "tool_use", id: "t1", name: "Skill", input: { skill: "pack:tidy" } };
    const time = "2040-11-11T02:00:00Z";
    await record(join(home, ".claude", "projects", "p-proj", "s10.jsonl"), `${[user({ at: time, content: "정리해 줘", origin: "human", extra: { cwd: folders()[0] } }), assistant({ id: "a-10", at: time, cwd: folders()[0], usage: { input: 10, output: 5 }, content: [used] })].join("\n")}\n`, LATER - DAY);
    expect(await again(SKILL, PLUGIN)).toEqual(["not-judged", "no-longer-candidate"]);
    await rm(join(skills(), "odd"), { recursive: true });
    // 상태 파일이 깨지면 네 단위 모두 지켜본 기록이 없다
    const state = join(stateDir, "state.json");
    const text = await readFile(state, "utf8");
    await put(state, "{");
    expect(await again(SKILL, ITEM)).toEqual(["not-judged", "not-judged"]);
    await put(state, text);
    expect(await again(SKILL, ITEM)).toEqual(["written", "written"]);
  });

  it("계획한 뒤 끄면 다른 프로젝트의 플러그인까지 영향을 받게 된 플러그인은 바꾸지 않고 그 까닭을 말한다. 함께 고른 스킬은 바꾼다", async () => {
    const { planId, items } = await plan();
    expect(items.find((item) => item.id === PLUGIN)).toMatchObject({ blocked: null });
    const again = async (...itemIds: string[]) => (await runTuneApply({ ...run({ ...at(LATER), random }), planId: planId!, itemIds })).work.items.map((item) => item.reason ?? item.state);
    // 응답이 없어 점검의 프로젝트 목록에 들지 않는 곳이다
    const manifest = join(folders()[1], ".claude", "skills", "pack-main", ".claude-plugin", "plugin.json");
    for (const text of ['{"name":"pack"}', '{"name":"user","dependencies":["pack"]}']) {
      await put(manifest, text);
      expect(await again(PLUGIN), text).toEqual(["tied-elsewhere"]);
      expect(await readFile(settings, "utf8")).toBe(ORIGINAL);
    }
    expect(await again(SKILL, PLUGIN)).toEqual(["written", "tied-elsewhere"]);
    await put(settings, ORIGINAL);
    await put(manifest, '{"name":"user","dependencies":["other"]}');
    expect(await again(PLUGIN)).toEqual(["written"]);
  });

  it("항목마다 다른 까닭을 도구 하나의 알림으로 묶고, 겹치는 경로는 한 번만 적는다", async () => {
    const { workId } = (await apply([SKILL, PLUGIN])).work;
    const verify = async () => (await runTuneVerify({ ...run(at(LATER)), workId })).run;
    // 둘 다 프로젝트의 설정이 다시 켤 수 있고, 플러그인의 설치 기록에는 프로젝트의 목록도 들었다
    const [project, installed] = [join(folders()[0], ".claude", "settings.json"), join(home, ".claude", "plugins", "installed_plugins.json")];
    for (const path of [project, installed]) await put(path, "{");
    const broken = await verify();
    expect(broken.results).toEqual([SKILL, PLUGIN].map((id) => ({ id, kept: true, stillOn: null })));
    expect(broken.notices).toEqual([{ kind: "unjudged", tool: "claude-code", paths: [project, installed] }]);
    await put(project, "{}");
    await put(installed, '{"version":2,"plugins":{}}');
    expect(await verify()).toMatchObject({ results: [SKILL, PLUGIN].map((id) => ({ id, kept: true, stillOn: false })), notices: [] });
  });
});

describe("막은 서버와 이름이 같은 플러그인의 서버", () => {
  it("플러그인의 서버는 이름으로 막히지 않으므로 끈 대상으로 보지 않는다", async () => {
    const { workId } = (await runTuneApply({ ...run(), planId: await planned(), itemIds: [ITEM] })).work;
    const helper = join(home, ".claude", "skills", "helper");
    await put(join(helper, ".claude-plugin", "plugin.json"), '{"name":"helper"}');
    await put(join(helper, ".mcp.json"), '{"mcpServers":{"idle-db":{"command":"db-server"}}}');
    // 사용자가 막은 것을 풀고 그 서버를 지웠으면 남은 것은 플러그인의 것뿐이다. 켜져 있지 않아도 쓴 값이 없으니 확인된 것은 아니다
    const json = join(home, ".claude.json");
    const [blocked, servers] = [await readFile(settings, "utf8"), await readFile(json, "utf8")];
    await writeFile(settings, ORIGINAL);
    await writeFile(json, "{}");
    const gone = await runTuneVerify({ ...run(), workId });
    expect([gone.run.results, gone.work.items[0]!.state]).toEqual([[{ id: ITEM, kept: false, stillOn: false }], "written"]);
    await writeFile(settings, blocked);
    await writeFile(json, servers);
    expect(await verifying(workId)()).toEqual([false, [], "verified"]);
  });
});

describe("작업 기록을 저장하지 못할 때", () => {
  const busy = async (): Promise<void> => {
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  };
  const UNSAVED = "작업 기록을 저장하지 못했습니다(EBUSY). 설정 파일은 위에 적은 대로이고, 기록은 다음 정비 명령이 맞춥니다.";

  it("설정을 바꾼 뒤에 못 적었으면 오류로 끝내지 않고 바꾼 것과 못 적은 것을 알린다. 다음 명령이 실제 파일로 맞춘다", async () => {
    const planId = await planned();
    let saves = 0;
    const applied = await runTuneApply({ ...run({ io: { save: (work) => (++saves > 1 ? busy() : saveWork(stateDir, work)) } }), planId, itemIds: [ITEM] });
    expect(applied.work.items[0]!.state).toBe("written");
    expect(applied.run.notices).toEqual([{ kind: "record-unsaved", code: "EBUSY" }, { kind: "new-session" }]);
    expect(applied.run.text.notices[0]).toBe(UNSAVED);
    const { workId } = applied.work;
    const unsaved = await runTuneVerify({ ...run({ io: { save: busy } }), workId });
    expect(unsaved.run.results).toEqual([{ id: ITEM, kept: true, stillOn: false }]);
    expect(unsaved.run.notices).toEqual([{ kind: "reconciled", count: 1 }, { kind: "record-unsaved", code: "EBUSY" }]);
    expect((await loadWork(stateDir, workId))!.items[0]!.state).toBe("written");
    const verified = await runTuneVerify({ ...run(), workId });
    expect(verified.run.results).toEqual([{ id: ITEM, kept: true, stillOn: false }]);
    expect(verified.run.notices).toEqual([]);

    // 되돌린 뒤 적용의 기록에 못 적은 것. 되돌리기의 기록은 적혔다
    const undone = await runTuneUndo({ ...run({ random: () => "000003", io: { save: (work) => (work.kind === "apply" ? busy() : saveWork(stateDir, work)) } }), workId, itemIds: [] });
    expect(undone.work.items[0]!.state).toBe("written");
    expect(undone.run.text.notices[0]).toBe(UNSAVED);
    expect(await readFile(settings, "utf8")).not.toContain("idle-db");
    expect((await loadWork(stateDir, workId))!.items[0]!.state).toBe("verified");
    await expect(runTuneUndo({ ...run(), workId: null, itemIds: [] })).rejects.toMatchObject({ code: "nothing-to-undo" });
    expect((await loadWork(stateDir, workId))!.items[0]!.state).toBe("undone");
  });

  it("끊긴 정비의 설정 파일을 지금 읽지 못하면 되돌리기와 확인은 아무것도 바꾸지 않고 그만둔다. 그 앞의 정비를 대신 되돌리지 않는다", async () => {
    const planId = await planned();
    let saves = 0;
    const { workId } = (await runTuneApply({ ...run({ io: { save: (work) => (++saves > 1 ? busy() : saveWork(stateDir, work)) } }), planId, itemIds: [ITEM] })).work;
    // 기록에는 「쓰는 중」까지만 남았다
    const stuck = (await loadWork(stateDir, workId))!;
    expect(stuck.items[0]!.state).toBe("writing");
    await saveWork(stateDir, { ...stuck, workId: "2026-11-12T02-00-00-000Z-aaaaaa", createdAt: "2026-11-12T02:00:00.000Z", items: stuck.items.map((item) => ({ ...item, state: "written" as const })) });
    const open = await seal(settings);
    for (const id of [null, workId]) await expect(runTuneUndo({ ...run(), workId: id, itemIds: [] })).rejects.toMatchObject({ code: "state-busy" });
    await expect(runTuneVerify({ ...run(), workId })).rejects.toMatchObject({ code: "state-busy" });
    expect((await loadWork(stateDir, workId))!.items[0]!.state).toBe("writing");
    await open();
    expect((await runTuneUndo({ ...run({ random: () => "000005" }), workId: null, itemIds: [] })).work.of).toBe(workId);
  });

  it("바꾸기 전에 못 적었으면 설정을 바꾸지 않고 그 까닭을 적는다", async () => {
    const planId = await planned();
    const applied = await runTuneApply({ ...run({ io: { save: busy } }), planId, itemIds: [ITEM] });
    expect(applied.work.items.map((item) => [item.state, item.reason])).toEqual([["not_applied", "record-unsaved"]]);
    expect(applied.run.text.items[ITEM]).toBe("작업 기록을 먼저 저장하지 못해 바꾸지 않았습니다. 잠시 뒤 다시 하세요.");
    expect(await readFile(settings, "utf8")).toBe(ORIGINAL);
  });
});

describe("2교시 시험 기록의 귀속 불명", () => {
  const breakOrigins = async () => put(join(practiceDir(stateDir), "origins", "2026-12-01T09-00-00-000Z-0a0a0a.json"), "{ broken");

  it("적용은 거절하고 파일을 바꾸지 않으며, 확인은 꺼졌는지 판정하지 않고(null) 확인 완료로 적지 않는다", async () => {
    const planId = await planned();
    const applied = await runTuneApply({ ...run(), planId, itemIds: [ITEM] });
    const after = await readFile(settings, "utf8");
    await breakOrigins();
    const verified = await runTuneVerify({ ...run({ random: () => "000001" }), workId: applied.work.workId });
    expect(verified.run.results).toEqual([{ id: ITEM, kept: true, stillOn: null }]);
    expect(verified.run.text.items[ITEM]).toBe("파일에는 그대로지만 이번에는 꺼졌는지 확인하지 못했습니다.");
    expect(verified.run.notices.map((notice) => notice.kind)).toContain("practice-unknown");
    expect((await loadWork(stateDir, applied.work.workId))!.items[0]!.state).toBe("written");
    expect(await readFile(settings, "utf8")).toBe(after);
  });

  it("귀속이 불명이면 새 적용은 그 까닭으로 거절한다", async () => {
    const planId = await planned();
    await breakOrigins();
    const applied = await runTuneApply({ ...run(), planId, itemIds: [ITEM] });
    expect(applied.work.items.map((item) => [item.state, item.reason])).toEqual([["rejected", "practice-attribution-unknown"]]);
    expect(applied.run.text.items[ITEM]).toBe("실전 시험 기록과 평소 사용을 가르지 못해 바꾸지 않았습니다. 시험 기록이 정리된 뒤 다시 적용하세요.");
    expect(await readFile(settings, "utf8")).toBe(ORIGINAL);
  });

  it("계획은 끌 것이 없다고 하지 않고 고르지 않은 까닭을 알린다", async () => {
    await planned();
    await breakOrigins();
    const plan = await runTunePlan({ ...common(), clock: { nowMs: NOW, timeZone: "Asia/Seoul" }, save: false });
    expect(plan.plan.items).toEqual([]);
    expect(plan.run.notices).toEqual([{ kind: "practice_unknown" }, { kind: "not_saved" }]);
    expect(plan.run.text.notices[0]).toBe("실전 시험 기록과 평소 사용을 가르지 못해 끌 것을 고르지 않았습니다. 시험 기록이 정리된 뒤 다시 계획하세요.");
  });
});

describe("오류와 끊긴 작업", () => {
  it("잠금이 살아 있거나, 계획이 없거나, 항목이 그 계획에 없으면 오류로 끝내고 아무것도 바꾸지 않는다", async () => {
    const planId = await planned();
    const lock = await takeLock(stateDir);
    await expect(runTuneApply({ ...run(), planId, itemIds: [ITEM] })).rejects.toMatchObject({ code: "locked" });
    await lock!.release();
    await expect(runTuneApply({ ...run(), planId: "2026-11-12T03-00-00-000Z-000000", itemIds: [ITEM] })).rejects.toMatchObject({ code: "plan-not-found" });
    await expect(runTuneApply({ ...run(), planId, itemIds: ["A1:claude-code:nope"] })).rejects.toMatchObject({ code: "item-not-in-plan" });
    await expect(runTuneUndo({ ...run(), workId: "2026-11-12T03-00-00-000Z-000000", itemIds: [] })).rejects.toMatchObject({ code: "work-not-found" });
    expect(await readFile(settings, "utf8")).toBe(ORIGINAL);
  });

  it("끊긴 작업이 있으면 계획은 알리기만 하고, 다음 적용이 먼저 실제 파일로 맞춘다", async () => {
    const planId = await planned();
    const stuck = {
      workId: "2026-11-11T00-00-00-000Z-aaaaaa",
      kind: "apply" as const,
      planId,
      of: null,
      createdAt: "2026-11-11T00:00:00.000Z",
      appVersion: "0.0.0",
      items: [{ id: ITEM, unit: "A3" as const, tool: "claude-code" as const, target: "idle-db", file: settings, key: { kind: "json-list-add" as const, parent: "deniedMcpServers" as const, entry: { serverName: "idle-db" } }, before: { present: false as const }, after: { present: true as const }, state: "writing" as const, reason: null }],
      files: [{ path: settings, items: [ITEM], before: fingerprintOf(Buffer.from(ORIGINAL)), candidate: "0".repeat(64) }],
    };
    await saveWork(stateDir, stuck);
    const plan = await runTunePlan({ ...common(), clock: { nowMs: NOW, timeZone: "Asia/Seoul" }, save: false });
    expect(plan.run.notices).toContainEqual({ kind: "unfinished_work", count: 1 });
    const applied = await runTuneApply({ ...run(), planId, itemIds: [ITEM] });
    expect(applied.run.notices[0]).toEqual({ kind: "reconciled", count: 1 });
    expect((await loadWork(stateDir, stuck.workId))!.items[0]!.state).toBe("not_applied");
    expect(applied.work.items[0]!.state).toBe("written");
  });
});
