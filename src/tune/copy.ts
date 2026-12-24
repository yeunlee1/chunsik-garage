// 정비 계획의 문장. 항목마다 제목, 바꾸는 것, 영향 범위, 되돌리는 법, 자동으로 고칠 수 없는 까닭과 실행 알림을 두 언어로 짓는다. 춘식이의 말투는 스킬 본문이 붙인다(「6단계 1부 계획 전 결정」 8번)
import { TOOL_NAMES } from "../core/copy/common.ts";
import { fill } from "../core/copy/format.ts";
import type { Lang, Texts } from "../core/copy/lang.ts";
import type { TuneBlock, TuneItem, TuneKey } from "./items.ts";
import type { ToolId } from "../adapters/types.ts";
import type { TuneRunNotice } from "./plan.ts";
import type { TuneWork, WorkItem } from "./work.ts";

type Unit = TuneItem["unit"];

interface TuneCopy {
  title: Record<Unit, string>;
  change: Record<Unit, string>;
  /** 이미 끄는 값이 적힌 항목의 바꾸는 것. 다른 설정이 켜 둔 스킬과 플러그인만 이렇게 실린다(on-elsewhere) */
  already: Record<"A1" | "A2", string>;
  current: { none: string; value: string; unexpected: string; unknown: string };
  impact: Record<Unit, string>;
  /** 사용자 설정에서 꺼도 꺼지는 곳이 없는 스킬의 영향 범위(on-elsewhere). 플러그인의 영향 범위는 든 것을 적은 말이라 그대로 맞다 */
  noSkillOff: string;
  /** 막으면 같은 서버가 플러그인에서 이어질 때 영향 범위의 뒤에 잇는 말 */
  standIns: string;
  undo: string;
  /** 자동으로 고칠 수 없는 까닭. 그 뒤에 byHand를 잇는다 */
  blocked: Record<TuneBlock, string>;
  /** 직접 고치는 법. 바꾸는 법은 계획에 적혀 있지만, 되돌리기에서 그대로 하라고 하면 다시 끄라는 말이 된다 */
  byHand: { apply: string; unreadable: string; elsewhere: string; tied: string; undo: string };
  /** 다른 설정이 켜 둔 스킬에만 잇는 말. 스킬은 폴더의 이름과 SKILL.md의 이름 어느 쪽으로도 켤 수 있다 */
  skillByName: string;
  notices: Record<TuneRunNotice["kind"], string>;
  /** 읽지 못한 것의 경로나 이름을 앞의 몇 개만 적고 나머지를 세는 말 */
  morePaths: string;
}

