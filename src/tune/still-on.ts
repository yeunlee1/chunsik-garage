// 정비로 끈 대상이 아직 켜져 있는지를 지금의 셋팅 사실로 본다. 후보로 다시 나오는지가 아니라 실제 켜짐이고, 켜진 곳을 숨길 수 있는 것을 읽지 못했으면 모름이다(설계 16.7)
import type { ToolId } from "../adapters/types.ts";
import { SKILLS_DIR } from "../scan/plugins.ts";
import type { ClaudeSetupFacts, CodexSetupFacts, McpFact } from "../scan/types.ts";
import { claudeUnread, codexUnread } from "./unread.ts";
import type { WorkItem } from "./work.ts";

/** 어느 도구의 파일이나 폴더인지 */
export interface ToolPath {
  tool: ToolId;
  path: string;
}

/** 확인이 본 것 */
export interface Seen {
  facts: { claude: ClaudeSetupFacts; codex: CodexSetupFacts };
  /** Claude Code의 전역 파일(.claude.json)의 경로 */
  claudeJson: string;
  /** 읽지 못해 어느 작업 폴더의 것인지 모르는 기록 */
  unplaced: readonly ToolPath[];
}

export interface StillOn {
  /** 어느 맥락에서든 켜져 있다. 모르면 null이다 */
  on: boolean | null;
  /** 모르는 까닭. 지금 읽지 못한 파일과 폴더다 */
  unread: ToolPath[];
}

type Target = Pick<WorkItem, "unit" | "target">;

/** 읽은 셋팅에서 켜진 곳을 찾았는지(found), 모든 프로젝트에 듣는 층 가운데 읽지 못한 것(global), 켜진 곳을 숨길 수 있는 그 밖의 읽지 못한 것(hidden) */
function look({ unit, target }: Target, { facts, claudeJson, unplaced }: Seen): { found: boolean; global: ToolPath[]; hidden: ToolPath[] } {
  const { claude, codex } = facts;
  const of = (tool: ToolId, paths: readonly string[]): ToolPath[] => paths.map((path) => ({ tool, path }));
  const serverOn = (server: McpFact): boolean => server.name === target && server.enabled;
  if (unit === "A4") {
    // Codex는 신뢰한 프로젝트의 설정만 쓰고 그 목록이 사용자 설정에 다 있다. 스캐너가 그 프로젝트를 모두 보므로 기록은 상관없다
    const { global, projects } = codexUnread(codex, claude.projects);
    return { found: codex.mcpServers.some(serverOn), global: of("codex", global), hidden: of("codex", projects) };
  }
  const { global, settings, json, roots, skillDirs, plugins, servers, skills, skillNames, manifests } = claudeUnread(claude, claudeJson);
  // 프로젝트의 목록이 든 전역 파일을 읽지 못했거나, 본 저장소를 찾지 못했거나, 어느 작업 폴더의 것인지 모르는 기록이 있으면 보지 못한 프로젝트가 있을 수 있다
  const seen = (found: boolean, ...hidden: string[][]) => ({ found, global: of("claude-code", global), hidden: [...of("claude-code", [settings, json, roots, ...hidden].flat()), ...unplaced] });
  switch (unit) {
    case "A1":
      return seen(claude.skills.some((skill) => skill.enabled && skill.recordNames.includes(target)), skillDirs, skills, skillNames);
    case "A2":
      // 스킬 폴더에 둔 플러그인의 이름은 매니페스트에 있다. 읽지 못하면 폴더 이름으로 불려 끈 이름이 보이지 않는다
      return seen(claude.plugins.some((plugin) => plugin.id === target && plugin.enabled), plugins, ...(target.endsWith(`@${SKILLS_DIR}`) ? [skillDirs, skills, manifests] : []));
    case "A3":
      // 막는 목록은 플러그인의 서버를 등록 이름으로만 막는다. 같은 이름의 플러그인 서버는 끈 대상이 아니다
      return seen(claude.mcpServers.some((server) => server.scope !== "plugin" && serverOn(server)), servers);
  }
}

/** kept는 쓴 값이 그대로인지다 */
export function stillOn(item: Target, kept: boolean | null, seen: Seen): StillOn {
  // 서버를 막는 목록(A3)은 어느 층에 적어도 모든 층에 든다. 그 이름이 남아 있으면 다른 층이 다시 켤 수 없다
  if (item.unit === "A3" && kept === true) return { on: false, unread: [] };
  const { found, global, hidden } = look(item, seen);
  // 전역 층을 읽지 못하면 꺼 둔 것이 켜진 것으로 보인다. 그 밖의 곳을 읽지 못한 것은 켜진 곳을 숨길 뿐이라, 찾은 것은 그대로 켜진 것이다
  if (global.length > 0 || (!found && hidden.length > 0)) return { on: null, unread: [...global, ...hidden] };
  return { on: found, unread: [] };
}
