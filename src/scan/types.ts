// 셋팅 스캐너가 내는 Claude Code, Codex, 제미나이 CLI의 셋팅 사실. 숫자, 이름, 경로, 참거짓, 지문만 담고 설정의 값·지침의 글·훅 명령·권한 규칙의 글은 담지 않는다(설계 10, 12.1, 19.1, 「5단계 2부 계획 전 결정」 9번)
import type { CodexSafetyFact, CodexTrust } from "./codex-settings.ts";
import type { ShellGuard } from "./hooks.ts";
import type { InstructionSet } from "./instructions.ts";
import type { ComponentKind } from "./plugins.ts";
import type { SecretField } from "./secrets.ts";
import type { ModeFact } from "./settings.ts";
import type { HeaderMarks } from "./skills.ts";

export type FileStatus = "ok" | "missing" | "unparsable" | "unreadable";

/** 스킬이나 MCP 서버가 켜진 곳. 프로젝트의 설정이 사용자 설정과 다르게 켜고 끌 수 있어 따로 둔다. 세션의 프로젝트에서 지금 쓸 수 있는 것인지를 셋팅 단계가 본다(core/stage.ts) */
export interface EnabledPlaces {
  /** 프로젝트 밖(사용자 설정만 듣는 곳)에서 켜져 있다 */
  outside: boolean;
  /** 켜짐이 프로젝트 밖과 다른 프로젝트의 정규화한 뿌리. 글자 차례다 */
  except: string[];
}

export interface SkillFact {
  scope: "user" | "project" | "plugin";
  /** 설치의 이름. 사용자·프로젝트 스킬은 폴더 이름, 플러그인 스킬은 '<플러그인의 유효 이름>:<폴더 이름>' */
  name: string;
  /** 세션 기록의 이름과 맞출 꼴(names.ts의 skillRecordNames) */
  recordNames: string[];
  path: string;
  realPath: string | null;
  isLink: boolean;
  /** 폴더 안 모든 파일의 지문. 견줄 수 없으면 null */
  contentHash: string | null;
  createdMs: number | null;
  targetCreatedMs: number | null;
  /** project 범위면 그 프로젝트의 정규화한 뿌리 */
  projectRoot: string | null;
  /** plugin 범위면 '<마켓 항목 이름>@<마켓>' */
  pluginId: string | null;
  /** 어느 맥락(전역이나 목록의 프로젝트 하나)에서든 켜져 있다 */
  enabled: boolean;
  /** 켜진 곳 */
  enabledPlaces: EnabledPlaces;
  /** 실린 목록(skill_listing)에 실릴 수 있다. 머리말의 disable-model-invocation이나 skillOverrides의 off·user-invocable-only가 막으면 거짓이다 */
  listed: boolean;
  /** SKILL.md를 글로 읽었는지. 읽지 못했으면 머리말을 판정하지 않았고(머리말 없음 문제로 세지 않는다) 알림의 재료다(설계 11.3 S3, 20.1) */
  readable: boolean;
  /** 머리말에 name이 있는데 값을 읽지 못했다. 기록의 이름 꼴에는 폴더 이름만 들었다 */
  nameUnreadable: boolean;
  /** SKILL.md를 읽은 출력에 나올 머리말의 표지 둘(skills.ts의 headerMarks). 이름이 없으면 설명 글의 지문이고, 모르면 null이다 */
  headerMarks: HeaderMarks | null;
  /** 관리 정책의 skillOverrides가 이 이름을 정한다(바꿀 수 없음) */
  managedFixed: boolean;
  /** 훅을 가진 플러그인에 들었거나, 어느 훅 명령에 이 스킬의 경로가 나온다(E5 ⑤) */
  hookProvided: boolean;
  /** 도구가 세는 집계(skillUsage)에서 이 스킬의 이름 꼴 가운데 시각이 읽힌 것의 가장 늦은 마지막 사용 시각. 그런 것이 없으면 null. .claude.json을 읽지 못했으면(ClaudeSetupFacts.claudeJson이 ok가 아님) 없는 것이 아니라 모르는 것이다(설계 10) */
  usageLastUsedMs: number | null;
  /** 이름 꼴 가운데 집계의 항목은 있는데 시각을 읽을 수 없는 것이 있다. 참이면 "30일 안"으로 본다(설계 11.3 「30일의 경계」) */
  usageUndated: boolean;
  /** 설치의 정체 열쇠(identity.ts의 skillInstallKey). 관측 기록의 열쇠와 같다(설계 11.3 「설치의 정체」, 18.1) */
  installKey: string;
}