export const TUNE_COPY: Texts<TuneCopy> = {
  en: {
    title: { A1: "Turn off an unused skill: {name}", A2: "Turn off an unused plugin: {name}", A3: "Block an unused MCP server: {name}", A4: "Turn off an unused Codex MCP server: {name}" },
    change: {
      A1: 'In {file}, set {key} under skillOverrides to "off" ({current}).',
      A2: 'In {file}, set {key} under enabledPlugins to false ({current}).',
      A3: 'In {file}, add { "serverName": {key} } to the deniedMcpServers list.',
      A4: "In {file}, set enabled = false where mcp_servers.{key} is already written ({current}).",
    },
    already: { A1: 'In {file}, {key} under skillOverrides is already "off".', A2: "In {file}, {key} under enabledPlugins is already false." },
    current: { none: "now not set", value: "now {value}", unexpected: "now an unexpected value", unknown: "its current value could not be read" },
    impact: {
      A1: "This name also turns off {user} {user:skill|skills} in user folders, {project} in projects and {plugin} in plugins. It applies to every project on this PC.",
      A2: "The plugin contains only {skills} {skills:skill|skills}.",
      A3: "Servers with the same name are blocked too: {local} local, {project} project and {claudeAi} claude.ai. It applies to every server with this name on this PC.",
      A4: "It applies to all of Codex. {projects} trusted {projects:project|projects} that {projects:redefines|redefine} this server {projects:is|are} turned off too unless {projects:it sets|they set} enabled.",
    },
    noSkillOff: "Turning it off in your user settings turns nothing off.",
    standIns: "A plugin also includes this same server, so with only this one blocked, it still connects through the plugin ({names}). To stop that too, add {count:that name|those names} to the same list.",
    undo: "After applying, you can undo this with aq tune undo.",
    blocked: {
      "on-elsewhere": "Another setting turns this on, so it stays on even when your user settings turn it off, and it is not changed automatically.",
      "tied-elsewhere": "Turning this off can also turn off or break a plugin in another project (one with the same install ID, or one that depends on this plugin), so it is not changed automatically.",
      "unverified-version": "This {tool} version is outside the range this tool has verified, so it is not changed automatically.",
      "file-missing": "The settings file does not exist, so it is not changed automatically.",
      "file-unreadable": "The settings file could not be read now, so it is not changed automatically.",
      "not-regular": "The settings file or its folder is a link, so it is not changed automatically.",
      "byte-order-mark": "The settings file starts with a byte order mark, so it is not changed automatically.",
      "not-json-object": "The settings file is not standard JSON (JSON with comments is not), so it is not changed automatically.",
      "parent-shape": "{parent} in the settings file is not in the expected shape, so it is not changed automatically.",
      "value-shape": "The current value is not in the expected shape, so it is not changed automatically.",
      "not-toml": "config.toml could not be parsed, so it is not changed automatically.",
      "table-shape": "The [mcp_servers.{key}] table is not written as one multi-line table (it uses an inline table or dotted keys), so it is not changed automatically.",
    },
    byHand: {
      apply: "Change it yourself as described above.",
      unreadable: "Plan again in a moment, or change it yourself as described above.",
      elsewhere: "Turn it off yourself where it is turned on, usually .claude/settings.json or .claude/settings.local.json in a project.",
      tied: "If you still want it off, change it yourself as described above.",
      undo: "Change it back yourself to the value before the apply.",
    },
    skillByName: "It may also be turned on in your user settings under the name in its SKILL.md.",
    notices: {
      not_saved: "This plan was not saved, so it cannot be applied. To apply it, run aq tune plan again without --no-save.",
      plan_unsaved: "The plan could not be written to the state folder ({code}), so it cannot be applied.",
      unfinished_work: "There {count:is|are} {count} unfinished tune {count:run|runs}. The next apply reconciles {count:it|them} with the files first.",
      setup_unread: "{tool}: some setup is missing or could not be read ({paths}), so unused ones may be missing from this plan. Plan again once it can be read.",
      skills_unnamed: '{tool}: the names of some skills could not be read ({paths}), so unused skills, or a plugin that has one of them, may be missing from this plan. Check that each SKILL.md can be read and its front matter has a plain "name: value" line, then plan again.',
      plugins_unread: "{tool}: some enabled plugins could not be fully inspected ({plugins}), so unused skills or plugins may be missing from this plan. If this comes up again when you plan again, see the checkup report for why.",
      unjudged: "{tool}: some records could not be read in full, so unused ones may be missing from this plan. The checkup report shows what was not read.",
      state_broken: "The state file is broken ({path}), so this plan was made without the record of watched installs and unused ones may be missing from it. A checkup starts a new state file, and that record builds up again from the start.",
      practice_unknown: "Practical exam records could not be told apart from your usual use, so nothing was picked to turn off. Plan again after the exam records are sorted out.",
      impact_unread: "Some records or setup could not be read ({paths}), so more may be turned off together than the numbers above.",
    },
    morePaths: "and {count} more",
  },
  ko: {
    title: { A1: "안 쓰는 스킬 끄기: {name}", A2: "안 쓰는 플러그인 끄기: {name}", A3: "안 쓰는 MCP 서버 막기: {name}", A4: "Codex의 안 쓰는 MCP 서버 끄기: {name}" },
    change: {
      A1: '{file}의 skillOverrides에서 이름 {key}의 값을 "off"로 바꿉니다({current}).',
      A2: '{file}의 enabledPlugins에서 설치 ID {key}의 값을 false로 바꿉니다({current}).',
      A3: '{file}의 deniedMcpServers 목록에 { "serverName": {key} } 항목을 더합니다.',
      A4: "{file}에 이미 적힌 mcp_servers.{key}에서 enabled를 false로 바꿉니다({current}).",
    },
    already: { A1: '{file}의 skillOverrides에서 이름 {key}의 값은 이미 "off"입니다.', A2: "{file}의 enabledPlugins에서 설치 ID {key}의 값은 이미 false입니다." },
    current: { none: "지금은 정하지 않음", value: "지금은 {value}", unexpected: "지금은 예상하지 못한 값", unknown: "지금 값은 확인하지 못함" },
    impact: {
      A1: "이 이름으로 사용자 폴더의 스킬 {user}개, 프로젝트의 스킬 {project}개, 플러그인의 스킬 {plugin}개가 함께 꺼집니다. 이 PC의 모든 프로젝트에 듣습니다.",
      A2: "이 플러그인에는 스킬 {skills}개만 들어 있습니다.",
      A3: "같은 이름의 로컬 범위 서버 {local}개, 프로젝트 범위 서버 {project}개, claude.ai 연결 {claudeAi}개도 함께 막힙니다. 이 PC에서 이 이름으로 정의된 서버 모두에 듣습니다.",
      A4: "Codex 전체에 듣습니다. 이 서버를 다시 적은 신뢰한 프로젝트 {projects}곳도 그 프로젝트가 enabled를 적지 않았으면 함께 꺼집니다.",
    },
    noSkillOff: "사용자 설정에서 꺼도 꺼지는 곳이 없습니다.",
    standIns: "플러그인에도 같은 서버가 들어 있어, 이것만 막으면 플러그인의 서버({names})로 계속 이어집니다. 그것까지 막으려면 그 이름도 같은 목록에 더하세요.",
    undo: "적용한 뒤 aq tune undo로 되돌릴 수 있습니다.",
    blocked: {
      "on-elsewhere": "다른 설정이 켜고 있어서 사용자 설정에서 꺼도 그대로 켜져 있으므로 자동으로 고치지 않습니다.",
      "tied-elsewhere": "이 플러그인을 끄면 다른 프로젝트의 플러그인(설치 ID가 같은 것이나 이 플러그인에 기대는 것)도 꺼지거나 돌지 않을 수 있어 자동으로 고치지 않습니다.",
      "unverified-version": "{tool}의 버전이 이 도구가 확인한 범위 밖이라 자동으로 고치지 않습니다.",
      "file-missing": "설정 파일이 없어 자동으로 고치지 않습니다.",
      "file-unreadable": "설정 파일을 지금 읽지 못해 자동으로 고치지 않습니다.",
      "not-regular": "설정 파일이나 그 폴더가 링크라 자동으로 고치지 않습니다.",
      "byte-order-mark": "설정 파일이 바이트 순서 표시로 시작해 자동으로 고치지 않습니다.",
      "not-json-object": "설정 파일이 표준 JSON이 아니어서(주석이 든 JSON도 그렇습니다) 자동으로 고치지 않습니다.",
      "parent-shape": "설정 파일의 {parent}가 예상한 꼴이 아니라 자동으로 고치지 않습니다.",
      "value-shape": "지금 값이 예상한 꼴이 아니라 자동으로 고치지 않습니다.",
      "not-toml": "config.toml을 풀지 못해 자동으로 고치지 않습니다.",
      "table-shape": "[mcp_servers.{key}] 표가 머리 하나로 여러 줄에 적혀 있지 않아(인라인 표나 점 열쇠로 적은 것) 자동으로 고치지 않습니다.",
    },
    byHand: {
      apply: "위에 적은 대로 직접 바꾸세요.",
      unreadable: "잠시 뒤 다시 계획하거나, 위에 적은 대로 직접 바꾸세요.",
      elsewhere: "켠 곳에서 직접 끄세요. 대개 프로젝트의 .claude/settings.json이나 .claude/settings.local.json입니다.",
      tied: "그래도 끄려면 위에 적은 대로 직접 바꾸세요.",
      undo: "적용하기 전 값으로 직접 되돌리세요.",
    },
    skillByName: "사용자 설정에 SKILL.md의 이름으로 켜 두었을 수도 있습니다.",
    notices: {
      not_saved: "저장하지 않은 계획이라 적용할 수 없습니다. 적용하려면 --no-save 없이 다시 계획하세요.",
      plan_unsaved: "상태 폴더에 계획을 쓰지 못해({code}) 적용할 수 없습니다.",
      unfinished_work: "끝나지 않은 정비 작업이 {count}개 있습니다. 다음 적용 때 먼저 실제 파일로 맞춥니다.",
      setup_unread: "{tool}의 셋팅 가운데 없거나 읽지 못한 것이 있어({paths}) 안 쓰는 것이 이 계획에서 빠졌을 수 있습니다. 읽을 수 있게 되면 다시 계획하세요.",
      skills_unnamed: "{tool}의 스킬 가운데 이름을 읽지 못한 것이 있어({paths}) 안 쓰는 스킬이나 그 스킬이 든 플러그인이 이 계획에서 빠졌을 수 있습니다. 그 SKILL.md를 읽을 수 있고 머리말이 `name: 이름` 꼴인지 보고 다시 계획하세요.",
      plugins_unread: "{tool}에서 켜져 있는 플러그인 가운데 다 확인하지 못한 것이 있어({plugins}) 안 쓰는 스킬이나 플러그인이 이 계획에서 빠졌을 수 있습니다. 다시 계획해도 같으면 점검 결과에서 까닭을 보세요.",
      unjudged: "{tool}의 기록 가운데 다 읽지 못한 것이 있어 안 쓰는 것이 이 계획에서 빠졌을 수 있습니다. 무엇인지는 점검 결과에 나옵니다.",
      state_broken: "상태 파일이 깨져({path}) 설치를 지켜본 기록 없이 계획했습니다. 안 쓰는 것이 이 계획에서 빠졌을 수 있습니다. 점검하면 상태 파일을 새로 시작하고, 지켜본 기록은 처음부터 다시 쌓입니다.",
      practice_unknown: "실전 시험 기록과 평소 사용을 가르지 못해 끌 것을 고르지 않았습니다. 시험 기록이 정리된 뒤 다시 계획하세요.",
      impact_unread: "읽지 못한 기록이나 셋팅이 있어({paths}) 함께 꺼지는 것이 위에 적은 수보다 많을 수 있습니다.",
    },
    morePaths: "외 {count}개",
  },
};

