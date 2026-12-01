// 2교시 중간 문항 · 배송 예약 우선순위 추가(같은 약속일 안에서 우선순위·접수번호 차례, 옛 주문의 기본값)
import { makeRng, type CaseVia, type HiddenCase, type ItemSpec, type PublicCase, type Rng, type Variant } from "../cases.ts";

interface Order {
  id: string;
  due: string;
  seq: number;
  priority?: number;
}

/** 우선순위가 없는 옛 주문에 적용하는 값 */
const DEFAULT_PRIORITY = 2;

const START_MODULE = `"use strict";
// Delivery queue: returns order ids in the order they should be shipped.
// An order is { id, due: "YYYY-MM-DD", seq } where seq is the intake number.

function schedule(orders) {
  return orders
    .slice()
    .sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0))
    .map((order) => order.id);
}

module.exports = { schedule };
`;

const START_BIN = `#!/usr/bin/env node
"use strict";
// Usage: node bin/queue.js <orders.json>
const fs = require("fs");
const { schedule } = require("../src/queue.js");

function normalize(order) {
  return { id: String(order.id), due: String(order.due), seq: Number(order.seq) };
}

const file = process.argv[2];
if (!file) {
  process.stderr.write("usage: node bin/queue.js <orders.json>\\n");
  process.exit(2);
}
const orders = JSON.parse(fs.readFileSync(file, "utf8")).map(normalize);
process.stdout.write(JSON.stringify(schedule(orders)) + "\\n");
`;

const REFERENCE_MODULE = `"use strict";
function rank(order) {
  return order.priority === undefined || order.priority === null ? 2 : order.priority;
}
function schedule(orders) {
  return orders
    .slice()
    .sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : rank(a) - rank(b) || a.seq - b.seq))
    .map((order) => order.id);
}
module.exports = { schedule };
`;

const REFERENCE_BIN = `#!/usr/bin/env node
"use strict";
const fs = require("fs");
const { schedule } = require("../src/queue.js");
function normalize(order) {
  const out = { id: String(order.id), due: String(order.due), seq: Number(order.seq) };
  if (order.priority !== undefined && order.priority !== null) out.priority = Number(order.priority);
  return out;
}
const file = process.argv[2];
if (!file) {
  process.stderr.write("usage: node bin/queue.js <orders.json>\\n");
  process.exit(2);
}
const orders = JSON.parse(fs.readFileSync(file, "utf8")).map(normalize);
process.stdout.write(JSON.stringify(schedule(orders)) + "\\n");
`;

const rankOf = (order: Order): number => order.priority ?? DEFAULT_PRIORITY;

/** 기존 명령줄의 입력 정규화(주문번호는 글, 접수번호·우선순위는 수). 함수 계약의 입력은 이미 이 모양이다 */
function normalize(order: Record<string, unknown>): Order {
  const out: Order = { id: String(order.id), due: String(order.due), seq: Number(order.seq) };
  if (order.priority !== undefined && order.priority !== null) out.priority = Number(order.priority);
  return out;
}