/**
 * 설정에 그대로 적힌 비밀값의 자리(0.2.0). 값은 담지 않는다.
 * scope의 settings는 Claude Code 사용자 설정의 env이고, 그 밖은 MCP 서버 정의의 범위다(플러그인 서버는 세지 않는다)
 */
export interface SecretFact {
  scope: "settings" | "user" | "local" | "project";
  /** 서버 이름. 설정의 env이면 null이다 */
  server: string | null;
  projectRoot: string | null;
  field: SecretField;
  /** 항목의 이름(환경 변수나 머리말의 이름, 인자의 옵션이나 「#몇 번째」, 주소의 password나 질의 이름) */
  key: string;
  /** 도구가 옮긴 설정 폴더(CLAUDE_CONFIG_DIR, CODEX_HOME)를 쓰는 동안 기본 위치의 사본에서 찾았다. 지금 쓰는 곳이면 없다(0.3.0) */
  copy?: "default";
}

export interface McpFact {
  scope: "user" | "local" | "project" | "plugin" | "claude-ai";
  name: string;
  /** 세션 기록의 이름과 맞출 꼴(names.ts의 mcpRecordNames) */
  recordNames: string[];
  /** 도구가 지금 등록하는 이름이 name과 다르면 그 이름. 플러그인 서버의 plugin:<플러그인>:<서버>다. 연결 실패의 기록과 막는 목록이 쓰는 이름이다(짝 18차) */
  registeredName?: string;
  projectRoot: string | null;
  pluginId: string | null;
  /** 정의의 지문(이 PC의 무작위 값을 섞은 HMAC). 정의가 PC에 없거나, 읽지 못하거나, 너무 깊게 중첩돼 정규화하지 못하면 null */
  definitionHash: string | null;
  /**
   * 어느 맥락에서든 켜져 있다. 막히지 않았고, 이름이 같은 더 앞선 범위의 서버(로컬, 프로젝트, 사용자 차례)가 없고, .mcp.json의 것은 승인됐거나 기록에 실렸고,
   * 플러그인의 것은 플러그인이 켜져 있고 직접 적은 서버와 같은 곳을 가리키지 않는다(짝 18차). Codex의 사용자 범위 서버는 사용자 설정만 본다. 프로젝트가 켠 것은 그 프로젝트의 사실이 따로 있다
   */
  enabled: boolean;
  /**
   * 켜져 있고 그 도구를 쓸 수 있는 곳(서버를 쓴 날을 셀 때 본다). Claude Code의 권한 규칙이 도구를 모두 막은 곳은 빠진다. 연결은 그대로라 enabled는 바뀌지 않는다.
   * 앞선 서버를 적은 파일을 지금 열지 못해 이어지는지 확실하지 않은 곳도 빠진다(짝 19차)
   */
  enabledPlaces: EnabledPlaces;
  /** 연결하거나, 열지 못한 파일에 따라 연결할 수 있는 곳(지난 연결 실패를 셀 때 본다). enabledPlaces와 다를 때만 있다(짝 17·19차) */
  connectPlaces?: EnabledPlaces;
  /** 이 이름을 막으면 대신 이어지는 플러그인 서버의 이름(registeredName). 여럿이면 앞의 것까지 막았을 때 이어질 것도 든다. 플러그인도 같은 서버를 넣어 둔 사용자 범위의 서버에만 있다(짝 19차) */
  standIns?: string[];
  /** 관리 정책이 막거나 허용 목록으로 정한다(바꿀 수 없음) */
  managedFixed: boolean;
  /** 설치의 정체 열쇠(identity.ts의 mcpInstallKey). 정의의 지문이 없어 정체를 만들 수 없으면 null이다 */
  installKey: string | null;
}

