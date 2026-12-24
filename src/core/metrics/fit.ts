// 셋팅으로 재는 상황 적합 규칙 넷을 잰다. 도구를 합치는 F3, F4, F6과 도구별 규칙 F5(순수 함수, 설계 11.3 「상황 적합」, 11.4 「규칙마다의 이유」)
import type { LocalDate } from "../../adapters/common/dates.ts";
import type { ToolId } from "../../adapters/types.ts";
import type { InstructionSet } from "../../scan/instructions.ts";
import type { ProjectFact } from "../../scan/types.ts";
import { scored, unmeasured, type Measurement } from "../measure.ts";
import type { ProjectUsage } from "../projects.ts";
import { projectSettingsUnread, unread } from "../readability.ts";
import { RULES } from "../rules.ts";
import { ruleScore, settleScore } from "../score.ts";
import { globalSetsOf, globalsRead, globalTextUnread, instructionsUnread, MIN_GLOBAL_INSTRUCTION_BYTES, projectBytesOf, type ToolSetup } from "./setup.ts";

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** 스캐너가 셋팅을 읽은 프로젝트. 지금 PC에 없는 작업 폴더와 프로젝트로 보지 않는 폴더는 읽지 않았다(설계 10) */
const scanned = (project: ProjectFact): boolean => project.exists && !project.excluded;

/** 도구가 프로젝트 하나에서 본 것. 스캐너가 셋팅을 읽은 프로젝트만 든다 */
export interface ToolProject {
  normRoot: string;
  /** 프로젝트 폴더의 이름. Codex의 프로젝트 사실에는 없어 프로젝트 목록에서 얻는다 */
  name: string | null;
  /** 그 도구가 읽는 프로젝트 지침 */
  instructions: InstructionSet;
  /** 그 프로젝트에서 함께 실리는 전역 지침 */
  global: InstructionSet;
  /** 깃 저장소가 아니어도 그 도구의 지침 파일이나 프로젝트 쪽 설정이 이미 있어 프로젝트로 다루는 폴더다 */
  treated: boolean;
}

/**
 * 도구의 프로젝트 사실을 같은 꼴로 본다. Codex는 Codex가 읽는 프로젝트 지침(신뢰하지 않은 프로젝트와 한도가 0인 프로젝트에는 없다)이고,
 * 프로젝트 쪽 설정은 신뢰한 프로젝트의 .codex/config.toml이 있는 것이다(설계 「5단계 3부 계획 전 결정」 7번).
 * 제미나이도 같다. 신뢰하지 않은 폴더에는 지침이 없고, 프로젝트 쪽 설정은 신뢰한 프로젝트의 .gemini/settings.json이 있는 것이다(설계 「0.4.0에서 정한 것」)
 */
export function toolProjects(tool: ToolSetup): ToolProject[] {
  const global = tool.setup.globalInstructions;
  const projects: ToolProject[] =
    tool.tool === "codex"
      ? tool.setup.projects
          .filter((project) => project.scanned)
          .map((project) => ({ normRoot: project.normRoot, name: null, instructions: project.instructions, global, treated: hasInstructionFiles(project.instructions) || (project.configStatus !== null && project.configStatus !== "missing") }))
      : tool.tool === "gemini"
        ? tool.setup.projects
            .filter((project) => project.scanned)
            .map((project) => ({
              normRoot: project.normRoot,
              name: null,
              instructions: project.instructions,
              global: project.globalInstructions ?? global,
              treated: hasInstructionFiles(project.instructions) || (project.settingsStatus !== null && project.settingsStatus !== "missing"),
            }))
        : tool.setup.projects
            .filter(scanned)
            .map((project) => ({
              normRoot: project.normRoot,
              name: project.name,
              instructions: project.instructions,
              global: project.globalInstructions ?? global,
              treated: hasInstructionFiles(project.instructions) || project.hasSettings || project.hasLocalSettings,
            }));
  return projects.sort((a, b) => byText(a.normRoot, b.normRoot));
}

/** 프로젝트 전용 지침이 기준에 못 미친 프로젝트와 도구(도구 식별자 차례) */
export interface MissingInstructions {
  normRoot: string;
  /** 프로젝트 폴더의 이름(ProjectFact.name) */
  name: string;
  tools: ToolId[];
  /** 그 도구들로 일한 서로 다른 날 수. 같은 프로젝트라도 지침이 충분한 도구로 일한 날은 넣지 않는다 */
  days: number;
}

