// 정비 계획의 문장(항목마다 제목·바꾸는 것·영향 범위·되돌리는 법·자동으로 고칠 수 없는 까닭, 실행 알림)을 두 언어로 시험한다(「6단계 1부 계획 전 결정」 8번)
import { describe, expect, it } from "vitest";
import { RULE_COPY } from "../../src/core/copy/findings.ts";
import { slots } from "../../src/core/copy/format.ts";
import { parseCodexConfig } from "../../src/scan/codex-config.ts";
import { TUNE_COPY, tuneItemText, tuneNoticeText, workItemText, workNoticeText } from "../../src/tune/copy.ts";
import type { TuneBlock, TuneItem } from "../../src/tune/items.ts";
import type { TuneWork } from "../../src/tune/work.ts";

const FILE = "/home/u/.claude/settings.json";
const item = (input: Partial<TuneItem> = {}): TuneItem => ({
  id: "A1:claude-code:idle",
  unit: "A1",
  rule: "E5",
  tool: "claude-code",
  target: "idle",
  file: FILE,
  layer: "user",
  key: { kind: "json-entry", parent: "skillOverrides", name: "idle" },
  next: "off",
  impact: { unit: "A1", skills: { user: 1, project: 2, plugin: 0 } },
  blocked: null,
  ...input,
});
const BLOCKS: TuneBlock[] = ["on-elsewhere", "tied-elsewhere", "unverified-version", "file-missing", "file-unreadable", "not-regular", "byte-order-mark", "not-json-object", "parent-shape", "value-shape", "not-toml", "table-shape"];

