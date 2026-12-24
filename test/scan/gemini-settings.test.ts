// 제미나이 설정의 안전 설정 읽기(샌드박스, 셸 자동 허용)와 층 합치기를 시험한다. 값의 해석은 공개 소스 v0.68.0의 cli/src/config/sandboxConfig.ts·settingsSchema.ts·utils/deepMerge.ts를 따른다(설계 「0.4.0에서 정한 것」, 짝 검토 2차 필수 2·3)
import { describe, expect, it } from "vitest";
import { boundaryMarkersOf, contextFileNames, folderTrustOn, geminiSafetyOf, mcpFilterOf, skillsOffOf, type GeminiLayer } from "../../src/scan/gemini-settings.ts";

const sandboxOf = (...layers: Record<string, unknown>[]) => geminiSafetyOf(layers).sandbox;
const shellOf = (...layers: Record<string, unknown>[]) => geminiSafetyOf(layers).shellAutoApproved;
const read = (value: Record<string, unknown>): GeminiLayer => ({ value, known: true });
/** 있는데 읽지 못한 층 */
const LOCKED: GeminiLayer = { value: {}, known: false };

describe("geminiSafetyOf의 샌드박스", () => {
  it("참·거짓과 글을 제미나이처럼 읽는다. 글 false와 0과 빈 글은 끔, true와 1과 아는 명령 이름은 켬이다", () => {
    expect([sandboxOf({ tools: { sandbox: true } }), sandboxOf({ tools: { sandbox: false } }), sandboxOf({ tools: { sandbox: null } })]).toEqual([true, false, false]);
    expect(["false", "0", ""].map((value) => sandboxOf({ tools: { sandbox: value } }))).toEqual([false, false, false]);
    expect(["true", "1", "docker", "podman", "lxc"].map((value) => sandboxOf({ tools: { sandbox: value } }))).toEqual([true, true, true, true, true]);
    expect(sandboxOf({})).toBe(false);
  });

  it("운영 체제가 받는 명령만 켬이다. runsc는 Linux, windows-native는 Windows, sandbox-exec는 macOS에서만이고 그 밖에서는 모름이다(짝 검토 4차 필수 2)", () => {
    const on = (value: string, platform: NodeJS.Platform) => geminiSafetyOf([{ tools: { sandbox: value } }], platform).sandbox;
    expect([on("runsc", "linux"), on("runsc", "win32"), on("runsc", "darwin")]).toEqual([true, null, null]);
    expect([on("windows-native", "win32"), on("windows-native", "linux"), on("windows-native", "darwin")]).toEqual([true, null, null]);
    expect([on("sandbox-exec", "darwin"), on("sandbox-exec", "linux"), on("sandbox-exec", "win32")]).toEqual([true, null, null]);
    expect(geminiSafetyOf([{ tools: { sandbox: { enabled: true, command: "runsc" } } }], "win32").sandbox).toBeNull();
    expect([on("docker", "win32"), on("podman", "darwin"), on("lxc", "linux")]).toEqual([true, true, true]);
  });

  it("제미나이가 시작하지 못하는 값(모르는 명령, 대문자, 빈칸, 수)은 켬도 끔도 아닌 모름이다(짝 검토 3차 필수 4)", () => {
    expect(["not-a-sandbox", "FALSE", "Docker", "  ", " docker"].map((value) => sandboxOf({ tools: { sandbox: value } }))).toEqual([null, null, null, null, null]);
    expect(sandboxOf({ tools: { sandbox: 1 } })).toBeNull();
    expect(sandboxOf({ tools: { sandbox: { enabled: true, command: "bogus" } } })).toBeNull();
    // 모르는 값이면 도구 샌드박스가 켜져 있어도 모름이다(제미나이가 시작하지 못한다)
    expect(sandboxOf({ tools: { sandbox: "bogus" }, security: { toolSandboxing: true } })).toBeNull();
    // 꺼진 묶음의 명령은 보지 않는다
    expect(sandboxOf({ tools: { sandbox: { enabled: false, command: "bogus" } } })).toBe(false);
  });

  it("설정 묶음은 enabled가 참일 때만 켬이다. 층마다의 묶음은 합쳐서 본다", () => {
    expect(sandboxOf({ tools: { sandbox: { enabled: true, command: "docker" } } })).toBe(true);
    expect(sandboxOf({ tools: { sandbox: { enabled: false } } })).toBe(false);
    expect(sandboxOf({ tools: { sandbox: { command: "docker" } } })).toBe(false);
    // 아래 층이 켠 묶음에 위 층이 다른 칸만 더하면 켠 채로 남는다(묶음은 합친다)
    expect(sandboxOf({ tools: { sandbox: { enabled: true } } }, { tools: { sandbox: { networkAccess: false } } })).toBe(true);
    // 묶음이 아닌 값은 바꾼다
    expect(sandboxOf({ tools: { sandbox: { enabled: true } } }, { tools: { sandbox: false } })).toBe(false);
    expect(sandboxOf({ tools: { sandbox: false } }, { tools: { sandbox: { enabled: true } } })).toBe(true);
  });

  it("도구 샌드박스(security.toolSandboxing)가 켜져 있으면 tools.sandbox가 없어도 샌드박스가 있다", () => {
    expect(sandboxOf({ security: { toolSandboxing: true } })).toBe(true);
    expect(sandboxOf({ security: { toolSandboxing: true } }, { security: { toolSandboxing: false } })).toBe(false);
    expect(sandboxOf({ tools: { sandbox: false }, security: { toolSandboxing: true } })).toBe(true);
  });
});