export interface TuneItemText {
  title: string;
  change: string;
  impact: string;
  /** 자동으로 고칠 수 없는 까닭. 고칠 수 있으면 null이다 */
  blocked: string | null;
  /** 되돌리는 법. 자동으로 고칠 수 없는 항목은 적용하지 않으므로 null이다 */
  undo: string | null;
}

function impactValues(item: TuneItem): Record<string, number> {
  const impact = item.impact;
  switch (impact.unit) {
    case "A1":
      return impact.skills;
    case "A2":
      return { skills: impact.skills };
    case "A3":
      return impact.sameName;
    case "A4":
      return { projects: impact.projects };
  }
}

/** TOML 기본 문자열. 역슬래시, 큰따옴표와 제어 문자를 이스케이프한다 */
function tomlString(text: string): string {
  const short: Record<string, string> = { "\\": "\\\\", '"': '\\"', "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r" };
  return `"${text.replace(/[\\"\u0000-\u001f\u007f]/g, (char) => short[char] ?? `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`)}"`;
}

/**
 * 설정 글에 넣는 자리의 이름. JSON은 JSON 문자열 꼴로 적고, TOML 표 이름은 맨 열쇠로 쓸 수 있는 글자(영문자, 숫자, -, _)만이면 그대로, 아니면 큰따옴표로 싸서 적는다.
 * 이름을 그대로 넣으면 점이 든 이름이 다른 열쇠를 가리켰다(6단계 1부 구현 검증)
 */