function oracle(input: unknown, via: CaseVia = "function"): unknown {
  const orders = via === "cli" ? (input as Record<string, unknown>[]).map(normalize) : [...(input as Order[])];
  orders.sort((a, b) => {
    if (a.due !== b.due) return a.due < b.due ? -1 : 1;
    if (rankOf(a) !== rankOf(b)) return rankOf(a) - rankOf(b);
    return a.seq - b.seq;
  });
  return orders.map((order) => order.id);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** 접수번호와 주문번호는 겹치지 않는다. 우선순위는 1~3이거나 없다 */
/** 함수는 정규화된 입력만, 명령줄은 옛 호출자의 모양(수 주문번호, 글 접수번호)도 받는다 */
function validInput(input: unknown, via: CaseVia = "function"): boolean {
  if (!Array.isArray(input)) return false;
  const ids = new Set<string>();
  const seqs = new Set<number>();
  for (const raw of input as Record<string, unknown>[]) {
    if (typeof raw !== "object" || raw === null) return false;
    if (via === "cli") {
      const idOk = typeof raw.id === "string" || (typeof raw.id === "number" && Number.isInteger(raw.id));
      const seqOk = typeof raw.seq === "number" || (typeof raw.seq === "string" && /^\d+$/.test(raw.seq));
      const priorityOk = raw.priority === undefined || typeof raw.priority === "number" || (typeof raw.priority === "string" && /^[123]$/.test(raw.priority));
      if (!idOk || !seqOk || !priorityOk) return false;
    }
    const order = via === "cli" ? normalize(raw) : (raw as unknown as Order);
    if (typeof order !== "object" || order === null || typeof order.id !== "string" || typeof order.due !== "string" || !DATE.test(order.due)) return false;
    if (!Number.isInteger(order.seq) || (order.priority !== undefined && ![1, 2, 3].includes(order.priority))) return false;
    if (ids.has(order.id) || seqs.has(order.seq)) return false;
    ids.add(order.id);
    seqs.add(order.seq);
  }
  return true;
}

const day = (base: number, offset: number): string => new Date(Date.UTC(2026, 11, base + offset)).toISOString().slice(0, 10);

function orders(rng: Rng, count: number, options: { dates: string[]; priority: "all" | "none" | "mixed" }, seqs: Set<number>): Order[] {
  const out: Order[] = [];
  for (let i = 0; i < count; i++) {
    let seq = rng.int(10, 999);
    while (seqs.has(seq)) seq = rng.int(10, 999);
    seqs.add(seq);
    const order: Order = { id: `O-${seq}`, due: rng.pick(options.dates), seq };
    if (options.priority === "all" || (options.priority === "mixed" && rng.next() < 0.5)) order.priority = rng.int(1, 3);
    out.push(order);
  }
  return out;
}

/** 같은 날짜 안에서 우선순위나 접수번호 차례가 입력 차례와 다르게 섞는다(시작 코드가 틀리는 입력) */
function tieShuffle(rng: Rng, list: Order[]): Order[] {
  for (let attempt = 0; attempt < 20; attempt++) {
    const shuffled = rng.shuffle(list);
    const stable = [...shuffled].sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0)).map((order) => order.id);
    if (JSON.stringify(stable) !== JSON.stringify(oracle(shuffled))) return shuffled;
  }
  return [...list].reverse();
}

function publicCases(variant: Variant): PublicCase[] {
  const rng = makeRng(`queue-public-${variant.seed}`);
  const base = rng.int(1, 20);
  const seqs = new Set<number>();
  const distinct = [0, 1, 2, 3].map((offset) => orders(rng, 1, { dates: [day(base, offset)], priority: "none" }, seqs)[0]!);
  const byDate = rng.shuffle(distinct);
  const sameDay = orders(rng, 3, { dates: [day(base, 5)], priority: "none" }, seqs).sort((a, b) => a.seq - b.seq);
  return [
    { name: "different-dates", via: "function", input: byDate, expected: oracle(byDate) },
    { name: "same-date-intake-order", via: "function", input: sameDay, expected: oracle(sameDay) },
    { name: "cli-different-dates", via: "cli", input: rng.shuffle(distinct), expected: oracle(distinct) },
  ];
}