describe("geminiSafetyOf의 셸 자동 허용", () => {
  it("tools.allowed는 합치지 않고 그 칸을 적은 마지막 층의 목록이 정한다", () => {
    expect(shellOf({ tools: { allowed: ["run_shell_command"] } }, { tools: { allowed: ["read_file"] } })).toBe(false);
    expect(shellOf({ tools: { allowed: ["read_file"] } }, { tools: { allowed: ["run_shell_command"] } })).toBe(true);
    expect(shellOf({ tools: { allowed: ["run_shell_command"] } }, { tools: { sandbox: false } })).toBe(true);
    expect(shellOf({ tools: { allowed: ["ShellTool"] } })).toBe(true);
  });

  it("인자가 붙은 셸 허용은 그 명령만 묻지 않으므로 통째로 허용한 것이 아니다", () => {
    expect(shellOf({ tools: { allowed: ["run_shell_command(git status)", "run_shell_command(npm test)"] } })).toBe(false);
    expect(shellOf({})).toBe(false);
  });

  it("승인 방식은 그 칸을 적은 마지막 층의 것이고, 정하지 않았으면 default다", () => {
    expect(geminiSafetyOf([{ general: { defaultApprovalMode: "plan" } }, { general: { defaultApprovalMode: "auto_edit" } }]).approvalMode).toBe("auto_edit");
    expect(geminiSafetyOf([{}]).approvalMode).toBe("default");
  });
});

