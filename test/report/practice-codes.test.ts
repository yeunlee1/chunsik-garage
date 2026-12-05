// 성적표·결과 JSON의 상태 칸은 정해 둔 코드 하나만, 사유 칸은 쉼표로 이은 정해 둔 사유까지 그대로 두는지 시험한다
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
});