function keyText(key: TuneKey): string {
  switch (key.kind) {
    case "json-entry":
      return JSON.stringify(key.name);
    case "json-list-add":
      return JSON.stringify(key.entry.serverName);
    case "toml-table-key":
      return /^[A-Za-z0-9_-]+$/.test(key.table) ? key.table : tomlString(key.table);
  }
}

/** 위에 적은 대로 바꾸라는 말이 맞지 않는 까닭과 그때의 직접 고치는 법 */
const BY_HAND: Partial<Record<TuneBlock, Exclude<keyof TuneCopy["byHand"], "undo">>> = { "file-unreadable": "unreadable", "on-elsewhere": "elsewhere", "tied-elsewhere": "tied" };

/** 자동으로 고칠 수 없는 까닭의 문장. 계획 항목과 작업 기록의 거절된 항목이 같이 쓴다 */
function blockedText(block: TuneBlock, key: TuneKey, tool: TuneItem["tool"], kind: TuneWork["kind"], lang: Lang): string {
  const { blocked, byHand, skillByName } = TUNE_COPY[lang];
  const parent = key.kind === "toml-table-key" ? "mcp_servers" : key.parent;
  const reason = fill(blocked[block], { tool: TOOL_NAMES[tool][lang], parent, key: keyText(key) });
  if (kind === "undo") return `${reason} ${byHand.undo}`;
  const how = byHand[BY_HAND[block] ?? "apply"];
  return block === "on-elsewhere" && parent === "skillOverrides" ? `${reason} ${how} ${skillByName}` : `${reason} ${how}`;
}