describe("항목의 문장", () => {
  it("스킬 끄기는 무엇을, 어디를, 영향 범위, 되돌리는 법을 말한다. 지금 값이 없으면 정하지 않았다고 적는다", () => {
    expect(tuneItemText(item(), "ko")).toEqual({
      title: "안 쓰는 스킬 끄기: idle",
      change: `${FILE}의 skillOverrides에서 이름 "idle"의 값을 "off"로 바꿉니다(지금은 정하지 않음).`,
      impact: "이 이름으로 사용자 폴더의 스킬 1개, 프로젝트의 스킬 2개, 플러그인의 스킬 0개가 함께 꺼집니다. 이 PC의 모든 프로젝트에 듣습니다.",
      blocked: null,
      undo: "적용한 뒤 aq tune undo로 되돌릴 수 있습니다.",
    });
    expect(tuneItemText(item({ current: "on" }), "ko").change).toBe(`${FILE}의 skillOverrides에서 이름 "idle"의 값을 "off"로 바꿉니다(지금은 "on").`);
    expect(tuneItemText(item({ current: "on" }), "en").change).toBe(`In ${FILE}, set "idle" under skillOverrides to "off" (now "on").`);
  });

  it("플러그인 끄기, 서버 막기, 서버 끄기도 그 단위의 자리와 영향 범위를 말한다", () => {
    const a2 = tuneItemText(item({ unit: "A2", target: "p@m", key: { kind: "json-entry", parent: "enabledPlugins", name: "p@m" }, current: true, next: false, impact: { unit: "A2", skills: 3 } }), "ko");
    expect([a2.title, a2.change, a2.impact]).toEqual(["안 쓰는 플러그인 끄기: p@m", `${FILE}의 enabledPlugins에서 설치 ID "p@m"의 값을 false로 바꿉니다(지금은 true).`, "이 플러그인에는 스킬 3개만 들어 있습니다."]);
    const a3 = tuneItemText(item({ unit: "A3", target: "db", key: { kind: "json-list-add", parent: "deniedMcpServers", entry: { serverName: "db" } }, next: { serverName: "db" }, impact: { unit: "A3", sameName: { local: 1, project: 0, claudeAi: 2 } } }), "ko");
    expect([a3.title, a3.change, a3.impact]).toEqual(["안 쓰는 MCP 서버 막기: db", `${FILE}의 deniedMcpServers 목록에 { "serverName": "db" } 항목을 더합니다.`, "같은 이름의 로컬 범위 서버 1개, 프로젝트 범위 서버 0개, claude.ai 연결 2개도 함께 막힙니다. 이 PC에서 이 이름으로 정의된 서버 모두에 듣습니다."]);
    // 막아도 플러그인의 같은 서버가 이어지면 그것을 말한다(짝 19차)
    const again = item({ unit: "A3", target: "db", key: { kind: "json-list-add", parent: "deniedMcpServers", entry: { serverName: "db" } }, next: { serverName: "db" }, impact: { unit: "A3", sameName: { local: 1, project: 0, claudeAi: 2 }, standIns: ["plugin:p:db"] } });
    expect(tuneItemText(again, "ko").impact).toBe(`${a3.impact} 플러그인에도 같은 서버가 들어 있어, 이것만 막으면 플러그인의 서버(plugin:p:db)로 계속 이어집니다. 그것까지 막으려면 그 이름도 같은 목록에 더하세요.`);
    expect(tuneItemText(again, "en").impact).toMatch(/ A plugin also includes this same server, so with only this one blocked, it still connects through the plugin \(plugin:p:db\)\. To stop that too, add that name to the same list\.$/);
    const codexFile = "/home/u/.codex/config.toml";
    const a4 = tuneItemText(item({ unit: "A4", tool: "codex", target: "db", file: codexFile, key: { kind: "toml-table-key", table: "db", key: "enabled" }, next: false, impact: { unit: "A4", projects: 1 } }), "en");
    expect([a4.title, a4.change, a4.impact]).toEqual(["Turn off an unused Codex MCP server: db", `In ${codexFile}, set enabled = false where mcp_servers.db is already written (now not set).`, "It applies to all of Codex. 1 trusted project that redefines this server is turned off too unless it sets enabled."]);
  });

  it("자동으로 고칠 수 없는 항목은 그 까닭을 말하고 되돌리는 법은 없다", () => {
    const blocked = tuneItemText(item({ blocked: "not-json-object" }), "ko");
    expect([blocked.blocked, blocked.undo]).toEqual(["설정 파일이 표준 JSON이 아니어서(주석이 든 JSON도 그렇습니다) 자동으로 고치지 않습니다. 위에 적은 대로 직접 바꾸세요.", null]);
    // 잠깐 쥐여 있던 파일이면 다시 계획하는 것으로 풀린다
    expect(tuneItemText(item({ blocked: "file-unreadable" }), "ko").blocked).toBe("설정 파일을 지금 읽지 못해 자동으로 고치지 않습니다. 잠시 뒤 다시 계획하거나, 위에 적은 대로 직접 바꾸세요.");
    expect(tuneItemText(item({ blocked: "file-unreadable" }), "en").blocked).toBe("The settings file could not be read now, so it is not changed automatically. Plan again in a moment, or change it yourself as described above.");
    expect(tuneItemText(item({ blocked: "unverified-version" }), "ko").blocked).toBe("Claude Code의 버전이 이 도구가 확인한 범위 밖이라 자동으로 고치지 않습니다. 위에 적은 대로 직접 바꾸세요.");
    expect(tuneItemText(item({ blocked: "parent-shape" }), "en").blocked).toBe("skillOverrides in the settings file is not in the expected shape, so it is not changed automatically. Change it yourself as described above.");
  });

  it("사용자 설정에서 꺼도 꺼지지 않는 것은 켠 곳을, 다른 플러그인까지 영향을 받는 것은 그 영향을 말한다", () => {
    const blocked = (block: TuneBlock, input: Partial<TuneItem> = {}) => [tuneItemText(item({ ...input, blocked: block }), "ko").blocked, tuneItemText(item({ ...input, blocked: block }), "en").blocked];
    const plugin: Partial<TuneItem> = { unit: "A2", target: "p@m", key: { kind: "json-entry", parent: "enabledPlugins", name: "p@m" }, next: false, impact: { unit: "A2", skills: 3 } };
    const elsewhere = [
      "다른 설정이 켜고 있어서 사용자 설정에서 꺼도 그대로 켜져 있으므로 자동으로 고치지 않습니다. 켠 곳에서 직접 끄세요. 대개 프로젝트의 .claude/settings.json이나 .claude/settings.local.json입니다.",
      "Another setting turns this on, so it stays on even when your user settings turn it off, and it is not changed automatically. Turn it off yourself where it is turned on, usually .claude/settings.json or .claude/settings.local.json in a project.",
    ];
    expect(blocked("on-elsewhere", plugin)).toEqual(elsewhere);
    // 스킬은 폴더의 이름과 다른 이름으로도 켤 수 있다. 플러그인에는 그런 이름이 없다(짝 13차)
    expect(blocked("on-elsewhere")).toEqual([`${elsewhere[0]} 사용자 설정에 SKILL.md의 이름으로 켜 두었을 수도 있습니다.`, `${elsewhere[1]} It may also be turned on in your user settings under the name in its SKILL.md.`]);
    // 꺼지는 곳이 없으므로 함께 꺼진다고 하지 않는다. 이미 그 값이면 바꾼다고 하지 않는다(짝 12차)
    // 점검의 처방도 같은 자리를 말한다. 사용자 설정에서 이미 끈 스킬을 다시 거기서 끄라고만 하지 않는다(짝 14차)
    for (const lang of ["ko", "en"] as const) for (const text of [elsewhere[lang === "ko" ? 0 : 1]!, RULE_COPY.E5[lang].prescription]) expect(text).toMatch(/\.claude\/settings\.json(?:이나| or) \.claude\/settings\.local\.json/);
    const shown = (input: Partial<TuneItem>, lang: "ko" | "en") => { const { change, impact } = tuneItemText(item({ blocked: "on-elsewhere", ...input }), lang); return [change, impact]; };
    expect(shown({ current: "off" }, "ko")).toEqual([`${FILE}의 skillOverrides에서 이름 "idle"의 값은 이미 "off"입니다.`, "사용자 설정에서 꺼도 꺼지는 곳이 없습니다."]);
    expect(shown({ current: "off" }, "en")).toEqual([`In ${FILE}, "idle" under skillOverrides is already "off".`, "Turning it off in your user settings turns nothing off."]);
    expect(shown({}, "ko")).toEqual([tuneItemText(item(), "ko").change, "사용자 설정에서 꺼도 꺼지는 곳이 없습니다."]);
    // 다른 까닭으로 막힌 것은 직접 바꾸면 꺼진다. 영향 범위는 고칠 수 있는 항목과 같다
    for (const block of BLOCKS) if (block !== "on-elsewhere") expect(shown({ blocked: block }, "ko")[1], block).toBe(tuneItemText(item(), "ko").impact);
    expect(shown({ ...plugin, current: false }, "ko")).toEqual([`${FILE}의 enabledPlugins에서 설치 ID "p@m"의 값은 이미 false입니다.`, "이 플러그인에는 스킬 3개만 들어 있습니다."]);
    expect(shown({ ...plugin, current: false }, "en")[0]).toBe(`In ${FILE}, "p@m" under enabledPlugins is already false.`);
    expect(shown({ ...plugin, current: true }, "ko")[0]).toBe(`${FILE}의 enabledPlugins에서 설치 ID "p@m"의 값을 false로 바꿉니다(지금은 true).`);
    expect(blocked("tied-elsewhere")).toEqual([
      "이 플러그인을 끄면 다른 프로젝트의 플러그인(설치 ID가 같은 것이나 이 플러그인에 기대는 것)도 꺼지거나 돌지 않을 수 있어 자동으로 고치지 않습니다. 그래도 끄려면 위에 적은 대로 직접 바꾸세요.",
      "Turning this off can also turn off or break a plugin in another project (one with the same install ID, or one that depends on this plugin), so it is not changed automatically. If you still want it off, change it yourself as described above.",
    ]);
  });

  it("두 언어 모두 단위마다, 까닭마다 문장이 있고 마침표로 끝나며 채우지 않은 자리가 남지 않는다", () => {
    for (const lang of ["en", "ko"] as const) {
      expect(Object.keys(TUNE_COPY[lang].blocked).sort()).toEqual([...BLOCKS].sort());
      for (const block of BLOCKS) {
        const text = tuneItemText(item({ blocked: block }), lang).blocked!;
        expect(text, `${lang} ${block}`).toMatch(/[.!?]$/);
        expect(slots(text)).toEqual([]);
        // 계획의 문장은 앞에 적은 바꾸는 법을 가리킨다. 다른 설정이 켠 것은 바꿀 곳이 거기가 아니다. 되돌리기에서 그 말을 하면 다시 끄라는 뜻이 된다
        expect(text.includes(lang === "ko" ? "위에 적은 대로" : "as described above"), `${lang} ${block}`).toBe(block !== "on-elsewhere");
        const did = (kind: TuneWork["kind"]) => workItemText({ ...item(), state: "rejected", reason: block, before: { present: false }, after: { present: true, value: "off" } }, kind, lang);
        const undo = did("undo");
        expect(undo, `${lang} ${block}`).toMatch(lang === "ko" ? /않습니다\. 적용하기 전 값으로 직접 되돌리세요\.$/ : /automatically\. Change it back yourself to the value before the apply\.$/);
        expect(did("apply")).toBe(text);
      }
      for (const unit of ["A1", "A2", "A3", "A4"] as const) expect(TUNE_COPY[lang].title[unit]).toMatch(/: \{name\}$/);
    }
  });
});

