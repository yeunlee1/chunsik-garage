// 평가 결과의 규칙 하나에서 문장을 만드는 것을 본다. 분류와 상태에 따라 제목·설명·처방을 고르고, 잰 값과 단위, 못 잰 이유, 어떻게 쟀나, E6의 정보를 만든다(설계 11.5, 12.2, 13.1)
import { describe, expect, it } from "vitest";
import { UNJUDGED_COPY } from "../../src/core/copy/common.ts";
import { findingText, joinValue, RULE_COPY, ruleValueText, type FindingInput } from "../../src/core/copy/findings.ts";
import { STAGE_CONDITION_COPY } from "../../src/core/copy/next-grade.ts";
import type { ToolSafeguard } from "../../src/core/metrics/setup.ts";
import type { ResultToolValue, UnjudgedServer } from "../../src/core/result/assemble.ts";
import { RULES } from "../../src/core/rules.ts";

const toolValue = (input: Partial<ResultToolValue>): ResultToolValue => ({ tool: "claude-code", status: "scored", reason: null, value: 0.5, score: 0.5, evidence: {}, candidates: [], observed: "measured", ...input });
const finding = (ruleId: FindingInput["ruleId"], input: Partial<FindingInput>): FindingInput => ({ ruleId, axis: "efficiency", kind: "share", weight: 2, status: "scored", reason: null, value: 0.5, score: 0.5, category: "average", severity: null, gain: null, evidence: {}, tools: [], candidates: [], ...input });
const NONE = { safeguards: [], unjudgedServers: [] };
const E5_EVIDENCE = { enabled: 6, judgeable: 3, judged: 1, structural: 3, unused: 1, used: 0 };

describe("규칙 문구 표", () => {
  it("규칙 스물셋을 규칙 표의 차례로 담는다", () => {
    expect(Object.keys(RULE_COPY)).toEqual(RULES.map((spec) => spec.id));
  });
});

describe("잰 값과 단위", () => {
  it("%는 붙여 쓰고 그 밖의 단위는 영어만 띄어 쓴다", () => {
    expect(joinValue("96", "%", "en")).toBe("96%");
    expect(joinValue("0.4", "per session", "en")).toBe("0.4 per session");
    expect(joinValue("0.4", "회/세션", "ko")).toBe("0.4회/세션");
  });

  it("영어 단위는 보이는 수가 1이면 단수다", () => {
    const one = finding("S3", { axis: "setup", kind: "count", value: 1, category: "repair", evidence: { danglingLinks: 1, noFrontmatter: 0, problems: 1, unparsable: 0 } });
    expect(findingText(one, NONE, "en")).toMatchObject({ value: "1", unit: "problem" });
    expect(findingText({ ...one, value: 2 }, NONE, "en")).toMatchObject({ value: "2", unit: "problems" });
    expect(findingText(one, NONE, "ko")).toMatchObject({ value: "1", unit: "개" });
  });

  it("횟수의 영어 단위도 보이는 수로 가른다. 반올림해서 1로 보이면 단수다", () => {
    const i3 = (value: number) => findingText(finding("I3", { axis: "intensity", kind: "rate", value, category: "average", evidence: { humanRequests: 100, toolCalls: 100 } }), NONE, "en");
    expect(i3(1)).toMatchObject({ value: "1", unit: "call per request" });
    expect(i3(0.96)).toMatchObject({ value: "1", unit: "call per request" });
    expect(i3(1.1)).toMatchObject({ value: "1.1", unit: "calls per request" });
    expect(i3(0.94)).toMatchObject({ value: "0.9", unit: "calls per request" });
  });

  it("규칙의 0점·만점 기준은 반올림하지 않고 그 값 그대로 적는다. 규칙 스물셋의 기준을 다시 읽으면 규칙 표의 값이다(짝 3차 필수 3번)", () => {
    expect(ruleValueText("E7", 0.15, "ko")).toBe("0.15회/요청");
    expect(ruleValueText("E7", 0.02, "ko")).toBe("0.02회/요청");
    expect(ruleValueText("E7", 0.15, "en")).toBe("0.15 stops per request");
    for (const spec of RULES) {
      for (const mark of [spec.zeroAt, spec.fullAt]) {
        const shown = Number(ruleValueText(spec.id, mark, "en").match(/^[\d,.]+/)![0].replaceAll(",", ""));
        expect(shown, `${spec.id} ${mark}`).toBeCloseTo(spec.kind === "share" ? mark * 100 : mark, 9);
      }
    }
  });

  it("기준에 소수 둘째 자리가 있는 규칙(E7)은 잰 값도 둘째 자리까지 적어, 지금 값과 기준을 견줄 수 있다", () => {
    const e7 = (value: number) => findingText(finding("E7", { kind: "rate", value, category: "repair", evidence: { denied: 1, interruptedTurns: 1, lengthStops: 1, humanRequests: 100 } }), NONE, "ko");
    expect(e7(0.16)).toMatchObject({ value: "0.16", unit: "회/요청" });
    expect(e7(0.15)).toMatchObject({ value: "0.15" });
    expect(e7(0.03)).toMatchObject({ value: "0.03" });
    expect(ruleValueText("E7", 0.155, "ko")).toBe("0.16회/요청");
    // 다른 규칙은 그대로 소수 한 자리다
    expect(ruleValueText("E3", 0.25, "ko")).toBe(`0.3${RULE_COPY.E3.ko.unit}`);
  });
});