export interface PluginFact {
  /** '<마켓 항목 이름>@<마켓>'. enabledPlugins·pluginUsage의 열쇠다 */
  id: string;
  /** 마켓 항목의 이름. 다른 플러그인의 dependencies가 가리키는 이름이다 */
  entryName: string;
  /** 구성 요소의 이름 접두로 쓰는 유효 이름(plugin.json의 name, 없으면 마켓 항목의 이름) */
  name: string;
  /** 설치 기록의 범위들 */
  scopes: string[];
  /** 프로젝트·로컬 범위 기록의 프로젝트(정규화) */
  projectRoots: string[];
  installPath: string;
  /** 놓인 곳의 링크를 푼 실제 경로(정규화). 놓인 곳이 없거나 풀지 못하면 null이다. 플러그인 스킬의 실제 경로가 이 안에 있는지로 그 플러그인의 스킬인지 가린다(설계 18.1 「읽지 못한 곳」) */
  installRealPath: string | null;
  exists: boolean;
  manifest: FileStatus;
  /** none은 스킬 폴더에 둔 플러그인(<name>@skills-dir)이라 마켓 항목이 없는 것이 정상이다 */
  marketplaceEntry: "ok" | "missing" | "unreadable" | "none";
  /** 구성을 아는지. 거짓이면 구성 요소와 스킬을 보지 않았다(설계 10 「구성을 모르는 플러그인」) */
  compositionKnown: boolean;
  enabled: boolean;
  /** 관리 정책의 enabledPlugins가 정한다(참이면 강제로 켬, 거짓이면 막음) */
  managedFixed: boolean;
  managedForced: boolean;
  components: ComponentKind[];
  unknownEntries: string[];
  dependencies: string[] | null;
  hasHooks: boolean;
  hooksUnreadable: boolean;
  mcpUnreadable: boolean;
  /** 이 플러그인의 스킬 위치의 설치 이름(SkillFact.name, 이름 차례). 같은 위치는 한 번만 들고, 같은 원본을 가리키는 다른 링크는 위치마다 든다 */
  skills: string[];
  /** 도구의 집계(pluginUsage)에서 두 이름(마켓 항목의 이름, 구성 요소의 이름)으로 찾은 마지막 사용 시각 가운데 늦은 것. 시각이 읽힌 것이 없으면 null. .claude.json을 읽지 못했으면 claudeJson의 상태로 가린다 */
  usageLastUsedMs: number | null;
  /** 두 이름 가운데 집계의 항목은 있는데 시각을 읽을 수 없는 것이 있다. 참이면 "30일 안"으로 본다(설계 11.3 「30일의 경계」, 16.2 A2 ④) */
  usageUndated: boolean;
}

