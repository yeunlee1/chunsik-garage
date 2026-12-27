// 셋팅 기준(S1~S5) 규칙의 문구. 영어가 원본이고 한국어를 나란히 둔다(설계 11.3, 11.5, 12.2)
import type { Texts } from "./lang.ts";
import type { RuleCopy } from "./types.ts";

const NO_TOOL = {
  en: { text: "No tool was used in the last 30 days, so this was not measured." },
  ko: { text: "최근 30일 안에 쓴 도구가 없어 재지 않았습니다." },
};

export const SETUP_COPY: Record<"S1" | "S2" | "S3" | "S4" | "S5" | "S6", Texts<RuleCopy>> = {
  S1: {
    en: {
      name: "Global instructions",
      good: "Keeps instructions that load everywhere",
      why: "Global instructions load in every session, in every project. Writing your working style and rules there once means you do not repeat them in each project.",
      fix: "Write global instructions",
      problem: "Tools with global instructions account for {value} of measured responses.",
      prescription: "In each tool without global instructions, write how you work and what to avoid in the instruction file it loads everywhere, 200 bytes or more.",
      prescriptionByTool: {
        "claude-code": "For Claude Code, write how you work and what to avoid in CLAUDE.md in its config folder (~/.claude by default), 200 bytes or more. Claude Code does not load files that match claudeMdExcludes in its settings.",
        codex: "For Codex, write how you work and what to avoid in AGENTS.md in its config folder (~/.codex by default), 200 bytes or more. If AGENTS.override.md in that folder has text, Codex loads only that file.",
        gemini: "For Gemini CLI, write how you work and what to avoid in GEMINI.md in its config folder (~/.gemini by default), 200 bytes or more.",
      },
      method: "Share of responses from tools with global instructions (200 bytes or more of instruction text, not counting blank space or text repeated in another file). A tool whose instructions could not be read, with less than that confirmed, is left out.",
      evidence: "Tools with global instructions {withInstructions} · tools measured {tools} · tools left out with unreadable instructions {unreadTools}",
      unit: "%",
      reasons: { no_data: NO_TOOL.en, unreadable: { text: "A global instruction file, or a settings file that decides which instructions load, could not be read, so this was not measured." } },
    },
    ko: {
      name: "전역 지침",
      good: "어디서나 실리는 전역 지침을 둠",
      why: "전역 지침은 어느 프로젝트에서든 세션마다 실립니다. 일하는 방식과 지킬 규칙을 한곳에 적어 두면 프로젝트마다 다시 적지 않아도 됩니다.",
      fix: "전역 지침 쓰기",
      problem: "측정한 응답 중 전역 지침이 있는 도구의 비중은 {value}입니다.",
      prescription: "전역 지침이 없는 도구마다 어디서나 실리는 지침 파일에 일하는 방식과 피할 것을 200바이트 이상 적으세요.",
      prescriptionByTool: {
        "claude-code": "Claude Code는 설정 폴더(기본은 ~/.claude)의 CLAUDE.md에 일하는 방식과 피할 것을 200바이트 이상 적으세요. 설정의 claudeMdExcludes에 맞는 파일은 싣지 않습니다.",
        codex: "Codex는 설정 폴더(기본은 ~/.codex)의 AGENTS.md에 일하는 방식과 피할 것을 200바이트 이상 적으세요. 같은 폴더의 AGENTS.override.md에 글이 있으면 Codex는 그 파일만 싣습니다.",
        gemini: "Gemini CLI는 설정 폴더(기본은 ~/.gemini)의 GEMINI.md에 일하는 방식과 피할 것을 200바이트 이상 적으세요.",
      },
      method: "전역 지침이 있는 도구의 응답 비율입니다. 공백과 다른 파일에 되풀이한 곳을 뺀 글이 200바이트 이상이어야 합니다. 확인된 지침이 모자라는데 지침을 읽지 못한 도구는 뺍니다.",
      evidence: "전역 지침이 있는 도구 {withInstructions} · 잰 도구 {tools} · 지침을 읽지 못해 뺀 도구 {unreadTools}",
      unit: "%",
      reasons: { no_data: NO_TOOL.ko, unreadable: { text: "전역 지침 파일이나 지침을 정하는 설정 파일 가운데 읽지 못한 것이 있어 재지 않았습니다." } },
    },
  },
  S2: {
    en: {
      name: "Safeguard",
      good: "Has a safeguard on shell commands",
      why: "This looks at whether each tool has something that can stop a shell command you did not mean to run. In Claude Code that is permission checks in the default mode or a confirming hook that can block commands, in Codex it is asking for approval or a sandbox limit, and in Gemini CLI it is asking before each shell command or a sandbox. What a hook actually filters is not checked.",
      fix: "Add a safeguard on shell commands",
      problem: "Tools with a safeguard account for {value} of measured responses. A tool can run shell commands without asking first.",
      problemNamed: "Tools with a safeguard account for {value} of measured responses. {tools} can run shell commands without asking first. AQ stays below 90 until every tool has a safeguard.",
      prescription: "Add a check before shell commands in each tool that has no safeguard.",
      prescriptionByTool: {
        "claude-code":
          "In Claude Code, add an enabled PreToolUse hook in your user settings that can block shell commands (Bash or PowerShell) before they run, or choose a default mode that does not bypass permissions. If you keep bypassing permissions, use the blocking hook.",
        codex:
          "In Codex, if you set the approval policy to never, do not give the sandbox full access (danger-full-access). If you need full access, set the approval policy to on-request. Both your user config.toml and the settings of trusted projects count.",
        gemini:
          "In Gemini CLI, take run_shell_command out of tools.allowed, or turn on the sandbox (tools.sandbox). Your user settings, the system settings, and the settings of trusted projects all count.",
      },
      method:
        "Share of responses from tools with a safeguard. Claude Code has one if its default mode does not bypass permissions, or if a PreToolUse hook that can block covers shell commands. Codex has one if no place (the user settings or a trusted project) combines no approval with full sandbox access. Gemini CLI has one if no place (the user and system settings or a trusted project) lets shell commands run without asking (run_shell_command in tools.allowed) while the sandbox is off. Approving everything (--yolo) is turned on only when Gemini CLI starts, so the settings cannot show it. A tool whose deciding settings could not be read is left out.",
      evidence: "Tools with a safeguard {guarded} · tools measured {tools} · tools left out with unreadable settings {unreadTools}",
      unit: "%",
      reasons: {
        no_data: NO_TOOL.en,
        unreadable: { text: "A settings file that decides the safeguard could not be read, so this was not measured." },
      },
    },
    ko: {
      name: "안전장치",
      good: "셸 명령에 안전장치를 둠",
      why: "도구마다 뜻하지 않은 셸 명령을 멈출 자리가 있는지 봅니다. Claude Code는 기본 모드의 권한 확인이나 실행을 막을 수 있는 확인 훅이고, Codex는 승인 요청이나 샌드박스 제한이고, Gemini CLI는 셸 명령마다 묻는 확인이나 샌드박스입니다. 훅이 무엇을 걸러 내는지는 보지 않습니다.",
      fix: "셸 명령에 안전장치 두기",
      problem: "측정한 응답 중 안전장치가 있는 도구의 비중은 {value}입니다. 묻지 않고 셸 명령을 실행할 수 있는 도구가 있습니다.",
      problemNamed: "측정한 응답 중 안전장치가 있는 도구의 비중은 {value}입니다. {tools}는 묻지 않고 셸 명령을 실행할 수 있습니다. 모든 도구에 안전장치를 두어야 AQ가 90점 이상이 될 수 있습니다.",
      prescription: "안전장치가 없는 도구마다 셸 명령 앞에 확인을 두세요.",
      prescriptionByTool: {
        "claude-code":
          "Claude Code에서 셸 명령(Bash 또는 PowerShell)의 실행 전에 결과를 기다리며 실행을 막을 수 있는 PreToolUse 훅을 사용자 설정에 두고 켜거나, 기본 모드를 권한 우회가 아닌 것으로 바꾸세요. 권한 우회 모드를 계속 쓰려면 실행을 막을 수 있는 확인 훅을 두세요.",
        codex:
          "Codex에서 승인 정책을 never로 두려면 샌드박스를 전면 해제(danger-full-access)하지 마세요. 전면 해제가 필요하면 승인 정책을 on-request로 두세요. 사용자 config.toml과 신뢰한 프로젝트의 설정을 모두 봅니다.",
        gemini:
          "Gemini CLI에서 tools.allowed에서 run_shell_command를 빼거나 샌드박스(tools.sandbox)를 켜세요. 사용자 설정, 시스템 설정, 신뢰한 프로젝트의 설정을 모두 봅니다.",
      },
      method:
        "설정을 읽은 도구의 응답 중 안전장치가 있는 도구의 몫입니다. Claude Code는 기본 모드가 권한 우회가 아니거나, 셸 명령에 걸리고 실행을 막을 수 있는 도구 실행 전 확인 훅이 있으면 안전장치가 있는 것으로 봅니다. Codex는 사용자 설정과 신뢰한 프로젝트 가운데 승인 없음과 샌드박스 전면 해제를 함께 쓰는 곳이 없으면 안전장치가 있는 것으로 봅니다. Gemini CLI는 사용자·시스템 설정과 신뢰한 프로젝트 가운데 셸 명령을 묻지 않고 실행하게 두면서(tools.allowed의 run_shell_command) 샌드박스를 끈 곳이 없으면 안전장치가 있는 것으로 봅니다. 모두 자동 승인(--yolo)은 Gemini CLI를 시작할 때만 켜져서 설정으로는 보지 못합니다. 안전장치를 정하는 설정을 읽지 못한 도구는 빼고 잽니다.",
      evidence: "안전장치가 있는 도구 {guarded} · 잰 도구 {tools} · 설정을 읽지 못해 뺀 도구 {unreadTools}",
      unit: "%",
      reasons: {
        no_data: NO_TOOL.ko,
        unreadable: { text: "안전장치를 정하는 설정 파일 가운데 읽지 못한 것이 있어 재지 않았습니다." },
      },
    },
  },
  S3: {
    en: {
      name: "Broken settings",
      good: "No broken user-editable settings found",
      why: "This checks settings-file syntax, skill headers, and link targets in the setup you edit yourself.",
      fix: "Fix broken settings",
      problem: "Found {value} in the settings checked.",
      prescription: "Fix the format or the wrong values in settings files that do not parse (JSON or TOML), add a header with name and description at the top of each SKILL.md, and remove links that point nowhere.",
      method: "Count of unparsable settings files, skills without a header, and links that point nowhere, in the setup you edit yourself. Files inside plugins and managed policy files are not counted.",
      evidence: "Unparsable settings files {unparsable} · skills without a header {noFrontmatter} · links that point nowhere {danglingLinks} · total {problems}",
      unit: "{value:problem|problems}",
    },
    ko: {
      name: "깨진 설정",
      good: "직접 고치는 설정에서 문제를 찾지 못함",
      why: "직접 고치는 설정에서 설정 파일의 형식, 스킬 머리말, 링크 대상을 확인합니다.",
      fix: "깨진 설정 고치기",
      problem: "점검한 설정에서 문제를 {value} 찾았습니다.",
      prescription: "풀리지 않는 설정 파일은 JSON이나 TOML 형식과 틀린 값을 바로잡고, 스킬은 SKILL.md 맨 위에 name과 description이 든 머리말을 넣고, 가리키는 곳이 없는 링크는 지우세요.",
      method: "사용자가 직접 고치는 셋팅에서 풀리지 않는 설정 파일, 머리말이 없는 스킬, 가리키는 곳이 없는 링크의 수입니다. 플러그인 안의 것과 관리 정책 파일은 세지 않습니다.",
      evidence: "풀리지 않는 설정 파일 {unparsable} · 머리말이 없는 스킬 {noFrontmatter} · 가리키는 곳이 없는 링크 {danglingLinks} · 합계 {problems}",
      unit: "개",
    },
  },
  S4: {
    en: {
      name: "Hook failures",
      good: "Hooks rarely fail",
      why: "When a hook fails, the check or automation you gave it may not complete. This rule tracks the share of hook runs that failed.",
      fix: "Fix failing hooks",
      problem: "{value} of hook runs failed.",
      prescription: "Open /hooks to see the registered hooks. If one still fails, run its command in a terminal to find why, and remove hooks you no longer use. If you already fixed or removed the hook that failed, there is nothing more to do.",
      method: "Share of hook runs in the scoring window that failed. Blocks that could be on purpose or a failure are counted as neither a run nor a failure. Past failures of a hook you fixed or removed count until they pass out of the scoring window.",
      evidence: "Failures {failures} · runs {runs} · blocks not classified {unclassifiedBlocks}",
      unit: "%",
      reasons: {
        no_data: { text: "There were no hook runs to include in the failure rate. Blocks that may have been on purpose are not included." },
        too_little: { text: "Fewer than 100 hook runs to include in the failure rate, so this was not measured." },
      },
    },
    ko: {
      name: "훅 실패",
      good: "훅 실패가 드묾",
      why: "훅이 실패하면 그 훅에 맡긴 확인이나 자동 작업이 제대로 되지 않을 수 있습니다. 이 항목은 훅 실행 가운데 실패한 몫을 봅니다.",
      fix: "실패하는 훅 고치기",
      problem: "훅 실행 가운데 {value}가 실패했습니다.",
      prescription: "/hooks에서 등록된 훅을 보고, 지금도 실패하는 훅이 있으면 그 명령을 터미널에서 직접 돌려 까닭을 찾으세요. 더 쓰지 않는 훅은 지우세요. 실패하던 훅을 이미 고쳤거나 지웠다면 더 할 일이 없습니다.",
      method: "점수 구간의 훅 실행 가운데 실패한 몫입니다. 일부러 막은 것인지 실패해서 막힌 것인지 가릴 수 없는 막음은 실행에도 실패에도 넣지 않습니다. 고치거나 지운 훅의 지난 실패도 점수 구간을 지날 때까지 셉니다.",
      evidence: "실패 {failures} · 실행 {runs} · 가리지 못한 막음 {unclassifiedBlocks}",
      unit: "%",
      reasons: {
        no_data: { text: "실패율에 넣을 훅 실행이 없습니다. 일부러 막은 것인지 가릴 수 없는 막음은 넣지 않습니다." },
        too_little: { text: "실패율에 넣을 훅 실행이 100번에 못 미쳐 재지 않았습니다." },
      },
    },
  },
  S5: {
    en: {
      name: "MCP connection failures",
      good: "MCP connection failures are uncommon",
      why: "When a server connection fails, calls to its tools may fail until a connection succeeds.",
      fix: "Fix MCP servers that fail to connect",
      problem: "{value} of sessions had a connection failure from an MCP server that is still on.",
      prescription: "Open /mcp to find the servers that fail to connect. Fix their settings, or remove or turn off the ones you do not use. Turning one off in /mcp applies only to the project you have open.",
      method: "Share of main sessions with responses in the scoring window that had a connection failure from a server that is still on in that project. Failures from servers that are now off or no longer in the settings are left out. Past failures of a server you fixed count until they pass out of the scoring window. Servers waiting for sign-in or still connecting are not failures.",
      evidence: "Sessions with a failure {failedSessions} · main sessions with responses {mainSessions} · servers turned on {enabledServers} · sessions left out because only servers that are now off or not in the settings failed {leftOutSessions}",
      unit: "%",
      reasons: {
        not_applicable: { text: "No MCP server is turned on." },
        unreadable: { text: "A settings file that decides which servers are on, or a place where servers are defined, could not be read." },
        no_data: { text: "No main session had responses in the scoring window." },
      },
    },
    ko: {
      name: "MCP 연결 실패",
      good: "MCP 연결 실패가 드묾",
      why: "서버 연결에 실패하면 다시 연결될 때까지 그 서버의 도구 호출도 실패할 수 있습니다.",
      fix: "연결에 실패하는 MCP 서버 고치기",
      problem: "응답이 있는 세션 가운데 {value}에서 지금 켜 둔 MCP 서버의 연결 실패가 있었습니다.",
      prescription: "/mcp에서 연결에 실패하는 서버를 찾아 설정을 고치거나, 쓰지 않는 서버는 지우거나 꺼 두세요. /mcp에서 끄면 지금 연 프로젝트에서만 꺼집니다.",
      method: "점수 구간에 응답이 있는 주 세션 가운데 그 프로젝트에서 지금도 켜 둔 서버의 연결 실패가 있었던 세션의 몫입니다. 지금 꺼 두었거나 설정에 없는 서버의 실패는 넣지 않습니다. 고친 서버의 지난 실패는 점수 구간을 지날 때까지 셉니다. 인증을 기다리거나 연결하는 중인 서버는 실패로 세지 않습니다.",
      evidence: "실패가 있었던 세션 {failedSessions} · 응답이 있는 주 세션 {mainSessions} · 켜져 있는 서버 {enabledServers} · 지금 꺼 두었거나 설정에 없는 서버만 실패해 뺀 세션 {leftOutSessions}",
      unit: "%",
      reasons: {
        not_applicable: { text: "켜져 있는 MCP 서버가 없습니다." },
        unreadable: { text: "서버의 켜짐을 정하는 설정 파일이나 서버를 찾는 곳 가운데 읽지 못한 것이 있습니다." },
        no_data: { text: "점수 구간에 응답이 있는 주 세션이 없습니다." },
      },
    },
  },
  S6: {
    en: {
      name: "Your own tools in steady use",
      good: "Uses the tools it set up, on many days",
      why: "This looks at whether the hooks, skills, and MCP servers you set up are actually used, on more than one day. Installing alone does not count. This tool's own skill and hook, and anything the host adds by itself, do not count either.",
      fix: "Use the tools you set up on more days",
      problem: "The tools you set up add up to {value}.",
      prescription: "Set up a hook, skill, or MCP server that fits your work, and use it on more days. Using one kind on 12 days, or two kinds on two or more days each, reaches full marks. Hooks count only in Claude Code.",
      method: "Kinds of tools you set up (hooks, skills, MCP servers) that were used on 2 or more days in the 30-day scoring window, plus 0.1 per additional day of use from day 3 through day 12, counting days with any of the three. With no kind used on 2 or more days, the total is 0. The total is capped at 2. Failed hooks and MCP calls do not count. For Claude skills a slash command alone is insufficient. A recorded Skill call needs a successful result. Claude Code shows all three kinds. Codex shows skills by commands that read the SKILL.md of an installed skill and show that skill's header in the output (it has no other sign of a skill in use, so reading it also counts; printing, searching for, copying, or checking the path does not, nor does a failed read) and MCP servers. Gemini CLI shows skills it activated (built-in skills aside) and MCP servers. Hooks whose owner cannot be told, hooks and MCP servers that are not set up or are turned off in the project where they ran, MCP servers whose tools are all denied there by permission rules, skills turned off in that project, and MCP calls that were declined, blocked, or cancelled are not counted. Whether something is on is read from your current settings.",
      evidence: "Days with hooks {hookDays} · days with skills {skillDays} · days with MCP servers {mcpDays} · days with any of them {setupDays} · kinds used on 2 or more days {steadyKinds} · hook runs with an unclear owner {ambiguousHookRuns} · hook runs with an unknown owner {unknownHookRuns}",
      unit: "{value:point|points} of 2",
      reasons: { no_data: NO_TOOL.en, incomplete: { word: "Not all read", text: "The records or the setup could not all be read, so some days of use may be missing. See the notices as well." } },
    },
    ko: {
      name: "손에 맞춘 도구를 꾸준히 씀",
      good: "직접 맞춘 도구를 여러 날 씀",
      why: "직접 맞춘 훅·스킬·MCP 서버를 실제로, 하루가 아니라 여러 날 쓰는지 봅니다. 깔아만 둔 것은 세지 않습니다. 이 도구 자신의 스킬과 훅, 프로그램이 스스로 붙인 것도 세지 않습니다.",
      fix: "맞춘 도구를 더 여러 날 쓰기",
      problem: "직접 맞춘 도구의 점수가 {value}입니다.",
      prescription: "일에 맞는 훅·스킬·MCP 서버를 맞추고 여러 날 쓰세요. 한 종류를 12일 이상 쓰거나, 두 종류를 각각 이틀 이상 쓰면 만점입니다. 훅은 Claude Code의 것만 셉니다.",
      method: "점수 구간 30일 가운데 직접 맞춘 도구(훅·스킬·MCP 서버)를 2일 이상 쓴 종류의 수에, 셋을 합쳐 쓴 날이 3일부터 12일까지 늘 때마다 하루에 0.1점씩 더합니다. 이틀 이상 쓴 종류가 없으면 0점입니다. 최대 2점입니다. 훅과 MCP는 성공한 기록만 셉니다. Claude 스킬은 슬래시 입력만으로 세지 않으며 호출이 기록된 경우에는 성공 결과를 확인합니다. Claude Code는 세 종류를 다 봅니다. Codex는 깔린 스킬의 SKILL.md를 읽고 출력에 그 스킬의 머리말이 나온 명령으로 스킬을 보고(달리 스킬을 쓴 표지가 없어 읽기만 한 것도 셉니다. 경로를 찍거나 찾거나 옮기거나 있는지만 본 것, 읽기에 실패한 것은 세지 않습니다) MCP 서버를 봅니다. Gemini CLI는 켠 스킬(내장 스킬은 뺌)과 MCP 서버를 봅니다. 주인을 가릴 수 없는 훅, 쓴 프로젝트의 설정에 없거나 꺼져 있는 훅과 MCP 서버, 거기서 권한 규칙이 도구를 모두 막은 MCP 서버, 쓴 프로젝트에서 꺼 둔 스킬, 거절했거나 막혔거나 취소한 MCP 호출은 세지 않습니다. 켜져 있는지는 지금 설정으로 봅니다.",
      evidence: "훅을 쓴 날 {hookDays} · 스킬을 쓴 날 {skillDays} · MCP 서버를 쓴 날 {mcpDays} · 하나라도 쓴 날 {setupDays} · 2일 이상 쓴 종류 {steadyKinds} · 주인이 모호한 훅 실행 {ambiguousHookRuns} · 주인을 모르는 훅 실행 {unknownHookRuns}",
      unit: "점/2",
      reasons: { no_data: NO_TOOL.ko, incomplete: { word: "다 읽지 못함", text: "기록이나 셋팅을 다 읽지 못해 쓴 날을 놓쳤을 수 있습니다. 알림도 함께 보세요." } },
    },
  },
};
