// 점검이 저장하는 상태에 사용자가 고른 것(알림, 그대로 두기로 한 항목)을 최신으로 맞추는지 시험한다. 점검이 도는 동안 알림을 끄면 그 꺼짐이 남아야 한다(7단계 구현 검증)
import { describe, expect, it } from "vitest";
import { withLatestChoices } from "../../src/commands/checkup.ts";
import type { OpenedState } from "../../src/state/next-state.ts";
import { newState, type StateFile } from "../../src/state/state.ts";

const withNotify = (notify: StateFile["notify"]): StateFile => ({ ...newState(), notify });
const now = (state: StateFile, over: Partial<OpenedState> = {}): OpenedState => ({ state, fresh: false, broken: false, ...over });
const PLACE = { home: "/a", global: "/a/.claude.json" };
const names = (...list: string[]) => ({ ...PLACE, names: list, complete: true });

describe("저장 앞의 사용자가 고른 것", () => {
  it("점검이 처음 읽은 상태가 켜짐이어도, 그 사이 디스크의 상태가 꺼짐이면 꺼짐으로 저장한다", () => {
    const next = withNotify({ on: true, lang: "ko", names: ["skill:a"] });
    expect(withLatestChoices(next, now(withNotify({ on: false, lang: "ko", names: ["skill:a"] })), names("mcp:db")).notify).toEqual({ on: false, lang: "ko", names: ["skill:a"] });
  });

  it("켜져 있으면 알림용 이름 목록을 지금 것으로 새로 짓고, 그 사이 상태 파일이 깨졌으면 처음 읽은 알림 칸을 쓴다. 그 사이 지웠으면 되살리지 않는다", () => {
    expect(withLatestChoices(withNotify(null), now(withNotify({ on: true, lang: "en", names: [] })), names("mcp:db")).notify).toEqual({ on: true, lang: "en", names: ["mcp:db"], ...PLACE });
    const next = { ...withNotify({ on: true, lang: "ko", names: null }), ignoredRules: ["S2" as const] };
    expect(withLatestChoices(next, now(newState(), { broken: true }), names("mcp:db"))).toMatchObject({ notify: { on: true, lang: "ko", names: ["mcp:db"], ...PLACE }, ignoredRules: ["S2"] });
    const cleaned = withLatestChoices(next, now(newState(), { fresh: true }), names("mcp:db"));
    expect([cleaned.notify, cleaned.ignoredRules]).toEqual([null, undefined]);
  });
});