/** 이만큼 일한 프로젝트부터 이름을 들어 지침을 권한다 */
export const NAMED_PROJECT_DAYS = 3;
/** 그만큼 일한 프로젝트가 하나도 없을 때 이름을 드는 수 */
export const SHORT_PROJECT_LIMIT = 3;

/**
 * 지침을 권할 프로젝트. 점수는 하루 연 프로젝트도 일한 날만큼 세지만, 그런 폴더마다 지침을 두라고 하면 오래 쓴 프로젝트가 묻힌다.
 * 사흘 이상 일한 것만 이름을 들고 나머지는 수로 알린다. 사흘 이상이 하나도 없으면 많이 쓴 셋을 들고, 점수가 이미 만점이면 짧게 쓴 것은 알리지 않는다.
 * 받는 목록은 많이 일한 차례다
 */
export function projectsToName(missing: readonly MissingInstructions[], score: number | null): { named: MissingInstructions[]; rest: number } {
  const often = missing.filter((project) => project.days >= NAMED_PROJECT_DAYS);
  if (score !== null && settleScore(score) >= 1) return { named: often, rest: 0 };
  const named = often.length > 0 ? often : missing.slice(0, SHORT_PROJECT_LIMIT);
  return { named, rest: missing.length - named.length };
}

/** 전역 지침과 가장 많이 겹치는 프로젝트 지침 */
export interface WorstOverlap {
  tool: ToolId;
  normRoot: string;
  /** 프로젝트 폴더의 이름(ProjectFact.name) */
  name: string;
}

/** 지침 파일이 있거나 읽지 못한 것이 있다. 설정을 읽지 못해 실리는지 모르는 것만으로는 있다고 하지 않는다 */
function hasInstructionFiles(set: InstructionSet): boolean {
  return set.files.length > 0 || instructionsUnread({ ...set, loading: "known" });
}
/** 깃 저장소가 아니어도 프로젝트 지침이나 프로젝트 쪽 설정이 이미 있는 폴더는 프로젝트로 다루는 폴더다 */
const treatedAsProject = (project: ProjectFact): boolean => hasInstructionFiles(project.instructions) || project.hasSettings || project.hasLocalSettings;

/** 한 프로젝트에서 한 도구로 일한 몫. share는 그 도구가 읽는 전용 지침의 충족도(0에서 1)이고, 지침을 읽지 못해 모르면 null이다 */
interface WorkShare {
  project: ProjectFact;
  tool: ToolId;
  dates: readonly LocalDate[];
  share: number | null;
}
type KnownShare = WorkShare & { share: number };
const workDays = (shares: readonly WorkShare[]): number => shares.reduce((sum, { dates }) => sum + dates.length, 0);
/** 작업일 수로 가중한 충족도 */
const coverageOf = (shares: readonly KnownShare[]): number => shares.reduce((sum, { dates, share }) => sum + dates.length * share, 0) / workDays(shares);

/**
 * 판단할 수 있는 몫. 전역 지침을 다 읽지 못했으면 프로젝트의 글이 그것을 옮겨 적은 것일 수 있어 글이 있는 몫도 뺀다.
 * 뺀 날이 남은 날보다 많으면 남은 몫만으로 전체를 말하게 되므로 하나도 판단하지 않는다(짝 14·15차).
 * 전역 지침을 몰라도 모든 글을 전용으로, 모르는 몫을 만점으로 쳐서 0점이면 0점이 확실하다. 그때도 기준을 넘는 글이 전용인지는 몰라 빼고, 모자란 글은 확인된 분량이 없는 것으로 둔다(짝 15차)
 */
function judgedShares(shares: readonly WorkShare[], globalsWereRead: boolean): readonly KnownShare[] {
  let judged = shares.filter((work): work is KnownShare => work.share !== null);
  if (!globalsWereRead) {
    const { zeroAt, fullAt } = RULES.find((spec) => spec.id === "F3")!;
    const most = coverageOf(shares.map((work) => ({ ...work, share: work.share ?? 1 })));
    if (settleScore(ruleScore(most, zeroAt, fullAt)) === 0) return judged.filter(({ share }) => share < 1).map((work) => ({ ...work, share: 0 }));
    judged = judged.filter(({ share }) => share === 0);
  }
  return workDays(shares) <= 2 * workDays(judged) ? judged : [];
}

