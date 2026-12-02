// 2교시 도구별 점수와 상태를 한 로컬 화면에 표시한다
import { esc } from "./html.ts";
import { practiceToolName, type PracticeLang, type PracticeTool } from "../practice/types.ts";
import type { ItemView } from "../practice/result.ts";

export interface PracticeReportRow {
  tool: PracticeTool;
  phase: string;
  reason: string | null;
  total: number | null;
  measured: number | null;
  of: number | null;
  expiry: { detailUntil: string; summaryUntil: string } | null;
  usage: { inputTokens: number; outputTokens: number } | null;
  items: ItemView[];
  progress: { phase: string }[];
}
const states: Record<string, [string, string]> = {
  planned: ["정책 확인 대기", "Waiting for policy check"],
  checked: ["응시 동의 대기", "Waiting for exam approval"],
  pending: ["동의 대기", "Waiting for approval"],
  declined: ["동의 거절", "Approval declined"],
  queued: ["실행 순서 대기", "Queued"],
  reserved: ["응시 준비 중", "Preparing"],
  started: ["응시 준비 중", "Preparing"],
  running: ["풀이 중", "In progress"],
  grading: ["채점 중", "Grading"],
  cancelling: ["취소 처리 중", "Cancelling"],
  cancelled: ["취소", "Cancelled"],
  user_cancelled: ["사용자가 취소했습니다.", "Cancelled by the user."],
  missing_result: ["저장된 성적을 찾을 수 없습니다.", "The saved results are unavailable."],
  record_unreadable: ["성적 기록을 읽을 수 없습니다.", "Could not read the exam record."],
  done: ["응시 완료 · 성적 미측정", "Exam complete · no score"],
  expired: ["상세 성적 만료", "Detailed results expired"],
  missing: ["성적 없음", "Result unavailable"],
  unsupported: ["응시 미지원", "Exam unsupported"],
  unmeasured: ["미측정", "Not measured"],
  policy_unverified: ["Claude Code의 실행 조건 확인이 필요합니다.", "Claude Code exam conditions must be verified."],
  claude_not_found: ["Claude Code 실행 파일을 찾을 수 없습니다.", "Claude Code could not be found."],
  codex_not_found: ["Codex 실행 파일을 찾을 수 없습니다.", "Codex could not be found."],
  waiting_for_cleanup: ["앞 응시의 종료 확인이 필요합니다.", "Waiting for the earlier exam process to stop."],
  stale: ["조건이 바뀌었습니다. 새 계획이 필요합니다.", "Conditions changed. Create a new plan."],
  consent_required: ["응시 조건을 다시 승인해야 합니다.", "Exam conditions need approval again."],
  cost_cap_unenforceable: ["지정한 비용 상한을 집행할 수 없습니다.", "The cost limit cannot be enforced."],
};
const style = `
:root{color-scheme:light;--paper:#fcfcfb;--ink:#242a36;--muted:#535d6e;--line:#d6dbe3;--blue:#235e9d;--orange:#a65306}
*{box-sizing:border-box}
body{margin:0;background:#f1f2f4;color:var(--ink);font:1rem/1.6 system-ui,"Malgun Gothic",sans-serif}
main{max-width:1000px;margin:auto;padding:clamp(24px,5vw,64px) clamp(16px,4vw,40px)}
header{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:16px;margin-bottom:24px}
h1{font-size:clamp(1.85rem,5vw,3rem);letter-spacing:-.055em;line-height:1.18;margin:4px 0}
.brand{font-weight:660;margin:0;color:var(--blue)}p{margin:6px 0;color:var(--muted)}
a{display:inline-flex;align-items:center;min-height:44px;color:var(--blue);padding:8px 14px;border:1px solid var(--line);border-radius:6px;background:var(--paper)}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,285px),1fr));gap:16px}
section{background:var(--paper);border:1px solid var(--line);border-top:3px solid var(--blue);border-radius:8px;padding:clamp(18px,3vw,28px);min-width:0;overflow-wrap:anywhere}
section.codex{border-top-color:var(--orange)}
h2{font-size:1.15rem;margin:0 0 12px}
.metric{font-size:clamp(2.5rem,8vw,4rem);font-weight:730;line-height:1.18;font-variant-numeric:tabular-nums}
.metric small{font-size:1.1rem;color:var(--muted);font-weight:500}
.metric.state{font-size:clamp(1.35rem,4vw,2.15rem)}
details{margin-top:18px;border-top:1px solid var(--line)}
summary{min-height:44px;padding:10px 2px;cursor:pointer;font-weight:600}
ul{padding:0;list-style:none;margin:0}
li{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 14px;border-top:1px solid var(--line);padding:7px 0}
:focus-visible{outline:2px solid var(--blue);outline-offset:4px}
`;
const screen = `
function showCurrent() {
  const now = Date.now();
  for (const card of document.querySelectorAll('section[data-expiry]')) {
    const target = card.querySelector('[data-content]');
    const deadline = Number(card.dataset.expiry);
    const state = deadline && now >= deadline ? (now >= Number(card.dataset.summary) ? 'missing' : 'expired') : 'detail';
    if (target.dataset.state === state) continue;
    target.dataset.state = state;
    target.replaceChildren(card.querySelector('template[data-' + state + ']').content.cloneNode(true));
  }
}
showCurrent();
window.addEventListener('pageshow', showCurrent);
document.addEventListener('visibilitychange', showCurrent);
setInterval(showCurrent, 1000);
`;

