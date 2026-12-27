// 정비 항목이 함께 끄는 것을 지금 알 수 있는 프로젝트 모두에서 다시 본다. 후보는 최근에 쓴 프로젝트의 셋팅으로 고르지만, 끈 설정은 이 PC의 모든 프로젝트에 듣는다(설계 16.2 「영향 범위」)
import { join } from "node:path";
import { tiedToOthers } from "../core/installs/candidates.ts";
import { bundlePositions } from "../core/installs/skills.ts";
import { unread } from "../core/readability.ts";
import { impactOf, type TuneItem } from "./items.ts";
import type { Seen } from "./still-on.ts";
import { claudeUnread, codexUnread } from "./unread.ts";

/**
 * 항목을 seen(지금 알 수 있는 프로젝트 모두의 셋팅)에서 다시 본다. 스킬과 서버는 함께 꺼지는 수를 다시 센다.
 * 플러그인(A2)은 다른 프로젝트의 플러그인까지 영향을 받으면 막는다. 거기에는 명령이나 훅처럼 쓰는지 보지 않은 것도 들 수 있다. 직접 끄라고 하는 다른 까닭보다 먼저 알린다
 */
export function seeEverywhere(items: readonly TuneItem[], { facts: { claude, codex } }: Seen): TuneItem[] {
  const bundles = bundlePositions(claude.skills).map((positions) => ({ positions }));
  const servers = { "claude-code": claude.mcpServers, codex: codex.mcpServers };
  const tied = (target: string): boolean => claude.plugins.some((plugin) => plugin.id === target && plugin.scopes.includes("user") && tiedToOthers(claude.plugins, plugin));
  return items.map((item) => {
    if (item.unit === "A2") return item.blocked !== "on-elsewhere" && tied(item.target) ? { ...item, blocked: "tied-elsewhere" } : item;
    return { ...item, impact: impactOf(item, { bundles, servers: servers[item.unit === "A4" ? "codex" : "claude-code"].map((server) => ({ server })) }) };
  });
}

/** 함께 꺼지는 것을 다 보지 못하게 한, 지금 읽지 못한 파일과 폴더 */
export function uncounted(items: readonly TuneItem[], { facts: { claude, codex }, claudeJson, unplaced }: Seen): string[] {
  const has = (unit: TuneItem["unit"]): boolean => items.some((item) => item.unit === unit);
  const { json, roots, settings, servers, skillDirs, skills, skillNames, manifests } = claudeUnread(claude, claudeJson);
  // 프로젝트의 목록이 든 전역 파일을 읽지 못했거나, 본 저장소를 찾지 못했거나, 어느 작업 폴더의 것인지 모르는 기록이 있으면 보지 못한 프로젝트가 있을 수 있다
  const places = has("A1") || has("A2") || has("A3") ? [...json, ...roots, ...unplaced.map(({ path }) => path)] : [];
  // 스킬은 꺼 둔 것도 세므로 설정과 상관없다. 프로젝트의 서버는 설정이 받아들인 것만 켜진다
  if (has("A1")) places.push(...skillDirs, ...skills, ...skillNames);
  if (has("A2")) {
    // 다른 플러그인은 스킬 폴더에도 들고, 켜져 있는지는 설정이 정한다. 구성을 모르는 것은 이 플러그인에 기대는지도 모른다
    const unknown = claude.plugins.filter((plugin) => plugin.enabled && plugin.dependencies === null);
    places.push(...skillDirs, ...skills, ...settings, ...manifests, ...unknown.map(({ manifest, installPath }) => (unread(manifest) ? join(installPath, ".claude-plugin", "plugin.json") : installPath)));
  }
  if (has("A3")) places.push(...settings, ...servers);
  // Codex는 신뢰한 프로젝트의 목록이 사용자 설정에 다 있어 기록과 상관없다
  if (has("A4")) places.push(...codexUnread(codex, claude.projects).projects);
  return [...new Set(places)];
}