describe("싣지 않은 지금 값", () => {
  it("지금 값이 예상한 꼴이 아닌 항목은 지금 값을 적지 않고 그 까닭을 말한다(6단계 1부 계획 리뷰 1차)", () => {
    const text = tuneItemText(item({ currentIs: "unexpected", blocked: "value-shape" }), "ko");
    expect(text.change).toBe(`${FILE}의 skillOverrides에서 이름 "idle"의 값을 "off"로 바꿉니다(지금은 예상하지 못한 값).`);
    expect([text.blocked, text.undo]).toEqual(["지금 값이 예상한 꼴이 아니라 자동으로 고치지 않습니다. 위에 적은 대로 직접 바꾸세요.", null]);
    expect(tuneItemText(item({ currentIs: "unexpected", blocked: "value-shape" }), "en").change).toBe(`In ${FILE}, set "idle" under skillOverrides to "off" (now an unexpected value).`);
  });

  it("보지 못한 지금 값을 정하지 않았다고 하지 않는다. 막힌 항목도 본 값은 적는다", () => {
    const change = (input: Partial<TuneItem>) => [tuneItemText(item(input), "ko").change, tuneItemText(item(input), "en").change].map((text) => /\(([^()]*)\)\.$/.exec(text)![1]);
    expect(change({ currentIs: "unknown", blocked: "file-unreadable" })).toEqual(["지금 값은 확인하지 못함", "its current value could not be read"]);
    expect(change({ current: "on", blocked: "unverified-version" })).toEqual(['지금은 "on"', 'now "on"']);
    expect(change({ blocked: "unverified-version" })).toEqual(["지금은 정하지 않음", "now not set"]);
  });
});

