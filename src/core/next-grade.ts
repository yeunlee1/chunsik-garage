// 다음 등급까지 할 일. 셋팅 단계의 천장이 막으면 채워야 할 단계 조건을 먼저 내고, 고칠 것을 하나씩 더해 가며 기준 점수와 평균을 점수 계산 그대로 다시 내어 다음 등급에 닿는 차례를 고른다(순수 함수, 설계 「0.2.0에서 정한 것」, 규칙 2.0.0)
import { ruleSpec, type Axis, type RuleId } from "./rules.ts";
import { AXES, aqOfAxes, axisScore, axisValue } from "./scoreboard.ts";
import { gradeOf, settleScore, type Grade } from "./score.ts";
import { CEILINGS, ceilingAt, type Stage, type StageCondition, type StageResult } from "./stage.ts";

/** 차례를 이만큼까지 낸다 */
export const NEXT_GRADE_STEPS = 5;

/** 등급마다 다음 등급과 그 문턱(설계 11.6의 경계) */
const NEXT: Readonly<Record<Exclude<Grade, "S">, { grade: Grade; at: number }>> = { D: { grade: "C", at: 50 }, C: { grade: "B", at: 65 }, B: { grade: "A", at: 80 }, A: { grade: "S", at: 90 } };

/** 다시 계산에 쓰는 규칙 하나. score는 맞추지 않은 규칙 점수(0에서 1), gain은 그 규칙만 고쳤을 때 기준 점수가 오르는 폭이다 */
export interface GradeInput {
  ruleId: RuleId;
  axis: Axis;
  weight: number;
  score: number | null;
  gain: number | null;
}

export interface NextGradeStep {
  ruleId: RuleId;
  axis: Axis;
  /** 이 차례까지 고친 것을 모두 넣어 다시 낸 AQ. 필요한 단계 조건을 채웠을 때의 천장으로 자른다 */
  aq: number;
  grade: Grade;
  /** 이 차례까지 고친 것을 모두 넣어 다시 낸 네 기준 평균(천장으로 자르기 전) */
  mean: number;
}

/** 다음 등급 문턱이 지금 천장보다 높을 때 채워야 하는 셋팅 단계와 그 조건(그 단계까지 못 채운 것을 모두. 모두 필요한 조건이다) */
export interface NextGradeStage {
  stage: Stage;
  ceiling: number;
  conditions: StageCondition[];
}

export interface NextGrade {
  /** 다음 등급 */
  grade: Grade;
  /** 다음 등급까지 모자란 점수 */
  need: number;
  steps: NextGradeStep[];
  /** 필요한 단계 조건을 채운 뒤 마지막 차례의 평균이 다음 등급에 닿는다(단계 조건이 없으면 마지막 차례의 AQ가 닿는다) */
  reaches: boolean;
  /** 지금의 네 기준 평균(고치기 전, 천장으로 자르기 전). 차례가 없을 때 단계만으로 닿는지 문장이 가른다(짝 5차) */
  mean: number;
  /** 천장이 막아 채워야 하는 셋팅 단계. 없으면 null(규칙 2.0.0) */
  stage: NextGradeStage | null;
}

/** 고친 것을 넣은 기준 점수들. 반올림한 합(AQ를 정함)과 반올림 전의 합(같을 때 가름)을 함께 낸다 */
function totals(rules: readonly GradeInput[], fixed: ReadonlySet<RuleId>): { rounded: number[]; raw: number } {
  const rounded: number[] = [];
  let raw = 0;
  for (const axis of AXES) {
    const own = rules.filter((rule) => rule.axis === axis).map((rule) => ({ weight: rule.weight, score: fixed.has(rule.ruleId) ? 1 : rule.score, role: ruleSpec(rule.ruleId).role }));
    const score = axisScore(own);
    if (score === null) continue;
    rounded.push(score);
    raw += axisValue(own)! * 100;
  }
  return { rounded, raw };
}

/**
 * 다음 등급까지의 차례. AQ가 없거나 S등급이면 null이다.
 * 차례마다 아직 고르지 않은 것 가운데, 넣었을 때 반올림한 기준 점수의 합이 가장 큰 것을 고른다. 같으면 반올림 전의 합, 그 규칙만의 예상 효과, 들어온 차례 순이다.
 * 다음 등급에 닿거나 NEXT_GRADE_STEPS개가 차면 멈춘다. exclude의 규칙(사용자가 그대로 두기로 한 것, 0.3.0)은 고르지 않지만 점수 계산에는 그대로 넣는다
 */
export function nextGrade(
  rules: readonly GradeInput[],
  score: { aq: number | null; grade: Grade | null; mean?: number | null; stage?: Stage | null; ceiling?: number | null },
  exclude: ReadonlySet<RuleId> = new Set(),
  stages: StageResult | null = null,
): NextGrade | null {
  if (score.aq === null || score.grade === null || score.grade === "S") return null;
  const target = NEXT[score.grade];
  const mean = score.mean ?? score.aq;
  const current = score.stage ?? 4;
  // 천장이 다음 등급 문턱보다 낮으면, 문턱을 넘는 가장 낮은 단계까지의 못 채운 조건을 모은다
  let stage: NextGradeStage | null = null;
  if ((score.ceiling ?? 100) < target.at && stages !== null) {
    const goal = ([1, 2, 3, 4] as const).find((s) => s > current && CEILINGS[s] >= target.at)!;
    const conditions = ([1, 2, 3, 4] as const).filter((s) => s > current && s <= goal).flatMap((s) => stages.conditions[s].filter((condition) => !condition.met));
    stage = { stage: goal, ceiling: ceilingAt(goal, stages.facts), conditions };
  }
  const ceiling = stage?.ceiling ?? score.ceiling ?? 100;
  const candidates = rules.filter((rule) => rule.score !== null && settleScore(rule.score) < 1 && !exclude.has(rule.ruleId));
  const fixed = new Set<RuleId>();
  const steps: NextGradeStep[] = [];
  // 규칙을 고쳐 올리는 것은 평균이다. 평균이 이미 문턱을 넘었으면 단계 조건만 남는다
  while (steps.length < NEXT_GRADE_STEPS && (steps.at(-1)?.mean ?? mean) < target.at) {
    let best: { rule: GradeInput; rounded: number; raw: number } | null = null;
    for (const rule of candidates) {
      if (fixed.has(rule.ruleId)) continue;
      const after = totals(rules, new Set([...fixed, rule.ruleId]));
      const rounded = after.rounded.reduce((sum, value) => sum + value, 0);
      const better = best === null || rounded > best.rounded || (rounded === best.rounded && (after.raw > best.raw + 1e-9 || (Math.abs(after.raw - best.raw) <= 1e-9 && (rule.gain ?? -1) > (best.rule.gain ?? -1))));
      if (better) best = { rule, rounded, raw: after.raw };
    }
    if (best === null) break;
    fixed.add(best.rule.ruleId);
    const stepMean = aqOfAxes(totals(rules, fixed).rounded);
    const aq = Math.min(stepMean, ceiling);
    steps.push({ ruleId: best.rule.ruleId, axis: best.rule.axis, aq, grade: gradeOf(aq).grade, mean: stepMean });
  }
  if (steps.length === 0 && stage === null) return null;
  return { grade: target.grade, need: target.at - score.aq, steps, reaches: (steps.at(-1)?.mean ?? mean) >= target.at && Math.min(steps.at(-1)?.mean ?? mean, ceiling) >= target.at, mean, stage };
}
