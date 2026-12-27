// 2교시 Claude 시험이 바꿨을 수 있는 Claude Code 전역 집계(~/.claude.json의 skillUsage·pluginUsage) 마지막 사용 시각을 띄우기 전 모습과 시험·일반 기록으로 가른다(설계 「Claude 지원 전에 해결할 것」)
import { createHash } from "node:crypto";
import { claudeJsonPath } from "../adapters/claude/locate.ts";
import { readClaudeJson, type UsageTimes } from "../scan/claude-json.ts";
import type { ClaudeSetupFacts } from "../scan/types.ts";
import { originEntryKey, type OriginIndex, type UsageSnapshot } from "./origin.ts";
import { BUDGETS } from "./process.ts";

/** 마지막 사용 시각을 판정에 쓰는 기간(30일)보다 하루 넉넉하게 본다 */
export const RECENT_USAGE_MS = 31 * 86_400_000;
/** 응시 프로그램이 끝날 무렵 전역 집계를 쓰는 지연을 넉넉하게 본다 */
const USAGE_MARGIN_MS = 60_000;

/** 집계 이름의 지문. 등록부에 이름을 그대로 남기지 않는다 */
export const usageKey = (name: string): string => createHash("sha256").update(name, "utf8").digest("hex");

const fingerprinted = (times: UsageTimes): Record<string, number | null> => Object.fromEntries(Object.entries(times).map(([name, at]) => [usageKey(name), at]));

/** 문항을 띄우기 직전 전역 집계의 모습을 읽는다. 읽지 못했으면 그 상태와 빈 열쇠를 남긴다 */
export async function readUsageSnapshot(env: Record<string, string | undefined>, homedir: string): Promise<UsageSnapshot> {
  const facts = await readClaudeJson(claudeJsonPath(env, homedir));
  return { status: facts.status, skills: fingerprinted(facts.skillUsage), plugins: fingerprinted(facts.pluginUsage) };
}

/** Claude 시험 문항 하나. key는 그 문항의 열쇠(originEntryKey), start·end는 등록부터 끝까지(끝을 모르면 회차 상한까지)의 실제 구간, before는 띄우기 전 모습이다 */
export interface ExamUsageSpan {
  key: string;
  start: number;
  end: number;
  before: UsageSnapshot | null;
}

/** 등록부의 Claude 문항마다 구간을 만든다. 앞뒤 여유를 더해도 최근 31일에 닿지 않는 구간은 판정에 쓰이지 않아 뺀다 */
export function claudeExamSpans(index: OriginIndex | null, nowMs: number): ExamUsageSpan[] {
  return (index?.records ?? [])
    .filter((record) => record.tool === "claude-code")
    .flatMap((record) =>
      record.entries.map((entry) => {
        const start = Date.parse(entry.registeredAt);
        const ended = entry.endedAt === null ? Number.NaN : Date.parse(entry.endedAt);
        return { key: originEntryKey(record.examId, entry), start, end: Number.isFinite(ended) ? ended : start + BUDGETS.toolTotalMs, before: entry.usageBefore ?? null };
      }),
    )
    .filter((span) => Number.isFinite(span.start) && span.end + USAGE_MARGIN_MS >= nowMs - RECENT_USAGE_MS);
}

/** 시험 몫을 가른 집계와, 시험 구간에 바뀌었는데 가르지 못한 열쇠 */
export interface UsageAttribution {
  skillUsage: UsageTimes;
  pluginUsage: UsageTimes;
  unattributed: { skills: string[]; plugins: string[] };
}

/** 기록에 사용 신호가 있었던 스킬 이름. exam은 문항(originEntryKey)마다 그 시험 세션의 것이고, general은 수집 구간의 일반 세션의 것이다 */
export interface UsageEvidence {
  exam: ReadonlyMap<string, ReadonlySet<string>>;
  general: ReadonlySet<string>;
}

/** 시각이 문항 구간(앞뒤 여유 포함)에 드는지 */
const contains = (span: ExamUsageSpan, at: number): boolean => at >= span.start - USAGE_MARGIN_MS && at <= span.end + USAGE_MARGIN_MS;
const NO_NAMES: ReadonlySet<string> = new Set();

/** 플러그인 집계 열쇠('<이름>@<마켓>')의 이름 */
const pluginNameOf = (key: string): string => {
  const at = key.lastIndexOf("@");
  return at === -1 ? key : key.slice(0, at);
};

const skillUsed = (key: string, names: ReadonlySet<string>): boolean => names.has(key);
/** 플러그인은 그 이름의 스킬('<이름>:<스킬>')을 쓴 기록으로 본다 */
const pluginUsed = (key: string, names: ReadonlySet<string>): boolean => {
  const prefix = `${pluginNameOf(key)}:`;
  return [...names].some((name) => name.startsWith(prefix));
};

