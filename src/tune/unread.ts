// 셋팅 사실에서 지금 읽지 못한 설정 파일과 폴더의 경로를 낸다. 정비의 계획은 안 쓰는 것을 판정하지 못한 까닭으로, 확인은 꺼져 있다고 하지 못하는 까닭으로 알린다(설계 16.5, 16.7)
import { join } from "node:path";
import { unread } from "../core/readability.ts";
import { installedPluginsPath, SKILLS_DIR } from "../scan/plugins.ts";
import type { ClaudeSetupFacts, CodexSetupFacts, FileStatus, ProjectFact, SkillFact } from "../scan/types.ts";

/** 읽지 못한 Claude Code의 셋팅. 쓰임마다 가른다 */
export interface ClaudeUnread {
  /** 모든 프로젝트에 듣는 층. 사용자 설정과 관리 정책이다 */
  global: string[];
  /** 프로젝트 설정과 로컬 설정 */
  settings: string[];
  /** 사용자와 프로젝트의 스킬 폴더 */
  skillDirs: string[];
  /** 플러그인의 설치 기록 */
  plugins: string[];
  /** 전역 파일(.claude.json). 프로젝트의 목록과 사용자·로컬 범위의 서버가 들었다 */
  json: string[];
  /** 떼어 낸 작업 사본(워크트리)에서 본 저장소를 가리키는 파일. 그 저장소의 셋팅을 보지 못했다 */
  roots: string[];
  /** 프로젝트의 .mcp.json */
  servers: string[];
  /** 사용자와 프로젝트의 스킬 가운데 읽지 못한 SKILL.md. 폴더째 막혔으면 스킬인지 플러그인의 폴더인지도 모른다 */
  skills: string[];
  /** 사용자와 프로젝트의 스킬 가운데 읽었지만 이름을 정할 수 없는 SKILL.md */
  skillNames: string[];
  /** 스킬 폴더에 둔 플러그인의 매니페스트. 그 플러그인의 이름이 들었다 */
  manifests: string[];
}

const at = (status: FileStatus | null, path: string): string[] => (unread(status) ? [path] : []);
/** 정규화한 뿌리로만 적힌 프로젝트의 원래 경로. 목록에 없으면 정규화한 것을 쓴다 */
const rootOf = (projects: readonly ProjectFact[], normRoot: string): string => projects.find((project) => project.normRoot === normRoot)?.root ?? normRoot;

/** claudeJson은 전역 파일의 경로다 */
export function claudeUnread(facts: ClaudeSetupFacts, claudeJson: string): ClaudeUnread {
  const { home, projects, unreadableSkillPlaces: places } = facts;
  const files = (of: (skill: SkillFact) => boolean): string[] => facts.skills.filter(of).map(({ path }) => join(path, "SKILL.md"));
  return {
    global: [...at(facts.settings.user, join(home, "settings.json")), ...facts.settings.managedParts.flatMap((part) => at(part.status, part.path))],
    settings: projects.flatMap(({ root, settingsStatus, localSettingsStatus }) => [...at(settingsStatus, join(root, ".claude", "settings.json")), ...at(localSettingsStatus, join(root, ".claude", "settings.local.json"))]),
    skillDirs: [...(places.user ? [join(home, "skills")] : []), ...places.projects.map((normRoot) => join(rootOf(projects, normRoot), ".claude", "skills"))],
    plugins: at(facts.pluginsFile, installedPluginsPath(home)),
    json: at(facts.claudeJson, claudeJson),
    roots: projects.flatMap(({ rootUnread }) => (rootUnread === null ? [] : [rootUnread])),
    servers: projects.flatMap(({ root, mcpJsonStatus }) => at(mcpJsonStatus, join(root, ".mcp.json"))),
    skills: files((skill) => skill.scope !== "plugin" && !skill.readable),
    skillNames: files((skill) => skill.scope !== "plugin" && skill.readable && skill.nameUnreadable),
    manifests: facts.plugins.flatMap(({ id, installPath, manifest }) => (id.endsWith(`@${SKILLS_DIR}`) ? at(manifest, join(installPath, ".claude-plugin", "plugin.json")) : [])),
  };
}

/** 읽지 못한 Codex의 설정. global은 사용자 config.toml, projects는 신뢰한 프로젝트의 .codex/config.toml이다. known은 원래 경로를 찾을 프로젝트 목록이다 */
export function codexUnread(facts: CodexSetupFacts, known: readonly ProjectFact[]): Record<"global" | "projects", string[]> {
  const trusted = facts.projects.filter((project) => project.trust === "trusted");
  return { global: at(facts.config, join(facts.home, "config.toml")), projects: trusted.flatMap(({ configStatus, normRoot }) => at(configStatus, join(rootOf(known, normRoot), ".codex", "config.toml"))) };
}