export interface ProjectFact {
  root: string;
  /** 프로젝트 폴더의 이름. 정규화하기 전 뿌리 경로의 마지막 이름이다. 결과 화면이 경로 대신 보인다(설계 19.1, 「3단계 계획 전 결정」의 10번) */
  name: string;
  normRoot: string;
  kind: "git" | "folder";
  exists: boolean;
  excluded: boolean;
  cwds: string[];
  /** 본 저장소를 가리키는 파일 가운데 지금 읽지 못한 것(ProjectRef의 rootUnread) */
  rootUnread: string | null;
  /** .claude/settings.json, .claude/settings.local.json, .mcp.json의 읽기 상태. 없어진 폴더와 프로젝트로 보지 않는 폴더는 읽지 않아 null이다 */
  settingsStatus: FileStatus | null;
  localSettingsStatus: FileStatus | null;
  mcpJsonStatus: FileStatus | null;
  /** 설정 파일이 있는지(읽혔는지와 상관없다) */
  hasSettings: boolean;
  hasLocalSettings: boolean;
  /** 프로젝트 지침(전역과 같은 파일은 표시하고 줄 지문에서만 뺀다). 읽지 않은 폴더는 빈 묶음이다 */
  instructions: InstructionSet;
  /**
   * Claude Code가 이 프로젝트에서 싣는 전역 지침. 프로젝트 설정·로컬 설정의 claudeMdExcludes는 전역 지침도 뺀다. null이면 프로젝트 밖(ClaudeSetupFacts의 globalInstructions)과 같다.
   * 그 설정을 읽지 못해 무엇을 뺐는지 모르면 빈 묶음이고 loading이 some이다(짝 17차)
   */
  globalInstructions: InstructionSet | null;
  /** 프로젝트 설정·로컬 설정의 기본 모드가 권한 우회다(S2의 옛 버전 판정에 쓴다) */
  bypassInProject: boolean;
  bypassInLocal: boolean;
  /** 사용자 설정과 이 프로젝트(프로젝트 설정과 로컬 설정)의 권한 규칙이 부딪히는 쌍의 수(F6). 읽은 설정만으로 센다 */
  permissionConflicts: number;
}

export interface ClaudeHooksFacts {
  /** ㉠의 네 출처에서 찾은 PreToolUse 처리기의 겉모양 */
  guards: ShellGuard[];
  userDisableAll: boolean;
  managedDisableAll: boolean;
  managedAllowManagedOnly: boolean;
  /**
   * hooks가 뼈대나 처리기 검사에 걸린 설정 파일(관리 정책 파일과 드롭인 파일, 사용자 설정, 프로젝트·로컬 설정)의 경로. 도구가 그 항목만 버리는지 그 파일의 훅을 통째로 버리는지
   * 가릴 수 없어서 그 파일의 확인 훅은 guards에 넣지 않았다(설계 11.3 ㉠의 「등록돼 있다」)
   */
  unreadableSettings: string[];
  /** 훅 명령의 지문과 그 명령을 둔 곳(지문 차례). 기록의 훅 실행을 주인에게 잇는다. 명령의 글은 싣지 않는다(규칙 2.0.0) */
  commandOwners: HookCommandOwner[];
}

/**
 * 훅 명령 하나의 주인과 그 훅이 지금 도는 곳. 같은 글의 명령을 여러 곳이 두면 모두 적는다. 훅을 한꺼번에 끈 곳(disableAllHooks, 관리 정책의 allowManagedHooksOnly)은
 * 도는 곳이 아니다. 도는 곳이 하나도 없는 명령은 싣지 않는다(짝 5~7차, 13차)
 */
export interface HookCommandOwner {
  /** hookFingerprint(명령 글) */
  fingerprint: string;
  /** 사용자·프로젝트·로컬 설정 파일에 두어 도는 곳 */
  settings: EnabledPlaces;
  /** 관리 정책 파일에 있거나, 관리 정책이 강제로 켠 플러그인이 가졌다 */
  inManaged: boolean;
  /** 이 명령을 가진 플러그인('<이름>@<마켓>', 이름 차례)과 그 훅이 도는 곳 */
  plugins: { id: string; places: EnabledPlaces }[];
}