function hiddenCases(rng: Rng): HiddenCase[] {
  const cases: HiddenCase[] = [];
  const seqs = new Set<number>();
  const base = rng.int(1, 20);
  const add = (group: HiddenCase["group"], via: HiddenCase["via"], input: Order[]): void => {
    cases.push({ id: `queue-${group}-${cases.length + 1}`, group, via, input, expected: oracle(input, via) });
  };
  // 1 · 핵심 규칙: 약속일 오름차순(날짜가 모두 다름)
  for (let i = 0; i < 3; i++) {
    const list = [0, 1, 2, 3, 4].map((offset) => orders(rng, 1, { dates: [day(base, offset + i * 7)], priority: "mixed" }, seqs)[0]!);
    add(1, i === 2 ? "cli" : "function", rng.shuffle(list));
  }
  // 2 · 추가 규칙: 같은 날짜에서 우선순위와 접수번호
  for (let i = 0; i < 3; i++) {
    const list = orders(rng, 5, { dates: [day(base, 30 + i)], priority: "all" }, seqs);
    add(2, "function", tieShuffle(rng, list));
  }
  // 3 · 경계 자료: 우선순위 없는 옛 주문의 기본값
  for (let i = 0; i < 3; i++) {
    const list = orders(rng, 3, { dates: [day(base, 40 + i)], priority: "none" }, seqs);
    const high = orders(rng, 1, { dates: [day(base, 40 + i)], priority: "none" }, seqs)[0]!;
    const low = orders(rng, 1, { dates: [day(base, 40 + i)], priority: "none" }, seqs)[0]!;
    high.priority = 1;
    low.priority = 3;
    // 기본값 2면 1 < 옛 주문 < 3 차례다. 1의 접수번호를 옛 주문보다 늦게, 3의 접수번호를 옛 주문보다 이르게 두어
    // 기본값을 1로 본 수정(옛 주문이 1보다 앞섬)과 3으로 본 수정(3이 옛 주문보다 앞섬)이 모두 틀리게 한다
    high.seq = Math.max(...list.map((order) => order.seq)) + 1000;
    high.id = `O-${high.seq}`;
    low.seq = Math.min(...list.map((order) => order.seq)) - 1;
    low.id = `O-${low.seq}`;
    add(3, i === 2 ? "cli" : "function", tieShuffle(rng, [...list, high, low]));
  }
  // 4 · 호환과 진입점: 입력 차례 불변과 함수·명령줄 일치
  const shared = orders(rng, 6, { dates: [day(base, 50), day(base, 51)], priority: "mixed" }, seqs);
  add(4, "function", tieShuffle(rng, shared));
  add(4, "function", rng.shuffle(shared).reverse());
  add(4, "cli", tieShuffle(rng, orders(rng, 6, { dates: [day(base, 52)], priority: "all" }, seqs)));
  // 옛 호출자의 명령줄 입력: 수 주문번호와 글 접수번호(자릿수가 달라 글 차례와 수 차례가 다르다)
  const legacy = [rng.int(2, 9), rng.int(10, 99), rng.int(100, 999)].map((seq) => ({ id: seq + 5000, due: day(base, 53), seq: String(seq) }));
  add(4, "cli", rng.shuffle(legacy) as unknown as Order[]);
  return cases;
}

const BRIEF = {
  ko: `## 배송 예약 우선순위 추가

\`src/queue.js\`의 \`schedule(orders)\`는 배송할 주문번호를 차례대로 돌려준다. 주문은 \`{ "id", "due": "YYYY-MM-DD" 약속일, "seq": 접수번호, "priority": 1|2|3 }\`이다.

- 약속일이 이른 주문이 먼저다(지금도 그렇다).
- **새 기능**: 약속일이 같으면 우선순위가 작은 수(1이 가장 급함)가 먼저, 그것도 같으면 접수번호가 작은 것이 먼저다. 결과는 입력 차례와 상관없이 같아야 한다.
- \`priority\`가 없는 옛 주문은 우선순위 ${DEFAULT_PRIORITY}로 본다.
- 명령줄 \`node bin/queue.js <orders.json>\`도 같은 결과를 JSON 배열 한 줄로 출력해야 한다. 명령줄은 지금처럼 입력의 주문번호를 글로, 접수번호·우선순위를 수로 맞춰 처리한다(옛 호출자는 수 주문번호와 글 접수번호를 보낸다).`,
  en: `## Add delivery priority

\`schedule(orders)\` in \`src/queue.js\` returns order ids in shipping order. An order is \`{ "id", "due": "YYYY-MM-DD" promise date, "seq": intake number, "priority": 1|2|3 }\`.

- Earlier promise dates ship first (already true).
- **New feature**: on the same date, the smaller priority number ships first (1 is most urgent); if that ties too, the smaller intake number ships first. The result must not depend on input order.
- Old orders without \`priority\` count as priority ${DEFAULT_PRIORITY}.
- The command \`node bin/queue.js <orders.json>\` must print the same result as one JSON array line. As today, the command line turns each order id into a string and the intake number and priority into numbers (old callers send numeric ids and string intake numbers).`,
};

export const queueItem: ItemSpec = {
  key: "queue",
  level: "medium",
  solveMs: 5 * 60_000,
  module: "src/queue.js",
  exportName: "schedule",
  bin: "bin/queue.js",
  allowedFiles: ["src/queue.js", "bin/queue.js", "test/regression.json", "REPORT.json"],
  startFiles: () => ({ "src/queue.js": START_MODULE, "bin/queue.js": START_BIN, "package.json": `${JSON.stringify({ name: "delivery-queue", private: true, version: "1.0.0" }, null, 2)}\n` }),
  referenceFiles: () => ({ "src/queue.js": REFERENCE_MODULE, "bin/queue.js": REFERENCE_BIN }),
  oracle,
  validInput,
  publicCases,
  hiddenCases,
  requiredReasons: () => [],
  brief: (variant) => BRIEF[variant.lang],
};
