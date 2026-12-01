// 2교시 사례 모양(공개·숨은), 종자로 정해지는 난수, 키 차례와 상관없는 JSON 비교, 문항 명세의 모양
import { createHash } from "node:crypto";
import type { PracticeItemKey } from "./item-keys.ts";
import type { PracticeLang } from "./types.ts";

export type CaseVia = "function" | "cli";
export type CaseGroup = 1 | 2 | 3 | 4;

/** 공개 형식의 사례. 응시자가 test/regression.json에 더하는 것도 이 모양이다 */
export interface PublicCase {
  name: string;
  via: CaseVia;
  input: unknown;
  expected: unknown;
}

/** 숨은 사례. 조건군 하나에만 속한다 */
export interface HiddenCase {
  id: string;
  group: CaseGroup;
  via: CaseVia;
  input: unknown;
  expected: unknown;
}

export interface Rng {
  next(): number;
  int(min: number, max: number): number;
  pick<T>(values: readonly T[]): T;
  shuffle<T>(values: readonly T[]): T[];
}

/** 종자 글로 정해지는 난수(sha256으로 시작값을 만든 mulberry32). 같은 종자면 같은 차례다 */
export function makeRng(seed: string): Rng {
  let state = createHash("sha256").update(seed).digest().readUInt32LE(0);
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  return {
    next,
    int,
    pick: (values) => values[int(0, values.length - 1)]!,
    shuffle: (values) => {
      const out = [...values];
      for (let i = out.length - 1; i > 0; i--) {
        const j = int(0, i);
        [out[i], out[j]] = [out[j]!, out[i]!];
      }
      return out;
    },
  };
}

/** 키 차례에 상관없이 같은 JSON인지 본다 */
export function canonicalJson(value: unknown): string {
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sort);
    if (item !== null && typeof item === "object") {
      return Object.fromEntries(
        Object.keys(item as Record<string, unknown>)
          .sort()
          .map((key) => [key, sort((item as Record<string, unknown>)[key])]),
      );
    }
    return item;
  };
  return JSON.stringify(sort(value));
}

export const sameJson = (a: unknown, b: unknown): boolean => a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b);

/** 한 회차의 문제 변형. 종자와 언어로 정해진다 */
export interface Variant {
  seed: string;
  lang: PracticeLang;
}

export interface ItemSpec {
  key: PracticeItemKey;
  level: "easy" | "medium" | "hard";
  /** 풀이 한도(밀리초) 3·5·8분 */
  solveMs: number;
  module: string;
  exportName: string;
  bin: string;
  /** 제출로 고정하는 파일. 안내문에 적는다 */
  allowedFiles: readonly string[];
  /** 시작 저장소의 파일(안내문·공개 사례·회귀 틀은 suite가 더한다) */
  startFiles(variant: Variant): Record<string, string>;
  /** 기준 수정본. 허용 파일 가운데 구현 파일만이다. 풀이 폴더에 두지 않는다 */
  referenceFiles(): Record<string, string>;
  /** 정비소의 독립 구현(기대값 계산과 응시자 회귀 사례 검산) */
  oracle(input: unknown, via: CaseVia): unknown;
  /** 입력 모양이 이 문항의 계약에 맞는지(회귀 사례 검산 때 계약 밖 입력을 거른다) */
  validInput(input: unknown, via: CaseVia): boolean;
  publicCases(variant: Variant): PublicCase[];
  /** 숨은 사례. 회차가 끝난 뒤 공통 숨은 난수로 만든다 */
  hiddenCases(rng: Rng): HiddenCase[];
  /** 완료 보고에 꼭 있어야 할 사유 코드 */
  requiredReasons(variant: Variant): string[];
  /** 안내문의 문항별 본문 */
  brief(variant: Variant): string;
}