/** S3의 재료. 누구의 파일인지를 붙인다. 규칙이 어느 것을 셀지는 설계 11.3 S3가 정한다 */
export type SetupProblem = {
  kind: "unparsable" | "noFrontmatter" | "danglingLink";
  path: string;
  /** 링크를 푼 실제 경로(정규화). 가리키는 곳이 없는 링크처럼 풀지 못하면 null이다. 같은 실제 파일을 한 번만 세는 데 쓴다(설계 11.3 S3) */
  realPath: string | null;
} & (
  | {
      /** 사용자가 고치는 셋팅(설정 층·.mcp.json·사용자와 프로젝트 스킬) */
      owner: "user";
      /**
       * 결과 화면에 보일 위치. 절대 경로 대신, 사용자 범위의 것은 도구의 설정 폴더부터(~/.claude/… 또는 $CLAUDE_CONFIG_DIR/…), 프로젝트의 것은 프로젝트 폴더 이름부터 적고 나눔표는 /다
       * (설계 19.1, 「3단계 계획 전 결정」의 4번)
       */
      place: string;
    }
  | {
      /** managed는 관리 정책, plugin은 플러그인 안, tool은 도구가 쓰는 상태 파일(.claude.json)이다. S3가 세지 않아 위치를 적지 않는다 */
      owner: "managed" | "plugin" | "tool";
      place: null;
    }
);

/** 한 맥락에서 이름만으로 막힌 것이 확실한 서버(mcp.ts의 mcpBlocks). 서버를 찾는 다른 파일을 읽지 못해도 이어지지 않는다(S5, 짝 18차) */
export interface McpBlocks {
  /** 프로젝트의 정규화한 뿌리. 프로젝트 밖이면 null이다 */
  projectRoot: string | null;
  /** 막는 목록(deniedMcpServers)이나 그 프로젝트에서 끈 목록에 이름으로 적힌 서버 */
  denied: string[];
  /** .mcp.json의 서버 가운데 거절한 이름. 다른 곳에 적은 같은 이름의 서버는 막지 않는다 */
  rejected: string[];
  /** claude.ai 연결을 모두 껐다 */
  connectorsOff: boolean;
  /** 이름만 적은 허용 목록. 목록이 없거나 주소·명령 항목이 있으면 null이다 */
  allowedNames: string[] | null;
}

export interface ClaudeSetupFacts {
  tool: "claude-code";
  home: string;
  claudeJson: FileStatus;
  globalInstructions: InstructionSet;
  /** 전역 지침에 목록의 프로젝트 경로나 이름이 나온 횟수(정규화한 뿌리 → 횟수, 17절 단서) */
  globalMentions: Record<string, number>;
  settings: {
    user: FileStatus;
    /** 관리 정책을 이룬 파일과 상태. 비어 있으면 관리 정책 파일이 없다 */
    managedParts: { path: string; status: FileStatus }[];
    /** 사용자 설정과 관리 정책의 기본 모드. 그 층이 정하지 않았으면 null이다(설계 11.3 S2 ㉡: 둘 다 정했으면 관리 정책의 값) */
    defaultMode: { user: ModeFact; managed: ModeFact };
    /** 사용자 설정이나 관리 정책이 권한 우회를 못 쓰게 막았다. 기본 모드가 권한 우회여도 다른 모드로 시작한다(짝 18차) */
    bypassDisabled: boolean;
  };
  hooks: ClaudeHooksFacts;
  pluginsFile: FileStatus;
  plugins: PluginFact[];
  /** 어느 맥락에서 켜져 있는데 설치 기록에도 로컬 마켓에도 받아 둔 사본에도 없는 플러그인("<이름>@<마켓>", 구성을 모르는 플러그인) */
  pluginsWithoutInstall: string[];
  /**
   * 켜져 있는데 사용자 설정에 끄는 값을 적어도 꺼지는 곳이 없는 사용자 범위의 스킬(폴더 이름)과 플러그인(ID). 프로젝트 밖에서는 이미 꺼져 있고 프로젝트의 설정이 켰거나,
   * 사용자 설정이 폴더 이름보다 앞서는 다른 이름으로 켜 둔 스킬이다. 정비가 자동으로 고치지 않는다(설계 16.3)
   */
  onElsewhere: { skills: string[]; plugins: string[] };
  skills: SkillFact[];
  mcpServers: McpFact[];
  /** 프로젝트 밖과, 셋팅을 읽은 프로젝트마다 하나 */
  mcpBlocks: McpBlocks[];
  projects: ProjectFact[];
  /** S3의 재료(종류, 주인, 경로 차례) */
  problems: SetupProblem[];
  /** 설정에 그대로 적힌 비밀값의 자리(0.2.0) */
  secrets: SecretFact[];
  /** 목록을 읽지 못한 스킬 폴더 */
  unreadableDirs: string[];
  /**
   * unreadableDirs의 폴더가 누구의 것인지. 사용자 스킬 폴더인지, 어느 프로젝트의 스킬 폴더인지(정규화한 뿌리), 어느 플러그인의 스킬을 찾는 폴더인지(ID)다.
   * 사용자와 프로젝트의 것은 F5와 E5를 못 재게 하고, 플러그인의 것은 그 플러그인의 스킬만 세지 않게 한다(설계 11.3)
   */
  unreadableSkillPlaces: { user: boolean; projects: string[]; plugins: string[] };
}

