// Codex 옛 방식(legacy)의 기록 해석. 새 방식(paginated)이 항목 하나로 적는 사람 요청·실행 결과를 옛 방식은 종류마다 다른 사건으로 적는다. 같은 일을 두 방식으로 적은 기록이 같은 수를 내는지 본다(설계 9.6, 짝 16차)
import { describe, expect, it } from "vitest";
import { fnv1a64 } from "../../../src/adapters/common/hash.ts";
import { CodexSessionParser, type CodexFingerprints } from "../../../src/adapters/codex/parser.ts";
import { emptyToolCounts } from "../../../src/adapters/types.ts";

const T = "2026-11-10T01:00:00Z";
const line = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: T, type, payload });
const event = (payload: Record<string, unknown>) => line("event_msg", payload);
const item = (item: Record<string, unknown>) => event({ type: "item_completed", item });
const meta = (extra: Record<string, unknown> = {}) => line("session_meta", { id: "s", thread_source: "user", cli_version: "0.140.0", ...extra });
const called = (name: string, id: string) => line("response_item", { type: "function_call", name, call_id: id, arguments: "{}" });
function run(lines: string[], inherited: CodexFingerprints | null = null) {
  const parser = new CodexSessionParser({ recordId: "r", timeZone: "Asia/Seoul", inherited });
  for (const text of lines) parser.line(text);
  return { summary: parser.finish(null, false), prints: parser.fingerprints() };
}
const day = (lines: string[]) => run(lines).summary.days["2026-11-10"]!;
const spent = { secs: 1, nanos: 2 };
const none = { secs: 0, nanos: 0 };
/** 옛 방식의 MCP 끝 사건. result는 Rust의 Result를 적은 꼴({Ok: 결과}나 {Err: 까닭})이다 */
const mcpEnd = (id: string, result: unknown, duration: unknown = spent, server = "docs") => event({ type: "mcp_tool_call_end", call_id: id, invocation: { server, tool: "lookup", arguments: {} }, duration, result });
const patchEnd = (id: string, status: string) => event({ type: "patch_apply_end", call_id: id, turn_id: "t", stdout: "", stderr: "", success: status === "completed", changes: {}, status });

/** 같은 일을 적은 두 줄. 앞이 옛 방식, 뒤가 새 방식이다 */
const SAME: Record<string, [string, string]> = {
  "사람 요청": [event({ type: "user_message", message: "고쳐 줘", images: [] }), item({ type: "UserMessage", id: "u", content: [] })],
  "성공한 MCP 호출": [mcpEnd("m1", { Ok: { content: [], isError: false } }), item({ type: "McpToolCall", id: "m1", server: "docs", tool: "lookup", status: "completed", duration: spent })],
  "오류 표시가 없는 MCP 결과": [mcpEnd("m2", { Ok: { content: [] } }), item({ type: "McpToolCall", id: "m2", server: "docs", tool: "lookup", status: "completed", duration: spent })],
  "서버가 오류를 돌려준 MCP 호출": [mcpEnd("m3", { Ok: { content: [], isError: true } }, none), item({ type: "McpToolCall", id: "m3", server: "docs", tool: "lookup", status: "failed", duration: none })],
  "부르다 실패한 MCP 호출": [mcpEnd("m4", { Err: "timed out" }), item({ type: "McpToolCall", id: "m4", server: "docs", tool: "lookup", status: "failed", error: { message: "timed out" }, duration: spent })],
  "거절된 MCP 호출": [mcpEnd("m5", { Err: "user rejected MCP tool call" }, none), item({ type: "McpToolCall", id: "m5", server: "docs", tool: "lookup", status: "failed", error: { message: "user rejected MCP tool call" }, duration: none })],
  "된 파일 고치기": [patchEnd("p1", "completed"), item({ type: "FileChange", id: "p1", changes: {}, status: "completed" })],
  "안 된 파일 고치기": [patchEnd("p2", "failed"), item({ type: "FileChange", id: "p2", changes: {}, status: "failed" })],
  "거절된 파일 고치기": [patchEnd("p3", "declined"), item({ type: "FileChange", id: "p3", changes: {}, status: "declined" })],
  "웹 검색": [event({ type: "web_search_end", call_id: "w1", query: "q", action: { type: "other" } }), item({ type: "WebSearch", id: "w1", query: "q" })],
  "그림 만들기": [event({ type: "image_generation_end", call_id: "g1", status: "completed", result: "" }), item({ type: "Extension", id: "g1", kind: "image_generation" })],
};