function attributeTimes(times: UsageTimes, spans: readonly ExamUsageSpan[], pick: (snapshot: UsageSnapshot) => Record<string, number | null>, usedIn: (key: string, names: ReadonlySet<string>) => boolean, evidence: UsageEvidence, sinceMs: number): { times: UsageTimes; unattributed: string[] } {
  const out: UsageTimes = Object.create(null) as UsageTimes;
  const unattributed: string[] = [];
  for (const [key, raw] of Object.entries(times)) {
    // 일반 기록에 그 이름의 사용이 있으면 판정은 기록으로 이미 정해져 집계 시각이 바꾸지 않는다. 그대로 센다
    if (usedIn(key, evidence.general)) {
      out[key] = raw;
      continue;
    }
    let at: number | null | undefined = raw;
    const seen = new Set<ExamUsageSpan>();
    while (typeof at === "number" && at >= sinceMs) {
      const current: number = at;
      // 여러 문항 구간(여유 포함)에 들면 가장 늦게 등록한 문항부터 본다. 그 문항을 띄우기 전 모습이 그 시각이 등록 전부터 있었는지 알려 준다.
      // 앞 문항의 끝 여유부터 보면 뒤 문항의 모습을 읽지 못했어도 앞 문항의 값으로 돌리게 된다
      let span: ExamUsageSpan | undefined;
      for (const candidate of spans) if (!seen.has(candidate) && contains(candidate, current) && (span === undefined || candidate.start > span.start)) span = candidate;
      if (span === undefined) break;
      seen.add(span);
      const before = span.before !== null && (span.before.status === "ok" || span.before.status === "missing") ? pick(span.before) : null;
      if (before === null) {
        unattributed.push(key);
        break;
      }
      const fingerprint = usageKey(key);
      const had = Object.hasOwn(before, fingerprint);
      // 띄우기 전과 같으면 이 문항 전부터의 값이다(등록 직전 여유 안의 사용). 앞선 문항 구간에 드는지 다시 본다
      if (had && before[fingerprint] === current) continue;
      // 띄운 뒤 바뀌었다. 그 시각이 등록 전이면 이 문항의 사용일 수 없고, 이 문항의 시험 기록에 그 이름의 사용이 없으면 누가 바꿨는지 모른다.
      // 다른 문항(다른 시험)의 사용은 근거가 아니다. 시각 변화만으로 시험 몫이라 정하지 않는다
      if (current < span.start || !usedIn(key, evidence.exam.get(span.key) ?? NO_NAMES)) {
        unattributed.push(key);
        break;
      }
      at = had ? (before[fingerprint] ?? null) : undefined;
    }
    if (at !== undefined) out[key] = at;
  }
  return { times: out, unattributed: unattributed.sort() };
}

/**
 * 시험 구간에 든 마지막 사용 시각을 가른다. 일반 기록에 그 이름의 사용이 있으면 그대로 센다. 아니면 그 시각을 담은 문항(여럿이면 가장 늦게 등록한 것)을 띄우기 전 모습과 견줘,
 * 같으면 그 문항 전부터의 값이고, 등록 뒤에 바뀌었는데 그 문항의 시험 기록에 그 이름의 사용이 있으면 시험 몫이라 띄우기 전 값으로 돌린다(없던 열쇠는 뺀다. 앞선 문항 구간에 들면 거기서 다시 가른다).
 * 띄우기 전 모습이 없거나 읽지 못했던 것, 등록 전 시각인데 띄우기 전과 다른 것, 그 문항의 기록에 사용이 없는 변화는 가르지 못하고 값을 그대로 둔다. 시각을 모르는 항목과 sinceMs보다 오래된 시각은 판정에 쓰이지 않아 건드리지 않는다
 */
export function attributeUsage(usage: { skillUsage: UsageTimes; pluginUsage: UsageTimes }, spans: readonly ExamUsageSpan[], evidence: UsageEvidence, sinceMs: number): UsageAttribution {
  const skills = attributeTimes(usage.skillUsage, spans, (snapshot) => snapshot.skills, skillUsed, evidence, sinceMs);
  const plugins = attributeTimes(usage.pluginUsage, spans, (snapshot) => snapshot.plugins, pluginUsed, evidence, sinceMs);
  return { skillUsage: skills.times, pluginUsage: plugins.times, unattributed: { skills: skills.unattributed, plugins: plugins.unattributed } };
}

/**
 * 가르지 못한 열쇠가 판정을 바꿀 수 있는 설치에 닿는지. 스킬은 훅이 넣어 주거나 이름을 읽지 못하면 집계와 상관없이 쓰는지 모름이고,
 * 플러그인 집계는 스킬만 든 플러그인의 정비 후보에만 쓰인다(verdict.ts 조건 ②, candidates.ts A2)
 */
export function usageUnattributed(facts: Pick<ClaudeSetupFacts, "skills" | "plugins">, unattributed: UsageAttribution["unattributed"]): boolean {
  const skills = new Set(unattributed.skills);
  const plugins = new Set(unattributed.plugins);
  if (facts.skills.some((skill) => !skill.hookProvided && skill.readable && !skill.nameUnreadable && skill.recordNames.some((name) => skills.has(name)))) return true;
  return facts.plugins.some((plugin) => {
    if (plugin.components.some((component) => component !== "skills")) return false;
    const market = plugin.id.slice(plugin.entryName.length + 1);
    return [plugin.name, plugin.entryName].some((name) => plugins.has(`${name}@${market}`));
  });
}
