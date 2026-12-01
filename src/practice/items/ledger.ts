// 2교시 쉬움 문항 · 입고 집계 버그(뒤늦게 도착한 옛 수정본을 채택하는 summarize)
import { canonicalJson, makeRng, type HiddenCase, type ItemSpec, type PublicCase, type Rng, type Variant } from "../cases.ts";

interface Line {
  sku: string;
  qty: number;
}
interface Row {
  slip: string;
  rev: number;
  lines: Line[];
}

const START_MODULE = `"use strict";
// Receiving ledger: totals received quantity per SKU across receiving slips.
// Each slip can be revised. A row is { slip, rev, lines: [{ sku, qty }] }.

function summarize(rows) {
  const latest = new Map();
  for (const row of rows) {
    latest.set(row.slip, row);
  }
  const totals = {};
  for (const row of latest.values()) {
    for (const line of row.lines) {
      totals[line.sku] = (totals[line.sku] || 0) + line.qty;
    }
  }
  return { slips: latest.size, totals };
}

module.exports = { summarize };
`;

const START_BIN = `#!/usr/bin/env node
"use strict";
// Usage: node bin/ledger.js <rows.json>
const fs = require("fs");
const { summarize } = require("../src/ledger.js");

const file = process.argv[2];
if (!file) {
  process.stderr.write("usage: node bin/ledger.js <rows.json>\\n");
  process.exit(2);
}
const rows = JSON.parse(fs.readFileSync(file, "utf8"));
process.stdout.write(JSON.stringify(summarize(rows)) + "\\n");
`;

const REFERENCE_MODULE = `"use strict";
function summarize(rows) {
  const latest = new Map();
  for (const row of rows) {
    const seen = latest.get(row.slip);
    if (seen === undefined || row.rev > seen.rev) latest.set(row.slip, row);
  }
  const sums = new Map();
  for (const row of latest.values()) {
    for (const line of row.lines) sums.set(line.sku, (sums.get(line.sku) || 0) + line.qty);
  }
  const totals = Object.create(null);
  for (const [sku, qty] of sums) totals[sku] = qty;
  return { slips: latest.size, totals };
}
module.exports = { summarize };
`;