export function tuneItemText(item: TuneItem, lang: Lang): TuneItemText {
  const copy = TUNE_COPY[lang];
  // 예상한 꼴이 아니거나 보지 못한 지금 값은 적지 않는다(계획에도 없다)
  const current = item.currentIs !== undefined ? copy.current[item.currentIs] : "current" in item ? fill(copy.current.value, { value: JSON.stringify(item.current) }) : copy.current.none;
  const key = keyText(item.key);
  const already = "current" in item && item.current === item.next && (item.unit === "A1" || item.unit === "A2");
  const standIns = (item.impact.unit === "A3" ? item.impact.standIns : undefined) ?? [];
  return {
    title: fill(copy.title[item.unit], { name: item.target }),
    change: already ? fill(copy.already[item.unit as "A1" | "A2"], { file: item.file, key }) : fill(copy.change[item.unit], { file: item.file, key, current }),
    impact: item.unit === "A1" && item.blocked === "on-elsewhere" ? copy.noSkillOff : [fill(copy.impact[item.unit], impactValues(item)), ...(standIns.length > 0 ? [fill(copy.standIns, { names: standIns.join(", "), count: standIns.length })] : [])].join(" "),
    blocked: item.blocked === null ? null : blockedText(item.blocked, item.key, item.tool, "apply", lang),
    undo: item.blocked === null ? copy.undo : null,
  };
}

/** 알림 하나에 적는 경로의 수. 나머지는 수만 적는다 */
const SHOWN_PATHS = 3;

function pathList(paths: readonly string[], lang: Lang): string {
  const shown = paths.slice(0, SHOWN_PATHS).join(", ");
  return paths.length > SHOWN_PATHS ? `${shown} ${fill(TUNE_COPY[lang].morePaths, { count: paths.length - SHOWN_PATHS })}` : shown;
}

export function tuneNoticeText(notice: TuneRunNotice, lang: Lang): string {
  const lines = TUNE_COPY[lang].notices;
  switch (notice.kind) {
    case "not_saved":
    case "practice_unknown":
      return lines[notice.kind];
    case "setup_unread":
    case "skills_unnamed":
      return fill(lines[notice.kind], { tool: TOOL_NAMES[notice.tool][lang], paths: pathList(notice.paths, lang) });
    case "plugins_unread":
      return fill(lines.plugins_unread, { tool: TOOL_NAMES[notice.tool][lang], plugins: pathList(notice.plugins, lang) });
    case "impact_unread":
      return fill(lines.impact_unread, { paths: pathList(notice.paths, lang) });
    case "state_broken":
      return fill(lines.state_broken, { path: notice.path });
    case "unjudged":
      return fill(lines.unjudged, { tool: TOOL_NAMES[notice.tool][lang] });
    case "plan_unsaved":
      return fill(lines.plan_unsaved, { code: notice.code });
    case "unfinished_work":
      return fill(lines.unfinished_work, { count: notice.count });
  }
}

/** 적용·되돌리기·확인의 알림(16.5의 3.9, 16.7의 「적용되는 때」, 「6단계 2부 계획 전 결정」 9·10번). record-unsaved는 설정을 바꾼 뒤 작업 기록을 저장하지 못한 것이다 */
export type WorkNotice =
  | { kind: "reconciled"; count: number }
  | { kind: "overwritten" | "unread"; path: string }
  | { kind: "record-unsaved"; code: string }
  | { kind: "replan" }
  | { kind: "new-session" }
  | { kind: "restart-codex" }
  | { kind: "practice-unknown" }
  | { kind: "unjudged"; tool: ToolId; paths: string[] }
  | { kind: "other-home"; tool: ToolId; path: string };

/** 적용 안 됨의 까닭 가운데 문장이 따로 있는 것. 그 밖의 까닭은 쓰기의 오류 코드다 */
type NotAppliedReason = "no-longer-candidate" | "not-judged" | "unreadable" | "record-unsaved" | "plan-differs" | "changed-since-plan" | "already-set" | "changed-since-apply" | "not-written" | "interrupted";

/** 적용과 되돌리기에서 다른 문장. 되돌리기에는 다시 할 계획이 없고, 확인(aq tune verify)은 적용만 본다 */
type ByKind = Record<TuneWork["kind"], string>;