/** Codex 플러그인 하나. 설정(사용자 층과 신뢰한 프로젝트 층)에 항목이 있는 것마다 낸다(「5단계 2부 계획 전 결정」 8번) */
export interface CodexPluginFact {
  /** '<이름>@<마켓>' */
  id: string;
  /** 어느 맥락에서든 설정으로 켜져 있다(놓인 곳이나 매니페스트가 없어 Codex가 싣지 않아도) */
  configured: boolean;
  /** 어느 맥락에서든 설정으로 켜져 있고 Codex가 싣는다(설치 ID가 맞고, 놓인 곳과 맞는 매니페스트가 있다) */
  enabled: boolean;
  idValid: boolean;
  install: "ok" | "missing" | "unreadable";
  manifest: FileStatus;
  /** 구성 요소의 이름. 매니페스트가 맞지 않으면 null */
  namespace: string | null;
  /** 놓인 곳과 매니페스트를 읽었다(없는 것을 확인한 것도 든다). 거짓이고 configured이면 구성을 모르는 켜진 플러그인이다 */
  compositionKnown: boolean;
  /** MCP 정의가 든 파일이 있는데 읽지 못했거나 풀리지 않았다. 그 플러그인의 서버는 세지 않았다 */
  mcpUnreadable: boolean;
  /** 이 플러그인의 스킬 위치의 이름(이름 차례). 켜진 플러그인만 훑는다 */
  skills: string[];
}

/** Codex 프로젝트마다의 셋팅 사실. 프로젝트 목록과 이름은 Claude Code의 ProjectFact와 같고 정규화한 뿌리로 잇는다 */
export interface CodexProjectFact {
  normRoot: string;
  /** 스캐너가 셋팅을 읽은 프로젝트다(지금 PC에 있고 프로젝트로 보지 않는 폴더가 아니다). 거짓이면 그 프로젝트의 설치는 없어진 것이다 */
  scanned: boolean;
  /** 사용자 설정에 적힌 신뢰(「5단계 2부 계획 전 결정」 2번) */
  trust: CodexTrust;
  /** 신뢰한 프로젝트의 .codex/config.toml의 읽기 상태. 사용자 층과 합친 것이 Codex가 시작하지 못하는 꼴이어도 unparsable이다. 신뢰한 프로젝트가 아니거나 읽지 않는 폴더면 null */
  configStatus: FileStatus | null;
  /** Codex의 프로젝트 지침. 신뢰하지 않는다고 적혔거나, 합친 한도가 0이거나, 읽지 않는 폴더면 빈 묶음이다 */
  instructions: InstructionSet;
  /** 신뢰한 프로젝트 맥락(사용자 층 위에 그 프로젝트 층)의 승인과 샌드박스. 신뢰한 프로젝트가 아니거나 그 설정을 읽지 못했으면 null */
  safety: CodexSafetyFact | null;
}

