// 정비 작업 기록과 잠금, 끊긴 작업 맞추기를 임시 상태 폴더로 시험한다(설계 16.4, 16.5의 3.1, 「6단계 2부 계획 전 결정」 6·7·9번)
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fingerprintOf, readTarget } from "../../src/tune/items.ts";
import { listWorks, loadWork, reconcileWorks, saveWork, takeLock, type TuneWork, type WorkItem } from "../../src/tune/work.ts";
import { makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

let root: string;
let stateDir: string;
beforeEach(async () => {
  root = await makeTemp();
  stateDir = join(root, ".chunsik-garage");
});
afterEach(async () => removeTemp(root));

const item = (id: string, file: string, state: WorkItem["state"]): WorkItem => ({
  id,
  unit: "A1",
  tool: "claude-code",
  target: "idle",
  file,
  key: { kind: "json-entry", parent: "skillOverrides", name: "idle" },
  before: { present: false },
  after: { present: true, value: "off" },
  state,
  reason: null,
});
const work = (input: Partial<TuneWork> = {}): TuneWork => ({ workId: "2026-11-16T00-00-00-000Z-abc123", kind: "apply", planId: "2026-11-16T00-00-00-000Z-def456", of: null, createdAt: "2026-11-16T00:00:00.000Z", appVersion: "0.0.0", items: [], files: [], ...input });
const fp = (text: string): string => fingerprintOf(Buffer.from(text));

describe("작업 기록", () => {
  it("tune/<작업 ID>.json에 쓰고 읽는다. 목록은 작업 ID 꼴의 파일만 읽고 풀리지 않는 것은 건너뛴다", async () => {
    const one = work();
    await saveWork(stateDir, one);
    expect(await loadWork(stateDir, one.workId)).toEqual(one);
    await put(join(stateDir, "tune", "2026-11-16T00-00-00-000Z-bad000.json"), "{");
    await put(join(stateDir, "tune", "notes.json"), "{}");
    expect((await listWorks(stateDir)).map((x) => x.workId)).toEqual([one.workId]);
    expect(await loadWork(stateDir, "2026-11-16T00-00-00-000Z-fff999")).toBeNull();
    expect(await loadWork(stateDir, "../escape")).toBeNull();
  });
});

describe("잠금(16.5의 3.1)", () => {
  it("한 번에 하나만 잡는다. 끝난 프로세스가 남긴 잠금은 지우고 다시 잡고, 읽지 못하는 잠금은 살아 있는 것으로 본다", async () => {
    const first = await takeLock(stateDir);
    expect(first).not.toBeNull();
    expect(await takeLock(stateDir)).toBeNull();
    await first!.release();
    const again = await takeLock(stateDir);
    expect(again).not.toBeNull();
    await again!.release();
    await put(join(stateDir, "tune", "lock"), JSON.stringify({ pid: 424242, at: "x" }));
    expect(await takeLock(stateDir, () => true)).toBeNull();
    const stale = await takeLock(stateDir, () => false);
    expect(stale).not.toBeNull();
    await stale!.release();
    await put(join(stateDir, "tune", "lock"), "?");
    expect(await takeLock(stateDir, () => false)).toBeNull();
  });
});

describe("끊긴 작업 맞추기(16.4)", () => {
  it("예정·쓰는 중으로 남은 항목을 파일마다 실제 지문으로 맞추고, 끝난 항목은 그대로 둔다", async () => {
    const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map((name) => join(root, `${name}.json`)) as [string, string, string, string, string];
    await put(a, "after");
    await put(b, "before");
    await put(c, "other");
    const unfinished = work({
      items: [item("1", a, "writing"), item("2", b, "writing"), item("3", c, "writing"), item("4", d, "planned"), item("5", e, "writing"), item("6", a, "written")],
      files: [
        { path: a, items: ["1", "6"], before: fp("before"), candidate: fp("after") },
        { path: b, items: ["2"], before: fp("before"), candidate: fp("after") },
        { path: c, items: ["3"], before: fp("before"), candidate: fp("after") },
        { path: d, items: ["4"], before: null, candidate: null },
        { path: e, items: ["5"], before: null, candidate: fp("new") },
      ],
    });
    await saveWork(stateDir, unfinished);
    expect(await reconcileWorks(stateDir)).toEqual([unfinished.workId]);
    const back = await loadWork(stateDir, unfinished.workId);
    expect(back!.items.map((x) => [x.id, x.state, x.reason])).toEqual([
      ["1", "written", "interrupted"],
      ["2", "not_applied", "interrupted"],
      ["3", "unknown", "interrupted"],
      ["4", "not_applied", "interrupted"],
      ["5", "not_applied", "interrupted"],
      ["6", "written", null],
    ]);
    expect(await reconcileWorks(stateDir)).toEqual([]);
  });

  it("끊긴 뒤 다른 프로그램이 그 파일을 고쳤으면 항목마다 그 자리의 지금 값으로 맞춘다", async () => {
    const path = join(root, "settings.json");
    const named = (id: string, name: string, before: WorkItem["before"] = { present: false }): WorkItem => ({ ...item(id, path, "writing"), key: { kind: "json-entry", parent: "skillOverrides", name }, before });
    await put(path, JSON.stringify({ model: "opus", skillOverrides: { a: "off", c: "on", d: "name-only", e: 3 } }));
    const cut = work({ items: [named("1", "a"), named("2", "b"), named("3", "c", { present: true, value: "on" }), named("4", "d"), named("5", "e")], files: [{ path, items: ["1", "2", "3", "4", "5"], before: fp("before"), candidate: fp("after") }] });
    await saveWork(stateDir, cut);
    expect(await reconcileWorks(stateDir)).toEqual([cut.workId]);
    expect((await loadWork(stateDir, cut.workId))!.items.map((x) => [x.state, x.reason])).toEqual([["written", "interrupted"], ["not_applied", "interrupted"], ["not_applied", "interrupted"], ["unknown", "interrupted"], ["unknown", "interrupted"]]);
  });

  it("지금 읽지 못한 설정 파일의 항목은 모름으로 굳히지 않고 그대로 둔다. 같은 작업의 다른 파일은 맞추고, 풀리면 마저 맞춘다", async () => {
    const [a, b] = [join(root, "a.json"), join(root, "b.json")];
    await put(a, "after");
    await put(b, "after");
    const files = [a, b].map((path, index) => ({ path, items: [String(index + 1)], before: fp("before"), candidate: fp("after") }));
    const both = work({ items: [item("1", a, "writing"), item("2", b, "writing")], files });
    await saveWork(stateDir, both);
    const states = async () => (await loadWork(stateDir, both.workId))!.items.map((x) => x.state);
    expect(await reconcileWorks(stateDir, async () => ({ status: "unreadable" }))).toEqual([]);
    expect(await states()).toEqual(["writing", "writing"]);
    expect(await reconcileWorks(stateDir, async (path) => (path === a ? { status: "unreadable" } : readTarget(path)))).toEqual([both.workId]);
    expect(await states()).toEqual(["writing", "written"]);
    expect(await reconcileWorks(stateDir)).toEqual([both.workId]);
    expect(await states()).toEqual(["written", "written"]);
  });

  it("되돌리기를 끝냈는데 그 적용의 기록에 적지 못한 것도 되돌림으로 적는다. 되돌리지 못한 항목과 다른 적용은 그대로 둔다", async () => {
    const a = join(root, "a.json");
    const apply = work({ items: [item("1", a, "written"), item("2", a, "verified"), item("3", a, "written")] });
    const other = work({ workId: "2026-11-16T00-00-00-000Z-0000aa", items: [item("1", a, "written")] });
    const undo = work({ workId: "2026-11-16T01-00-00-000Z-0000bb", kind: "undo", planId: null, of: apply.workId, items: [item("1", a, "written"), { ...item("2", a, "not_applied"), reason: "already-set" }, { ...item("3", a, "not_applied"), reason: "changed-since-apply" }] });
    for (const one of [apply, other, undo]) await saveWork(stateDir, one);
    expect(await reconcileWorks(stateDir)).toEqual([apply.workId]);
    expect((await loadWork(stateDir, apply.workId))!.items.map((x) => x.state)).toEqual(["undone", "undone", "written"]);
    expect((await loadWork(stateDir, other.workId))!.items.map((x) => x.state)).toEqual(["written"]);
    expect(await reconcileWorks(stateDir)).toEqual([]);
  });

  it("되돌린 뒤 값을 다시 보지 못한 항목은 지금 값으로 맞춘다. 끈 값이 돌아와 있으면 그 적용을 되돌림으로 적지 않고, 아직 보지 못하면 그대로 둔다", async () => {
    const path = join(root, "settings.json");
    const apply = work({ items: [item("1", path, "written")] });
    const undo = work({ workId: "2026-11-16T01-00-00-000Z-0000bb", kind: "undo", planId: null, of: apply.workId, items: [{ ...item("1", path, "written"), before: { present: true, value: "off" }, after: { present: false }, reason: "unconfirmed" }] });
    const settle = async (text: string) => {
      await put(path, text);
      for (const one of [apply, undo]) await saveWork(stateDir, one);
      const done = await reconcileWorks(stateDir);
      const [own, target] = await Promise.all([undo.workId, apply.workId].map(async (id) => (await loadWork(stateDir, id))!.items[0]!));
      return [done, own!.state, own!.reason, target!.state];
    };
    expect(await settle("{")).toEqual([[], "written", "unconfirmed", "written"]);
    expect(await settle('{ "skillOverrides": { "idle": "off" } }')).toEqual([[undo.workId], "not_applied", "overwritten", "written"]);
    expect(await settle('{ "skillOverrides": { "idle": "name-only" } }')).toEqual([[undo.workId], "not_applied", "changed-after-write", "written"]);
    expect(await settle('\uFEFF{ "skillOverrides": { "idle": "off" } }')).toEqual([[undo.workId], "rejected", "byte-order-mark", "written"]);
    expect(await settle('{ "skillOverrides": {} }')).toEqual([[undo.workId], "written", null, "undone"]);
    expect(await reconcileWorks(stateDir)).toEqual([]);
  });

  it("끊긴 되돌리기를 맞추면서 그 적용에도 되돌림을 적으면 한 작업으로 센다", async () => {
    const a = join(root, "a.json");
    await put(a, "before");
    const apply = work({ items: [item("1", a, "written")] });
    const undo = work({ workId: "2026-11-16T01-00-00-000Z-0000bb", kind: "undo", planId: null, of: apply.workId, items: [item("1", a, "writing")], files: [{ path: a, items: ["1"], before: fp("after"), candidate: fp("before") }] });
    for (const one of [apply, undo]) await saveWork(stateDir, one);
    expect(await reconcileWorks(stateDir)).toEqual([undo.workId]);
    expect((await loadWork(stateDir, apply.workId))!.items.map((x) => x.state)).toEqual(["undone"]);
  });
});
