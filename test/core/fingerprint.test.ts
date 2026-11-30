// core 안의 지문 함수가 기록 해석기의 fnv1a64와 같은 값을 내는지 본다(규칙 2.0.0의 Codex 스킬 읽기)
import { describe, expect, it } from "vitest";
import { fnv1a64 } from "../../src/adapters/common/hash.ts";
import { fingerprint64 } from "../../src/core/fingerprint.ts";

describe("fingerprint64", () => {
  it.each(["", "pair-working", "스킬-이름", "emoji-😀", String.raw`C:\Users\u\skills`, "\ud800lonely"])("%s", (text) => {
    expect(fingerprint64(text)).toBe(fnv1a64(text));
  });
});