describe("설정 글의 이름(6단계 1부 구현 검증)", () => {
  const codexFile = "/home/u/.codex/config.toml";
  const a4 = (table: string, input: Partial<TuneItem> = {}) =>
    item({ unit: "A4", tool: "codex", target: table, file: codexFile, key: { kind: "toml-table-key", table, key: "enabled" }, next: false, impact: { unit: "A4", projects: 0 }, ...input });

  // 표를 새로 더하라는 말로 읽히면 안 된다. 인라인 표로 적은 서버에 같은 이름의 표를 더하면 설정 전체가 풀리지 않는다(짝 11차)
  it("TOML 표 이름은 맨 열쇠로 쓸 수 있으면 그대로 적고, 아니면 큰따옴표로 싸서 이스케이프한다. 적은 이름을 해석기에 넣으면 그 이름 하나가 나온다. 이미 적힌 곳에서 바꾸라고 한다", () => {
    expect(tuneItemText(a4("db.prod"), "ko").change).toBe(`${codexFile}에 이미 적힌 mcp_servers."db.prod"에서 enabled를 false로 바꿉니다(지금은 정하지 않음).`);
    expect(tuneItemText(a4("db.prod", { blocked: "table-shape" }), "en").blocked).toBe(
      'The [mcp_servers."db.prod"] table is not written as one multi-line table (it uses an inline table or dotted keys), so it is not changed automatically. Change it yourself as described above.',
    );
    expect(tuneItemText(a4("my_db-1"), "en").change).toBe(`In ${codexFile}, set enabled = false where mcp_servers.my_db-1 is already written (now not set).`);
    for (const name of ["db.prod", 'd"b', "a\\b", "d\tb", "데이터", "a b", "x\u007fy"]) {
      const header = /mcp_servers\.(.+)에서 enabled를/.exec(tuneItemText(a4(name), "ko").change)![1];
      const servers = parseCodexConfig(`[mcp_servers.${header}]\ncommand = "x"\n`)?.mcp_servers as Record<string, unknown> | undefined;
      expect(Object.keys(servers ?? {}), name).toEqual([name]);
    }
  });

  it("JSON의 이름은 JSON 문자열로 적는다. 보통 이름의 문장은 그대로다", () => {
    const a1 = item({ target: 'a"b', key: { kind: "json-entry", parent: "skillOverrides", name: 'a"b' } });
    expect(tuneItemText(a1, "ko").change).toBe(`${FILE}의 skillOverrides에서 이름 "a\\"b"의 값을 "off"로 바꿉니다(지금은 정하지 않음).`);
    const a3 = item({ unit: "A3", target: "a\\b", key: { kind: "json-list-add", parent: "deniedMcpServers", entry: { serverName: "a\\b" } }, next: { serverName: "a\\b" }, impact: { unit: "A3", sameName: { local: 0, project: 0, claudeAi: 0 } } });
    const entry = /목록에 (\{ .+ \}) 항목을/.exec(tuneItemText(a3, "ko").change)![1]!;
    expect(JSON.parse(entry)).toEqual({ serverName: "a\\b" });
    expect(tuneItemText(item(), "en").change).toBe(`In ${FILE}, set "idle" under skillOverrides to "off" (now not set).`);
  });
});

