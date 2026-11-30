// 훅 명령의 지문을 시험한다. 기록과 셋팅이 같은 글이면 같은 지문이고, 글은 남지 않는다(규칙 2.0.0)
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hookFingerprint, NO_HOOK_COMMAND } from "../../../src/adapters/common/hook-fingerprint.ts";

describe("hookFingerprint", () => {
  it("앞뒤 공백을 뗀 글의 SHA-256 앞 16자다", () => {
    const expected = createHash("sha256").update('"${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.cmd" aq-session-start').digest("hex").slice(0, 16);
    expect(hookFingerprint('  "${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.cmd" aq-session-start\n')).toBe(expected);
    expect(hookFingerprint("x")).toMatch(/^[0-9a-f]{16}$/);
  });
  it("글이 아니거나 비면 null이다. 명령 없는 실행은 따로 정한 열쇠로 센다", () => {
    for (const value of [undefined, null, "", "   ", 42]) expect(hookFingerprint(value)).toBeNull();
    expect(NO_HOOK_COMMAND).not.toMatch(/^[0-9a-f]{16}$/);
  });
  it("글자가 하나라도 다르면 지문이 다르다", () => {
    expect(hookFingerprint("run-hook.cmd session-start")).not.toBe(hookFingerprint("run-hook.cmd aq-session-start"));
  });
});