describe("뒤의 층이 이기는 설정(짝 16차)", () => {
  const named = (fileName: unknown): GeminiLayer => read({ context: { fileName } });

  it("지침 이름은 적은 마지막 층의 것이다. 빈 글이나 빈 목록으로 덮으면 기본 이름만 남는다", () => {
    expect(contextFileNames([])).toEqual({ names: ["GEMINI.md"], sure: true });
    expect(contextFileNames([named("ON.md"), read({}), named([" OFF.md ", "", "GEMINI.md"])])).toEqual({ names: ["OFF.md", "GEMINI.md"], sure: true });
    expect(contextFileNames([named("ON.md"), read({ context: {} })])).toEqual({ names: ["ON.md", "GEMINI.md"], sure: true });
    for (const empty of ["", "  ", [], [""], null]) expect(contextFileNames([named("ON.md"), named(empty)]), JSON.stringify(empty)).toEqual({ names: ["GEMINI.md"], sure: true });
  });

  it("그 층보다 위의 층을 읽지 못했으면 덮었을 수 있어 기본 이름만 확실하다. 아래 층을 읽지 못한 것은 상관없다", () => {
    expect(contextFileNames([named("ON.md"), LOCKED])).toEqual({ names: ["GEMINI.md"], sure: false });
    expect(contextFileNames([named("ON.md"), LOCKED, read({})])).toEqual({ names: ["GEMINI.md"], sure: false });
    expect(contextFileNames([LOCKED, named("ON.md")])).toEqual({ names: ["ON.md", "GEMINI.md"], sure: true });
    expect(contextFileNames([LOCKED, read({})])).toEqual({ names: ["GEMINI.md"], sure: false });
  });

  it("경계 표지와 작업 폴더 신뢰도 같다. 모르는 경계는 가장 좁게(표지 없음) 잡는다", () => {
    const marked = (memoryBoundaryMarkers: unknown): GeminiLayer => read({ context: { memoryBoundaryMarkers } });
    expect(boundaryMarkersOf([read({})])).toEqual({ markers: [".git"], sure: true });
    expect(boundaryMarkersOf([marked(["a"]), marked([])])).toEqual({ markers: [], sure: true });
    expect(boundaryMarkersOf([marked(["a"]), LOCKED])).toEqual({ markers: [], sure: false });
    expect(boundaryMarkersOf([LOCKED, marked(["a"])])).toEqual({ markers: ["a"], sure: true });

    const trust = (enabled: unknown): GeminiLayer => read({ security: { folderTrust: { enabled } } });
    expect(folderTrustOn([])).toEqual({ on: true, sure: true });
    expect(folderTrustOn([trust(true), trust(false)])).toEqual({ on: false, sure: true });
    expect(folderTrustOn([trust(false), LOCKED])).toEqual({ on: false, sure: false });
    expect(folderTrustOn([LOCKED, trust(false)])).toEqual({ on: false, sure: true });
  });
});

describe("mcpFilterOf(짝 16차)", () => {
  const filter = (...layers: Record<string, unknown>[]) => mcpFilterOf(layers.map((mcp) => ({ mcp })));

  it("차단은 모든 층의 목록을 합친다. 뒤의 층이 다른 이름을 적어도 앞 층의 차단은 남는다", () => {
    expect(mcpFilterOf([{}, { mcp: null }])).toEqual({ allowed: null, excluded: [] });
    expect(filter({ excluded: ["docs"] }, {}, { excluded: ["other"] }, { excluded: "글" })).toEqual({ allowed: null, excluded: ["docs", "other"] });
    expect(filter({ excluded: ["docs"] }, { excluded: [] }).excluded).toEqual(["docs"]);
  });

  it("허용은 적은 층 모두에 든 이름만 남는다. 견줄 때 대소문자와 앞뒤 빈칸을 가리지 않는다", () => {
    expect(filter({ allowed: ["foo", "bar"] }, {}, { allowed: ["foo", "docs"] }).allowed).toEqual(["foo"]);
    expect(filter({ allowed: [" Docs"] }, { allowed: ["docs", "bar"] }).allowed).toEqual(["docs"]);
    expect(filter({ allowed: ["docs"] }).allowed).toEqual(["docs"]);
    expect(filter({ allowed: ["docs"] }, { allowed: [] }).allowed).toEqual([]);
  });

  it("남는 이름의 글자는 시스템 설정(마지막 층)이 적은 대로다. 연결할 때는 글자 그대로 견준다", () => {
    expect(filter({ allowed: ["docs"] }, { allowed: ["Docs"] }).allowed).toEqual(["Docs"]);
  });
});

describe("skillsOffOf(짝 16차)", () => {
  const off = (...layers: unknown[]) => skillsOffOf(layers.map((skills) => ({ skills })));

  it("이름마다 끈 것은 모든 층의 목록을 합친 것이고 소문자로 낸다. 통째로 끈 것은 적은 마지막 층이 정한다", () => {
    expect(skillsOffOf([{}])).toEqual({ all: false, names: [] });
    expect(off({ disabled: ["Reply", "b"] }, null, { disabled: ["a", 1, "b"] })).toEqual({ all: false, names: ["a", "b", "reply"] });
    expect([off({ enabled: false }).all, off({ enabled: false }, {}).all, off({ enabled: false }, { enabled: true }).all, off({ enabled: "false" }).all]).toEqual([true, true, false, false]);
  });
});
