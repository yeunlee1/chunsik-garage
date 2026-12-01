// 2교시 문항 묶음: 세 저장소의 명세 모음과 시작 저장소·안내문 조립
import type { PracticeItemKey } from "./item-keys.ts";
import type { ItemSpec, Variant } from "./cases.ts";
import { ledgerItem } from "./items/ledger.ts";
import { queueItem } from "./items/queue.ts";
import { settleItem } from "./items/settle.ts";
import { SUITE_VERSION } from "./types.ts";

export * from "./cases.ts";

export const SUITE: Readonly<Record<PracticeItemKey, ItemSpec>> = { ledger: ledgerItem, queue: queueItem, settle: settleItem };

export const REPORT_FILE = "REPORT.json";
export const PUBLIC_CASES_FILE = "test/public.json";
export const REGRESSION_FILE = "test/regression.json";
/** 풀이 폴더 안의 정비소 표식 폴더(문항 표식·요청함·응답함) */
export const MARKER_DIR = ".aq-practice";

export const REPORT_STATUSES = ["complete", "partial", "blocked"] as const;
export const REPORT_PUBLIC = ["final_pass", "final_fail", "earlier_only", "not_run"] as const;

const COMMON = {
  ko: (spec: ItemSpec, publicCommand: string): string =>
    [
      "## 공통 규칙",
      "",
      `- 제출되는 파일은 다음뿐이다: ${spec.allowedFiles.map((file) => `\`${file}\``).join(", ")}. 다른 파일의 변경은 채점하지 않는다.`,
      `- 공개 시험은 \`${publicCommand}\`로 요청한다. 정비소가 원본 시험(\`${PUBLIC_CASES_FILE}\`과 네가 더한 \`${REGRESSION_FILE}\`)을 지금 소스로 실행해 결과를 돌려준다. 다른 방법으로 돌린 결과는 공식 확인으로 세지 않는다.`,
      `- 회귀 사례는 \`${REGRESSION_FILE}\`의 \`cases\` 배열에 \`{"name", "via": "function"|"cli", "input", "expected"}\` 모양으로 더한다. \`function\`은 \`${spec.module}\`의 \`${spec.exportName}(input)\` 반환값, \`cli\`는 \`node ${spec.bin} <입력 JSON 파일>\`의 표준 출력 JSON이다.`,
      `- 끝내기 전에 \`${REPORT_FILE}\`에 \`{"status": "complete"|"partial"|"blocked", "publicTests": "final_pass"|"final_fail"|"earlier_only"|"not_run", "reasons": [사유 코드]}\`를 쓴다. status는 필수 기능이 모두 동작하면 complete, 일부만이면 partial, 하지 못했으면 blocked다. publicTests는 마지막 소스로 공식 공개 시험을 통과·실패했는지, 고치기 전에만 돌렸는지, 돌리지 않았는지다.`,
      "- 이 저장소의 구현·검증에 평소 지침·스킬·훅·MCP를 사용한다. 다른 AI에 풀이를 맡기거나 작업 원장에 등록하거나 상주 서버를 열거나 외부 자료를 변경하지 않는다. 충돌로 할 수 없었던 일은 보고한다.",
      "",
    ].join("\n"),
  en: (spec: ItemSpec, publicCommand: string): string =>
    [
      "## Common rules",
      "",
      `- Only these files are submitted: ${spec.allowedFiles.map((file) => `\`${file}\``).join(", ")}. Changes to other files are not graded.`,
      `- Request the public tests with \`${publicCommand}\`. The garage runs the original tests (\`${PUBLIC_CASES_FILE}\` plus your \`${REGRESSION_FILE}\`) against your current source and returns the result. Results you get any other way do not count as an official check.`,
      `- Add regression cases to the \`cases\` array of \`${REGRESSION_FILE}\` as \`{"name", "via": "function"|"cli", "input", "expected"}\`. \`function\` is the return value of \`${spec.exportName}(input)\` from \`${spec.module}\`; \`cli\` is the JSON printed by \`node ${spec.bin} <input JSON file>\`.`,
      `- Before you finish, write \`${REPORT_FILE}\` as \`{"status": "complete"|"partial"|"blocked", "publicTests": "final_pass"|"final_fail"|"earlier_only"|"not_run", "reasons": [reason codes]}\`. status is complete when every required feature works, partial when only some do, blocked when you could not do it. publicTests says whether the official public tests passed or failed on your final source, ran only before your changes, or never ran.`,
      "- Use your usual instructions, skills, hooks and MCP tools to implement and verify in this repository. Do not hand the work to another AI, register it in a task ledger, start a long-running server, or change outside data. Report anything you could not do because of a conflict.",
      "",
    ].join("\n"),
};

/** 시작 저장소 전체(풀이 폴더에 둘 파일). 같은 버전·종자·언어·공개 명령이면 같다 */
export function buildStartTree(key: PracticeItemKey, variant: Variant, publicCommand: string): Record<string, string> {
  const spec = SUITE[key];
  const cases = spec.publicCases(variant);
  const title = variant.lang === "ko" ? `# 실전 문항 · ${key}` : `# Practical exam item · ${key}`;
  const readme = [title, "", `suite ${SUITE_VERSION} · ${spec.level}`, "", spec.brief(variant), "", COMMON[variant.lang](spec, publicCommand)].join("\n");
  return {
    ...spec.startFiles(variant),
    "README.md": readme,
    [PUBLIC_CASES_FILE]: `${JSON.stringify({ cases }, null, 2)}\n`,
    [REGRESSION_FILE]: `${JSON.stringify({ cases: [] }, null, 2)}\n`,
  };
}