describe("되돌리기의 문장", () => {
  it("되돌리기에서 나올 수 있는 까닭과 알림은 계획·적용·확인을 다시 하라고 하지 않는다. 적용의 문장은 그대로고, 확인하라는 명령에는 그 작업의 번호를 적는다", () => {
    const REASONS = ["unreadable", "record-unsaved", "changed-before-write", "overwritten", "changed-after-write", "already-set", "changed-since-apply", "not-written", "interrupted", ...BLOCKS];
    const [undo, apply] = [{ kind: "undo", workId: "20261112T000000Z-0000ff" }, { kind: "apply", workId: "20261112T000000Z-0000ff" }] as const;
    const NOTICES = [{ kind: "overwritten", path: FILE }, { kind: "unread", path: FILE }, { kind: "record-unsaved", code: "EBUSY" }, { kind: "reconciled", count: 1 }, { kind: "new-session" }, { kind: "restart-codex" }] as const;
    const did = (reason: string, kind: TuneWork["kind"], lang: "en" | "ko") =>
      workItemText({ ...item(), state: (BLOCKS as readonly string[]).includes(reason) ? "rejected" : "not_applied", reason, before: { present: false }, after: { present: true, value: "off" } }, kind, lang);
    for (const [lang, wrong] of [["ko", /계획하|다시 적용|aq tune (plan|apply|verify)/], ["en", /[Pp]lan again|[Aa]pply it again|aq tune (plan|apply|verify)/]] as const) {
      for (const reason of REASONS) expect(did(reason, "undo", lang), `${lang} ${reason}`).not.toMatch(wrong);
      for (const notice of NOTICES) expect(workNoticeText(notice, undo, lang), `${lang} ${notice.kind}`).not.toMatch(wrong);
      for (const reason of ["changed-before-write", "overwritten"]) expect(did(reason, "apply", lang)).toMatch(wrong);
      for (const notice of NOTICES.slice(0, 2)) expect(workNoticeText(notice, apply, lang)).toContain(`aq tune verify ${apply.workId}`);
    }
  });
});