export function practiceReportHtml({ id, asOf, lang, rows }: { id: string; asOf: string; lang: PracticeLang; rows: PracticeReportRow[] }): string {
  const ko = lang === "ko";
  const title = ko ? "2교시 실전 성적표" : "Practical exam results";
  const phrase = (code: string) => (states[code] ?? states.unmeasured!)[ko ? 0 : 1];
  const cards = rows.map(row => {
    const detail = row.expiry === null ? 0 : Date.parse(row.expiry.detailUntil);
    const summary = row.expiry === null ? 0 : Date.parse(row.expiry.summaryUntil);
    const score = row.total === null ? esc(phrase(row.phase)) : String(row.total) + "<small> / 100</small>";
    const count = row.measured === null ? "" : (ko ? "측정 문항 " : "Items measured ") + row.measured + "/" + row.of;
    const completed = row.progress.filter(item => !["registered", "delivered", "pending"].includes(item.phase)).length;
    const progress = ["reserved", "running", "grading", "cancelling"].includes(row.phase) && row.progress.length > 0
      ? (ko ? "처리한 문항 " : "Items processed ") + completed + "/" + row.progress.length : "";
    const reason = row.reason === null ? "" : "<p>" + esc(phrase(row.reason)) + "</p>";
    const items = row.items.map(item => "<li><span>" + esc(item.title) + "</span><strong>" + esc(item.status) + "</strong></li>").join("");
    const usage = row.usage === null ? (ko ? "사용량 미측정" : "Usage not measured") :
      (ko ? "입력 " : "Input ") + row.usage.inputTokens.toLocaleString(lang) + (ko ? " · 출력 " : " · Output ") + row.usage.outputTokens.toLocaleString(lang);
    return '<section class="' + row.tool + '" data-expiry="' + (detail || 0) + '" data-summary="' + (summary || 0) + '"><h2>' +
      practiceToolName(row.tool) + '</h2><div data-content></div><template data-detail><div class="metric' + (row.total === null ? ' state' : '') + '">' +
      score + '</div>' + (count ? '<p>' + esc(count) + '</p>' : '') + (progress ? '<p>' + esc(progress) + '</p>' : '') + reason +
      (items ? '<details><summary>' + (ko ? "문항별 결과" : "Item results") + '</summary><ul>' + items + '</ul><p>' + esc(usage) + '</p></details>' : '') +
      '</template><template data-expired><p>' + phrase("expired") + '</p></template><template data-missing><p>' + phrase("missing") + '</p></template></section>';
  });
  return '<!doctype html><html lang="' + lang + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \x27none\x27; style-src \x27unsafe-inline\x27; script-src \x27unsafe-inline\x27">' +
    '<title>' + title + '</title><style>' + style + '</style></head><body><main><header><div><p class="brand">' + (ko ? '춘식이 정비소' : 'Chunsik Garage') +
    '</p><h1>' + title + '</h1><p>' + (ko ? '갱신 ' : 'Updated ') + '<time datetime="' + esc(asOf) + '">' + esc(new Date(asOf).toLocaleString(lang)) +
    '</time></p></div><a href="">' + (ko ? '새로고침' : 'Refresh') + '</a></header><div class="cards">' + cards.join("") +
    '</div><noscript><p><code>practice result ' + esc(id) + '</code></p></noscript></main><script>' + screen + '</script></body></html>';
}
