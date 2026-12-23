// 실행 기록의 알림 열 종류의 문장. 오류 코드와 정해진 낱말만 넣고 경로는 넣지 않는다(순수 함수, 설계 12.3, 20.2)
import type { Lang, Texts } from "../core/copy/lang.ts";
import { fill } from "../core/copy/format.ts";
import type { RunNotice } from "./checkup.ts";

/** 상태 폴더에 쓰다가 막힌 단계 */
const STEP: Record<"result" | "state" | "history", Texts<string>> = {
  result: { en: "the result file", ko: "평가 결과 파일을" },
  state: { en: "the state file", ko: "상태 파일을" },
  history: { en: "the score history", ko: "점수 이력을" },
};

/** 지금 읽지 못해 빼고 점검한 것 */
const UNREAD: Record<"state" | "web_exports", Texts<string>> = {
  state: {
    en: "Could not read the state file ({code}), so this checkup went without the record of watched installs and the items kept as you chose. Check again in a moment.",
    ko: "상태 파일을 읽지 못해({code}) 설치를 지켜본 기록과 그대로 두기로 한 항목 없이 점검했습니다. 잠시 뒤 다시 점검하세요.",
  },
  web_exports: {
    en: "Could not read the list of added web chat exports ({code}), so web chats were left out. Check again in a moment.",
    ko: "넣은 웹 채팅 내보내기의 목록을 읽지 못해({code}) 웹 채팅을 빼고 셌습니다. 잠시 뒤 다시 점검하세요.",
  },
};

/** 점검 때 정리하는 것 */
const PRUNED: Record<"reports" | "cache", Texts<string>> = {
  reports: { en: "old result files", ko: "오래된 결과 파일을" },
  cache: { en: "cache entries whose source is gone", ko: "원본이 없어진 캐시 항목을" },
};

/** 링크라서 정리하지 않은 폴더 */
const FOLDER: Record<"state" | "reports" | "cache", Texts<string>> = {
  state: { en: "state", ko: "상태" },
  reports: { en: "results", ko: "결과" },
  cache: { en: "cache", ko: "캐시" },
};

const LINES: Texts<Record<Exclude<RunNotice["kind"], "read_failed">, string>> = {
  en: {
    save_failed: "Could not write {step} to the state folder ({code}), so the rest was not saved.",
    prune_failed: "Could not clean up {what} ({code}). Saving itself finished.",
    prune_skipped: "The {link} folder is a link, so {what} were not cleaned up.",
    not_saved: "This run does not save, so nothing was written to the state folder. It did not use the cache and is not added to the score history.",
    practice_unknown: "Session 2 exam records may be mixed with your usual use, so this checkup was not saved. Your score history and state are unchanged.",
    result_unwritten: "Could not write the result file to the OS temp folder ({code}), so only the summary is given.",
    report_failed: "Could not write the report page to the state folder ({code}).",
    report_unwritten: "Could not write the report page to the OS temp folder ({code}), so there is no report page this time.",
    report_unopened: "Could not open the report page in a browser. Open the file at the report path.",
  },
  ko: {
    save_failed: "상태 폴더에 {step} 쓰지 못해({code}) 남은 저장을 멈췄습니다.",
    prune_failed: "{what} 정리하지 못했습니다({code}). 저장은 끝났습니다.",
    prune_skipped: "{link} 폴더가 링크라서 {what} 정리하지 않았습니다.",
    not_saved: "저장하지 않는 실행이라 상태 폴더에 아무것도 쓰지 않았습니다. 이 점검은 캐시를 쓰지 않았고 점수 이력에도 남지 않습니다.",
    practice_unknown: "2교시 시험 기록이 평소 사용과 섞였을 수 있어 이 점검은 저장하지 않았습니다. 점수 이력과 상태는 그대로입니다.",
    result_unwritten: "평가 결과 파일을 운영체제 임시 폴더에 쓰지 못해({code}) 요약만 냅니다.",
    report_failed: "결과 화면을 상태 폴더에 쓰지 못했습니다({code}).",
    report_unwritten: "결과 화면을 운영체제 임시 폴더에 쓰지 못해({code}) 이번에는 결과 화면이 없습니다.",
    report_unopened: "결과 화면을 브라우저로 열지 못했습니다. 결과 화면의 경로에 있는 파일을 여세요.",
  },
};

/** 실행 알림의 종류(문장 표의 차례). 스킬 본문이 종류마다 어떻게 전할지 적었는지 시험이 본다 */
export const RUN_NOTICE_KINDS: readonly RunNotice["kind"][] = [...(Object.keys(LINES.en) as (keyof typeof LINES.en)[]), "read_failed"];

export function runNoticeText(notice: RunNotice, lang: Lang): string {
  const lines = LINES[lang];
  switch (notice.kind) {
    case "save_failed":
      return fill(lines.save_failed, { step: STEP[notice.step][lang], code: notice.code });
    case "prune_failed":
      return fill(lines.prune_failed, { what: PRUNED[notice.what][lang], code: notice.code });
    case "prune_skipped":
      return fill(lines.prune_skipped, { link: FOLDER[notice.link][lang], what: PRUNED[notice.what][lang] });
    case "not_saved":
      return lines.not_saved;
    case "practice_unknown":
      return lines.practice_unknown;
    case "read_failed":
      return fill(UNREAD[notice.what][lang], { code: notice.code });
    case "result_unwritten":
      return fill(lines.result_unwritten, { code: notice.code });
    case "report_failed":
      return fill(lines.report_failed, { code: notice.code });
    case "report_unwritten":
      return fill(lines.report_unwritten, { code: notice.code });
    case "report_unopened":
      return lines.report_unopened;
  }
}
