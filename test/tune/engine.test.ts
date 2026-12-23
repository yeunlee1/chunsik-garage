// 파일마다의 적용과 되돌리기를 임시 폴더의 설정 파일로 시험한다. 다른 프로그램의 끼어듦은 적용 함수가 받는 자리로 흉내 낸다(설계 16.3, 16.5, 16.6, 「6단계 2부 계획 전 결정」 5·8·12번)
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { replaceSetting, runFiles, type EngineIo } from "../../src/tune/engine.ts";
import { fingerprintOf, readTarget } from "../../src/tune/items.ts";
import type { TuneWork, WorkItem } from "../../src/tune/work.ts";
import { makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

let root: string;
let settings: string;
let config: string;
let saved: string[][];
beforeEach(async () => {
  root = await makeTemp();
  settings = join(root, "claude", "settings.json");
  config = join(root, "codex", "config.toml");
  saved = [];
});
afterEach(async () => removeTemp(root));

const SETTINGS = '{\n  "skillOverrides": {\n    "idle": "on"\n  }\n}\n';
const CONFIG = '[mcp_servers.db]\ncommand = "x"\n';

const skillItem = (file: string, input: Partial<WorkItem> = {}): WorkItem => ({
  id: "A1:claude-code:idle",
  unit: "A1",
  tool: "claude-code",
  target: "idle",
  file,
  key: { kind: "json-entry", parent: "skillOverrides", name: "idle" },
  before: { present: false },
  after: { present: true, value: "off" },
  state: "planned",
  reason: null,
  ...input,
});
const denyItem = (file: string): WorkItem => ({ ...skillItem(file), id: "A3:claude-code:db", unit: "A3", target: "db", key: { kind: "json-list-add", parent: "deniedMcpServers", entry: { serverName: "db" } }, after: { present: true } });
const serverItem = (file: string, input: Partial<WorkItem> = {}): WorkItem => ({ ...skillItem(file), id: "A4:codex:db", unit: "A4", tool: "codex", target: "db", key: { kind: "toml-table-key", table: "db", key: "enabled" }, after: { present: true, value: false }, ...input });
const workOf = (items: WorkItem[], kind: TuneWork["kind"] = "apply"): TuneWork => ({
  workId: "2026-11-16T00-00-00-000Z-abc123",
  kind,
  planId: null,
  of: null,
  createdAt: "2026-11-16T00:00:00.000Z",
  appVersion: "0.0.0",
  items,
  files: [...new Set(items.map((item) => item.file))].map((path) => ({ path, items: items.filter((item) => item.file === path).map((item) => item.id), before: null, candidate: null })),
});
const io = (extra: Partial<EngineIo> = {}): EngineIo => ({
  read: readTarget,
  replace: replaceSetting,
  save: async (work) => {
    saved.push(work.items.map((item) => item.state));
  },
  ...extra,
});
const plannedOf = async (...paths: string[]): Promise<Map<string, string>> => new Map(await Promise.all(paths.map(async (path) => [path, fingerprintOf(await readFile(path))] as const)));

describe("적용", () => {
  it("파일마다 한 번에 바꾼다. 쓰는 중을 먼저 적고 쓴 뒤 썼음을 적으며, 바꾸기 전 값은 그 바이트의 것이다", async () => {
    await put(settings, SETTINGS);
    await put(config, CONFIG);
    const work = workOf([skillItem(settings), denyItem(settings), serverItem(config)]);
    expect(await runFiles(work, io(), await plannedOf(settings, config))).toEqual([]);
    expect(work.items.map((item) => [item.state, item.before])).toEqual([
      ["written", { present: true, value: "on" }],
      ["written", { present: false }],
      ["written", { present: false }],
    ]);
    expect(await readFile(settings, "utf8")).toBe('{\n  "skillOverrides": {\n    "idle": "off"\n  },\n  "deniedMcpServers": [\n    { "serverName": "db" }\n  ]\n}\n');
    expect(await readFile(config, "utf8")).toBe('[mcp_servers.db]\nenabled = false\ncommand = "x"\n');
    expect(saved).toContainEqual(["writing", "writing", "planned"]);
    expect(work.files.map((file) => file.candidate !== null)).toEqual([true, true]);
  });

  it("계획 뒤 파일이 바뀌었으면 적용 안 됨이고, 다시 보기 전에 바뀌면 바꾸지 않아 그 변경이 남는다", async () => {
    await put(settings, SETTINGS);
    const planned = await plannedOf(settings);
    await writeFile(settings, SETTINGS.replace('"on"', '"name-only"'));
    const first = workOf([skillItem(settings)]);
    await runFiles(first, io(), planned);
    expect([first.items[0]!.state, first.items[0]!.reason]).toEqual(["not_applied", "changed-since-plan"]);

    // 고칠 수 없는 꼴로 바뀌었어도 다시 계획하라고 한다. 그 까닭은 새 계획이 말한다
    for (const text of ['{"other": true}\n', "{"]) {
      await put(settings, SETTINGS);
      const second = workOf([skillItem(settings)]);
      await runFiles(second, io({ beforeRecheck: async (path) => writeFile(path, text) }), await plannedOf(settings));
      expect([second.items[0]!.state, second.items[0]!.reason]).toEqual(["not_applied", "changed-before-write"]);
      expect(await readFile(settings, "utf8")).toBe(text);
    }
  });

  it.each(["apply", "undo"] as const)("갈아 끼운 뒤 누가 다시 썼으면 항목마다 쓴 값이 남았는지 본다. 남지 않았으면 적용 안 됨이고, 보지 못했으면 그렇다고 적어 둔다(%s)", async (kind) => {
    const textOf = (idle: string, denied: string): string => `{ "skillOverrides": { "idle": "${idle}" }, "deniedMcpServers": ${denied} }\n`;
    const [on, off] = [textOf("on", "[]"), textOf("off", '[{ "serverName": "db" }]')];
    const [from, to] = kind === "apply" ? [on, off] : [off, on];
    const after = async (text: string) => {
      await put(settings, from);
      saved = [];
      const items = [skillItem(settings, { before: { present: true, value: "on" } }), denyItem(settings)];
      const work = workOf(kind === "apply" ? items : items.map((item) => ({ ...item, before: item.after, after: item.before })), kind);
      const notices = await runFiles(work, io({ afterReplace: async (path) => writeFile(path, text) }), kind === "apply" ? await plannedOf(settings) : null);
      const states = work.items.map((item) => item.state);
      // 다시 보기 전에 끊겨도 기록에 썼음이 남지 않게, 다시 본 뒤에 한 번만 적는다
      expect(saved).toEqual([["writing", "writing"], states]);
      return [work.items.map((item, index) => [states[index], item.reason]), notices];
    };
    const [kept, lost, unseen] = [["written", null], ["not_applied", "overwritten"], ["written", "unconfirmed"]];
    const again = [{ kind: "overwritten", path: settings }];
    expect(await after(to.replace("{", '{ "model": "opus",'))).toEqual([[kept, kept], again]);
    expect(await after(textOf(kind === "apply" ? "off" : "on", kind === "apply" ? "[]" : '[{ "serverName": "db" }]'))).toEqual([[kept, lost], again]);
    // 남은 것이 없으면 항목의 문장이 다 말하므로 확인하라고 따로 알리지 않는다
    expect(await after(from)).toEqual([[lost, lost], []]);
    // 셋째 값이면 새 계획은 되지만, 되돌리기는 다시 해도 덮어쓰지 않으므로 그 까닭을 바로 적는다
    expect(await after(textOf("name-only", "{}"))).toEqual([kind === "apply" ? [lost, lost] : [["not_applied", "changed-after-write"], ["rejected", "parent-shape"]], []]);
    expect(await after("{")).toEqual([[unseen, unseen], again]);
  });

  it.each([
    ["적용한 값 그대로", '{ "skillOverrides": { "idle": "off" }, "deniedMcpServers": [{ "serverName": "db" }] }\n', true],
    ["이미 이전 값", '{ "skillOverrides": { "idle": "on" }, "deniedMcpServers": [] }', false],
    ["셋째 값과 다른 꼴", '{ "skillOverrides": { "idle": "name-only" }, "deniedMcpServers": {} }', false],
    ["적용한 값인데 고칠 수 없는 꼴", '\uFEFF{ "skillOverrides": { "idle": "off" }, "deniedMcpServers": [{ "serverName": "db" }] }', false],
    ["예상하지 못한 값", '{ "skillOverrides": { "idle": 3 }, "deniedMcpServers": [{ "serverName": "db" }, { "serverName": "db" }] }', null],
  ])("되돌리기 바로 앞이나 바로 뒤에 다른 프로그램이 쓴 것을 다시 되돌리면 되는지가 까닭과 맞는다: %s", async (_, text, works) => {
    const items = (): WorkItem[] => [skillItem(settings, { before: { present: true, value: "on" } }), denyItem(settings)].map((item) => ({ ...item, before: item.after, after: item.before }));
    for (const [when, retry] of [["beforeRecheck", "changed-before-write"], ["afterReplace", "overwritten"]] as const) {
      await put(settings, '{ "skillOverrides": { "idle": "off" }, "deniedMcpServers": [{ "serverName": "db" }] }');
      const first = workOf(items(), "undo");
      await runFiles(first, io({ [when]: async (path: string) => writeFile(path, text) }), null);
      const second = workOf(items(), "undo");
      await runFiles(second, io(), null);
      // 다시 되돌리라고 한 것(retry)만 다시 했을 때 되돌려진다
      expect(second.items.map((item) => item.state === "written"), when).toEqual(first.items.map((item) => item.reason === retry));
      if (works !== null) expect(first.items.map((item) => item.reason === retry), when).toEqual([works, works]);
    }
  });

  it("갈아 끼우기가 실패하면 적용 안 됨이며 원본은 그대로다", async () => {
    await put(settings, SETTINGS);
    const fourth = workOf([skillItem(settings)]);
    const busy = async (): Promise<void> => {
      throw Object.assign(new Error("busy"), { code: "EPERM" });
    };
    await runFiles(fourth, io({ replace: busy }), await plannedOf(settings));
    expect([fourth.items[0]!.state, fourth.items[0]!.reason]).toEqual(["not_applied", "EPERM"]);
    expect(await readFile(settings, "utf8")).toBe(SETTINGS);
  });

  it("파일을 지금 읽지 못한 것은 바뀐 것이 아니다. 바꾸기 전이면 바꾸지 않고, 바꾼 뒤면 바꿨다고 하되 다시 보지 못했다고 알린다", async () => {
    const unreadAt = (nth: number): EngineIo["read"] => {
      let count = 0;
      return async (path) => (++count === nth ? { status: "unreadable" } : readTarget(path));
    };
    for (const nth of [1, 2]) {
      await put(settings, SETTINGS);
      const work = workOf([skillItem(settings)]);
      expect(await runFiles(work, io({ read: unreadAt(nth) }), await plannedOf(settings))).toEqual([]);
      expect([work.items[0]!.state, work.items[0]!.reason]).toEqual(["not_applied", "unreadable"]);
      expect(await readFile(settings, "utf8")).toBe(SETTINGS);
    }
    const work = workOf([skillItem(settings)]);
    expect(await runFiles(work, io({ read: unreadAt(3) }), await plannedOf(settings))).toEqual([{ kind: "unread", path: settings }]);
    expect([work.items[0]!.state, work.items[0]!.reason]).toEqual(["written", "unconfirmed"]);
    expect(await readFile(settings, "utf8")).toContain('"idle": "off"');
  });

  it("그 바이트로 고칠 수 없는 항목만 거절하고 같은 파일의 다른 항목은 계속한다. 이미 쓸 값이면 바꾸지 않는다", async () => {
    await put(settings, '{\n  "skillOverrides": {\n    "idle": 3,\n    "done": "off"\n  }\n}\n');
    const done = skillItem(settings, { id: "A1:claude-code:done", target: "done", key: { kind: "json-entry", parent: "skillOverrides", name: "done" } });
    const work = workOf([skillItem(settings), done, denyItem(settings)]);
    await runFiles(work, io(), await plannedOf(settings));
    expect(work.items.map((item) => [item.state, item.reason])).toEqual([
      ["rejected", "value-shape"],
      ["not_applied", "already-set"],
      ["written", null],
    ]);
    expect(await readFile(settings, "utf8")).toBe('{\n  "skillOverrides": {\n    "idle": 3,\n    "done": "off"\n  },\n  "deniedMcpServers": [\n    { "serverName": "db" }\n  ]\n}\n');
  });

  it("작업 기록을 쓰지 못한 파일은 바꾸지 않고, 다른 파일에서 바꾼 것은 그대로 알린다. 뒤에 기록을 썼으면 못 썼다고 하지 않는다", async () => {
    await put(settings, SETTINGS);
    await put(config, CONFIG);
    const failOn = (state: string, unit: string, times: number) => {
      let left = times;
      return async (work: TuneWork): Promise<void> => {
        if (left > 0 && work.items.some((item) => item.unit === unit && item.state === state)) {
          left--;
          throw Object.assign(new Error("busy"), { code: "EPERM" });
        }
      };
    };
    // 뒤 파일의 「쓰는 중」을 적지 못했다. 앞 파일은 이미 바꿨다
    const work = workOf([skillItem(settings), serverItem(config)]);
    expect(await runFiles(work, io({ save: failOn("writing", "A4", 1) }), await plannedOf(settings, config))).toEqual([]);
    expect(work.items.map((item) => [item.state, item.reason])).toEqual([["written", null], ["not_applied", "record-unsaved"]]);
    expect(await readFile(settings, "utf8")).toContain('"idle": "off"');
    expect(await readFile(config, "utf8")).toBe(CONFIG);

    // 마지막까지 적지 못했다
    await put(settings, SETTINGS);
    const last = workOf([skillItem(settings)]);
    expect(await runFiles(last, io({ save: failOn("written", "A1", 9) }), await plannedOf(settings))).toEqual([{ kind: "record-unsaved", code: "EPERM" }]);
    expect(last.items[0]!.state).toBe("written");

    // 한 번도 적지 못했으면 바꾼 것이 없어 따로 알리지 않는다. 까닭은 항목에 있다
    await put(settings, SETTINGS);
    const none = workOf([skillItem(settings)]);
    expect(await runFiles(none, io({ save: async () => Promise.reject(Object.assign(new Error("busy"), { code: "EPERM" })) }), await plannedOf(settings))).toEqual([]);
    expect(none.items.map((item) => [item.state, item.reason])).toEqual([["not_applied", "record-unsaved"]]);
    expect(await readFile(settings, "utf8")).toBe(SETTINGS);
  });

  it("사용자 설정이 없고 그 폴더가 보통 폴더면 새로 만든다", async () => {
    await mkdir(join(root, "claude"), { recursive: true });
    const work = workOf([skillItem(settings)]);
    await runFiles(work, io(), new Map([[settings, null]]));
    expect(work.items[0]!.state).toBe("written");
    expect(work.files[0]!.before).toBeNull();
    expect(await readFile(settings, "utf8")).toBe('{\n  "skillOverrides": {\n    "idle": "off"\n  }\n}\n');
  });
});

describe("되돌리기(16.6)", () => {
  it("지금 값이 그 적용이 쓴 값일 때만 되돌린다. 없던 열쇠는 빼고, 그 사이 바뀐 값은 덮어쓰지 않는다", async () => {
    await put(settings, '{\n  "skillOverrides": {\n    "idle": "off"\n  }\n}\n');
    await put(config, '[mcp_servers.db]\nenabled = false\ncommand = "x"\n');
    const undo = workOf([skillItem(settings, { before: { present: true, value: "off" }, after: { present: false } }), serverItem(config, { before: { present: true, value: false }, after: { present: false } })], "undo");
    await runFiles(undo, io(), null);
    expect(undo.items.map((item) => item.state)).toEqual(["written", "written"]);
    expect(await readFile(settings, "utf8")).toBe('{\n  "skillOverrides": {}\n}\n');
    expect(await readFile(config, "utf8")).toBe(CONFIG);

    await put(settings, SETTINGS);
    const changed = workOf([skillItem(settings, { before: { present: true, value: "off" }, after: { present: false } })], "undo");
    await runFiles(changed, io(), null);
    expect([changed.items[0]!.state, changed.items[0]!.reason]).toEqual(["not_applied", "changed-since-apply"]);
    expect(await readFile(settings, "utf8")).toBe(SETTINGS);
  });

  it("지금 값이 이미 원래 값이면 쓰지 않고 이미 그 값으로 적는다(사용자가 직접 되돌린 경우, 0.1.1)", async () => {
    const original = '{\n  "skillOverrides": {}\n}\n';
    await put(settings, original);
    const undo = workOf([skillItem(settings, { before: { present: true, value: "off" }, after: { present: false } })], "undo");
    await runFiles(undo, io(), null);
    expect([undo.items[0]!.state, undo.items[0]!.reason]).toEqual(["not_applied", "already-set"]);
    expect(await readFile(settings, "utf8")).toBe(original);
  });

  it("자동으로 고치지 않는 꼴이어도 쓸 것이 없으면 거절하지 않는다. 값이 이미 원래대로면 이미 그 값, 그 뒤에 바뀌었으면 바뀜이다", async () => {
    const undo = async (item: WorkItem) => {
      const work = workOf([{ ...item, before: item.after, after: item.before }], "undo");
      await runFiles(work, io(), null);
      return [work.items[0]!.state, work.items[0]!.reason];
    };
    const absent = { before: { present: false } } as const;
    const BOM = "\uFEFF";
    await put(settings, `${BOM}{ "skillOverrides": {} }`);
    expect(await undo(skillItem(settings, absent))).toEqual(["not_applied", "already-set"]);
    expect(await undo(denyItem(settings))).toEqual(["not_applied", "already-set"]);
    expect(await undo(skillItem(settings, { before: { present: true, value: "on" } }))).toEqual(["not_applied", "changed-since-apply"]);
    // 끈 값이 그대로면 고쳐야 하므로 거절한다
    await put(settings, `${BOM}{ "skillOverrides": { "idle": "off" } }`);
    expect(await undo(skillItem(settings, absent))).toEqual(["rejected", "byte-order-mark"]);
    // 서버나 config.toml을 통째로 지웠으면 enabled도 원래처럼 없다
    await put(config, '[mcp_servers.other]\ncommand = "x"\n');
    expect(await undo(serverItem(config, absent))).toEqual(["not_applied", "already-set"]);
    expect(await undo(serverItem(config, { before: { present: true, value: true } }))).toEqual(["not_applied", "changed-since-apply"]);
    await rm(config);
    expect(await undo(serverItem(config, absent))).toEqual(["not_applied", "already-set"]);
  });
});