/** 제미나이 CLI의 안전 설정(공개 소스 v0.68.0의 settingsSchema.ts). 그 층을 읽지 못했으면 칸이 모두 null이다(설계 「0.4.0에서 정한 것」) */
export interface GeminiSafetyFact {
  /** general.defaultApprovalMode(default, auto_edit, plan). 정하지 않았으면 "default"다. 모두 자동 승인(YOLO)은 실행할 때만 켜져 설정에 없다 */
  approvalMode: string | null;
  /** 샌드박스가 켜져 있다. tools.sandbox(참, true·1·아는 명령 이름, enabled가 참인 설정 묶음)나 도구 샌드박스(security.toolSandboxing)다. 제미나이가 시작하지 못하는 값이면 null이다 */
  sandbox: boolean | null;
  /** tools.allowed(확인 창을 건너뛰는 도구, 그 칸을 적은 마지막 층의 목록)에 셸 도구가 인자 없이 통째로 들어 있다 */
  shellAutoApproved: boolean | null;
}

/** 제미나이 CLI에서 꺼 둔 스킬. all이면 스킬을 통째로 껐고, names는 이름을 들어 끈 것(소문자)이다 */
export interface GeminiSkillsOff {
  all: boolean;
  names: string[];
}

/** 제미나이 CLI 프로젝트마다의 셋팅 사실. 프로젝트 목록과 이름은 Claude Code의 ProjectFact와 같고 정규화한 뿌리로 잇는다 */
export interface GeminiProjectFact {
  normRoot: string;
  /** 스캐너가 셋팅을 읽은 프로젝트다(지금 PC에 있고 프로젝트로 보지 않는 폴더가 아니다) */
  scanned: boolean;
  /**
   * 제미나이가 이 폴더를 신뢰한다. 작업 폴더 신뢰가 꺼져 있거나 신뢰 규칙(trustedFolders.json)이 신뢰한다고 정했을 때다. 맞는 규칙이 없으면 신뢰하지 않는다.
   * 신뢰하지 않는 폴더에서는 프로젝트 설정과 프로젝트 지침을 쓰지 않는다(공개 소스 cli/src/config/settings.ts, context/memoryContextManager.ts).
   * 설정이나 규칙을 읽지 못해 모르면 거짓이고, 지침 묶음의 loading이 unknown이다(짝 15차). 신뢰한다고 쳐도 실을 글이 없으면 지침이 없는 것이 확실해 known이다
   */
  trusted: boolean;
  /** 신뢰한 프로젝트의 .gemini/settings.json의 읽기 상태. 신뢰하지 않거나 읽지 않는 폴더면 null */
  settingsStatus: FileStatus | null;
  /** 프로젝트 뿌리의 지침(context.fileName과 GEMINI.md). 신뢰하지 않거나 읽지 않는 폴더면 빈 묶음이다 */
  instructions: InstructionSet;
  /**
   * 이 폴더에서 함께 실리는 전역 지침. 프로젝트 설정이 정한 지침 파일 이름은 전역 지침(<홈>/.gemini)에도 쓰인다. null이면 프로젝트 밖(GeminiSetupFacts의 globalInstructions)과 같다.
   * 프로젝트 설정이나 신뢰를 읽지 못해 다 알 수 없으면 확실히 실리는 것만 들고 loading이 some이나 more다(짝 16·17차)
   */
  globalInstructions: InstructionSet | null;
  /** 이 폴더에서 꺼 둔 스킬. null이면 프로젝트 밖(GeminiSetupFacts의 skillsOff)과 같다. 신뢰하지 않거나 그 설정을 읽지 못한 폴더도 그렇다 */
  skillsOff: GeminiSkillsOff | null;
  /** 시스템 기본값, 사용자 층, 프로젝트 층, 시스템 설정을 차례로 얹은 안전 설정. 신뢰하지 않거나 읽지 않는 폴더, 그 설정을 읽지 못했으면 null */
  safety: GeminiSafetyFact | null;
}

