// 2교시 Claude 시험이 바꿨을 수 있는 전역 집계(skillUsage·pluginUsage)의 마지막 사용 시각을 시험 전 모습과 시험·일반 기록으로 가르는지 시험한다
import { describe, expect, it } from "vitest";
import type { UsageSnapshot } from "../../src/practice/origin.ts";
import { attributeUsage, usageKey, usageUnattributed, type ExamUsageSpan } from "../../src/practice/usage-attribution.ts";
import type { UsageTimes } from "../../src/scan/claude-json.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-05T03:00:00Z");
const SINCE = NOW - 31 * DAY;
const OLD = NOW - 40 * DAY;
/** 문항 하나가 돈 구간(여유를 넣은 것). 둘째 문항은 그 뒤다 */
const FIRST = { from: NOW - 5 * 3_600_000, to: NOW - 4 * 3_600_000 };
const SECOND = { from: NOW - 3 * 3_600_000, to: NOW - 2 * 3_600_000 };

const times = (record: Record<string, number | null>): UsageTimes => Object.assign(Object.create(null) as UsageTimes, record);
const fingerprints = (record: Record<string, number | null>) => Object.fromEntries(Object.entries(record).map(([name, at]) => [usageKey(name), at]));
const snapshot = (skills: Record<string, number | null>, plugins: Record<string, number | null> = {}, status: UsageSnapshot["status"] = "ok"): UsageSnapshot => ({ status, skills: fingerprints(skills), plugins: fingerprints(plugins) });
const span = (window: { from: number; to: number }, before: UsageSnapshot | null): ExamUsageSpan => ({ ...window, before });
const evidence = (exam: string[] = [], general: string[] = []) => ({ exam: new Set(exam), general: new Set(general) });
const attribute = (skills: Record<string, number | null>, spans: ExamUsageSpan[], found = evidence(), plugins: Record<string, number | null> = {}) =>
  attributeUsage({ skillUsage: times(skills), pluginUsage: times(plugins) }, spans, found, SINCE);