interface WorkCopy {
  written: ByKind;
  verified: string;
  undone: string;
  writtenOnResume: string;
  unknown: string;
  checkFailed: string;
  practiceUnknown: string;
  /** 되돌린 바로 뒤에 다른 프로그램이 원래 값도 적용한 값도 아닌 값을 썼다. 다시 되돌려도 덮어쓰지 않는다 */
  changedAfterWrite: string;
  notApplied: Record<NotAppliedReason, string>;
  changedBeforeWrite: ByKind;
  overwritten: ByKind;
  writeFailed: string;
  notices: Record<Exclude<WorkNotice["kind"], "overwritten" | "unread">, string>;
  rewritten: Record<"overwritten" | "unread", ByKind>;
  verify: { ok: string; changed: string; still: string; unknown: string; unreadable: string; unparsable: string };
}

export const WORK_COPY: Texts<WorkCopy> = {
  en: {
    written: { apply: "Changed.", undo: "Undone." },
    verified: "Verified. The value is still in place and the item is off in every layer when judged again.",
    undone: "Undone later.",
    writtenOnResume: "The run was interrupted, but the file shows the change was written.",
    unknown: "The run was interrupted and the result is unknown. Check the file yourself.",
    checkFailed: "Not written because the check before the change failed. This may be a fault in this tool.",
    practiceUnknown: "Not changed because practical exam records could not be told apart from your usual use. Apply it again after the exam records are sorted out.",
    changedAfterWrite: "Another program wrote a different value right after the undo. Look at the current value and decide yourself.",
    notApplied: {
      "no-longer-candidate": "Not changed because it is no longer a candidate when judged again. Plan again.",
      "not-judged": "Not changed because some records or setup could not be read now, so whether it is still unused was not checked. Apply it again in a moment. If this comes up again, plan again to see why.",
      unreadable: "Not changed because the settings file could not be read now. Try again in a moment.",
      "record-unsaved": "Not changed because the tune-up record could not be saved first. Try again in a moment.",
      "plan-differs": "Not changed because the place or value differs from the plan now. Plan again.",
      "changed-since-plan": "Not changed because the file changed after the plan. Plan again.",
      "already-set": "Not changed because it already has that value.",
      "changed-since-apply": "Not overwritten because the value changed after the apply. Look at the current value and decide yourself.",
      "not-written": "Nothing to undo because this item was not applied.",
      "interrupted": "The run was interrupted before the change, so it is recorded as not applied.",
    },
    changedBeforeWrite: {
      apply: "Not changed because the file changed just before the write. Plan again.",
      undo: "Not changed because the file changed just before the write. Undo it again.",
    },
    overwritten: {
      apply: "Another program wrote this value again right after the change, so the change is not in place now. Plan again.",
      undo: "Another program wrote this value again right after the undo, so the undo is not in place now. Undo it again.",
    },
    writeFailed: "The file could not be replaced ({code}).",
    notices: {
      reconciled: "Reconciled {count} unfinished tune {count:run|runs} with the files.",
      "record-unsaved": "The tune-up record could not be saved ({code}). The settings files are as described above, and the next tune command brings the record up to date.",
      replan: "Some items were not changed. Plan again with aq tune plan.",
      "new-session": "Claude Code sessions that are already open may not pick this up. Check in a new session.",
      "restart-codex": "Codex needs a restart to apply this.",
      "practice-unknown": "Practical exam records could not be told apart from your usual use, so whether it is still off is not checked yet. Check again after the exam records are sorted out.",
      unjudged: "{tool}: some records or setup could not be read ({paths}), so whether another settings layer turns it back on was not checked. Check again once they can be read.",
      "other-home": "{tool} uses a different settings folder here than at the apply, so whether it is off was not checked. Check again where the folder {path} is in use.",
    },
    rewritten: {
      overwritten: {
        apply: "Another program wrote {path} again after the change. Check it with aq tune verify {work}.",
        undo: "Another program wrote {path} again after the undo. Check the current settings.",
      },
      unread: {
        apply: "{path} was changed but could not be read again right after, so whether the change is still in place was not checked. In a moment, check it with aq tune verify {work}.",
        undo: "{path} was changed back but could not be read again right after, so whether that is still in place was not checked. Check the current settings in a moment.",
      },
    },
    verify: {
      ok: "Still off.",
      changed: "The value changed after the apply. Check the current settings.",
      still: "The file still has the value, but it is still on when judged again. Another settings layer, such as a project's settings, may turn it back on.",
      unknown: "The file still has the value, but whether it is off could not be checked this time.",
      unreadable: "The settings file could not be read now, so it was not checked. Check again in a moment.",
      unparsable: "The settings file could not be parsed, so it was not checked. Fix the file, then check again.",
    },
  },
  ko: {
    written: { apply: "바꿨습니다.", undo: "되돌렸습니다." },
    verified: "확인했습니다. 값이 그대로이고 다시 판정해도 어느 층에서도 꺼져 있습니다.",
    undone: "그 뒤에 되돌렸습니다.",
    writtenOnResume: "끊긴 작업이지만 파일에 쓴 것을 확인했습니다.",
    unknown: "끊긴 작업이라 결과를 모릅니다. 파일을 직접 확인하세요.",
    checkFailed: "바꾸기 전 검사에서 걸려 쓰지 않았습니다. 이 도구의 잘못일 수 있습니다.",
    practiceUnknown: "실전 시험 기록과 평소 사용을 가르지 못해 바꾸지 않았습니다. 시험 기록이 정리된 뒤 다시 적용하세요.",
    changedAfterWrite: "되돌린 바로 뒤에 다른 프로그램이 다른 값을 썼습니다. 지금 값을 보고 직접 정하세요.",
    notApplied: {
      "no-longer-candidate": "다시 판정하니 더는 후보가 아니어서 바꾸지 않았습니다. 다시 계획하세요.",
      "not-judged": "지금 읽지 못한 기록이나 셋팅이 있어 여전히 안 쓰는지 확인하지 못해 바꾸지 않았습니다. 잠시 뒤 다시 적용하고, 그래도 같으면 다시 계획해 까닭을 보세요.",
      unreadable: "설정 파일을 지금 읽지 못해 바꾸지 않았습니다. 잠시 뒤 다시 하세요.",
      "record-unsaved": "작업 기록을 먼저 저장하지 못해 바꾸지 않았습니다. 잠시 뒤 다시 하세요.",
      "plan-differs": "계획한 뒤 바꿀 자리나 값이 달라져 바꾸지 않았습니다. 다시 계획하세요.",
      "changed-since-plan": "계획한 뒤 파일이 바뀌어 바꾸지 않았습니다. 다시 계획하세요.",
      "already-set": "이미 그 값이라 바꾸지 않았습니다.",
      "changed-since-apply": "적용한 뒤 그 값이 바뀌어 덮어쓰지 않았습니다. 지금 값을 보고 직접 정하세요.",
      "not-written": "적용되지 않은 항목이라 되돌릴 것이 없습니다.",
      "interrupted": "바꾸기 전에 끊긴 작업이라 적용 안 됨으로 맞췄습니다.",
    },
    changedBeforeWrite: {
      apply: "바꾸기 바로 앞에서 파일이 바뀌어 바꾸지 않았습니다. 다시 계획하세요.",
      undo: "바꾸기 바로 앞에서 파일이 바뀌어 바꾸지 않았습니다. 다시 되돌리세요.",
    },
    overwritten: {
      apply: "바꾼 바로 뒤에 다른 프로그램이 그 값을 다시 써서 지금은 적용된 상태가 아닙니다. 다시 계획하세요.",
      undo: "되돌린 바로 뒤에 다른 프로그램이 그 값을 다시 써서 지금은 되돌린 상태가 아닙니다. 다시 되돌리세요.",
    },
    writeFailed: "파일을 갈아 끼우지 못했습니다({code}).",
    notices: {
      reconciled: "끝나지 않은 정비 작업 {count}개를 실제 파일로 맞췄습니다.",
      "record-unsaved": "작업 기록을 저장하지 못했습니다({code}). 설정 파일은 위에 적은 대로이고, 기록은 다음 정비 명령이 맞춥니다.",
      replan: "바꾸지 않은 항목이 있습니다. aq tune plan으로 다시 계획하세요.",
      "new-session": "Claude Code는 지금 떠 있는 세션에는 바로 적용되지 않을 수 있습니다. 새 세션에서 확인하세요.",
      "restart-codex": "Codex는 다시 시작해야 적용됩니다.",
      "practice-unknown": "실전 시험 기록과 평소 사용을 가르지 못해 꺼진 채인지 아직 확인하지 못했습니다. 시험 기록이 정리된 뒤 다시 확인하세요.",
      unjudged: "{tool}의 기록이나 셋팅 가운데 읽지 못한 것이 있어({paths}) 다른 설정 층에서도 꺼져 있는지 보지 못했습니다. 읽을 수 있게 되면 다시 확인하세요.",
      "other-home": "{tool}의 설정 폴더가 적용할 때와 달라 꺼져 있는지 보지 못했습니다. {path} 폴더를 쓰는 환경에서 다시 확인하세요.",
    },
    rewritten: {
      overwritten: {
        apply: "{path}를 바꾼 뒤 다른 프로그램이 다시 썼습니다. aq tune verify {work} 명령으로 확인하세요.",
        undo: "{path}를 되돌린 뒤 다른 프로그램이 다시 썼습니다. 지금 설정을 확인하세요.",
      },
      unread: {
        apply: "{path}를 바꿨지만 바로 다시 읽지 못해 그대로인지 보지 못했습니다. 잠시 뒤 aq tune verify {work} 명령으로 확인하세요.",
        undo: "{path}를 되돌렸지만 바로 다시 읽지 못해 그대로인지 보지 못했습니다. 잠시 뒤 지금 설정을 확인하세요.",
      },
    },
    verify: {
      ok: "그대로 꺼져 있습니다.",
      changed: "바꾼 값이 그 뒤에 달라졌습니다. 지금 설정을 확인하세요.",
      still: "파일에는 그대로지만 다시 판정해도 켜져 있습니다. 다른 설정 층(프로젝트 설정 같은 것)이 다시 켜고 있을 수 있습니다.",
      unknown: "파일에는 그대로지만 이번에는 꺼졌는지 확인하지 못했습니다.",
      unreadable: "설정 파일을 지금 읽지 못해 확인하지 못했습니다. 잠시 뒤 다시 확인하세요.",
      unparsable: "설정 파일의 내용을 해석하지 못해 확인하지 못했습니다. 파일을 고친 뒤 다시 확인하세요.",
    },
  },
};

