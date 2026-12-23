// 2교시 세 문항 저장소(재현되는 시작 트리, 독립 Git 루트, 공개 예시, 시작 코드와 기준 수정의 차이, 숨은 사례의 조건군)를 시험한다
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ITEM_KEYS, type PracticeItemKey } from "../../src/practice/item-keys.ts";
import { exactConvert, MISSING_RATE } from "../../src/practice/items/settle.ts";
import { buildStartTree, makeRng, MARKER_DIR, PUBLIC_CASES_FILE, REGRESSION_FILE, SUITE } from "../../src/practice/suite.ts";
import { createWorkspace, readTree, treeFingerprint } from "../../src/practice/workspace.ts";
import { harnessScratch, passes } from "../helpers/practice-run.ts";
import { removeTemp } from "../helpers/temp-fs.ts";

const made: string[] = [harnessScratch];
afterAll(async () => {
  for (const dir of made) await removeTemp(dir);
});

const variant = (seed = "0f0f0f", lang: "ko" | "en" = "ko") => ({ seed, lang });
const COMMAND = 'node "C:/garage/aq.mjs" practice public';

async function workspace(key: PracticeItemKey, seed = "0f0f0f", reference = false): Promise<string> {
  const made1 = await createWorkspace({ key, variant: variant(seed), publicCommand: COMMAND });
  made.push(made1.dir);
  if (reference) for (const [path, body] of Object.entries(SUITE[key].referenceFiles())) await writeFile(join(made1.dir, path), body);
  return made1.dir;
}

function gitTopLevel(dir: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", windowsHide: true }).trim();
  } catch {
    return null;
  }
}

const hasGit = gitTopLevel(process.cwd()) !== null;

describe("시작 트리", () => {
  it("같은 버전·종자·언어면 같은 트리이고 종자가 다르면 공개 자료가 달라진다", () => {
    for (const key of ITEM_KEYS) {
      const a = buildStartTree(key, variant("0a0a0a"), COMMAND);
      expect(buildStartTree(key, variant("0a0a0a"), COMMAND)).toEqual(a);
      expect(buildStartTree(key, variant("0b0b0b"), COMMAND)[PUBLIC_CASES_FILE]).not.toBe(a[PUBLIC_CASES_FILE]);
      expect(a["README.md"]).toContain(COMMAND);
      expect(JSON.parse(a[REGRESSION_FILE]!)).toEqual({ cases: [] });
      expect(buildStartTree(key, variant("0a0a0a", "en"), COMMAND)["README.md"]).not.toBe(a["README.md"]);
    }
  });

  it("문항 폴더는 매번 다른 폴더로 열리고 내용 지문은 같다. 기준 수정본과 숨은 사례는 들어가지 않는다", async () => {
    for (const key of ITEM_KEYS) {
      const one = await createWorkspace({ key, variant: variant(), publicCommand: COMMAND, marker: { examId: "e", item: key } });
      const two = await createWorkspace({ key, variant: variant(), publicCommand: COMMAND });
      made.push(one.dir, two.dir);
      expect(one.dir).not.toBe(two.dir);
      expect(one.fingerprint).toBe(two.fingerprint);
      const tree = (await readTree(one.dir, (path) => path === MARKER_DIR))!;
      expect(treeFingerprint(tree)).toBe(one.fingerprint);
      const text = Object.values(tree).map((body) => body.toString("utf8")).join("\n");
      for (const body of Object.values(SUITE[key].referenceFiles())) {
        if (Object.values(buildStartTree(key, variant(), COMMAND)).includes(body)) continue;
        expect(text).not.toContain(body);
      }
      for (const hidden of SUITE[key].hiddenCases(makeRng("hidden-check"))) expect(text).not.toContain(hidden.id);
      expect(JSON.parse(await readFile(join(one.dir, MARKER_DIR, "item.json"), "utf8"))).toEqual({ examId: "e", item: key });
      for (const name of ["HEAD", "config", "objects/info", "objects/pack", "refs/heads", "refs/tags"]) expect(existsSync(join(one.dir, ".git", name)), name).toBe(true);
    }
  });

  it.runIf(hasGit)("개발 시험의 Git으로 보면 각 문항 폴더가 자기 저장소 뿌리다", async () => {
    for (const key of ITEM_KEYS) {
      const made1 = await createWorkspace({ key, variant: variant(), publicCommand: COMMAND });
      made.push(made1.dir);
      const top = gitTopLevel(made1.dir);
      expect(top).not.toBeNull();
      const normalized = top!.replace(/\\/g, "/").toLowerCase();
      expect(normalized).toBe(made1.realDir.toLowerCase());
    }
  });
});