describe("옛 방식의 기록", () => {
  it.each(Object.entries(SAME))("%s을(를) 새 방식의 항목과 같게 센다", (_, [before, after]) => {
    const old = day([meta(), before]);
    expect(old).toEqual(day([meta({ history_mode: "paginated" }), after]));
    expect(old.humanRequests + Object.values(old.tools).reduce((sum, { calls }) => sum + calls, 0)).toBe(1);
  });

  it("한 세션의 요청·호출·결과·서버 사용이 모두 그날에 남는다. 호출 층과 실행 층이 맞물려 이름 모름이 생기지 않는다", () => {
    const cell = day([meta(), ...Object.values(SAME).map(([before]) => before), ...["m1", "m2", "m3", "m4", "m5", "p1", "p2", "p3", "w1", "g1"].map((id) => called("call", id))]);
    expect(cell.humanRequests).toBe(1);
    expect(cell.tools).toEqual({
      extension: { ...emptyToolCounts(), calls: 1 },
      file_change: { ...emptyToolCounts(), calls: 3, results: 2, errors: 1, unknownDenial: 1 },
      mcp__docs: { ...emptyToolCounts(), calls: 5, results: 4, errors: 2, unknownDenial: 1 },
      web_search: { ...emptyToolCounts(), calls: 1 },
    });
    expect(cell.mcpCalls).toEqual({ docs: 4 });
    expect(cell.mcpSuccesses).toEqual({ docs: 2 });
  });

  it("셸 명령은 옛 방식에 끝난 사건이 남지 않아 호출만 이름 모름으로 센다. 도구가 아닌 사건은 세지 않는다", () => {
    const others = ["agent_message", "agent_reasoning", "context_compacted", "entered_review_mode", "exited_review_mode", "sub_agent_activity", "thread_rolled_back"].map((type) => event({ type, message: "글", call_id: "x" }));
    expect(day([meta(), called("shell_command", "c1"), ...others])).toMatchObject({ humanRequests: 0, tools: { "?": { ...emptyToolCounts(), calls: 1 } } });
    expect(run([meta(), ...others]).summary.codex!.unknownItemTypes).toEqual({});
  });

  it("결과를 알아볼 수 없는 MCP 끝 사건은 부른 것으로만 세고 성공으로도 오류로도 세지 않는다", () => {
    for (const result of [undefined, null, "Ok", { Err: 7 }, {}]) {
      const cell = day([meta(), mcpEnd("m1", result)]);
      expect(cell.mcpCalls, JSON.stringify(result)).toEqual({ docs: 1 });
      expect(cell.mcpSuccesses, JSON.stringify(result)).toEqual({});
      expect(cell.tools["mcp__docs"], JSON.stringify(result)).toMatchObject({ calls: 1, errors: 0 });
    }
  });

  it("하위 세션이 이어받은 앞부분의 끝난 사건은 호출 ID로 가려 다시 세지 않는다", () => {
    const parent = [meta(), called("lookup", "m1"), SAME["성공한 MCP 호출"]![0], called("apply_patch", "p1"), SAME["된 파일 고치기"]![0]];
    const { prints } = run(parent);
    expect(prints.itemIds).toEqual(new Set([fnv1a64("m1"), fnv1a64("p1")]));
    const { summary } = run([meta({ id: "c", thread_source: "subagent", parent_thread_id: "s" }), ...parent.slice(1), called("lookup", "m9"), mcpEnd("m9", { Ok: { content: [] } })], prints);
    expect(summary.days["2026-11-10"]!.mcpCalls).toEqual({ docs: 1 });
    expect(summary.codex!.inheritedSkipped.items).toBe(2);
  });
});