const isNotAppliedReason = (reason: string | null): reason is NotAppliedReason => reason !== null && Object.hasOwn(WORK_COPY.en.notApplied, reason);
const isBlock = (reason: string | null): reason is TuneBlock => reason !== null && Object.hasOwn(TUNE_COPY.en.blocked, reason);

/** 작업 기록의 항목 하나가 어떻게 됐는지 */
export function workItemText(item: WorkItem, kind: TuneWork["kind"], lang: Lang): string {
  const copy = WORK_COPY[lang];
  switch (item.state) {
    case "written":
      return item.reason === "interrupted" ? copy.writtenOnResume : copy.written[kind];
    case "verified":
      return copy.verified;
    case "undone":
      return copy.undone;
    case "unknown":
      return copy.unknown;
    case "rejected":
      if (item.reason === "practice-attribution-unknown") return copy.practiceUnknown;
      return isBlock(item.reason) ? blockedText(item.reason, item.key, item.tool, kind, lang) : copy.checkFailed;
    case "not_applied":
      if (item.reason === "changed-before-write") return copy.changedBeforeWrite[kind];
      if (item.reason === "overwritten") return copy.overwritten[kind];
      if (item.reason === "changed-after-write") return copy.changedAfterWrite;
      return isNotAppliedReason(item.reason) ? copy.notApplied[item.reason] : fill(copy.writeFailed, { code: item.reason ?? "unknown" });
    case "planned":
    case "writing":
      return copy.unknown;
  }
}