describe("실행 알림의 문장", () => {
  it("저장하지 않은 계획과 저장하지 못한 계획은 적용할 수 없다고 알린다", () => {
    expect(tuneNoticeText({ kind: "not_saved" }, "ko")).toBe("저장하지 않은 계획이라 적용할 수 없습니다. 적용하려면 --no-save 없이 다시 계획하세요.");
    expect(tuneNoticeText({ kind: "plan_unsaved", code: "EACCES" }, "ko")).toBe("상태 폴더에 계획을 쓰지 못해(EACCES) 적용할 수 없습니다.");
    expect(tuneNoticeText({ kind: "plan_unsaved", code: "EACCES" }, "en")).toBe("The plan could not be written to the state folder (EACCES), so it cannot be applied.");
  });

  it("읽지 못한 것은 자리를 셋까지 적고 나머지는 수로 적는다. 점검 결과에 나온다는 말은 기록에만 한다", () => {
    const paths = ["/a", "/b", "/c", "/d", "/e"];
    const plan = (count: number, lang: "en" | "ko") => tuneNoticeText({ kind: "setup_unread", tool: "codex", paths: paths.slice(0, count) }, lang);
    const verify = (count: number, lang: "en" | "ko") => workNoticeText({ kind: "unjudged", tool: "gemini", paths: paths.slice(0, count) }, { kind: "apply", workId: "w" }, lang);
    expect(plan(3, "ko")).toBe("Codex의 셋팅 가운데 없거나 읽지 못한 것이 있어(/a, /b, /c) 안 쓰는 것이 이 계획에서 빠졌을 수 있습니다. 읽을 수 있게 되면 다시 계획하세요.");
    expect(plan(4, "en")).toBe("Codex: some setup is missing or could not be read (/a, /b, /c and 1 more), so unused ones may be missing from this plan. Plan again once it can be read.");
    expect(verify(5, "ko")).toBe("Gemini CLI의 기록이나 셋팅 가운데 읽지 못한 것이 있어(/a, /b, /c 외 2개) 다른 설정 층에서도 꺼져 있는지 보지 못했습니다. 읽을 수 있게 되면 다시 확인하세요.");
    expect(verify(1, "en")).toBe("Gemini CLI: some records or setup could not be read (/a), so whether another settings layer turns it back on was not checked. Check again once they can be read.");
    expect(tuneNoticeText({ kind: "skills_unnamed", tool: "claude-code", paths: paths.slice(0, 1) }, "ko")).toBe("Claude Code의 스킬 가운데 이름을 읽지 못한 것이 있어(/a) 안 쓰는 스킬이나 그 스킬이 든 플러그인이 이 계획에서 빠졌을 수 있습니다. 그 SKILL.md를 읽을 수 있고 머리말이 `name: 이름` 꼴인지 보고 다시 계획하세요.");
    expect(tuneNoticeText({ kind: "plugins_unread", tool: "claude-code", plugins: ["a@m", "b@m", "c@m", "d@m"] }, "ko")).toBe("Claude Code에서 켜져 있는 플러그인 가운데 다 확인하지 못한 것이 있어(a@m, b@m, c@m 외 1개) 안 쓰는 스킬이나 플러그인이 이 계획에서 빠졌을 수 있습니다. 다시 계획해도 같으면 점검 결과에서 까닭을 보세요.");
    expect(tuneNoticeText({ kind: "state_broken", path: "/s/state.json" }, "ko")).toBe("상태 파일이 깨져(/s/state.json) 설치를 지켜본 기록 없이 계획했습니다. 안 쓰는 것이 이 계획에서 빠졌을 수 있습니다. 점검하면 상태 파일을 새로 시작하고, 지켜본 기록은 처음부터 다시 쌓입니다.");
    expect(tuneNoticeText({ kind: "impact_unread", paths: paths.slice(0, 2) }, "ko")).toBe("읽지 못한 기록이나 셋팅이 있어(/a, /b) 함께 꺼지는 것이 위에 적은 수보다 많을 수 있습니다.");
    expect(tuneNoticeText({ kind: "impact_unread", paths }, "en")).toContain("(/a, /b, /c and 2 more)");
    expect(tuneNoticeText({ kind: "unjudged", tool: "claude-code" }, "ko")).toBe("Claude Code의 기록 가운데 다 읽지 못한 것이 있어 안 쓰는 것이 이 계획에서 빠졌을 수 있습니다. 무엇인지는 점검 결과에 나옵니다.");
  });
});
