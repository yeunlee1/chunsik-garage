// 정비 항목이 함께 끄는 것을 지금 알 수 있는 프로젝트 모두에서 센다. 후보는 최근에 쓴 프로젝트의 셋팅으로 고르지만, 끈 설정은 이 PC의 모든 프로젝트에 듣는다(설계 16.2 「영향 범위」)
import { bundlePositions } from "../core/installs/skills.ts";
import { impactOf, type TuneItem } from "./items.ts";
import type { Seen } from "./still-on.ts";
import { claudeUnread, codexUnread } from "./unread.ts";

/** 항목의 영향 범위를 seen(지금 알 수 있는 프로젝트 모두의 셋팅)에서 다시 센다. 플러그인에 든 스킬의 수(A2)는 프로젝트와 상관없어 그대로 둔다 */
export function countEverywhere(items: readonly TuneItem[], { facts: { claude, codex } }: Seen): TuneItem[] {
  const bundles = bundlePositions(claude.skills).map((positions) => ({ positions }));
  const servers = { "claude-code": claude.mcpServers, codex: codex.mcpServers };
  return items.map((item) => (item.unit === "A2" ? item : { ...item, impact: impactOf(item, { bundles, servers: servers[item.unit === "A4" ? "codex" : "claude-code"].map((server) => ({ server })) }) }));
}

/** 함께 꺼지는 것을 다 세지 못하게 한, 지금 읽지 못한 파일과 폴더 */
export function uncounted(items: readonly TuneItem[], { facts: { claude, codex }, claudeJson, unplaced }: Seen): string[] {
  const has = (unit: TuneItem["unit"]): boolean => items.some((item) => item.unit === unit);
  const { json, roots, settings, servers, skillDirs, skills, skillNames } = claudeUnread(claude, claudeJson);
  // 프로젝트의 목록이 든 전역 파일을 읽지 못했거나, 본 저장소를 찾지 못했거나, 어느 작업 폴더의 것인지 모르는 기록이 있으면 보지 못한 프로젝트가 있을 수 있다
  const places = has("A1") || has("A3") ? [...json, ...roots, ...unplaced.map(({ path }) => path)] : [];
  // 스킬은 꺼 둔 것도 세므로 설정과 상관없다. 프로젝트의 서버는 설정이 받아들인 것만 켜진다
  if (has("A1")) places.push(...skillDirs, ...skills, ...skillNames);
  if (has("A3")) places.push(...settings, ...servers);
  // Codex는 신뢰한 프로젝트의 목록이 사용자 설정에 다 있어 기록과 상관없다
  if (has("A4")) places.push(...codexUnread(codex, claude.projects).projects);
  return [...new Set(places)];
}