describe("전역 집계 시각 가르기", () => {
  it("31일 전에 쓴 스킬을 시험이 오늘로 바꿨으면(끝나기 전 점검) 시험 전 값으로 돌린다", () => {
    const out = attribute({ a: FIRST.from + 600_000 }, [span(FIRST, snapshot({ a: OLD }))], evidence(["a"]));
    expect({ ...out.skillUsage }).toEqual({ a: OLD });
    expect(out.unattributed).toEqual({ skills: [], plugins: [] });
  });

  it("시험 전에 없던 열쇠를 시험이 만들었으면 뺀다. 집계 파일이 없었던 시험 전 모습도 같다", () => {
    for (const before of [snapshot({}), snapshot({}, {}, "missing")]) {
      const out = attribute({ a: FIRST.from + 600_000, b: OLD }, [span(FIRST, before)], evidence(["a"]));
      expect({ ...out.skillUsage }).toEqual({ b: OLD });
      expect(out.unattributed.skills).toEqual([]);
    }
  });

  it("두 문항이 차례로 바꿨으면 앞 문항의 시험 전 값까지 거슬러 올라간다", () => {
    const first = FIRST.from + 600_000;
    const out = attribute({ a: SECOND.from + 600_000 }, [span(FIRST, snapshot({ a: OLD })), span(SECOND, snapshot({ a: first }))], evidence(["a"]));
    expect({ ...out.skillUsage }).toEqual({ a: OLD });
    expect(out.unattributed.skills).toEqual([]);
  });

  it("등록 직전 여유 안의 시각이어도 시험 전 모습과 같으면 시험 전부터의 값이라 그대로 둔다", () => {
    const at = FIRST.from + 1000;
    const out = attribute({ a: at }, [span(FIRST, snapshot({ a: at }))]);
    expect({ ...out.skillUsage }).toEqual({ a: at });
    expect(out.unattributed.skills).toEqual([]);
  });

  it("일반 기록에 그 이름의 사용이 있으면(동시 일반 사용) 시험 기록에도 있어도 그대로 센다", () => {
    const at = FIRST.from + 600_000;
    const out = attribute({ a: at }, [span(FIRST, snapshot({ a: OLD }))], evidence(["a"], ["a"]));
    expect({ ...out.skillUsage }).toEqual({ a: at });
    expect(out.unattributed.skills).toEqual([]);
  });

  it("시험 전 모습이 없거나 읽지 못했거나, 어느 기록에도 사용이 없는 변화(로그 없는 변경)는 가르지 못하고 값은 그대로 둔다", () => {
    const at = FIRST.from + 600_000;
    for (const [before, found] of [
      [null, evidence(["a"])],
      [snapshot({ a: OLD }, {}, "unparsable"), evidence(["a"])],
      [snapshot({ a: OLD }, {}, "unreadable"), evidence(["a"])],
      [snapshot({ a: OLD }), evidence()],
    ] as const) {
      const out = attribute({ a: at }, [span(FIRST, before)], found);
      expect({ ...out.skillUsage }).toEqual({ a: at });
      expect(out.unattributed.skills).toEqual(["a"]);
    }
  });

  it("앞 문항까지 거슬러 갔는데 그 문항의 시험 전 모습이 없으면 가르지 못한다", () => {
    const first = FIRST.from + 600_000;
    const out = attribute({ a: SECOND.from + 600_000 }, [span(FIRST, null), span(SECOND, snapshot({ a: first }))], evidence(["a"]));
    expect(out.unattributed.skills).toEqual(["a"]);
  });

  it("플러그인 열쇠('<이름>@<마켓>')는 그 이름의 스킬('<이름>:…')을 쓴 기록으로 가른다", () => {
    const at = FIRST.from + 600_000;
    const out = attribute({}, [span(FIRST, snapshot({}, { "p@m": OLD, "q@m": OLD }))], evidence(["p:s"]), { "p@m": at, "q@m": at, "r@m": OLD });
    expect({ ...out.pluginUsage }).toEqual({ "p@m": OLD, "q@m": at, "r@m": OLD });
    expect(out.unattributed).toEqual({ skills: [], plugins: ["q@m"] });
    const general = attribute({}, [span(FIRST, snapshot({}, { "q@m": OLD }))], evidence([], ["q:t"]), { "q@m": at });
    expect(general.unattributed.plugins).toEqual([]);
  });

  it("시각을 모르는 항목, 시험 구간 밖의 시각, 31일보다 오래된 시각은 건드리지 않는다", () => {
    const old = span({ from: NOW - 33 * DAY, to: NOW - 32 * DAY }, null);
    const out = attribute({ a: null, b: SECOND.to + 600_000, c: NOW - 32 * DAY - 1000 }, [span(FIRST, snapshot({})), old]);
    expect({ ...out.skillUsage }).toEqual({ a: null, b: SECOND.to + 600_000, c: NOW - 32 * DAY - 1000 });
    expect(out.unattributed).toEqual({ skills: [], plugins: [] });
  });
});

describe("가르지 못한 열쇠의 영향", () => {
  const skill = (over: Record<string, unknown>) => ({ recordNames: ["a"], hookProvided: false, readable: true, nameUnreadable: false, ...over });
  const plugin = (over: Record<string, unknown>) => ({ id: "p@m", entryName: "p", name: "p", components: ["skills"], ...over });
  const facts = (skills: object[], plugins: object[] = []) => ({ skills, plugins }) as never;

  it("판정에 집계 시각이 쓰이는 스킬과 스킬만 든 플러그인에 닿을 때만 영향이 있다", () => {
    expect(usageUnattributed(facts([skill({})]), { skills: ["a"], plugins: [] })).toBe(true);
    expect(usageUnattributed(facts([skill({})]), { skills: ["b"], plugins: [] })).toBe(false);
    // 훅이 넣어 주거나 이름을 읽지 못한 스킬은 집계와 상관없이 쓰는지 모름이다
    expect(usageUnattributed(facts([skill({ hookProvided: true }), skill({ readable: false }), skill({ nameUnreadable: true })]), { skills: ["a"], plugins: [] })).toBe(false);
    expect(usageUnattributed(facts([], [plugin({})]), { skills: [], plugins: ["p@m"] })).toBe(true);
    expect(usageUnattributed(facts([], [plugin({ name: "eff" })]), { skills: [], plugins: ["eff@m"] })).toBe(true);
    // 스킬 말고 다른 구성 요소가 든 플러그인은 정비 후보가 되지 않아 집계 시각이 쓰이지 않는다
    expect(usageUnattributed(facts([], [plugin({ components: ["skills", "hooks"] })]), { skills: [], plugins: ["p@m"] })).toBe(false);
  });
});
