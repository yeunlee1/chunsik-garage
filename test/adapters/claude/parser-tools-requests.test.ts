// 도구 호출·결과·오류·거절과 사람 요청 판별을 줄 해석에서 시험한다(설계 9.5, 21.1 반례)
import { describe, expect, it } from "vitest";
import { assistant, attachment, parseLines, toolResult, toolUse, user } from "../../helpers/claude-lines.ts";

const D1 = "2026-11-11";
const at = (second: number): string => `${D1}T10:00:${String(second).padStart(2, "0")}Z`;

describe("도구", () => {
  it("도구 호출은 블록 ID로 한 번만 센다", () => {
    const call = toolUse("t1", "Read");
    const s = parseLines([assistant({ id: "m1", at: at(0), content: [call] }), assistant({ id: "m1", at: at(1), content: [call] })]);
    expect(s.days[D1]!.tools.Read!.calls).toBe(1);
  });
  it("결과와 오류는 호출의 도구 이름으로 센다. 셸 도구의 오류는 셸 도구에 따로 쌓인다", () => {
    const s = parseLines([
      assistant({ id: "m1", at: at(0), content: [toolUse("t1", "Bash"), toolUse("t2", "Read")] }),
      user({ at: at(1), content: [toolResult("t1", true)] }),
      user({ at: at(2), content: [toolResult("t2", true)] }),
    ]);
    expect(s.days[D1]!.tools.Bash).toMatchObject({ calls: 1, results: 1, errors: 1 });
    expect(s.days[D1]!.tools.Read).toMatchObject({ calls: 1, results: 1, errors: 1 });
  });
  it("거절 다섯 종류는 결과와 오류에서 빼고 종류별로 센다", () => {
    const s = parseLines([
      assistant({ id: "m1", at: at(0), content: [toolUse("a", "Bash"), toolUse("b", "Bash"), toolUse("c", "Edit"), toolUse("d", "Bash"), toolUse("e", "Read")] }),
      user({ at: at(1), content: [toolResult("a", true)], extra: { toolDenialKind: "user-rejected" } }),
      user({ at: at(2), content: [toolResult("b", true)], extra: { toolDenialKind: "permission-rule", permissionDecision: { decision: "reject", source: "hook" } } }),
      user({ at: at(3), content: [toolResult("c", true)], extra: { toolDenialKind: "interrupted" } }),
      user({ at: at(4), content: [toolResult("d", true)], extra: { toolDenialKind: "permission-rule" } }),
      user({ at: at(5), content: [toolResult("e", true)], extra: { toolDenialKind: "brand-new" } }),
    ]);
    const day = s.days[D1]!;
    expect(day.tools.Bash).toMatchObject({ results: 0, errors: 0, deniedByUser: 1, deniedByHook: 1, deniedByPermission: 1 });
    expect(day.tools.Edit).toMatchObject({ results: 0, errors: 0, interrupted: 1 });
    expect(day.tools.Read).toMatchObject({ results: 0, errors: 0, unknownDenial: 1 });
    expect(day.unknownDenialKinds).toEqual({ "brand-new": 1 });
  });
  it("허락(accept) 표시가 붙은 결과는 보통 결과다", () => {
    const s = parseLines([
      assistant({ id: "m1", at: at(0), content: [toolUse("t1", "Read")] }),
      user({ at: at(1), content: [toolResult("t1", false)], extra: { permissionDecision: { decision: "accept", source: "config" } } }),
    ]);
    expect(s.days[D1]!.tools.Read).toMatchObject({ results: 1, errors: 0, deniedByPermission: 0 });
  });
  it("MCP 도구는 서버로 묶어 세고(결과 줄을 받은 호출), 하위 에이전트와 스킬 도구 호출을 센다", () => {
    const s = parseLines([
      assistant({ id: "m1", at: at(0), content: [toolUse("t1", "mcp__srv_a__do_thing"), toolUse("t2", "Agent"), toolUse("t3", "Skill", { skill: "review" })] }),
      user({ at: at(1), content: [toolResult("t1")] }),
    ]);
    const day = s.days[D1]!;
    expect(day.mcpCalls).toEqual({ srv_a: 1 });
    expect(day.mcpSuccesses).toEqual({ srv_a: 1 });
    expect(day.skillSuccesses).toEqual({});
    expect(day.tools["mcp__srv_a"]!.calls).toBe(1);
    expect(day.subagentCalls).toBe(1);
    expect(day.skillSignals.review!.tool).toBe(1);
  });
  it("사람이나 훅이나 권한 규칙이 거절한 하위 에이전트는 맡긴 것이 아니다. 끊긴 것, 실패한 것, 결과를 모르는 것은 맡긴 것이다(짝 15차)", () => {
    const agents = (...results: (string | null | Record<string, unknown>)[]): number[] => {
      const s = parseLines([
        assistant({ id: "m1", at: "2026-11-10T14:59:59Z", content: results.map((_, i) => toolUse(`a${i}`, i % 2 === 0 ? "Agent" : "Task")) }),
        ...results.flatMap((result, i) => {
          if (result === "none") return [];
          const line = user({ at: "2026-11-10T15:00:05Z", content: [toolResult(`a${i}`, result !== null)], extra: typeof result === "string" ? { toolDenialKind: result } : (result ?? {}) });
          return [line, line];
        }),
      ], { timeZone: "Asia/Seoul" });
      return ["2026-11-10", "2026-11-11"].map((date) => s.days[date]?.subagentCalls ?? 0);
    };
    expect(agents(null, null)).toEqual([2, 0]);
    expect(agents("user-rejected")).toEqual([0, 0]);
    // 자정을 넘겨 거절해도 부른 날에서 빼고, 같은 줄이 되풀이돼도 한 번만 뺀다
    expect(agents("user-rejected", null)).toEqual([1, 0]);
    expect(agents("permission-rule", { toolDenialKind: "permission-rule", permissionDecision: { decision: "reject", source: "hook" } }, null)).toEqual([1, 0]);
    expect(agents("interrupted", "brand-new", {}, "none")).toEqual([4, 0]);
    // 워크플로도 하위 에이전트 여럿에게 맡기는 것이라 같은 기준으로 센다
    const flow = (denial?: string): number => parseLines([assistant({ id: "m1", at: at(0), content: [toolUse("w", "Workflow")] }), user({ at: at(1), content: [toolResult("w", denial !== undefined)], extra: denial === undefined ? {} : { toolDenialKind: denial } })]).days[D1]!.subagentCalls;
    expect([flow(), flow("user-rejected")]).toEqual([1, 0]);
    // context: fork인 스킬은 하위 에이전트가 맡는다. 그렇게 돈 것은 결과에 적히고, 자정을 넘겨도 부른 날에 한 번만 센다
    const skill = (result: Record<string, unknown> | null, failed = false): number[] => {
      const line = user({ at: "2026-11-10T15:00:05Z", content: [toolResult("s", failed)], extra: result ?? {} });
      const s = parseLines([assistant({ id: "m1", at: "2026-11-10T14:59:59Z", content: [toolUse("s", "Skill", { skill: "review" })] }), line, line], { timeZone: "Asia/Seoul" });
      return ["2026-11-10", "2026-11-11"].map((date) => s.days[date]?.subagentCalls ?? 0);
    };
    expect(skill({ toolUseResult: { success: true, commandName: "review", status: "forked", agentId: "a1" } })).toEqual([1, 0]);
    expect(skill({ toolUseResult: { success: true, commandName: "review" } })).toEqual([0, 0]);
    expect(skill({ toolUseResult: { status: "forked" }, toolDenialKind: "user-rejected" }, true)).toEqual([0, 0]);
    expect(skill(null)).toEqual([0, 0]);
    // 다른 도구의 결과에 같은 말이 있어도 스킬이 아니면 세지 않는다
    expect(parseLines([assistant({ id: "m1", at: at(0), content: [toolUse("b", "Read")] }), user({ at: at(1), content: [toolResult("b")], extra: { toolUseResult: { status: "forked" } } })]).days[D1]!.subagentCalls).toBe(0);
    // 다른 도구의 거절은 위임과 상관없다
    const other = parseLines([assistant({ id: "m1", at: at(0), content: [toolUse("a", "Agent"), toolUse("b", "Read")] }), user({ at: at(1), content: [toolResult("b", true)], extra: { toolDenialKind: "user-rejected" } })]);
    expect(other.days[D1]!.subagentCalls).toBe(1);
  });
  it("자정 뒤 받은 성공도 호출한 날에만 넣고 실패한 스킬은 정비 기록에만 남긴다", () => {
    const s = parseLines([
      assistant({ id: "m1", at: "2026-11-10T14:59:59Z", content: [toolUse("a", "Skill", { skill: "review" }), toolUse("b", "Skill", { skill: "fix" }), toolUse("c", "mcp__ctx__read")] }),
      user({ at: "2026-11-10T15:00:01Z", content: [toolResult("a", true), toolResult("b"), toolResult("c")] }),
    ], { timeZone: "Asia/Seoul" });
    const days = Object.values(s.days);
    expect(days[0]!.skillSuccesses).toEqual({ fix: 1 });
    expect(days[0]!.skillSignals.review!.tool).toBe(1);
    expect(days[0]!.mcpSuccesses).toEqual({ ctx: 1 });
    expect(days[1]!.mcpSuccesses).toEqual({});
  });
  it("스킬 귀속은 그 스킬의 마지막 호출이 실패했거나 결과가 없으면 쓴 근거로 세지 않는다. 자정을 넘겨도 같고, 신호는 그대로 남긴다", () => {
    const call = (id: string, time: string, skill: string) => assistant({ id: `call-${id}`, at: time, content: [toolUse(id, "Skill", { skill })] });
    const reply = (id: string, time: string, skill: string) => assistant({ id: `reply-${id}`, at: time, skill });
    const used = (...lines: string[]) => Object.fromEntries(Object.entries(parseLines(lines).days).map(([date, day]) => [date, day.skillSuccesses]));
    const D0 = "2026-11-10";
    const [before, result, after] = ["2026-11-10T23:59:57Z", "2026-11-10T23:59:58Z", "2026-11-11T00:00:02Z"];
    expect(used(call("a", before, "fix"), user({ at: result, content: [toolResult("a", true)] }), reply("a", after, "fix"))).toEqual({ [D0]: {}, [D1]: {} });
    expect(used(call("a", before, "fix"), reply("a", after, "fix"))).toEqual({ [D0]: {}, [D1]: {} });
    expect(used(call("a", before, "fix"), user({ at: result, content: [toolResult("a", true)], extra: { toolDenialKind: "user-rejected" } }), reply("a", after, "fix"))).toEqual({ [D0]: {}, [D1]: {} });
    // 성공한 호출 뒤의 귀속은 다음 날에도 그 스킬을 쓰는 중이다. 부른 기록이 이 파일에 없는 귀속도 인정한다
    expect(used(call("a", before, "fix"), user({ at: result, content: [toolResult("a")] }), reply("a", after, "fix"))).toEqual({ [D0]: { fix: 1 }, [D1]: { fix: 1 } });
    expect(used(reply("a", after, "fix"))).toEqual({ [D1]: { fix: 1 } });
    // 다른 스킬의 실패는 상관없다
    expect(used(call("a", before, "other"), user({ at: result, content: [toolResult("a", true)] }), reply("a", after, "fix"))).toEqual({ [D0]: {}, [D1]: { fix: 1 } });
    const failed = parseLines([call("a", before, "fix"), user({ at: result, content: [toolResult("a", true)] }), reply("a", after, "fix")]);
    expect([failed.days[D0]!.skillSignals.fix!.tool, failed.days[D1]!.skillSignals.fix!.attribution]).toEqual([1, 1]);
  });
  it("같은 스킬을 겹쳐 부르면 결과가 온 차례가 아니라 마지막에 부른 호출의 성공만 뒤의 귀속을 쓴 근거로 만든다", () => {
    const [before, first, second, after] = ["2026-11-10T23:59:53Z", "2026-11-10T23:59:54Z", "2026-11-10T23:59:55Z", "2026-11-11T00:00:05Z"];
    const calls = assistant({ id: "calls", at: before, content: [toolUse("a", "Skill", { skill: "fix" }), toolUse("b", "Skill", { skill: "fix" })] });
    const result = (id: string, time: string, failed: boolean) => user({ at: time, content: [toolResult(id, failed)] });
    const nextDay = (...results: string[]) => parseLines([calls, ...results, assistant({ id: "m1", at: after, skill: "fix" })]).days[D1]!.skillSuccesses;
    expect(nextDay(result("a", first, false), result("b", second, true))).toEqual({});
    expect(nextDay(result("b", first, true), result("a", second, false))).toEqual({});
    expect(nextDay(result("a", first, false))).toEqual({});
    expect(nextDay(result("a", first, true), result("b", second, false))).toEqual({ fix: 1 });
    expect(nextDay(result("b", first, false), result("a", second, true))).toEqual({ fix: 1 });
    // 두 호출을 다른 줄로 이어 불러도 같다
    const apart = [assistant({ id: "c1", at: before, content: [toolUse("a", "Skill", { skill: "fix" })] }), assistant({ id: "c2", at: before, content: [toolUse("b", "Skill", { skill: "fix" })] })];
    expect(parseLines([...apart, result("a", first, false), result("b", second, true), assistant({ id: "m1", at: after, skill: "fix" })]).days[D1]!.skillSuccesses).toEqual({});
  });
  it("슬래시 입력이나 주입으로 쓴 스킬은 같은 날의 다른 호출이 실패해도 쓴 것이다", () => {
    const call = (id: string, minute: number) => assistant({ id: `call-${id}`, at: at(minute), content: [toolUse(id, "Skill", { skill: "fix" })] });
    const failure = (id: string, minute: number) => user({ at: at(minute), content: [toolResult(id, true)] });
    const slash = (minute: number) => user({ at: at(minute), content: "<command-name>/fix</command-name>" });
    const reply = (id: string, minute: number) => assistant({ id, at: at(minute), skill: "fix" });
    expect(parseLines([slash(0), reply("m1", 1), call("a", 2), failure("a", 3)]).days[D1]!.skillSuccesses).toEqual({ fix: 1 });
    expect(parseLines([call("a", 0), failure("a", 1), slash(2), reply("m1", 3)]).days[D1]!.skillSuccesses).toEqual({ fix: 1 });
    expect(parseLines([call("a", 0), failure("a", 1), attachment(at(2), { type: "invoked_skills", skills: [{ name: "fix" }] }), reply("m1", 3)]).days[D1]!.skillSuccesses).toEqual({ fix: 1 });
    // 응답이 스킬을 쓰는 중에 같은 스킬을 다시 불러도, 그 응답의 귀속은 앞서 쓴 것이다
    const again = [slash(0), assistant({ id: "m1", at: at(1), skill: "fix" }), assistant({ id: "m1", at: at(1), skill: "fix", content: [toolUse("b", "Skill", { skill: "fix" })] }), assistant({ id: "m1", at: at(1), skill: "fix" }), failure("b", 2)];
    expect(parseLines(again).days[D1]!.skillSuccesses).toEqual({ fix: 1 });
  });
  it("거절되거나 끊긴 MCP 호출은 서버에 닿지 않아 부른 서버로 세지 않는다. 결과가 온 호출만 센다(짝 7·8차)", () => {
    const s = parseLines([
      assistant({ id: "m1", at: at(0), content: [toolUse("a", "mcp__db__query"), toolUse("b", "mcp__db__query"), toolUse("c", "mcp__db__query"), toolUse("d", "mcp__ctx__get"), toolUse("e", "mcp__ctx__get")] }),
      user({ at: at(1), content: [toolResult("a", true)], extra: { toolDenialKind: "user-rejected" } }),
      user({ at: at(2), content: [toolResult("b", true)], extra: { toolDenialKind: "permission-rule" } }),
      user({ at: at(3), content: [toolResult("c", true)], extra: { toolDenialKind: "interrupted" } }),
      user({ at: at(4), content: [toolResult("d", true)] }),
    ]);
    const day = s.days[D1]!;
    // d는 오류로 끝났지만 서버에 닿았다. e는 결과 줄 없이 끝나 닿았는지 모른다(이어받은 다른 기록에 결과가 있으면 그 기록이 센다)
    expect(day.mcpCalls).toEqual({ ctx: 1 });
    expect(day.mcpSuccesses).toEqual({});
    expect(day.tools["mcp__db"]).toMatchObject({ calls: 3, deniedByUser: 1, deniedByPermission: 1, interrupted: 1 });
  });
});