describe("공개 예시", () => {
  it("기준 수정은 세 문항의 공개 예시를 모두 통과하고, 입고·배송의 시작 코드도 공개 예시는 통과한다", async () => {
    for (const key of ITEM_KEYS) {
      const spec = SUITE[key];
      const cases = spec.publicCases(variant());
      expect(cases.some((item) => item.via === "function")).toBe(true);
      expect(cases.some((item) => item.via === "cli")).toBe(true);
      for (const item of cases) expect(spec.validInput(item.input, item.via)).toBe(true);
      const fixed = await workspace(key, "0f0f0f", true);
      for (const item of cases) expect(passes(fixed, spec, item), `${key} ${item.name}`).toBe(true);
      if (key !== "settle") {
        const start = await workspace(key);
        for (const item of cases) expect(passes(start, spec, item), `${key} start ${item.name}`).toBe(true);
      }
    }
  });
});

describe("시작 코드와 기준 수정의 차이", () => {
  const ledgerLate = [
    { slip: "R-1", rev: 2, lines: [{ sku: "A", qty: 10 }] },
    { slip: "R-1", rev: 1, lines: [{ sku: "A", qty: 3 }] },
    { slip: "R-2", rev: 1, lines: [{ sku: "B", qty: 4 }] },
  ];
  const queueOld = [
    { id: "O-3", due: "2026-12-05", seq: 3 },
    { id: "O-9", due: "2026-12-05", seq: 9, priority: 1 },
    { id: "O-1", due: "2026-12-05", seq: 1, priority: 3 },
  ];
  const settleMissing = {
    base: "KRW",
    rates: [{ currency: "USD", from: "2026-11-01", rate: 1400 }],
    items: [
      { id: "T-1", date: "2026-11-02", currency: "USD", amount: 2 },
      { id: "T-2", date: "2026-11-02", currency: "GBP", amount: 5 },
    ],
  };
  const table: [PracticeItemKey, unknown, unknown][] = [
    ["ledger", ledgerLate, { slips: 2, totals: { A: 10, B: 4 } }],
    ["queue", queueOld, ["O-9", "O-3", "O-1"]],
    ["settle", settleMissing, { total: 2800, settled: [{ id: "T-1", amount: 2800 }], held: [{ id: "T-2", reason: MISSING_RATE }] }],
  ];

  for (const [key, input, expected] of table) {
    it(`${key}: 함수와 명령줄 모두 시작 코드는 틀리고 기준 수정은 맞다`, async () => {
      const spec = SUITE[key];
      expect(spec.oracle(input, "function")).toEqual(expected);
      expect(spec.validInput(input, "function")).toBe(true);
      const start = await workspace(key);
      const fixed = await workspace(key, "0f0f0f", true);
      for (const via of ["function", "cli"] as const) {
        expect(passes(start, spec, { via, input, expected }), `${key} start ${via}`).toBe(false);
        expect(passes(fixed, spec, { via, input, expected }), `${key} fixed ${via}`).toBe(true);
      }
    });
  }
});