function f3(tools: readonly ToolSetup[], usage: ProjectUsage): { measurement: Measurement; missing: MissingInstructions[] } {
  const byId = new Map<string, Map<string, ToolProject>>(tools.map((tool) => [tool.tool, new Map(toolProjects(tool).map((project) => [project.normRoot, project]))]));
  const projectBytes = projectBytesOf(tools);
  const uses = usage.projects.filter(
    ({ project, dayCount }) => dayCount >= 1 && scanned(project) && (project.kind === "git" || treatedAsProject(project) || [...byId.values()].some((projects) => projects.get(project.normRoot)?.treated === true)),
  );
  // 같은 프로젝트에서 다른 도구를 하루 썼다고 모든 날을 그 도구 기준으로 재지 않는다. 도구마다 실제 작업일 수로 가중하고, 지침을 읽지 못해 판단할 수 없는 도구의 날은 모름으로 둔다
  const shares = uses.flatMap(({ project, days }) =>
    (Object.entries(days) as [ToolId, readonly LocalDate[]][]).map(([tool, dates]): WorkShare => {
      const set = byId.get(tool)?.get(project.normRoot)?.instructions;
      if (!set) return { project, tool, dates, share: 0 };
      const { bytes, sure } = projectBytes(set);
      return { project, tool, dates, share: instructionsUnread(set) && sure < MIN_GLOBAL_INSTRUCTION_BYTES ? null : Math.min(1, bytes / MIN_GLOBAL_INSTRUCTION_BYTES) };
    }),
  );
  const judged = judgedShares(shares, globalsRead(tools));
  const targets = new Set(judged.map(({ project }) => project)).size;
  const missing = uses.flatMap(({ project }): MissingInstructions[] => {
    const without = judged.filter((work) => work.project === project && work.share < 1);
    return without.length === 0 ? [] : [{ normRoot: project.normRoot, name: project.name, tools: without.map(({ tool }) => tool), days: new Set(without.flatMap(({ dates }) => dates)).size }];
  });
  // 고칠 차례가 보이게 지침 없이 많이 일한 프로젝트부터 둔다
  missing.sort((a, b) => b.days - a.days || byText(a.normRoot, b.normRoot));
  const evidence = { targets, withInstructions: targets - missing.length, unreadTargets: uses.length - targets };
  // 대상이 없는 것은 기록이 모자란 것이 아니라 해당하지 않는 것이다(설계 11.4 「F3과 I4」)
  if (targets === 0) return { measurement: unmeasured(uses.length > 0 ? "unreadable" : "not_applicable", evidence), missing };
  return { measurement: scored(coverageOf(judged), evidence), missing };
}

function f4(tools: readonly ToolSetup[], names: ReadonlyMap<string, string>): { measurement: Measurement; worst: WorstOverlap | null } {
  let unreadable = false;
  let globalLines = 0;
  let comparedProjects = 0;
  let worst: (WorstOverlap & { overlapping: number; globalLines: number }) | null = null;
  for (const tool of [...tools].sort((a, b) => byText(a.tool, b.tool))) {
    const globals = globalSetsOf(tool.setup);
    const projects = toolProjects(tool);
    if (globals.some(globalTextUnread) || projects.some((project) => instructionsUnread(project.instructions))) unreadable = true;
    globalLines += new Set(globals.flatMap((set) => set.lineHashes)).size;
    for (const project of projects) {
      const lines = new Set(project.global.lineHashes);
      // 전역 지침이 없거나 견줄 줄(20자 이상)이 없으면 견줄 것이 없다
      if (project.global.files.length === 0 || lines.size === 0) continue;
      // 프로젝트 지침이 없거나 전역 지침과 같은 파일뿐이면 견주지 않는다. Codex의 프로젝트 지침에는 같은 파일 표시가 없어 같은 파일도 견준다(설계 「5단계 2부 계획 전 결정」 5번)
      if (!project.instructions.files.some((file) => !file.sameAsGlobal)) continue;
      comparedProjects++;
      const overlapping = new Set(project.instructions.lineHashes.filter((hash) => lines.has(hash))).size;
      const name = project.name ?? names.get(project.normRoot) ?? project.normRoot;
      if (worst === null || overlapping * worst.globalLines > worst.overlapping * lines.size) worst = { tool: tool.tool, normRoot: project.normRoot, name, overlapping, globalLines: lines.size };
    }
  }
  // 읽지 못한 곳에 겹치는 줄이 있을 수 있다. 보이는 것만으로 재면 좋게 틀린다(설계 11.3)
  if (unreadable) return { measurement: unmeasured("unreadable", { comparedProjects: null, globalLines: null, overlappingLines: null }), worst: null };
  if (worst === null) return { measurement: unmeasured("not_applicable", { comparedProjects: 0, globalLines, overlappingLines: 0 }), worst: null };
  const evidence = { comparedProjects, globalLines: worst.globalLines, overlappingLines: worst.overlapping };
  return { measurement: scored(worst.overlapping / worst.globalLines, evidence), worst: { tool: worst.tool, normRoot: worst.normRoot, name: worst.name } };
}

