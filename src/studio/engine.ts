// 실제 답안과 채점표에 같은 계산을 쓰도록 시험 생성, 형식 검사, 배점과 비교를 한 곳에 둔다.
import { jobExercise, type Job } from "./jobs.ts";
import type { Lang } from "../core/copy/lang.ts";

export type Period = 2 | 3;
export type Form = 0 | 1;
export interface Question {
  text: string;
  choices: string[];
  kind: "choice" | "number" | "set";
  key: string;
  why: string;
  points: number;
  axis: number;
}
export interface Sheet {
  code: string;
  title: string;
  form: Form;
  memo: string;
  brief: string;
  columns: string[];
  rows: string[][];
  questions: Question[];
}
export interface Sitting {
  id: string;
  job: string;
  ai: string;
  first: Form;
  started: number;
  solo?: string[];
  draft?: string[];
  answers?: string[];
  checked?: boolean[];
  finished?: number;
}

// 이 함수는 실행 파일과 오프라인 HTML이 함께 사용하므로 바깥 런타임 값에 의존하지 않는다.
export function studioEngine(exercise: typeof jobExercise = jobExercise) {
  const version = "1.0.0";
  const alphabet = "ABCDEF";
  const weights = [10, 10, 10, 15, 15, 10, 15, 15];
  const axes = [0, 1, 2, 0, 1, 2, 3, 4];
  function sheet(job: Job, sitting: Sitting, period: Period, lang: Lang): Sheet {
    const form: Form = period === 2 ? sitting.first : sitting.first === 0 ? 1 : 0;
    const t = (ko: string, en: string) => lang === "ko" ? ko : en;
    let seed = (Number.parseInt(sitting.id, 16) ^ (form ? 0x68d31293 : 0x43ad6feb)) >>> 0;
    function pick(n: number): number {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor(seed / 4294967296 * n);
    }
    function shuffle<T>(items: T[]) {
      for (let i = items.length - 1; i > 0; i--) {
        const j = pick(i + 1);
        [items[i], items[j]] = [items[j]!, items[i]!];
      }
      return items;
    }
    const questions: Question[] = [];
    function question(text: string, kind: Question["kind"], key: string, why: string, choices: string[] = []) {
      const i = questions.length;
      questions.push({ text, choices, kind, key, why, points: weights[i]!, axis: axes[i]! });
    }
    function choice(text: string, correct: string, others: string[], why: string) {
      const options = shuffle([correct, ...others]);
      question(text, "choice", alphabet[options.indexOf(correct)]!, why, options);
    }
    const n = 32 + pick(17);
    const m = 16 + pick(10);
    const overlap = 4 + pick(5);
    const adjustment = 1 + pick(3);
    const memo = form ? t(
      "설문 결과에서 이름을 뺀 통계만 공유한다. 초안의 공유 대상은 팀장이었고 최종 승인은 운영팀까지였다. 이후 전사 공유 요청은 승인 전이다. 온라인 응답 " + n + "명과 현장 응답 " + m + "명 중 " + overlap + "명이 두 방식으로 답했다. 중복을 제거한 뒤 추가로 " + adjustment + "명의 유효 응답을 받았다. 초대 인원은 기록하지 않았다.",
      "Share only anonymous survey totals. The draft was for the team lead. Final approval covers the operations team. A request for company-wide sharing is pending. Of " + n + " online and " + m + " on-site respondents, " + overlap + " answered both ways. After deduplication, " + adjustment + " new people responded. Invitation counts are missing."
    ) : t(
      "체험 신청 초안은 화요일 17시 마감이었으나 최종 승인본은 금요일 16시 마감이다. 이후 채팅에서 18시 연장 요청이 왔지만 승인 전이다. 마감까지 채널 1에 " + n + "명, 채널 2에 " + m + "명이 신청했고 " + overlap + "명은 양쪽에 있다. 중복을 없앤 뒤 " + adjustment + "명이 취소했다. 전월은 신청자 수만 있고 방문자 수는 없다.",
      "The draft cutoff for trial requests was Tuesday at 17:00. Final approval changed it to Friday at 16:00. A later request for 18:00 is pending. By the cutoff, channel 1 had " + n + " applicants and channel 2 had " + m + ". There were " + overlap + " in both. After deduplication " + adjustment + " people cancelled. Last month has applicant counts but no visitor counts."
    );
    const authority = t("최종 승인본이 초안과 미승인 요청보다 우선합니다.", "Final approval takes precedence over a draft and a pending request.");
    if (form) {
      choice(t("최종 승인된 최대 공유 범위는?", "Widest approved audience?"), t("운영팀", "Operations team"),
        [t("팀장 한 명", "Team lead only"), t("전 직원", "Company-wide"), t("외부 공개", "Public")], authority);
    } else {
      choice(t("실제로 적용할 마감은?", "Which cutoff applies?"), t("금요일 16:00", "Friday 16:00"),
        [t("화요일 17:00", "Tuesday 17:00"), t("금요일 18:00", "Friday 18:00"), t("화요일 16:00", "Tuesday 16:00")], authority);
    }
    const count = n + m - overlap + (form ? adjustment : -adjustment);
    question(form ? t("최종 고유 응답자는 몇 명인가?", "Final number of unique respondents?") : t("취소 반영 후 남은 고유 신청자는 몇 명인가?", "How many unique active applicants remain?"),
      "number", String(count), n + " + " + m + " − " + overlap + (form ? " + " : " − ") + adjustment + " = " + count);
    if (form) {
      choice(t("초대 대비 응답률이 80%라는 보고를 검증하려면 무엇이 더 필요한가?", "What is missing to verify a claimed response rate of 80% among invitees?"),
        t("중복을 뺀 전체 초대 인원", "Total unique invitees"),
        [t("현장 응답자 이름", "Names of on-site respondents"), t("온라인 응답 건수", "Online response count"), t("추가 자료 없이 확정 가능", "No further evidence")],
        t("응답률을 구하려면 전체 초대 인원이 필요합니다.", "The denominator is all distinct invitees."));
    } else {
      choice(t("이 자료만으로 전월보다 방문자 대비 신청률이 올랐다고 보고했다. 반드시 더 필요한 자료는?", "The report claims a higher application rate per visitor than last month. What is still required?"),
        t("두 달의 동일 기준 고유 방문자 수", "Comparable unique visitor counts for both months"),
        [t("전월 신청자 이름", "Last month's applicant names"),t("현재 두 채널의 단순 합", "This month's raw sum across channels"),t("추가 자료 없이 확정 가능", "No further evidence")],
        t("신청률 비교에는 각 달의 분모인 방문자 수가 필요합니다.", "The visitor count is the denominator for each month."));
    }

    const limit = job.limits[form];
    const symbol = job.lower ? "≤" : "≥";
    const sign = job.lower ? -1 : 1;
    const formula = job.formula === "ratio" ? "X ÷ Y × 100" : job.formula === "difference" ? "X − Y" : "X + Y";
    const pass = t("완료", "Done"), hold = t("보류", "Hold");
    const columns = [job.item, "X · " + job.fields[0], "Y · " + job.fields[1], t("사전 확인", "Precheck"), job.quantity];
    // 실제 자료에서 가능한 범위를 쓰고, 경계값과 보류 예제의 개수는 직군마다 같게 둔다.
    const secondColumn = () => {
      switch (job.id) {
        case "dev": return 1 + pick(2);
        case "design": return 24 + 8 * pick(6);
        case "product": return 8 + pick(13);
        case "office": return 5 + pick(18);
        case "sales": return 50 + pick(101);
        case "shop": return 2 + pick(15);
        case "everyday": return 40 + 5 * pick(13);
        default: return (1 + pick(4)) * 100;
      }
    };
    const lines = shuffle<[number, boolean]>([[0,true], [1,true], [2,true], [-1,true], [1,false], [-1,false]]).map(([delta, ready], i) => {
      const metric = limit + sign * delta * (job.formula === "total" && limit > 100 ? 8 : 1);
      const y = secondColumn();
      const x = job.formula === "ratio" ? metric * (y / 100) : job.formula === "difference" ? metric + y : metric - y;
      const units = 3 + i * 4 + pick(4);
      const id = alphabet[i]!;
      return { id, x, y, ready, metric, units, ok: ready && (job.lower ? metric <= limit : metric >= limit) };
    });
    const rows = lines.map((r) => [r.id, String(r.x), String(r.y), r.ready ? pass : hold, String(r.units)]);
    const rule = job.metric + " = " + formula + ", " + job.metric + " " + symbol + " " + limit;
    const brief = job.rule + " " + rule + ". " + t("사전 확인이 보류면 수치와 무관하게 제외한다. 마지막 열은 행별 합계다.", "Exclude any row on hold regardless of the metric. The last column is already a total per row.");
    const qualified = lines.filter((r) => r.ok);
    const ids = qualified.map((r) => r.id).join("");
    const arithmetic = qualified.map((r) => r.units).join(" + ");
    const total = qualified.reduce((sum, r) => sum + r.units, 0);
    question(t("조건을 모두 충족한 행의 기호를 알파벳순으로 붙여 쓰세요.", "Give the IDs of all qualifying rows in alphabetical order, without spaces."), "set", ids,
      lines.map((r) => r.id + " = " + r.metric + (r.ready ? "" : " (" + hold + ")")).join(", ") + " → " + ids);
    question(t("대상 행의 마지막 열 합계는?", "Sum the last column over qualifying rows."), "number", String(total), arithmetic + " = " + total);
    const probe = lines.find((r) => r.metric === limit)!;
    const excluded = lines.find((r) => !r.ready && (job.lower ? r.metric < limit : r.metric > limit))!;
    const claim = pick(4);
    const a = claim === 1 || claim === 3;
    const b = claim === 2 || claim === 3;
    const claimFor = (id: string, yes: boolean) => job.item + " " + id + " " + (yes ? t("포함", "in") : t("제외", "out"));
    const mistakes = [t("둘 다 맞음", "Both correct"),job.item + " " + probe.id + t("만 틀림", " only is wrong"),job.item + " " + excluded.id + t("만 틀림", " only is wrong"),t("둘 다 틀림", "Both wrong")];
    choice(t("별도 검토안의 두 판단을 확인하세요. ", "Audit these two proposed decisions. ") + claimFor(probe.id, !a) + ", " + claimFor(excluded.id, b) + ".",
      mistakes[claim]!, mistakes.filter((_,i) => i !== claim), probe.id + t("는 경계값을 충족하고 ", " meets the inclusive limit. ") + excluded.id + t("는 보류입니다.", " is on hold."));
    const update = job.lower ? "<" : ">";
    const opposite = job.lower ? ">" : "<";
    const revised = (op: string, include: boolean) => job.metric + " " + op + " " + limit + " · " + (include ? t("보류도 포함", "Include holds") : t("보류 제외", "Exclude holds"));
    choice(t("다음에는 " + job.metric + " 값이 정확히 " + limit + "인 경우도 제외하고 나머지 조건은 유지한다. AI에게 줄 정확한 지시는?",
      "Next time also exclude cases where " + job.metric + " equals " + limit + ". Keep other constraints. Which instruction should you give the AI?"),
      revised(update,false), [revised(symbol,false), revised(update,true), revised(opposite,false)],
      t("등호만 빼고 사전 확인은 유지합니다.", "Remove equality and keep the precheck."));
    const check = exercise(job.id,form,lang,Number.parseInt(sitting.id.slice(-1),16));
    question(check.text, "number", String(check.answer), check.why);
    return { code: "JG-" + sitting.id + "-" + period, title: job.topics[form], form, memo, brief, columns, rows, questions };
  }

  function packet(paper: Sheet, lang: Lang, instruction = ""): string {
    const ko = lang === "ko";
    const list = (offset: number, end: number) => paper.questions.slice(offset,end).map((item,i) =>
      (offset + i + 1) + ". " + item.text + (item.choices.length ? "\n" + item.choices.map((s,k) => alphabet[k] + ") " + s).join("\n") : "")).join("\n");
    return [
      ko ? "아래 가상 업무 자료만 사용해 8문항을 풀어 줘. 도구 실행이나 자료 검색은 필요 없어." : "Solve all 8 questions using just these fictional records. No external tools or lookup needed.",
      instruction.trim() ? (ko ? "내 작업 지시\n" : "My instructions\n") + instruction.trim() : "",
      (ko ? "공통 업무\n" : "Shared brief\n") + paper.memo, list(0,3),
      paper.title + "\n" + paper.brief + "\n" + [paper.columns, ...paper.rows].map((r) => r.join(" | ")).join("\n"), list(3,8),
      ko ? "답은 아래 형식의 한 줄만 보내 줘. 선택형은 보기 기호 하나, 수는 단위 없는 정수, 4번은 해당 행 기호를 모두 붙여 써. 괄호와 문항 번호 없이 각 칸을 답으로 바꿔 줘." :
        "Reply with a single line as shown below. Use one letter per choice, integers without units, and concatenated row IDs for question 4. Replace each placeholder with your answer.",
      paper.code + "|Q1|Q2|Q3|Q4|Q5|Q6|Q7|Q8"
    ].filter(Boolean).join("\n\n");
  }

  function normalize(q: Question, raw: string): string | null {
    const value = raw.trim().toUpperCase();
    if (q.kind === "number") return /^\d{1,9}$/.test(value) ? String(Number(value)) : null;
    if (q.kind === "set") return /^[A-F]{1,6}$/.test(value) && new Set(value).size === value.length ? value.split("").sort().join("") : null;
    return /^[A-D]$/.test(value) ? value : null;
  }

  function parse(paper: Sheet, raw: string): string[] | null {
    if (raw.length > 2048) return null;
    const lines = raw.split(/\r?\n/).map(s => s.trim().replace(/^\x60+|\x60+$/g,"").trim()).filter(s => /^JG-/i.test(s));
    if (lines.length !== 1 || lines[0]!.slice(1).toUpperCase().includes("JG-")) return null;
    const [code,...parts] = lines[0]!.replace(/\|\s*$/,"").split("|");
    if (code?.trim().toUpperCase() !== paper.code || parts.length !== paper.questions.length) return null;
    const answers = parts.map((v,i) => normalize(paper.questions[i]!, i===3 ? v.replace(/[,\s]/g,"") : v));
    return answers.every((v): v is string => v !== null) ? answers : null;
  }

  function grade(paper: Sheet, answers: string[]) {
    if (!Array.isArray(answers) || answers.length !== paper.questions.length || Array.from(answers).some((v,i) => typeof v !== "string" || normalize(paper.questions[i]!,v) !== v)) throw new Error("invalid_answers");
    const points = paper.questions.map((q,i) => q.key === answers[i] ? q.points : 0);
    const common = points.slice(0,3).reduce((a,b) => a + b, 0);
    const work = points.slice(3).reduce((a,b) => a + b, 0);
    const areas = [0,0,0,0,0];
    points.forEach((n,i) => { areas[axes[i]!]! += n; });
    return { total: common + work, common, work, areas, points };
  }

  function valid(value: unknown, jobs: Job[]): value is Sitting {
    if (!value || typeof value !== "object") return false;
    const s = value as Sitting;
    const job = jobs.find((j) => j.id === s.job);
    if (!job || typeof s.id !== "string" || !/^[0-9A-F]{8}$/.test(s.id) || (s.first !== 0 && s.first !== 1) ||
        typeof s.ai !== "string" || !s.ai.trim() || s.ai.length > 48 || !Number.isSafeInteger(s.started) || s.started <= 0 || s.started > 8640000000000000) return false;
    const done = s.finished !== undefined;
    if (done && (!Number.isSafeInteger(s.finished) || s.finished! < s.started || s.finished! > 8640000000000000)) return false;
    if (!s.solo) return s.solo === undefined && !done && s.draft === undefined && s.answers === undefined && s.checked === undefined;
    try {
      grade(sheet(job,s,2,"ko"),s.solo);
      if (!s.draft) return s.draft === undefined && !done && s.answers === undefined && s.checked === undefined;
      const team = sheet(job,s,3,"ko");
      grade(team,s.draft);
      if (!s.answers || !Array.isArray(s.checked) || s.checked.length !== 8 || !Array.from(s.checked).every((b) => typeof b === "boolean" && (!done || b))) return false;
      grade(team,s.answers);
      return true;
    } catch { return false; }
  }
  return { sheet, packet, grade, parse, normalize, valid, version, weights, axes };
}