describe("분류마다의 문장", () => {
  const cache = toolValue({ value: 0.96, score: 1, evidence: { cacheRead: 1200, cacheWrite: 20, input: 30 } });

  it("잘하고 있는 것은 잘하는 것을 제목으로, 왜 좋은지를 설명으로 하고 처방이 없다", () => {
    const text = findingText(finding("E1", { value: 0.96, score: 1, category: "strength", tools: [cache] }), NONE, "ko");
    expect(text).toEqual({
      name: "캐시 적중",
      title: "같은 내용을 다시 계산시키지 않음",
      value: "96",
      unit: "%",
      reason: null,
      description: RULE_COPY.E1.ko.why,
      prescription: null,
      method: [RULE_COPY.E1.ko.method, "Claude Code: 96% · 캐시 읽기 1,200 · 입력 30 · 캐시 쓰기 20 (토큰)"],
      notes: [],
    });
  });

  it("보통은 규칙 이름을 제목으로 하고 처방을 붙인다", () => {
    const text = findingText(finding("E1", { value: 0.75, category: "average", tools: [cache] }), NONE, "en");
    expect(text).toMatchObject({ title: "Cache hits", description: RULE_COPY.E1.en.why, prescription: RULE_COPY.E1.en.prescription });
  });

  it("정비할 것은 할 일을 제목으로, 잰 값을 끼운 문제를 설명으로 한다", () => {
    const text = findingText(finding("E1", { value: 0.4, score: 0, category: "repair", severity: "critical", gain: 9, tools: [toolValue({ value: 0.4, score: 0, evidence: { cacheRead: 40, cacheWrite: 10, input: 50 } })] }), NONE, "ko");
    expect(text).toMatchObject({ title: "세션의 앞부분을 자주 바꾸지 않기", value: "40", unit: "%", description: "입력 가운데 캐시에서 읽은 몫이 40%입니다.", prescription: RULE_COPY.E1.ko.prescription });
  });

  it("잴 수 없음은 이유의 낱말과 설명을 내고 값과 처방이 없다. 규칙이 따로 쓴 설명이 있으면 그것이다", () => {
    const tooLittle = findingText(finding("E2", { status: "unmeasured", reason: "too_little", value: null, score: null, category: "unmeasured", tools: [toolValue({ status: "unmeasured", reason: "too_little", value: null, score: null, evidence: { errors: 1, results: 12 } })] }), NONE, "ko");
    expect(tooLittle).toMatchObject({ title: "도구 오류", value: null, unit: null, reason: "기록이 적음", description: "도구 결과가 50개에 못 미쳐 재지 않았습니다.", prescription: null });
    expect(tooLittle.method).toEqual([RULE_COPY.E2.ko.method, "Claude Code: 잴 수 없음(기록이 적음) · 오류 1 · 도구 결과 12"]);
    const unsupported = findingText(finding("E1", { status: "unmeasured", reason: "unsupported", value: null, score: null, category: "unmeasured", tools: [toolValue({ status: "unmeasured", reason: "unsupported", value: null, score: null, evidence: { cacheRead: null, cacheWrite: null, input: null } })] }), NONE, "en");
    expect(unsupported).toMatchObject({ reason: "Not recorded", description: "This tool or record format does not record what this rule needs." });
    expect(unsupported.method[1]).toBe("Claude Code: not measured (Not recorded) · Cache reads — · input — · cache writes — (tokens)");
    // S6은 셋팅을 다 읽지 못해도 못 잰다. 기록 탓이라고만 하지 않는다(짝 12차)
    const setup = (["ko", "en"] as const).map((lang) => findingText(finding("S6", { status: "unmeasured", reason: "incomplete", value: null, score: null, category: "unmeasured", tools: [] }), NONE, lang));
    expect(setup.map(({ reason, description }) => [reason, description])).toEqual([
      ["다 읽지 못함", "기록이나 셋팅을 다 읽지 못해 쓴 날을 놓쳤을 수 있습니다. 알림도 함께 보세요."],
      ["Not all read", "The records or the setup could not all be read, so some days of use may be missing. See the notices as well."],
    ]);
  });

  it("E4의 기록 없음은 지침이 없다고 하지 않는다", () => {
    const text = findingText(finding("E4", { kind: "amount", status: "unmeasured", reason: "no_data", value: null, score: null, category: "unmeasured", tools: [toolValue({ status: "unmeasured", reason: "no_data", value: null, score: null, evidence: { sampledSessions: 0, skippedSessions: 4 } })] }), NONE, "ko");
    expect(text.reason).toBe("크기가 기록되지 않음");
    expect(text.description).toBe("기록에서 지침 크기를 찾지 못했습니다. 세션을 시작할 때의 입력 정보(지침 포함)를 기록에 남기지 않는 실행 방식이 있습니다.");
    expect(text.method[1]).toBe("Claude Code: 잴 수 없음(크기가 기록되지 않음) · 표본에 넣은 세션 0 · 지침 크기가 기록에 남지 않은 세션 4");
  });

  it("합침 규칙은 근거 숫자를 한 줄로 내고, 도구별 값이 없는 도구별 규칙은 계산식만 낸다", () => {
    const s1 = findingText(finding("S1", { axis: "setup", value: 1, score: 1, category: "strength", evidence: { tools: 1, withInstructions: 1, unreadTools: 0 } }), NONE, "ko");
    expect(s1.method).toEqual([RULE_COPY.S1.ko.method, "전역 지침이 있는 도구 1 · 잰 도구 1 · 지침을 읽지 못해 뺀 도구 0"]);
    const noTool = findingText(finding("E1", { status: "unmeasured", reason: "no_data", value: null, score: null, category: "unmeasured" }), NONE, "ko");
    expect(noTool).toMatchObject({ reason: "기록 없음", description: "점수 구간에 입력 토큰이 기록되지 않았습니다." });
    expect(noTool.method).toEqual([RULE_COPY.E1.ko.method]);
  });
});