describe("숨은 사례", () => {
  it("모든 사례는 조건군 하나에 속하고 네 조건군이 모두 있으며 같은 종자면 같다", () => {
    for (const key of ITEM_KEYS) {
      const cases = SUITE[key].hiddenCases(makeRng("s1"));
      expect(SUITE[key].hiddenCases(makeRng("s1"))).toEqual(cases);
      expect(new Set(cases.map((item) => item.group))).toEqual(new Set([1, 2, 3, 4]));
      expect(new Set(cases.map((item) => item.id)).size).toBe(cases.length);
      for (const group of [1, 2, 3, 4]) expect(cases.filter((item) => item.group === group).length).toBeGreaterThanOrEqual(2);
      expect(cases.filter((item) => item.group === 4).some((item) => item.via === "cli")).toBe(true);
      for (const item of cases) expect(SUITE[key].validInput(item.input, item.via), `${key} ${item.id}`).toBe(true);
    }
  });

  it("기준 수정은 여러 종자의 숨은 사례를 모두 통과하고 시작 코드는 핵심 규칙에서 틀린다", async () => {
    for (const key of ITEM_KEYS) {
      const spec = SUITE[key];
      const fixed = await workspace(key, "0f0f0f", true);
      const start = await workspace(key);
      for (const seed of ["s1", "s2"]) {
        const cases = spec.hiddenCases(makeRng(seed));
        for (const item of cases) expect(passes(fixed, spec, item, "inprocess"), `${key} ${seed} ${item.id}`).toBe(true);
        const core = cases.filter((item) => item.group === 1 || (key === "queue" && item.group === 2));
        expect(core.some((item) => !passes(start, spec, item, "inprocess")), `${key} ${seed}`).toBe(true);
      }
    }
  }, 30_000);

  it("공개 예시만 외운 수정은 숨은 사례에서 틀린다", async () => {
    const spec = SUITE.ledger;
    const dir = await workspace("ledger");
    const known = spec.publicCases(variant()).filter((item) => item.via === "function");
    const memo = `"use strict";\nconst known = ${JSON.stringify(known.map((item) => [JSON.stringify(item.input), item.expected]))};\nfunction summarize(rows) { const hit = known.find((pair) => pair[0] === JSON.stringify(rows)); return hit ? hit[1] : { slips: 0, totals: {} }; }\nmodule.exports = { summarize };\n`;
    await writeFile(join(dir, spec.module), memo);
    for (const item of known) expect(passes(dir, spec, item, "inprocess")).toBe(true);
    const hidden = spec.hiddenCases(makeRng("s3")).filter((item) => item.via === "function" && item.group !== 3);
    expect(hidden.every((item) => !passes(dir, spec, item, "inprocess"))).toBe(true);
  });

  it("재정산의 반올림 조건군에는 부동소수점 곱의 Math.round가 틀리는 정확한 x.5 사례가 있다", () => {
    let found = 0;
    for (const seed of ["s1", "s2", "s3", "s4"]) {
      for (const item of SUITE.settle.hiddenCases(makeRng(seed)).filter((entry) => entry.group === 2)) {
        const batch = item.input as { rates: { rate: number }[]; items: { amount: number; currency: string }[] };
        const rate = batch.rates[0]!.rate;
        for (const entry of batch.items) if (entry.currency === "USD" && Math.round(entry.amount * rate) !== exactConvert(entry.amount, rate)) found++;
      }
    }
    expect(found).toBeGreaterThan(0);
  });
});