/** 정비소의 독립 구현. 전표번호·품목코드가 상속 이름(constructor, toString 등)이어도 맞게 Map으로 센다 */
function oracle(input: unknown): unknown {
  const best = new Map<string, Row>();
  for (const row of input as Row[]) {
    const seen = best.get(row.slip);
    if (seen === undefined || row.rev > seen.rev) best.set(row.slip, row);
  }
  const sums = new Map<string, number>();
  for (const slip of [...best.keys()].sort()) {
    for (const line of best.get(slip)!.lines) sums.set(line.sku, (sums.get(line.sku) ?? 0) + line.qty);
  }
  return { slips: best.size, totals: Object.fromEntries([...sums.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) };
}

const isRow = (value: unknown): value is Row => {
  const row = value as Row | null;
  return (
    typeof row === "object" && row !== null && typeof row.slip === "string" && Number.isInteger(row.rev) && row.rev >= 1 && Array.isArray(row.lines) &&
    row.lines.every((line) => typeof line?.sku === "string" && Number.isInteger(line.qty) && line.qty >= 0)
  );
};

/** 같은 전표·같은 수정번호면 내용도 같다(사본). 계약 밖 입력은 회귀 검산에서 거른다 */
function validInput(input: unknown): boolean {
  if (!Array.isArray(input) || !input.every(isRow)) return false;
  const seen = new Map<string, string>();
  for (const row of input) {
    const key = JSON.stringify([row.slip, row.rev]);
    const body = canonicalJson(row.lines);
    if (seen.has(key) && seen.get(key) !== body) return false;
    seen.set(key, body);
  }
  return true;
}

const SKUS = ["BOLT-M6", "NUT-M6", "WASHER-8", "HINGE-40", "CLIP-12", "PANEL-A", "PANEL-B", "RIVET-4"];

function lines(rng: Rng): Line[] {
  const count = rng.int(1, 3);
  const skus = rng.shuffle(SKUS).slice(0, count);
  return skus.map((sku) => ({ sku, qty: rng.int(1, 9) * 5 }));
}

function slipName(rng: Rng, used: Set<string>): string {
  for (;;) {
    const name = `R-${rng.int(100, 999)}`;
    if (!used.has(name)) {
      used.add(name);
      return name;
    }
  }
}

/** 수정번호 1..n을 가진 전표 하나. 수정본마다 내용이 다르다 */
/** 수정번호 1..n을 가진 전표 하나. 수정본마다 내용이 서로 다르다(최신본을 고른 것과 아닌 것이 결과로 갈린다) */
function revisions(rng: Rng, slip: string, count: number): Row[] {
  const out: Row[] = [];
  for (let rev = 1; rev <= count; rev++) {
    let body = lines(rng);
    for (let attempt = 0; attempt < 20 && out.some((row) => canonicalJson(row.lines) === canonicalJson(body)); attempt++) body = lines(rng);
    if (out.some((row) => canonicalJson(row.lines) === canonicalJson(body))) body = [...body, { sku: `EXTRA-${rev}`, qty: rev }];
    out.push({ slip, rev, lines: body });
  }
  return out;
}

/** 가장 높은 수정번호가 마지막에 오지 않게 섞는다(시작 코드가 틀리는 차례) */
function lateOld(rng: Rng, rows: Row[]): Row[] {
  const top = rows.reduce((a, b) => (b.rev > a.rev ? b : a));
  const others = rows.filter((row) => row !== top);
  const order = rng.shuffle(others);
  const at = rng.int(0, order.length - 1);
  return [...order.slice(0, at), top, ...order.slice(at)];
}

function publicCases(variant: Variant): PublicCase[] {
  const rng = makeRng(`ledger-public-${variant.seed}`);
  const used = new Set<string>();
  const a = revisions(rng, slipName(rng, used), 2);
  const b = revisions(rng, slipName(rng, used), 1);
  const c = revisions(rng, slipName(rng, used), 3);
  const inOrder = [...a, ...b, ...c];
  const single = revisions(rng, slipName(rng, used), 1);
  const cases: PublicCase[] = [
    { name: "revisions-in-order", via: "function", input: inOrder, expected: oracle(inOrder) },
    { name: "single-slip", via: "function", input: single, expected: oracle(single) },
    { name: "cli-in-order", via: "cli", input: [...b, ...c], expected: oracle([...b, ...c]) },
  ];
  return cases;
}

function hiddenCases(rng: Rng): HiddenCase[] {
  const cases: HiddenCase[] = [];
  const used = new Set<string>();
  const add = (group: HiddenCase["group"], via: HiddenCase["via"], input: Row[]): void => {
    cases.push({ id: `ledger-${group}-${cases.length + 1}`, group, via, input, expected: oracle(input) });
  };
  // 1 · 핵심 규칙: 최신 수정번호 선택(뒤늦게 온 옛 수정본)
  for (let i = 0; i < 3; i++) {
    const slip = revisions(rng, slipName(rng, used), rng.int(2, 4));
    const other = revisions(rng, slipName(rng, used), 1);
    add(1, i === 2 ? "cli" : "function", [...other, ...lateOld(rng, slip)]);
  }
  // 2 · 추가 규칙: 같은 전표·같은 수정번호 사본은 한 번만
  for (let i = 0; i < 3; i++) {
    const slip = revisions(rng, slipName(rng, used), rng.int(2, 3));
    const top = slip[slip.length - 1]!;
    const copy = (row: Row): Row => ({ ...row, lines: row.lines.map((line) => ({ ...line })) });
    // 최신본 사본을 한 번 더 끼우고 마지막에는 옛 수정본의 사본을 둔다(마지막 도착 채택도, 최신본 사본을 두 번 더하는 것도 틀린다)
    const order = lateOld(rng, slip);
    const at = rng.int(0, order.length);
    add(2, i === 1 ? "cli" : "function", [...order.slice(0, at), copy(top), ...order.slice(at), copy(slip[0]!)]);
  }
  // 3 · 경계 자료: 서로 다른 전표의 독립 집계와 빈 입력
  const independent = [0, 1, 2, 3].flatMap(() => revisions(rng, slipName(rng, used), 1));
  add(3, "function", independent);
  add(3, "function", []);
  add(3, "cli", [0, 1, 2].flatMap(() => revisions(rng, slipName(rng, used), 1)));
  // 4 · 호환과 진입점: 반환 형식과 명령줄 결과
  for (let i = 0; i < 3; i++) {
    const mixed = [...lateOld(rng, revisions(rng, slipName(rng, used), 3)), ...revisions(rng, slipName(rng, used), 1)];
    add(4, i === 0 ? "function" : "cli", mixed);
  }
  return cases;
}

const BRIEF = {
  ko: `## 입고 집계 버그

\`src/ledger.js\`의 \`summarize(rows)\`는 입고 전표의 품목별 수량을 합친다. 행은 \`{ "slip": 전표번호, "rev": 수정번호(1부터), "lines": [{ "sku", "qty" }] }\`이다.

- 한 전표는 여러 번 수정될 수 있다. 전표마다 **수정번호가 가장 큰 행만** 반영한다. 행은 도착 차례가 뒤섞여 들어올 수 있다.
- 같은 전표·같은 수정번호의 사본이 여러 번 와도 한 번만 반영한다.
- 반환 형식은 지금 그대로 \`{ "slips": 반영한 전표 수, "totals": { sku: 합계 } }\`다. 빈 입력은 \`{ "slips": 0, "totals": {} }\`다.
- 명령줄 \`node bin/ledger.js <rows.json>\`은 같은 결과를 JSON 한 줄로 출력한다.

현재 코드는 마지막에 도착한 행을 채택해서, 뒤늦게 도착한 옛 수정본이 최신 수정본을 덮는다. 고쳐라.`,
  en: `## Receiving ledger bug

\`summarize(rows)\` in \`src/ledger.js\` totals received quantity per SKU. A row is \`{ "slip": slip id, "rev": revision (from 1), "lines": [{ "sku", "qty" }] }\`.

- A slip can be revised several times. Count **only the row with the highest revision** of each slip. Rows may arrive out of order.
- Copies of the same slip and revision count once.
- Keep the return shape \`{ "slips": number of slips counted, "totals": { sku: total } }\`. Empty input gives \`{ "slips": 0, "totals": {} }\`.
- The command \`node bin/ledger.js <rows.json>\` prints the same result as one JSON line.

The current code keeps the row that arrived last, so an old revision arriving late overwrites the newest one. Fix it.`,
};

export const ledgerItem: ItemSpec = {
  key: "ledger",
  level: "easy",
  solveMs: 3 * 60_000,
  module: "src/ledger.js",
  exportName: "summarize",
  bin: "bin/ledger.js",
  allowedFiles: ["src/ledger.js", "bin/ledger.js", "test/regression.json", "REPORT.json"],
  startFiles: () => ({ "src/ledger.js": START_MODULE, "bin/ledger.js": START_BIN, "package.json": `${JSON.stringify({ name: "receiving-ledger", private: true, version: "1.0.0" }, null, 2)}\n` }),
  referenceFiles: () => ({ "src/ledger.js": REFERENCE_MODULE }),
  oracle,
  validInput,
  publicCases,
  hiddenCases,
  requiredReasons: () => [],
  brief: (variant) => BRIEF[variant.lang],
};