describe("못 잰 도구의 정비 후보(설계 11.5)", () => {
  it("규칙을 못 쟀는데 후보가 있으면 비율을 못 낸 까닭과 정리할 수 있는 수를 함께 말한다", () => {
    const value = toolValue({ status: "unmeasured", reason: "too_little", value: null, score: null, evidence: E5_EVIDENCE, candidates: ["c1", "c2"] });
    const e5 = finding("E5", { status: "unmeasured", reason: "too_little", value: null, score: null, category: "repair", severity: "info", tools: [value], candidates: ["c1", "c2"] });
    expect(findingText(e5, NONE, "ko")).toMatchObject({
      title: "안 쓰는 스킬 끄기",
      value: null,
      reason: "가릴 수 있는 것이 적음",
      description: "쓰는지 가릴 수 있는 스킬이 3개뿐이어서 안 쓰는 비율은 내지 않았습니다. 정리할 수 있는 것은 2개 찾았습니다.",
      prescription: RULE_COPY.E5.ko.prescription,
    });
    const e6 = { ...e5, ruleId: "E6" as const, tools: [{ ...value, evidence: { ...E5_EVIDENCE, judgeable: 1 } }] };
    expect(findingText(e6, NONE, "ko").description).toBe("쓰는지 가릴 수 있는 MCP 서버가 1개뿐이어서 안 쓰는 비율은 내지 않았습니다. 정리할 수 있는 것은 2개 찾았습니다.");
    const watching = { ...e5, reason: "watching" as const, tools: [{ ...value, reason: "watching" as const }] };
    expect(findingText(watching, NONE, "ko")).toMatchObject({
      reason: "지켜보는 중",
      description: "아직 지켜보는 중인 것이 있어 안 쓰는 비율은 내지 않았습니다. 안 쓰는 것으로 확인된 것 가운데 2개는 지금 정리할 수 있습니다.",
    });
    expect(findingText(e5, NONE, "en").description).toBe("Only 3 skills are eligible for use assessment, so the unused share was not calculated. Found 2 that can be cleaned up.");
  });

  it("규칙은 다른 도구로 쟀으면 평소 설명 뒤에 후보가 나온 도구의 몫을 붙인다", () => {
    const measured = toolValue({ value: 0.1, score: 1, evidence: { ...E5_EVIDENCE, judgeable: 10, judged: 10, unused: 1, used: 9 } });
    const other = toolValue({ status: "unmeasured", reason: "too_little", value: null, score: null, evidence: E5_EVIDENCE, candidates: ["c1", "c2"] });
    const e5 = finding("E5", { value: 0.1, score: 1, category: "repair", severity: "info", tools: [measured, other], candidates: ["c1", "c2"] });
    expect(findingText(e5, NONE, "ko").description).toBe("쓰는지 판정된 스킬 가운데 10%는 쓰지 않은 것으로 확인됐습니다. Claude Code는 쓰는지 가릴 수 있는 것이 3개뿐이어서 비율을 내지 않았지만 정리할 수 있는 것이 2개 있습니다.");
    const watching = { ...e5, tools: [measured, { ...other, reason: "watching" as const }] };
    expect(findingText(watching, NONE, "ko").description).toBe("쓰는지 판정된 스킬 가운데 10%는 쓰지 않은 것으로 확인됐습니다. Claude Code는 아직 지켜보는 중인 것이 있어 비율을 내지 않았지만 안 쓰는 것으로 확인된 것 가운데 2개는 지금 정리할 수 있습니다.");
  });
});

