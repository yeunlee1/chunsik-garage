// 성적표·결과 JSON의 상태 칸은 정해 둔 코드 하나만, 사유 칸은 쉼표로 이은 정해 둔 사유까지 그대로 두는지와, 열어 둔 성적표가 기한마다 보일 글을 바꾸는지 시험한다
import { describe, expect, it } from "vitest";
import { practiceReportHtml, reportCode, reportReason, type PracticeReportRow } from "../../src/report/practice.ts";

const row = (phase: string, reason: string | null): PracticeReportRow => ({
  tool: "codex",
  examId: null,
  phase,
  reason,
  total: null,
  measured: null,
  of: null,
  expiry: null,
  usage: null,
  usageItems: null,
  items: [],
  progress: null,
  exitUnconfirmed: 0,
  next: null,
});

describe("성적표 상태·사유 코드", () => {
  it("상태 칸은 정해 둔 코드 하나만 그대로 두고, 쉼표로 이은 상태는 other다", () => {
    expect(reportCode("planned")).toBe("planned");
    expect(reportCode("planned,checked")).toBe("other");
    expect(reportCode(null)).toBeNull();
  });

  it("사유 칸은 쉼표로 이은 사유가 모두 정해 둔 것일 때만 그대로 둔다", () => {
    expect(reportReason("sandbox_read_only,managed_disallows_never")).toBe("sandbox_read_only,managed_disallows_never");
    expect(reportReason("sandbox_read_only,C:\\aq-fixture\\secret")).toBe("other");
    expect(reportReason(null)).toBeNull();
  });

  it("성적표는 쉼표로 이은 상태를 상태 문구 둘로 잇지 않고, 쉼표로 이은 사유는 사유마다 문구를 잇는다", () => {
    const html = practiceReportHtml({ id: "fixture", asOf: "2026-12-05T00:00:00.000Z", lang: "ko", rows: [row("planned,checked", "sandbox_read_only,managed_disallows_never")] });
    expect(html).not.toContain("정책 확인 대기");
    expect(html).not.toContain("응시 동의 대기");
    expect(html).toContain("확인할 수 없는 상태입니다.");
    expect(html).toContain("Codex 샌드박스가 읽기 전용이라 문제 폴더에 쓸 수 없습니다. 관리 정책이 무인 승인(never)을 허용하지 않습니다.");
  });

  it.each([
    ["ko", "stale", "조건이 바뀌었습니다.", "되돌리면 이어 갈 수 있고, 아니면 새 계획이 필요합니다."],
    ["en", "stale", "Conditions changed.", "Change them back to continue, or create a new plan."],
    ["ko", "custom_endpoint", "Anthropic에 직접 연결하는 Claude Code만 지원합니다.", "접속 주소나 제공자를 바꾸는 설정이 있습니다."],
    ["ko", "config_unparsable", "설정 파일을 해석할 수 없습니다.", null],
  ] as const)("상태 문구가 두 문장이면 첫 문장만 큰 글자로 두고 나머지는 그 아래에 작게 둔다(%s %s)", (lang, phase, head, rest) => {
    const html = practiceReportHtml({ id: "fixture", asOf: "2026-12-05T00:00:00.000Z", lang, rows: [row(phase, null)] });
    expect(html).toContain(`<div class="metric state">${head}</div>${rest === null ? "</template>" : `<p>${rest}</p>`}`);
  });

  it("취소 명령에는 부르면 되는 일을 적는다. 채점에 들어갔으면 채점을 마치고, 취소를 이미 적었으면 그것을 끝낸다", () => {
    const labels = (lang: "ko" | "en") =>
      ["running", "grading", "cancelling", "cancelled"].map((phase) => {
        const html = practiceReportHtml({ id: "fixture", asOf: "2026-12-05T00:00:00.000Z", lang, rows: [{ ...row(phase, null), next: "practice cancel G" }] });
        return html.replace(/<[^>]+>/g, "").match(/([^.>]*?) practice cancel G/)?.[1]?.replace(/^.*\n/s, "").trim();
      });
    expect(labels("ko").map((label) => /(취소하기|채점 마치기|취소 끝내기)$/.exec(label ?? "")?.[1])).toEqual(["취소하기", "채점 마치기", "취소 끝내기", "취소 끝내기"]);
    expect(labels("en").map((label) => /(Cancel|Finish grading|Finish cancelling) with$/.exec(label ?? "")?.[1])).toEqual(["Cancel", "Finish grading", "Finish cancelling", "Finish cancelling"]);
  });
});

describe("열어 둔 성적표", () => {
  const DAY = 86_400_000;
  const F = Date.parse("2026-12-05T00:00:00.000Z");
  const iso = (days: number) => new Date(F + days * DAY).toISOString();

  /** 화면의 스크립트를 그 시각에 돌려 성적 칸에 넣는 글의 이름을 낸다 */
  const shownAt = (html: string, nowMs: number): string => {
    const card = /<section ([^>]*)>/.exec(html)![1]!;
    const target = { dataset: {} as Record<string, string>, shown: "", replaceChildren: (name: string) => void (target.shown = name) };
    const section = {
      dataset: Object.fromEntries([...card.matchAll(/data-([a-z]+)="([^"]*)"/g)].map((match) => [match[1]!, match[2]!])),
      querySelector: (selector: string) => {
        if (selector === "[data-content]") return target;
        const name = /^template\[data-([a-z]+)\]$/.exec(selector)![1]!;
        return html.includes(`<template data-${name}>`) ? { content: { cloneNode: () => name } } : null;
      },
    };
    const page = { querySelectorAll: () => [section], addEventListener: () => undefined };
    new Function("document", "window", "setInterval", "Date", /<script>([\s\S]*?)<\/script>/.exec(html)![1]!)(page, page, () => 0, { now: () => nowMs });
    return target.shown;
  };
  const done = (over: Partial<PracticeReportRow>): string =>
    practiceReportHtml({ id: "fixture", asOf: iso(10), lang: "ko", rows: [{ ...row("done", null), examId: "retest", expiry: { detailUntil: iso(40), summaryUntil: iso(100) }, ...over }] });

  it("재시험의 성적표는 원시험의 자세한 성적이 만료되는 때부터 원시험을 뺀 글로 바꾸고, 그 밖에는 자기 기한만 본다", () => {
    const runs = [["original", 1, 0, 70], ["retest", 1, 10, 90], ["retest", 2, 10, 80]].map(([examId, round, days, total]) => ({ examId: examId as string, round: round as number, finishedAt: iso(days as number), total: total as number }));
    const retest = done({ comparison: { runs, spread: { median: 80, min: 70, max: 90 }, reason: null } });
    const plain = done({ total: 90, measured: 3, of: 3 });
    const at = (days: number) => [shownAt(retest, F + days * DAY), shownAt(plain, F + days * DAY)];
    expect(at(30 - 1 / DAY)).toEqual(["detail", "detail"]);
    expect(at(30)).toEqual(["later", "detail"]);
    expect(at(40)).toEqual(["expired", "expired"]);
    expect(at(100)).toEqual(["missing", "missing"]);
  });
});