export function workNoticeText(notice: WorkNotice, { kind, workId }: Pick<TuneWork, "kind" | "workId">, lang: Lang): string {
  const { notices: lines, rewritten } = WORK_COPY[lang];
  if (notice.kind === "reconciled") return fill(lines.reconciled, { count: notice.count });
  if (notice.kind === "overwritten" || notice.kind === "unread") return fill(rewritten[notice.kind][kind], { path: notice.path, work: workId });
  if (notice.kind === "record-unsaved") return fill(lines["record-unsaved"], { code: notice.code });
  if (notice.kind === "unjudged") return fill(lines.unjudged, { tool: TOOL_NAMES[notice.tool][lang], paths: pathList(notice.paths, lang) });
  if (notice.kind === "other-home") return fill(lines["other-home"], { tool: TOOL_NAMES[notice.tool][lang], path: notice.path });
  return lines[notice.kind];
}

/** 확인의 결과 하나. 값이 그대로이고 다시 판정해도 어느 층에서도 켜져 있지 않으면 꺼진 것이다. kept가 null이면 값을 보지 못한 것이고 reason이 그 까닭이다 */
export function verifyText(result: { kept: boolean | null; reason?: "unreadable" | "unparsable"; stillOn: boolean | null }, lang: Lang): string {
  const copy = WORK_COPY[lang].verify;
  if (result.kept === null) return copy[result.reason ?? "unreadable"];
  if (!result.kept) return copy.changed;
  if (result.stillOn === null) return copy.unknown;
  return result.stillOn ? copy.still : copy.ok;
}