/** 셋팅 스캐너가 내는 제미나이 CLI의 셋팅 사실(설계 「0.4.0에서 정한 것」). 스킬 폴더는 이 버전에서 훑지 않아 skills가 비고 unreadableSkillPlaces.user가 참이다 */
export interface GeminiSetupFacts {
  tool: "gemini";
  home: string;
  /** 사용자 settings.json의 읽기 상태(주석을 떼고 읽는다) */
  settings: FileStatus;
  /** 있는 시스템 설정 파일(시스템 기본값 system-defaults.json, 시스템 설정 settings.json)과 그 상태. 비어 있으면 없다 */
  managedParts: { path: string; status: FileStatus }[];
  /** 작업 폴더 신뢰 기능(security.folderTrust.enabled, 기본 참) */
  folderTrust: boolean;
  /** 신뢰 규칙 파일(trustedFolders.json)의 읽기 상태. 값이 신뢰 단계가 아니면 unparsable이다 */
  trustedFolders: FileStatus;
  /** 명령으로 끈 MCP 서버를 적은 파일(mcp-server-enablement.json)의 읽기 상태(짝 16차) */
  mcpEnablement: FileStatus;
  /** 프로젝트 밖에서 꺼 둔 스킬(짝 16차) */
  skillsOff: GeminiSkillsOff;
  globalInstructions: InstructionSet;
  /** 어느 폴더에서 일했든 확실히 실리는 전역 지침. null이면 어디서나 프로젝트 밖(globalInstructions)과 같다. 작업 폴더를 읽지 못한 세션에 쓴다(짝 17차) */
  globalsAnywhere: InstructionSet | null;
  /** 전역 지침에 목록의 프로젝트 경로나 이름이 나온 횟수(정규화한 뿌리 → 횟수) */
  globalMentions: Record<string, number>;
  /** 프로젝트 밖(시스템 기본값, 사용자 층, 시스템 설정)의 안전 설정 */
  safety: GeminiSafetyFact;
  skills: SkillFact[];
  mcpServers: McpFact[];
  projects: GeminiProjectFact[];
  problems: SetupProblem[];
  /** 설정의 MCP 서버 정의에 그대로 적힌 비밀값의 자리 */
  secrets: SecretFact[];
  unreadableDirs: string[];
  unreadableSkillPlaces: { user: boolean; projects: string[]; plugins: string[] };
}

/** 셋팅 스캐너가 내는 Codex의 셋팅 사실(「5단계 2부 계획 전 결정」 9번). 스킬·서버·문제·지침의 꼴은 Claude Code와 같다 */
export interface CodexSetupFacts {
  tool: "codex";
  home: string;
  /** 사용자 config.toml의 읽기 상태 */
  config: FileStatus;
  globalInstructions: InstructionSet;
  /** 전역 지침에 목록의 프로젝트 경로나 이름이 나온 횟수(정규화한 뿌리 → 횟수) */
  globalMentions: Record<string, number>;
  /** 전역 맥락(사용자 층)의 승인과 샌드박스. 사용자 설정을 읽지 못했으면 모두 null이다 */
  safety: CodexSafetyFact;
  skills: SkillFact[];
  mcpServers: McpFact[];
  plugins: CodexPluginFact[];
  projects: CodexProjectFact[];
  problems: SetupProblem[];
  /** 설정에 그대로 적힌 비밀값의 자리(0.2.0) */
  secrets: SecretFact[];
  /** 목록을 읽지 못했거나 상한에 닿아 다 보지 못한 스킬 폴더 */
  unreadableDirs: string[];
  unreadableSkillPlaces: { user: boolean; projects: string[]; plugins: string[] };
}