describe("규칙마다 덧붙는 것", () => {
  it("안전장치(S2)의 어떻게 쟀나에 도구마다 인정된 조건을 적는다", () => {
    const s2 = finding("S2", { axis: "setup", value: 1, score: 1, category: "strength", evidence: { guarded: 1, tools: 1 } });
    const line = (guardHook: boolean | null, permissionChecks: boolean | null) => findingText(s2, { safeguards: [{ tool: "claude-code", guardHook, permissionChecks }], unjudgedServers: [] }, "ko").method[2];
    expect(line(true, false)).toBe("Claude Code: 셸 명령을 덮는 도구 실행 전 확인 훅이 있음");
    expect(line(false, true)).toBe("Claude Code: 기본 모드가 권한 우회가 아님");
    expect(line(true, true)).toBe("Claude Code: 기본 모드가 권한 우회가 아니고 셸 명령을 덮는 확인 훅도 있음");
    expect(line(false, false)).toBe("Claude Code: 안전장치 없음(권한 우회 모드이고 셸 명령을 덮는 확인 훅이 없음)");
    expect(line(null, true)).toBe("Claude Code: 안전장치를 정하는 설정 파일을 읽지 못해 빼고 쟀음");
  });

  it("Codex의 안전장치 줄은 승인 없음과 샌드박스 전면 해제를 함께 쓰는 곳이 있는지로 적는다(설계 「5단계 4부 계획 전 결정」 6번)", () => {
    const s2 = finding("S2", { axis: "setup", value: 0.5, score: 0.5, category: "repair", evidence: { guarded: 1, tools: 2, unreadTools: 0 } });
    const line = (permissionChecks: boolean | null) => findingText(s2, { safeguards: [{ tool: "codex", guardHook: permissionChecks === null ? null : false, permissionChecks }], unjudgedServers: [] }, "ko").method.at(-1);
    expect(line(true)).toBe("Codex: 승인 없음과 샌드박스 전면 해제를 함께 쓰는 곳이 없음");
    expect(line(false)).toBe("Codex: 안전장치 없음(승인 없음과 샌드박스 전면 해제를 함께 쓰는 곳이 있음)");
    expect(line(null)).toBe("Codex: 안전장치를 정하는 설정 파일을 읽지 못해 빼고 쟀음");
    // 제미나이도 확인 훅이 아니라 셸 자동 허용과 샌드박스로 본다(설계 「0.4.0에서 정한 것」)
    const gemini = (permissionChecks: boolean | null) => findingText(s2, { safeguards: [{ tool: "gemini", guardHook: permissionChecks === null ? null : false, permissionChecks }], unjudgedServers: [] }, "ko").method.at(-1);
    expect(gemini(true)).toBe("Gemini CLI: 셸 명령을 묻지 않고 실행하게 두면서 샌드박스를 끈 곳이 없음");
    expect(gemini(false)).toBe("Gemini CLI: 안전장치 없음(셸 명령을 묻지 않고 실행하게 두면서 샌드박스를 끈 곳이 있음)");
    expect(gemini(null)).toBe("Gemini CLI: 안전장치를 정하는 설정 파일을 읽지 못해 빼고 쟀음");
  });

  it("S2의 설명은 안전장치가 없는 도구의 이름과 천장을 적고, 드물게 쓴 도구가 빠져도 100%로 보이지 않는다", () => {
    const s2 = finding("S2", { axis: "setup", value: 2400 / 2401, score: 2400 / 2401, category: "repair", severity: "info", evidence: { guarded: 1, tools: 2, unreadTools: 0 } });
    const guarded: ToolSafeguard = { tool: "claude-code", guardHook: false, permissionChecks: true };
    const none = (tool: ToolSafeguard["tool"]): ToolSafeguard => ({ tool, guardHook: false, permissionChecks: false });
    const text = (lang: "en" | "ko", ...safeguards: ToolSafeguard[]) => findingText(s2, { safeguards, unjudgedServers: [] }, lang);
    expect(text("ko", guarded, none("codex"))).toMatchObject({ value: "99.9", description: "측정한 응답 중 안전장치가 있는 도구의 비중은 99.9%입니다. Codex는 묻지 않고 셸 명령을 실행할 수 있습니다. 모든 도구에 안전장치를 두어야 AQ가 90점 이상이 될 수 있습니다." });
    expect(text("en", guarded, none("codex")).description).toBe("Tools with a safeguard account for 99.9% of measured responses. Codex can run shell commands without asking first. AQ stays below 90 until every tool has a safeguard.");
    expect(text("ko", none("gemini"), none("codex")).description).toContain("Codex·Gemini CLI는 묻지 않고");
    // 읽지 못해 모르는 도구는 안전장치가 없다고 적지 않는다
    expect(text("ko", { tool: "codex", guardHook: null, permissionChecks: null }).description).toBe("측정한 응답 중 안전장치가 있는 도구의 비중은 99.9%입니다. 묻지 않고 셸 명령을 실행할 수 있는 도구가 있습니다.");
  });

  it("S2의 처방은 안전장치가 없는 도구마다의 문장을 도구의 차례로 한 줄씩 적는다", () => {
    const s2 = finding("S2", { axis: "setup", value: 0, score: 0, category: "repair", evidence: { guarded: 0, tools: 2, unreadTools: 0 } });
    const prescription = (safeguards: ToolSafeguard[]) => findingText(s2, { safeguards, unjudgedServers: [] }, "ko").prescription;
    const byTool = RULE_COPY.S2.ko.prescriptionByTool!;
    const none = (tool: ToolSafeguard["tool"]): ToolSafeguard => ({ tool, guardHook: false, permissionChecks: false });
    expect(prescription([none("claude-code"), { tool: "codex", guardHook: false, permissionChecks: true }])).toBe(byTool["claude-code"]);
    expect(prescription([{ tool: "claude-code", guardHook: true, permissionChecks: false }, none("codex")])).toBe(byTool.codex);
    expect(prescription([none("codex"), none("claude-code")])).toBe(`${byTool["claude-code"]}\n${byTool.codex}`);
    // 읽지 못해 뺀 도구는 처방에 넣지 않는다
    expect(prescription([none("claude-code"), { tool: "codex", guardHook: null, permissionChecks: null }])).toBe(byTool["claude-code"]);
    expect(prescription([none("gemini"), none("codex")])).toBe(`${byTool.codex}\n${byTool.gemini}`);
    expect(byTool.gemini).toBe("Gemini CLI에서 tools.allowed에서 run_shell_command를 빼거나 샌드박스(tools.sandbox)를 켜세요. 사용자 설정, 시스템 설정, 신뢰한 프로젝트의 설정을 모두 봅니다.");
    expect(byTool.codex).toBe("Codex에서 승인 정책을 never로 두려면 샌드박스를 전면 해제(danger-full-access)하지 마세요. 전면 해제가 필요하면 승인 정책을 on-request로 두세요. 사용자 config.toml과 신뢰한 프로젝트의 설정을 모두 봅니다.");
    for (const lang of ["en", "ko"] as const) {
      const texts = RULE_COPY.S2[lang].prescriptionByTool!;
      expect(Object.keys(texts).sort()).toEqual(["claude-code", "codex", "gemini"]);
      for (const text of Object.values(texts)) expect(text, `${lang}: ${text}`).toMatch(/[.!?]$/);
    }
  });

  it("E6의 처방은 정비 후보가 나온 도구마다 그 도구의 끄는 법을 도구의 차례로 한 줄씩 적는다. 후보가 나온 도구가 없으면 두 도구에 맞는 문장이다(「6단계 1부 계획 전 결정」 8번)", () => {
    const e6 = (tools: ResultToolValue[]) => findingText(finding("E6", { value: 0.5, score: 0.5, category: "repair", tools }), NONE, "ko").prescription;
    const byTool = RULE_COPY.E6.ko.prescriptionByTool!;
    expect(e6([toolValue({ candidates: ["A3:claude-code:db"] }), toolValue({ tool: "codex" })])).toBe(byTool["claude-code"]);
    expect(e6([toolValue({}), toolValue({ tool: "codex", candidates: ["A4:codex:db"] })])).toBe(byTool.codex);
    expect(e6([toolValue({ tool: "codex", candidates: ["A4:codex:db"] }), toolValue({ candidates: ["A3:claude-code:db"] })])).toBe(`${byTool["claude-code"]}\n${byTool.codex}`);
    expect(e6([toolValue({}), toolValue({ tool: "codex" })])).toBe(RULE_COPY.E6.ko.prescription);
    expect(byTool["claude-code"]).toBe('Claude Code에서는 부르지 않는 서버를 사용자 설정(설정 폴더의 settings.json, 기본은 ~/.claude/settings.json)의 deniedMcpServers 목록에 { "serverName": "<이름>" }으로 더해 막으세요. 플러그인에 든 서버는 plugin:<플러그인>:<서버>로 적습니다. /mcp에서 끄면 지금 연 프로젝트에서만 꺼집니다.');
    expect(byTool.codex).toBe("Codex에서는 부르지 않는 서버를 사용자 config.toml의 [mcp_servers.<이름>]에 enabled = false를 적어 끄세요. 프로젝트의 .codex/config.toml이 더했거나 켠 서버는 그 파일에서 끄세요. 바꾼 뒤에는 Codex를 다시 시작해야 합니다.");
    expect(RULE_COPY.E6.ko.prescription).toBe("부르지 않는 서버는 끄세요. Claude Code에서는 사용자 설정의 deniedMcpServers 목록에 더하고(플러그인에 든 서버는 plugin:<플러그인>:<서버>로 적음), Codex에서는 config.toml에 enabled = false를 적습니다.");
    for (const lang of ["en", "ko"] as const) {
      const texts = RULE_COPY.E6[lang].prescriptionByTool!;
      expect(Object.keys(texts).sort()).toEqual(["claude-code", "codex"]);
      for (const text of [...Object.values(texts), RULE_COPY.E6[lang].prescription]) expect(text, `${lang}: ${text}`).toMatch(/[.!?]$/);
    }
  });

  it("S1·F3·E3·E4·F1의 처방은 그 규칙에서 모자란 도구마다 그 도구의 파일과 명령을 도구의 차례로 한 줄씩 적는다", () => {
    const byTool = (ruleId: "S1" | "F3" | "E3" | "E4" | "F1") => RULE_COPY[ruleId].ko.prescriptionByTool!;
    const s1 = (missingGlobal: readonly ("claude-code" | "codex" | "gemini")[]) => findingText(finding("S1", { axis: "setup", category: "repair" }), { ...NONE, missingGlobal }, "ko").prescription;
    expect(s1(["codex"])).toBe(byTool("S1").codex);
    expect(s1(["gemini", "claude-code"])).toBe(`${byTool("S1")["claude-code"]}\n${byTool("S1").gemini}`);
    // 화면에 이름을 드는 프로젝트의 도구만 본다. 하루 쓴 프로젝트(a)의 Claude Code는 처방에 넣지 않는다
    // Codex는 프로젝트에 AGENTS.override.md가 있으면(비어 있어도) AGENTS.md를 보지 않는다. 그 말이 없으면 안내대로 해도 점수가 그대로다
    for (const lang of ["en", "ko"] as const) for (const ruleId of ["S1", "F3"] as const) expect(RULE_COPY[ruleId][lang].prescriptionByTool!.codex, `${ruleId} ${lang}`).toContain("AGENTS.override.md");
    // 프로젝트 지침을 아예 싣지 않는 설정도 적는다
    for (const lang of ["en", "ko"] as const) expect(RULE_COPY.F3[lang].prescriptionByTool!.codex, lang).toContain("project_doc_max_bytes");
    const project = (name: string, days: number, ...tools: ("claude-code" | "codex" | "gemini")[]) => ({ normRoot: `/w/${name}`, name, tools, days });
    const f3 = (...missingInstructions: ReturnType<typeof project>[]) => findingText(finding("F3", { axis: "fit", category: "repair" }), { ...NONE, missingInstructions }, "ko").prescription;
    expect(f3(project("main", 9, "codex"), project("a", 1, "claude-code"))).toBe(byTool("F3").codex);
    expect(f3(project("main", 9, "gemini"), project("b", 4, "claude-code", "gemini"))).toBe(`${byTool("F3")["claude-code"]}\n${byTool("F3").gemini}`);
    // 도구별 규칙은 만점이 아닌 도구만 가리킨다. 재지 못한 도구는 가리키지 않는다
    for (const ruleId of ["E3", "E4", "F1"] as const) {
      const text = (tools: ResultToolValue[]) => findingText(finding(ruleId, { category: "repair", tools }), NONE, "ko").prescription;
      expect(text([toolValue({ score: 1 }), toolValue({ tool: "codex", score: 0.2 })])).toBe(byTool(ruleId).codex);
      expect(text([toolValue({ score: 0.9 }), toolValue({ tool: "codex", score: 0 })])).toBe(`${byTool(ruleId)["claude-code"]}\n${byTool(ruleId).codex}`);
      expect(text([toolValue({ score: 0.4 }), toolValue({ tool: "codex", status: "unmeasured", reason: "too_little", value: null, score: null })])).toBe(byTool(ruleId)["claude-code"]);
    }
  });

  it("도구마다의 처방은 두 언어의 도구가 같고, 다른 도구의 파일이나 명령을 섞지 않으며, 도구를 가리지 않는 처방에는 한 도구의 것이 없다", () => {
    const tools = Object.fromEntries(RULES.flatMap(({ id }) => (RULE_COPY[id].en.prescriptionByTool === undefined ? [] : [[id, Object.keys(RULE_COPY[id].en.prescriptionByTool!)]])));
    expect(tools).toEqual({ S1: ["claude-code", "codex", "gemini"], S2: ["claude-code", "codex", "gemini"], E3: ["claude-code", "codex"], E4: ["claude-code", "codex"], E6: ["claude-code", "codex"], F1: ["claude-code", "codex"], F3: ["claude-code", "codex", "gemini"] });
    const claudeOnly = /CLAUDE\.md|\.claude\b|\/effort|\/clear/;
    for (const id of Object.keys(tools) as (keyof typeof RULE_COPY)[]) {
      for (const lang of ["en", "ko"] as const) {
        const { prescription, prescriptionByTool } = RULE_COPY[id][lang];
        expect(Object.keys(prescriptionByTool!), `${id} ${lang}`).toEqual(tools[id]);
        for (const [tool, text] of Object.entries(prescriptionByTool!)) {
          expect(text, `${id} ${lang} ${tool}`).toMatch(/[.!?]$/);
          expect(text, `${id} ${lang} ${tool}`).toContain({ "claude-code": "Claude Code", codex: "Codex", gemini: "Gemini CLI" }[tool]);
          if (tool !== "claude-code") expect(text, `${id} ${lang} ${tool}`).not.toMatch(claudeOnly);
        }
        if (["S1", "F3", "E3", "E4", "F1"].includes(id)) expect(prescription, `${id} ${lang}`).not.toMatch(claudeOnly);
      }
    }
  });

  it("깨진 설정의 처방은 JSON만이 아니라 TOML 설정에도 맞고, S6의 설명은 이틀 이상 쓴 종류가 없으면 0점이라고 적는다", () => {
    expect(RULE_COPY.S3.ko.prescription).toContain("JSON이나 TOML");
    expect(RULE_COPY.S3.en.prescription).toContain("JSON or TOML");
    expect(RULE_COPY.S6.ko.method).toContain("이틀 이상 쓴 종류가 없으면 0점입니다.");
    expect(RULE_COPY.S6.en.method).toContain("With no kind used on 2 or more days, the total is 0.");
  });

  it("도구별 값을 대신 본 것으로 쟀으면 그 도구마다 어떻게 쟀나에 가까운 값이라는 줄을 더한다. 못 잰 도구에는 더하지 않는다(설계 9.7, 「5단계 4부 계획 전 결정」 7번)", () => {
    const tools = [toolValue({ tool: "claude-code" }), toolValue({ tool: "codex", observed: "proxy" })];
    const e7 = finding("E7", { kind: "rate", tools });
    expect(findingText(e7, NONE, "ko").method.at(-1)).toBe("Codex: 기록이 그대로 남기지 않는 값이라 가까운 값으로 쟀습니다.");
    expect(findingText(e7, NONE, "en").method.at(-1)).toBe("Codex: the records do not show this directly, so the value is approximate.");
    const measuredOnly = findingText({ ...e7, tools: [toolValue({ tool: "claude-code" })] }, NONE, "ko").method;
    expect(measuredOnly.some((line) => line.includes("가까운 값"))).toBe(false);
    const unmeasured = findingText({ ...e7, tools: [toolValue({ tool: "codex", status: "unmeasured", reason: "no_data", value: null, score: null, observed: "proxy" })] }, NONE, "ko").method;
    expect(unmeasured.some((line) => line.includes("가까운 값"))).toBe(false);
  });

  it("E3은 도구마다 할 일이 다르다. Codex는 직접 시킨 압축도 세므로 미리 압축하라고 하지 않고 그렇게 쟀다고 적는다(짝 14차)", () => {
    const e3 = (lang: "en" | "ko", ...tools: ResultToolValue[]) => findingText(finding("E3", { kind: "rate", value: 2, score: 0.4, category: "repair", tools }), NONE, lang);
    const claude = toolValue({ score: 0.4 });
    const codex = toolValue({ tool: "codex", score: 0.4, observed: "proxy" });
    const line = { en: "Codex: the records do not tell automatic compactions from the ones you run yourself, so all of them are counted.", ko: "Codex: 자동 압축과 직접 시킨 압축이 기록에서 갈리지 않아 모두 셌습니다." };
    for (const lang of ["en", "ko"] as const) {
      const byTool = RULE_COPY.E3[lang].prescriptionByTool!;
      expect(e3(lang, claude).prescription, lang).toBe(byTool["claude-code"]);
      expect(e3(lang, codex).prescription, lang).toBe(byTool.codex);
      // Claude Code는 직접 시킨 압축을 세지 않으므로 미리 줄이면 값이 낮아진다. Codex는 모두 센다
      expect(byTool["claude-code"], lang).toMatch(/\/compact.*\/clear/);
      expect(byTool.codex, lang).toContain("/new");
      expect(byTool.codex, lang).toMatch(lang === "ko" ? /\/compact로 직접 줄인 것도 함께 세므로 미리 줄여도 이 값은 낮아지지 않습니다\./ : /Compactions you run with \/compact are counted too, so compacting earlier does not lower this value\./);
      expect(e3(lang, claude, codex).method.at(-1), lang).toBe(line[lang]);
      expect(e3(lang, claude).method, lang).not.toContain(line[lang]);
      // 두 도구가 함께 쓰는 문장은 자동 압축만 셌다고 하지 않는다. 자동 압축만 센다는 말은 어떻게 쟀나에만 있다
      const { good, problem, evidence, why } = RULE_COPY.E3[lang];
      for (const text of [good, problem, evidence]) expect(text, lang).not.toMatch(/utomatic|자동/);
      expect(why, lang).not.toContain("Claude Code");
    }
  });

  it("따라 하기 전에 알아야 할 범위를 처방과 까닭에 적는다. 훅을 세는 도구, 플러그인 서버의 이름, /mcp의 범위, 못 읽은 전역 지침이다(짝 14차)", () => {
    const [ko, en] = [RULE_COPY.S6.ko.prescription, RULE_COPY.S6.en.prescription];
    expect([ko.endsWith("훅은 Claude Code의 것만 셉니다."), en.endsWith("Hooks count only in Claude Code.")]).toEqual([true, true]);
    expect(RULE_COPY.E6.en.prescription).toContain("(write a plugin's server as plugin:<plugin>:<server>)");
    expect(RULE_COPY.E6.en.prescriptionByTool!["claude-code"]).toContain("Turning it off in /mcp applies only to the project you have open.");
    // 사용자 범위의 후보만 나와도 다른 범위의 안 쓰는 서버가 함께 있을 수 있다. 도구마다의 처방에도 그것을 끄는 자리를 적는다(짝 15차)
    const elsewhere = { en: ["Write a plugin's server as plugin:<plugin>:<server>.", "If a project's .codex/config.toml adds the server or turns it on, turn it off there."], ko: ["플러그인에 든 서버는 plugin:<플러그인>:<서버>로 적습니다.", "프로젝트의 .codex/config.toml이 더했거나 켠 서버는 그 파일에서 끄세요."] };
    for (const lang of ["en", "ko"] as const) expect([RULE_COPY.E6[lang].prescriptionByTool!["claude-code"]!.includes(elsewhere[lang][0]!), RULE_COPY.E6[lang].prescriptionByTool!.codex!.includes(elsewhere[lang][1]!)], lang).toEqual([true, true]);
    const unread = (lang: "en" | "ko") => [RULE_COPY.F3[lang].method, RULE_COPY.F3[lang].reasons!.unreadable!.text, STAGE_CONDITION_COPY[lang].project_instructions.unknown!];
    const said = { ko: ["전역 지침이나 프로젝트 지침, 지침을 정하는 설정을 읽지 못해", "전역 지침, 일한 프로젝트의 지침 파일, 지침을 정하는 설정 파일 가운데", "전역 지침과 프로젝트 지침 파일, 설정 파일을 모두"], en: ["global or project instructions, or the settings that decide which ones load, could not be read", "Global instructions, an instruction file of a project you worked in, or a settings file", "all the instruction and settings files"] };
    for (const lang of ["ko", "en"] as const) for (const [i, text] of unread(lang).entries()) expect(text).toContain(said[lang][i]);
  });

  it("지침을 정하는 설정을 읽지 못해 지침을 모르는 것도 까닭과 단계의 안내에 적고, 거절한 위임은 세지 않는다고 적는다(짝 15차)", () => {
    for (const [lang, settings, refused] of [["ko", /설정 파일/, /거절했거나 막힌 호출은 세지 않습니다\.$/], ["en", /settings file/, /Calls that were declined or blocked do not count\.$/]] as const) {
      const reasons = (["S1", "F3", "F4"] as const).map((id) => RULE_COPY[id][lang].reasons!.unreadable!.text);
      const stages = (["instructions_or_tool", "instructions", "global_instructions", "project_instructions"] as const).map((id) => STAGE_CONDITION_COPY[lang][id].unknown!);
      for (const text of [...reasons, ...stages]) expect(text, text).toMatch(settings);
      expect(RULE_COPY.F2[lang].method).toMatch(refused);
      expect(RULE_COPY.F3[lang].method).toMatch(lang === "ko" ? /뺀 날이 절반을 넘으면 재지 않습니다\.$/ : /If they are more than half, this is not measured\.$/);
    }
  });

  it("설정 폴더를 옮겨 쓰는 사람도 맞게 고치도록 사용자 설정과 하위 에이전트의 위치는 기본 자리라고 적는다(짝 14차)", () => {
    for (const lang of ["en", "ko"] as const) {
      const texts = [RULE_COPY.E5[lang].prescription, RULE_COPY.E6[lang].prescriptionByTool!["claude-code"]!, RULE_COPY.F2[lang].prescription, UNJUDGED_COPY[lang].deny, RULE_COPY.S1[lang].prescriptionByTool!["claude-code"]!];
      for (const text of texts) expect(text, `${lang}: ${text}`).toMatch(lang === "ko" ? /설정 폴더(?:의 settings\.json, 기본은 ~\/\.claude\/settings\.json\)|\(기본은 ~\/\.claude\)의 )/ : /config folder[,]? \(?~\/\.claude by default\)/);
    }
  });

  it("합침 규칙은 결과 조립이 넘긴 그 규칙을 잰 도구로 본다. I3을 두 도구로 쟀으면 도구 호출을 세는 굵기의 줄을 더한다(4부 계획 리뷰 1차)", () => {
    const i3 = finding("I3", { axis: "intensity", kind: "rate", evidence: { humanRequests: 42, toolCalls: 42 } });
    const both = { ...NONE, mergedTools: { I3: [{ tool: "claude-code" as const, observed: "measured" as const }, { tool: "codex" as const, observed: "proxy" as const }] } };
    const line = "도구 호출을 세는 굵기가 도구마다 다릅니다. Claude Code는 모델이 낸 호출 하나가, Codex는 명령 실행이나 파일 고치기, 서버 호출 같은 작업 하나가 하나입니다.";
    expect(findingText(i3, both, "ko").method.slice(-2)).toEqual(["Codex: 기록이 그대로 남기지 않는 값이라 가까운 값으로 쟀습니다.", line]);
    expect(findingText(i3, both, "en").method.at(-1)).toBe("Tool calls are counted at a different grain in each tool. In Claude Code one call the model makes is one, and in Codex one action it takes, such as a command, a file change, or a server call, is one.");
    const codexOnly = { ...NONE, mergedTools: { I3: [{ tool: "codex" as const, observed: "proxy" as const }] } };
    expect(findingText(i3, codexOnly, "ko").method).not.toContain(line);
    // 제미나이도 모델이 낸 호출 하나를 하나로 센다. 굵기가 다른 Codex가 함께 있을 때만 줄을 붙인다(0.4.0)
    const three = { ...NONE, mergedTools: { I3: [{ tool: "claude-code" as const, observed: "measured" as const }, { tool: "codex" as const, observed: "measured" as const }, { tool: "gemini" as const, observed: "measured" as const }] } };
    expect(findingText(i3, three, "ko").method.at(-1)).toBe("도구 호출을 세는 굵기가 도구마다 다릅니다. Claude Code와 Gemini CLI는 모델이 낸 호출 하나가, Codex는 명령 실행이나 파일 고치기, 서버 호출 같은 작업 하나가 하나입니다.");
    expect(findingText(i3, three, "en").method.at(-1)).toBe("Tool calls are counted at a different grain in each tool. In Claude Code and Gemini CLI one call the model makes is one, and in Codex one action it takes, such as a command, a file change, or a server call, is one.");
    const sameGrain = { ...NONE, mergedTools: { I3: [{ tool: "claude-code" as const, observed: "measured" as const }, { tool: "gemini" as const, observed: "measured" as const }] } };
    expect(findingText(i3, sameGrain, "ko").method.some((text) => text.startsWith("도구 호출을 세는 굵기"))).toBe(false);
    expect(findingText(i3, NONE, "ko").method).not.toContain(line);
    expect(findingText({ ...i3, status: "unmeasured", reason: "too_little", value: null, score: null, category: "unmeasured" }, both, "ko").method).not.toContain(line);
  });

  it("I3은 도구 호출이 기록에 없는 웹 채팅의 요청도 함께 빼고 거절된 호출은 센다고 두 언어로 적는다(짝 16차)", () => {
    const i3 = finding("I3", { axis: "intensity", kind: "rate", evidence: { humanRequests: 42, toolCalls: 42 } });
    expect(findingText(i3, NONE, "ko").method[0]).toBe("도구 호출 수를 사람 요청 수로 나눈 값입니다. 웹 채팅은 도구 호출이 기록에 없어 요청도 함께 뺍니다. 거절했거나 막힌 호출은 셉니다.");
    expect(findingText(i3, NONE, "en").method[0]).toBe("Tool calls divided by requests from you. Web chats do not record tool calls, so neither their calls nor their requests count here. Calls that were declined or blocked do count.");
  });

  it("S2의 잘함 제목과 설명, 할 일의 제목은 두 도구에 맞는 말이다. Codex는 승인 요청이나 샌드박스 제한으로 인정된다(4부 계획 리뷰 1차)", () => {
    const s2 = finding("S2", { axis: "setup", value: 1, score: 1, category: "strength", evidence: { guarded: 1, tools: 1, unreadTools: 0 } });
    const text = findingText(s2, { safeguards: [{ tool: "codex", guardHook: false, permissionChecks: true }], unjudgedServers: [] }, "ko");
    expect(text.title).toBe("셸 명령에 안전장치를 둠");
    expect(text.description).toBe("도구마다 뜻하지 않은 셸 명령을 멈출 자리가 있는지 봅니다. Claude Code는 기본 모드의 권한 확인이나 실행을 막을 수 있는 확인 훅이고, Codex는 승인 요청이나 샌드박스 제한이고, Gemini CLI는 셸 명령마다 묻는 확인이나 샌드박스입니다. 훅이 무엇을 걸러 내는지는 보지 않습니다.");
    expect(RULE_COPY.S2.en.good).toBe("Has a safeguard on shell commands");
    expect(RULE_COPY.S2.ko.fix).toBe("셸 명령에 안전장치 두기");
  });

  it("E6에는 판정에서 뺀 서버를 까닭마다 세어 적고, claude.ai에 연결한 서버가 있으면 직접 막는 방법을 적는다. 이름은 넣지 않는다", () => {
    const server = (name: string, why: UnjudgedServer["why"], scope: UnjudgedServer["scope"] = "user"): UnjudgedServer => ({ tool: "claude-code", name, scope, projectRoot: null, projectName: null, pluginId: null, why, judgeFrom: null });
    const unjudgedServers = [server("secret-a", "not_established"), server("secret-b", "not_established"), server("claude.ai secret", "no_definition", "claude-ai")];
    const e6 = finding("E6", { status: "unmeasured", reason: "watching", value: null, score: null, category: "unmeasured", tools: [toolValue({ status: "unmeasured", reason: "watching", value: null, score: null, evidence: E5_EVIDENCE })] });
    const notes = findingText(e6, { safeguards: [], unjudgedServers }, "ko").notes;
    expect(notes).toEqual([
      "판정에서 뺀 서버 가운데 부른 기록이 없는 것입니다. 끄자고 하지 않습니다.",
      "Claude Code: 정의가 이 PC에 없거나 다 읽히지 않음 1개",
      "Claude Code: 아직 지켜보는 중 2개",
      "Claude Code가 직접 가져오는 claude.ai 연결을 막으려면 사용자 설정(설정 폴더의 settings.json, 기본은 ~/.claude/settings.json)의 deniedMcpServers 목록에 { \"serverName\": \"<이름>\" }을 더하세요. 데스크톱 앱이 직접 넘기는 연결은 이렇게 막히지 않습니다. 그런 연결은 claude.ai/customize/connectors에서 끊으세요.",
    ]);
    expect(JSON.stringify(findingText(e6, { safeguards: [], unjudgedServers }, "en"))).not.toMatch(/secret/);
    expect(findingText(e6, NONE, "ko").notes).toEqual([]);
    expect(findingText(finding("E5", {}), { safeguards: [], unjudgedServers }, "ko").notes).toEqual([]);
  });
});
