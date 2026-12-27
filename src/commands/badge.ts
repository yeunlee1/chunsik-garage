// aq badge. 이력에서 AQ가 있는 가장 최근 점검으로 README·프로필에 붙일 배지 그림을 상태 폴더에 만들고, 붙일 한 줄을 준다. 바깥을 부르지 않는다(설계 「0.2.0에서 정한 것」)
import { join } from "node:path";
import { fill } from "../core/copy/format.ts";
import type { Lang } from "../core/copy/lang.ts";
import { gradeOf, type Grade } from "../core/score.ts";
import { badgeSvg } from "../report/badge.ts";
import { replaceFile } from "../state/held.ts";
import { recentAq, type HistoryPoint } from "../state/history.ts";
import { rewrite } from "../state/turn.ts";

export const BADGE_FILE = "badge.svg";
/** 배지를 누르면 가는 곳(이 도구의 저장소) */
export const BADGE_LINK = "https://github.com/yeunlee1/chunsik-garage";

const COPY = {
  en: { made: "Made the AQ {aq} · {grade} badge from the checkup of {date}. The file is at {path}.", howTo: "Put this file next to your README and add the line below to the README." },
  ko: { made: "{date} 점검의 AQ {aq} · {grade}로 배지를 만들었습니다. 파일은 {path}에 있습니다.", howTo: "이 파일을 README와 같은 폴더에 두고 아래 줄을 README에 붙이세요." },
} as const;

export interface BadgeOutcome {
  badge: { path: string; aq: number; grade: Grade; at: string; markdown: string };
  run: { text: { made: string; howTo: string } };
}

const failure = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** 이 PC의 시간대로 본 날짜(YYYY-MM-DD) */
const localDate = (iso: string, timeZone: string): string => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));

type Scored = HistoryPoint & { aq: number };

/** 이력에서 AQ가 있는 가장 최근 점검. AQ는 0~100의 정수다. 깨진 줄(무한대, 범위 밖, 소수)과 날짜를 읽을 수 없는 줄은 건너뛴다(0.2.0 짝 검토 1차의 참고) */
async function latestScored(stateDir: string): Promise<Scored | null> {
  const scored = (await recentAq(stateDir, Number.MAX_SAFE_INTEGER)).filter((entry): entry is Scored => entry.aq !== null && Number.isInteger(entry.aq) && entry.aq >= 0 && entry.aq <= 100 && !Number.isNaN(Date.parse(entry.at)));
  return scored.at(-1) ?? null;
}

export async function runBadge(options: { stateDir: string; lang: Lang; timeZone: string }): Promise<BadgeOutcome> {
  const path = join(options.stateDir, BADGE_FILE);
  // 이력을 읽고 그림을 쓰는 것을 한 차례에 한다. 그 사이에 모두 지우면 지운 이력의 배지가 남는다
  const { next: latest } = await rewrite(options.stateDir, {
    read: () => latestScored(options.stateDir),
    change: (scored) => scored,
    write: ({ aq }) =>
      replaceFile(path, badgeSvg({ aq, grade: gradeOf(aq).grade })).catch((error: NodeJS.ErrnoException) => {
        throw failure("badge-unwritten", `could not write the badge (${error.code ?? "unknown"})`);
      }),
  });
  if (latest === null) throw failure("no-score", "no saved checkup has an AQ");
  const { grade } = gradeOf(latest.aq);
  const copy = COPY[options.lang];
  return {
    badge: { path, aq: latest.aq, grade, at: latest.at, markdown: `[![AQ ${latest.aq} · ${grade}](${BADGE_FILE})](${BADGE_LINK})` },
    run: { text: { made: fill(copy.made, { aq: latest.aq, grade, date: localDate(latest.at, options.timeZone), path }), howTo: copy.howTo } },
  };
}
