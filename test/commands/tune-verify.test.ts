// 확인(aq tune verify)이 다시 한 판정에서 대상의 실제 켜짐을 보는지 시험한다. 사용자 층을 꺼도 다른 층이 다시 켜면 켜진 것이다(설계 16.7, 6단계 나머지 구현 검증)
import { describe, expect, it } from "vitest";
import { unjudged } from "../../src/commands/tune-plan.ts";
import { stillOn } from "../../src/commands/tune-run.ts";

type JudgedArg = Parameters<typeof stillOn>[1];
interface Parts {
  servers?: unknown[];
  skills?: unknown[];
  plugins?: unknown[];
  /** E5와 E6을 재지 못한 까닭 */
  reasons?: { E5?: string; E6?: string };
  scored?: boolean;
  complete?: boolean;
  /** 기록 가운데 열지 못한 것이 있는 도구 */
  unreadRecords?: string[];
}
const judged = (tool: "claude-code" | "codex", { servers = [], skills = [], plugins = [], reasons = {}, scored = true, complete = true, unreadRecords = [] }: Parts): JudgedArg =>
  ({
    evaluation: {
      tools: [{ tool, scored, skills, servers }],
      findings: (["E5", "E6"] as const).map((ruleId) => ({ ruleId, tools: scored ? [{ tool, reason: reasons[ruleId] ?? null }] : [] })),
    },
    input: { tools: [{ tool, complete: { skills: complete, mcp: complete }, setup: { plugins } }] },
    unreadRecords,
  }) as unknown as JudgedArg;
const server = (name: string, scope: string, enabled: boolean) => ({ server: { name, scope, enabled } });

describe("확인의 켜짐 판단", () => {
  it("Codex 서버는 사용자 층에서 꺼도 신뢰한 프로젝트 층이 다시 켜면 켜진 것이다", () => {
    const item = { unit: "A4", tool: "codex", target: "idle_codex" } as const;
    expect(stillOn(item, judged("codex", { servers: [server("idle_codex", "user", false), server("idle_codex", "project", true)] }))).toBe(true);
    expect(stillOn(item, judged("codex", { servers: [server("idle_codex", "user", false)] }))).toBe(false);
  });

  it("스킬은 그 이름의 묶음이 하나라도 켜져 있으면, 플러그인은 그 설치 ID가 켜져 있으면, 막은 서버는 같은 이름이 하나라도 켜져 있으면 켜진 것이다", () => {
    const bundle = (enabled: boolean) => ({ enabled, positions: [{ recordNames: ["idle"] }] });
    expect(stillOn({ unit: "A1", tool: "claude-code", target: "idle" }, judged("claude-code", { skills: [bundle(false), bundle(true)] }))).toBe(true);
    expect(stillOn({ unit: "A1", tool: "claude-code", target: "idle" }, judged("claude-code", { skills: [bundle(false)] }))).toBe(false);
    expect(stillOn({ unit: "A2", tool: "claude-code", target: "p@m" }, judged("claude-code", { plugins: [{ id: "p@m", enabled: true }] }))).toBe(true);
    expect(stillOn({ unit: "A2", tool: "claude-code", target: "p@m" }, judged("claude-code", { plugins: [{ id: "p@m", enabled: false }] }))).toBe(false);
    expect(stillOn({ unit: "A3", tool: "claude-code", target: "db" }, judged("claude-code", { servers: [server("db", "user", false), server("db", "local", true)] }))).toBe(true);
  });

  it("그 단위의 셋팅을 읽지 못했거나 점수에 넣지 않아 판정하지 않은 도구는 꺼졌다고 하지 않는다(null). 플러그인은 셋팅만 읽었으면 본다", () => {
    const skill = { unit: "A1", tool: "claude-code", target: "idle" } as const;
    const plugin = { unit: "A2", tool: "claude-code", target: "p@m" } as const;
    const db = { unit: "A3", tool: "claude-code", target: "db" } as const;
    const codexDb = { unit: "A4", tool: "codex", target: "db" } as const;
    expect([skill, plugin, db].map((item) => stillOn(item, judged("claude-code", { reasons: { E5: "unreadable" } })))).toEqual([null, null, false]);
    expect([skill, plugin, db].map((item) => stillOn(item, judged("claude-code", { reasons: { E6: "unreadable" } })))).toEqual([false, false, null]);
    expect([skill, plugin, db].map((item) => stillOn(item, judged("claude-code", { reasons: { E5: "incomplete", E6: "incomplete" } })))).toEqual([false, false, false]);
    expect([skill, plugin, db].map((item) => stillOn(item, judged("claude-code", { scored: false })))).toEqual([null, false, null]);
    expect(stillOn(codexDb, judged("codex", { reasons: { E6: "unreadable" } }))).toBeNull();
    // 그 도구가 이 PC에 없으면 판정할 것이 없다
    expect(stillOn(codexDb, judged("claude-code", {}))).toBe(false);
  });
});

describe("열지 못한 기록이 있을 때의 켜짐 판단", () => {
  it("어느 도구의 것이든 열지 못한 기록이 있으면 다시 켠 프로젝트를 못 보았을 수 있어, 켜진 곳을 찾지 못한 것만으로 꺼졌다고 하지 않는다(null). 찾은 것은 그대로 켜진 것이고, 막는 목록은 어느 층에서도 풀리지 않아 꺼진 것이다", () => {
    const skill = { unit: "A1", tool: "claude-code", target: "idle" } as const;
    const plugin = { unit: "A2", tool: "claude-code", target: "p@m" } as const;
    const db = { unit: "A3", tool: "claude-code", target: "db" } as const;
    const codexDb = { unit: "A4", tool: "codex", target: "db" } as const;
    for (const unreadRecords of [["claude-code"], ["codex"], ["gemini"]]) {
      expect([skill, plugin, db].map((item) => stillOn(item, judged("claude-code", { unreadRecords })))).toEqual([null, null, false]);
      expect(stillOn(codexDb, judged("codex", { unreadRecords }))).toBeNull();
      expect(stillOn(codexDb, judged("codex", { unreadRecords, servers: [server("db", "project", true)] }))).toBe(true);
    }
  });
});

describe("안 쓰는 것을 판정하지 못한 까닭", () => {
  it("셋팅을 읽지 못한 것과 기록을 다 읽지 못한 것을 가른다. 판정했거나 볼 기록이 없는 도구는 null이다", () => {
    const why = (parts: Parts, tool: "claude-code" | "codex" = "claude-code") => [unjudged(judged(tool, parts), tool, "E5"), unjudged(judged(tool, parts), tool, "E6")];
    expect(why({ reasons: { E5: "unreadable" } })).toEqual(["setup", null]);
    expect(why({ reasons: { E6: "incomplete" } })).toEqual([null, "records"]);
    expect(why({ reasons: { E5: "watching", E6: "not_applicable" } })).toEqual([null, null]);
    expect(why({ scored: false, complete: false })).toEqual(["records", "records"]);
    expect(why({ scored: false })).toEqual([null, null]);
    expect(unjudged(judged("claude-code", {}), "codex", "E6")).toBeNull();
  });
});