describe("사람 요청", () => {
  it("origin이 human이면 사람 요청이고 권한 모드를 센다", () => {
    const s = parseLines([user({ at: at(0), content: "do it", origin: "human", extra: { permissionMode: "bypassPermissions" } })]);
    expect(s.days[D1]!.humanRequests).toBe(1);
    expect(s.days[D1]!.permissionModes).toEqual({ bypassPermissions: 1 });
  });
  it("작업 알림은 사람 요청이 아니고 종류별로 센다", () => {
    const s = parseLines([user({ at: at(0), content: "<task-notification>x</task-notification>", origin: "task-notification" })]);
    expect(s.days[D1]!.humanRequests).toBe(0);
    expect(s.days[D1]!.nonHumanInputs).toEqual({ "origin:task-notification": 1 });
  });
  it("AI가 일하는 동안 보낸 글은 user 줄 없이 queued_command 첨부로만 남는다. 사람의 글이면 실린 날의 요청으로 세고, 작업 알림과 다른 에이전트의 글은 세지 않는다", () => {
    const queued = (body: Record<string, unknown>, options: Parameters<typeof parseLines>[1] = {}) =>
      parseLines([user({ at: at(0), content: "표 만들어줘", origin: "human" }), assistant({ id: "m1", at: at(1), content: [toolUse("t", "Read")] }), attachment(at(2), { type: "queued_command", ...body }), assistant({ id: "m2", at: at(3) })], options).days[D1]!;
    const human = { commandMode: "prompt", origin: { kind: "human" } };
    expect(queued({ ...human, prompt: "머리글도 넣어줘", humanTurn: true })).toMatchObject({ humanRequests: 2, weakHumanRequests: 0, responses: 2 });
    // 그림을 붙인 글은 블록 목록이고, 꼬리표나 빗금으로 시작해도 사람이 친 글이다
    expect(queued({ ...human, prompt: [{ type: "text", text: "이 그림처럼" }, { type: "image" }] }).humanRequests).toBe(2);
    expect(queued({ ...human, prompt: "<header>를 고쳐줘" }).humanRequests).toBe(2);
    // 누가 보냈는지 적히지 않은 글은 user 줄처럼 근거가 약한 요청이다
    expect(queued({ commandMode: "prompt", prompt: "하나 더" })).toMatchObject({ humanRequests: 2, weakHumanRequests: 1 });
    for (const [body, reason] of [
      [{ commandMode: "task-notification", origin: { kind: "task-notification" }, prompt: "<task-notification>끝남</task-notification>" }, "origin:task-notification"],
      [{ commandMode: "task-notification", prompt: "<task-notification>끝남</task-notification>" }, "tag:task-notification"],
      [{ commandMode: "task-notification", prompt: "끝남" }, "queued:task-notification"],
      [{ commandMode: "prompt", origin: { kind: "peer" }, isMeta: true, prompt: "끝났어요" }, "meta"],
      [{ origin: { kind: "coordinator" }, prompt: "이어서 하세요" }, "origin:coordinator"],
      [{ prompt: "모르는 꼴" }, "queued:?"],
    ] as const) expect(queued(body), reason).toMatchObject({ humanRequests: 1, weakHumanRequests: 0, nonHumanInputs: { [reason]: 1 } });
    // 하위 세션에 끼어든 글은 사람 요청이 아니다. 주 세션 파일에 든 하위 줄(isSidechain)도 같다
    expect(queued({ ...human, prompt: "이쪽도 봐줘" }, { kind: "sub" })).toMatchObject({ humanRequests: 0, nonHumanInputs: { "subagent-input": 2 } });
    const aside = JSON.stringify({ ...JSON.parse(attachment(at(0), { type: "queued_command", ...human, prompt: "이쪽도 봐줘" })), isSidechain: true });
    expect(parseLines([aside]).days[D1]!).toMatchObject({ humanRequests: 0, nonHumanInputs: { "subagent-input": 1 } });
  });
  it("일하는 동안 보낸 글이 앞선 슬래시 명령의 응답보다 먼저 실려도 둘 다 요청이다", () => {
    const s = parseLines([
      user({ at: at(0), content: "<command-name>/review</command-name>" }),
      attachment(at(1), { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt: "시험도 봐줘" }),
      assistant({ id: "m1", at: at(2) }),
    ]);
    expect(s.days[D1]!.humanRequests).toBe(2);
  });
  it("origin 없는 평문은 근거가 약한 사람 요청으로도 센다", () => {
    const s = parseLines([user({ at: at(0), content: "old version prompt" })]);
    expect(s.days[D1]!.humanRequests).toBe(1);
    expect(s.days[D1]!.weakHumanRequests).toBe(1);
  });
  it("끊은 턴의 표지는 사람 요청이 아니고 끊은 턴으로 센다", () => {
    const s = parseLines([user({ at: at(0), content: "[Request interrupted by user]" })]);
    expect(s.days[D1]!.humanRequests).toBe(0);
    expect(s.days[D1]!.weakHumanRequests).toBe(0);
    expect(s.days[D1]!.interruptedTurns).toBe(1);
  });
  it("사람이 거절한 결과 바로 뒤의 끊은 표지는 다시 세지 않는다", () => {
    const s = parseLines([
      assistant({ id: "m1", at: at(0), content: [toolUse("t1", "Bash")] }),
      user({ at: at(1), content: [toolResult("t1", true)], extra: { toolDenialKind: "user-rejected" } }),
      user({ at: at(2), content: "[Request interrupted by user for tool use]" }),
    ]);
    expect(s.days[D1]!.tools.Bash!.deniedByUser).toBe(1);
    expect(s.days[D1]!.interruptedTurns).toBe(0);
  });
  it("표지 앞의 user 줄이 보통의 도구 결과면 끊은 턴으로 센다", () => {
    const s = parseLines([
      assistant({ id: "m1", at: at(0), content: [toolUse("t1", "Read")] }),
      user({ at: at(1), content: [toolResult("t1", false)] }),
      user({ at: at(2), content: "[Request interrupted by user]" }),
    ]);
    expect(s.days[D1]!.interruptedTurns).toBe(1);
  });
  it("거절 뒤에 응답이 있었으면 그 뒤의 표지는 끊은 턴이다", () => {
    const s = parseLines([
      assistant({ id: "m1", at: at(0), content: [toolUse("t1", "Bash")] }),
      user({ at: at(1), content: [toolResult("t1", true)], extra: { toolDenialKind: "user-rejected" } }),
      assistant({ id: "m2", at: at(2) }),
      user({ at: at(3), content: "[Request interrupted by user]" }),
    ]);
    expect(s.days[D1]!.tools.Bash!.deniedByUser).toBe(1);
    expect(s.days[D1]!.interruptedTurns).toBe(1);
  });
  it("응답이 뒤따른 슬래시 명령은 사람 요청이다. <command-message>가 먼저인 명령 줄도 같다", () => {
    const s = parseLines([user({ at: at(0), content: "<command-name>/review</command-name>" }), assistant({ id: "m1", at: at(1) })]);
    expect(s.days[D1]!.humanRequests).toBe(1);
    const t = parseLines([
      user({ at: at(0), content: "<command-message>review is running</command-message>\n<command-name>/review</command-name>" }),
      assistant({ id: "m1", at: at(1) }),
    ]);
    expect(t.days[D1]!.humanRequests).toBe(1);
    expect(t.days[D1]!.nonHumanInputs).toEqual({});
  });
  it("응답이 뒤따르지 않은 슬래시 명령은 사람 요청이 아니다", () => {
    const s = parseLines([
      user({ at: at(0), content: "<command-name>/clear</command-name>" }),
      user({ at: at(1), content: "next", origin: "human" }),
      assistant({ id: "m1", at: at(2) }),
      user({ at: at(3), content: "<command-name>/model</command-name>" }),
    ]);
    expect(s.days[D1]!.humanRequests).toBe(1);
  });
  it("하위 세션에서도 도구 결과·오류·허락 표시 결과·거절을 센다. 사람 요청은 아니다", () => {
    const s = parseLines(
      [
        user({ at: at(0), content: "task", origin: "human" }),
        assistant({ id: "m1", at: at(1), content: [toolUse("t1", "Read"), toolUse("t2", "Read"), toolUse("t3", "Bash")] }),
        user({ at: at(2), content: [toolResult("t1", true)] }),
        user({ at: at(3), content: [toolResult("t2", false)], extra: { permissionDecision: { decision: "accept", source: "config" } } }),
        user({ at: at(4), content: [toolResult("t3", true)], extra: { toolDenialKind: "user-rejected" } }),
      ],
      { kind: "sub" },
    );
    const day = s.days[D1]!;
    expect(day.tools.Read).toMatchObject({ calls: 2, results: 2, errors: 1 });
    expect(day.tools.Bash).toMatchObject({ calls: 1, results: 0, errors: 0, deniedByUser: 1 });
    expect(day.humanRequests).toBe(0);
  });
  it("주 세션 파일의 isSidechain 줄도 도구 결과는 세고 사람 요청은 세지 않는다", () => {
    const s = parseLines([
      assistant({ id: "m1", at: at(0), content: [toolUse("t1", "Read")] }),
      user({ at: at(1), content: [toolResult("t1", true)], extra: { isSidechain: true } }),
      user({ at: at(2), content: "sub task", origin: "human", extra: { isSidechain: true } }),
    ]);
    expect(s.days[D1]!.tools.Read).toMatchObject({ results: 1, errors: 1 });
    expect(s.days[D1]!.humanRequests).toBe(0);
  });
  it("하위 세션의 끊은 표지도 끊은 턴으로 센다", () => {
    const s = parseLines([user({ at: at(0), content: "[Request interrupted by user]" })], { kind: "sub" });
    expect(s.days[D1]!.interruptedTurns).toBe(1);
    expect(s.days[D1]!.humanRequests).toBe(0);
  });
  it("하위 세션의 user 줄은 사람 요청이 아니다", () => {
    const s = parseLines([user({ at: at(0), content: "task", origin: "human" })], { kind: "sub" });
    expect(s.days[D1]!.humanRequests).toBe(0);
    expect(s.days[D1]!.nonHumanInputs).toEqual({ "subagent-input": 1 });
  });
});