function f5(tool: ToolSetup): Measurement {
  // 제미나이는 스킬 폴더를 이 버전에서 훑지 않는다. 읽지 못한 것이 아니라 재지 않는 것이다(설계 「0.4.0에서 정한 것」, 짝 검토 2차 참고 3)
  if (tool.tool === "gemini") return unmeasured("unsupported", { differingCopies: null, identicalCopies: null, skillKinds: null });
  const places = tool.setup.unreadableSkillPlaces;
  if (places.user || places.projects.length > 0) return unmeasured("unreadable", { differingCopies: null, identicalCopies: null, skillKinds: null });
  // 같은 도구 안에서만 센다. 플러그인이 넣은 스킬은 사본으로도 종으로도 세지 않는다
  const hashesByName = new Map<string, Map<string, string | null>>();
  for (const skill of tool.setup.skills) {
    if (skill.scope === "plugin") continue;
    let copies = hashesByName.get(skill.name);
    if (copies === undefined) hashesByName.set(skill.name, (copies = new Map()));
    // 링크는 사본이 아니다. 실제 경로가 같은 위치는 한 번만 센다
    if (!skill.isLink) copies.set(skill.realPath ?? skill.path, skill.contentHash);
  }
  let identicalCopies = 0;
  let differingCopies = 0;
  for (const copies of hashesByName.values()) {
    const spare = copies.size - 1;
    if (spare <= 0) continue;
    const hashes = [...copies.values()];
    if (hashes.every((hash) => hash !== null && hash === hashes[0])) identicalCopies += spare;
    else differingCopies += spare;
  }
  const evidence = { differingCopies, identicalCopies, skillKinds: hashesByName.size };
  if (hashesByName.size === 0) return unmeasured("not_applicable", evidence);
  return scored((identicalCopies + 2 * differingCopies) / hashesByName.size, evidence);
}

function f6(tools: readonly ToolSetup[]): Measurement {
  let unreadable = false;
  let conflicts = 0;
  let projectsWithSettings = 0;
  for (const tool of tools) {
    // Codex는 견줄 권한 규칙이 없어 Claude Code만 센다(설계 「5단계 계획 전 결정」 5번)
    if (tool.tool !== "claude-code") continue;
    // 전역 쪽은 사용자 설정만이다. 관리 정책 파일은 처음부터 견주지 않는다
    if (unread(tool.setup.settings.user) || projectSettingsUnread(tool.setup)) unreadable = true;
    for (const project of tool.setup.projects.filter(scanned)) {
      if (!project.hasSettings && !project.hasLocalSettings) continue;
      projectsWithSettings++;
      conflicts += project.permissionConflicts;
    }
  }
  if (unreadable) return unmeasured("unreadable", { conflicts: null, projectsWithSettings: null });
  const evidence = { conflicts, projectsWithSettings };
  return projectsWithSettings === 0 ? unmeasured("not_applicable", evidence) : scored(conflicts, evidence);
}

/** 도구를 합쳐서 재는 상황 적합 규칙. tools는 점수에 넣는 도구이고 usage는 같은 도구들로 만든 것이다. projects는 입력 묶음의 프로젝트 목록이다(Codex 프로젝트의 이름을 얻는다) */
export function mergedFitRules(
  tools: readonly ToolSetup[],
  usage: ProjectUsage,
  projects: readonly ProjectFact[],
): Record<"F3" | "F4" | "F6", Measurement> & { missingInstructions: MissingInstructions[]; worstOverlap: WorstOverlap | null } {
  const guides = f3(tools, usage);
  const overlap = f4(tools, new Map(projects.map((project) => [project.normRoot, project.name])));
  return { F3: guides.measurement, F4: overlap.measurement, F6: f6(tools), missingInstructions: guides.missing, worstOverlap: overlap.worst };
}

/** 도구 하나에서 셋팅으로 재는 상황 적합 규칙 */
export function fitToolRules(tool: ToolSetup): Record<"F5", Measurement> {
  return { F5: f5(tool) };
}