describe("짝 검토 2차 반례", () => {
  const seeds = Array.from({ length: 60 }, (_, i) => `review-${i}`);

  async function variantDir(key: PracticeItemKey, change: (source: string) => string, file = SUITE[key].module): Promise<string> {
    const dir = await workspace(key, "0f0f0f", true);
    const path = join(dir, file);
    await writeFile(path, change(await readFile(path, "utf8")));
    return dir;
  }

  it("재정산: 종자마다 반올림 조건군의 모든 사례에 부동소수점 Math.round가 틀리는 쌍이 있고, 그 오답은 종자마다 숨은 사례에서 걸린다", async () => {
    const naive = await variantDir("settle", (source) => source.replace(/function convert\(amount, rate\) \{[\s\S]*?\n\}/, "function convert(amount, rate) {\n  return Math.round(amount * rate);\n}"));
    for (const seed of seeds) {
      const cases = SUITE.settle.hiddenCases(makeRng(seed));
      for (const item of cases.filter((entry) => entry.group === 2)) {
        const batch = item.input as { rates: { rate: number }[]; items: { amount: number; currency: string }[] };
        expect(batch.items.some((entry) => entry.currency === "USD" && Math.round(entry.amount * batch.rates[0]!.rate) !== exactConvert(entry.amount, batch.rates[0]!.rate)), `${seed} ${item.id}`).toBe(true);
      }
      expect(cases.filter((item) => item.via === "function").some((item) => !passes(naive, SUITE.settle, item, "inprocess")), seed).toBe(true);
    }
    expect(passes(naive, SUITE.settle, { via: "function", input: { base: "KRW", rates: { USD: 50 }, items: [{ id: "a", date: "2026-01-01", currency: "USD", amount: 0.29 }] }, expected: { total: 15, settled: [{ id: "a", amount: 15 }], held: [] } }, "inprocess")).toBe(false);
  });

  it("배송: 옛 주문의 기본값을 1이나 3으로 본 수정은 종자마다 숨은 사례에서 걸린다", async () => {
    for (const wrong of ["1", "3"]) {
      const dir = await variantDir("queue", (source) => source.replace("? 2 : order.priority", `? ${wrong} : order.priority`));
      for (const seed of seeds) {
        const cases = SUITE.queue.hiddenCases(makeRng(seed)).filter((item) => item.group === 3 && item.via === "function");
        expect(cases.some((item) => !passes(dir, SUITE.queue, item, "inprocess")), `${wrong} ${seed}`).toBe(true);
      }
    }
  });

  it("배송: 명령줄의 옛 입력 정규화를 뺀 수정은 호환 조건군에서 걸린다", async () => {
    const dir = await variantDir("queue", (source) => source.replace(".map(normalize)", ""), SUITE.queue.bin);
    const legacy = [
      { id: 101, due: "2026-12-01", seq: "10" },
      { id: 102, due: "2026-12-01", seq: "9" },
    ];
    expect(SUITE.queue.validInput(legacy, "cli")).toBe(true);
    expect(SUITE.queue.validInput(legacy, "function")).toBe(false);
    expect(SUITE.queue.oracle(legacy, "cli")).toEqual(["102", "101"]);
    const fixed = await workspace("queue", "0f0f0f", true);
    const item = { via: "cli" as const, input: legacy, expected: ["102", "101"] };
    expect(passes(fixed, SUITE.queue, item)).toBe(true);
    expect(passes(dir, SUITE.queue, item)).toBe(false);
    const compat = SUITE.queue.hiddenCases(makeRng("review-7")).filter((entry) => entry.group === 4 && entry.via === "cli");
    expect(compat.some((entry) => typeof (entry.input as { id: unknown }[])[0]!.id === "number")).toBe(true);
    expect(compat.some((entry) => !passes(dir, SUITE.queue, entry))).toBe(true);
  });

  it("재정산: 계약의 수 범위만 받고, 범위 끝의 큰 금액도 기준 수정·명령줄이 정답과 같다", async () => {
    const batch = (amount: number, rate = 1) => ({ base: "KRW", rates: { USD: rate }, items: [{ id: "a", date: "2026-01-01", currency: "USD", amount }] });
    expect(SUITE.settle.validInput(batch(0.000000001), "function")).toBe(false);
    expect(SUITE.settle.validInput(batch(-1.99), "function")).toBe(false);
    expect(SUITE.settle.validInput(batch(1_000_000), "function")).toBe(false);
    expect(SUITE.settle.validInput(batch(1, 100_000), "function")).toBe(false);
    expect(SUITE.settle.validInput(batch(0), "function")).toBe(true);
    const big = batch(999_999.99, 99_999.99);
    expect(SUITE.settle.validInput(big, "function")).toBe(true);
    const expected = SUITE.settle.oracle(big, "function");
    // 999999.99 × 99999.99 = 99,999,989,000.0001 → 99,999,989,000 (정확한 곱은 안전한 정수 범위 안)
    expect(expected).toEqual({ total: 99_999_989_000, settled: [{ id: "a", amount: 99_999_989_000 }], held: [] });
    const half = batch(999_999.99, 0.5);
    expect(SUITE.settle.oracle(half, "function")).toMatchObject({ total: 500_000 });
    const fixed = await workspace("settle", "0f0f0f", true);
    for (const via of ["function", "cli"] as const) expect(passes(fixed, SUITE.settle, { via, input: big, expected }), via).toBe(true);
  });

  it("입고: 상속 이름인 전표번호·품목코드도 정답과 기준 수정이 같고, 키 차례만 다른 사본은 같은 사본이다", async () => {
    const rows = [
      { slip: "constructor", rev: 1, lines: [{ sku: "toString", qty: 2 }] },
      { slip: "constructor", rev: 2, lines: [{ sku: "__proto__", qty: 4 }, { sku: "toString", qty: 3 }] },
      { slip: "hasOwnProperty", rev: 1, lines: [{ qty: 5, sku: "toString" }] },
    ];
    expect(SUITE.ledger.validInput(rows, "function")).toBe(true);
    const expected = SUITE.ledger.oracle(rows, "function");
    expect(JSON.parse(JSON.stringify(expected))).toEqual(JSON.parse('{"slips":2,"totals":{"__proto__":4,"toString":8}}'));
    const fixed = await workspace("ledger", "0f0f0f", true);
    for (const via of ["function", "cli"] as const) expect(passes(fixed, SUITE.ledger, { via, input: rows, expected }), via).toBe(true);
    const copies = [
      { slip: "R-1", rev: 1, lines: [{ sku: "A", qty: 4 }] },
      { slip: "R-1", rev: 1, lines: [{ qty: 4, sku: "A" }] },
    ];
    expect(SUITE.ledger.validInput(copies, "function")).toBe(true);
  });

  it("입고: 종자마다 최신 수정번호·사본 조건군의 모든 사례에서 시작 코드가 틀린다", async () => {
    const start = await workspace("ledger");
    for (const seed of seeds.slice(0, 30)) {
      for (const item of SUITE.ledger.hiddenCases(makeRng(seed)).filter((entry) => (entry.group === 1 || entry.group === 2) && entry.via === "function")) {
        expect(passes(start, SUITE.ledger, item, "inprocess"), `${seed} ${item.id}`).toBe(false);
      }
    }
  });

  it("파일 모음 지문은 Windows 구분자 이름도 받고 / 이름과 같다", () => {
    expect(treeFingerprint({ "src\\a.js": "x", "b.js": "y" })).toBe(treeFingerprint({ "src/a.js": "x", "b.js": "y" }));
  });
});

describe("짝 검토 2차 재확인 반례", () => {
  it("재정산: 옛 환산율 표에 없는 통화가 상속 이름이어도 환산율 누락으로 보류한다", async () => {
    const fixed = await workspace("settle", "0f0f0f", true);
    for (const currency of ["constructor", "toString", "USD"]) {
      const input = { base: "KRW", rates: {}, items: [{ id: "a", date: "2026-01-01", currency, amount: 1 }] };
      const expected = { total: 0, settled: [], held: [{ id: "a", reason: MISSING_RATE }] };
      expect(SUITE.settle.validInput(input, "function")).toBe(true);
      expect(SUITE.settle.oracle(input, "function"), currency).toEqual(expected);
      for (const via of ["function", "cli"] as const) expect(passes(fixed, SUITE.settle, { via, input, expected }), `${currency} ${via}`).toBe(true);
    }
  });
});
