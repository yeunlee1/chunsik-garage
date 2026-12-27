// 직군 시험 화면을 실제로 만든 HTML 위에서 돌려 본다. 저장과 이어 풀기, 점수 차이의 부호, 언어를 바꾼 알림, 인쇄할 때 펼치는 풀이, 다른 창과의 충돌을 문서 대역에서 본다
import { describe, expect, it, vi } from "vitest";
import type { ReportArt } from "../../src/report/assets.ts";
import { studioEngine, type Sheet, type Sitting } from "../../src/studio/engine.ts";
import { studioHtml } from "../../src/studio/html.ts";
import { jobsFor } from "../../src/studio/jobs.ts";
import { parseHtml, runScript, type FakeElement } from "../helpers/fake-dom.ts";

const engine = studioEngine();
const KEY = `aq.studio.${engine.version}`;
const art: ReportArt = { scene: "data:image/webp;base64,U0NFTkU=", face: "data:image/webp;base64,RkFDRQ==", good: null, fix: null };

/** 브라우저 저장소. 화면을 새로 열어도 남는다. blocked면 브라우저가 막은 것처럼 부를 때마다 오류가 난다 */
function memory(initial?: string, blocked = false) {
  const data = new Map<string, string>(initial === undefined ? [] : [[KEY, initial]]);
  const use = <T>(run: () => T): T => {
    if (blocked) throw new Error("denied");
    return run();
  };
  return {
    data,
    saved: () => JSON.parse(data.get(KEY)!) as { active?: Sitting; history: Sitting[] },
    getItem: (key: string) => use(() => data.get(key) ?? null),
    setItem: (key: string, value: string) => use(() => void data.set(key, value)),
    removeItem: (key: string) => use(() => void data.delete(key)),
  };
}

/** 화면을 연다. session은 그 탭에만 남는 저장소라, 새로고침이면 앞의 것을 넘기고 새 탭이면 넘기지 않는다 */
function open(storage: ReturnType<typeof memory>, session = memory(), lang: "ko" | "en" = "ko") {
  const doc = parseHtml(studioHtml(lang, art));
  const copied: string[] = [];
  const window = { scrollTo() {}, print: vi.fn(), onbeforeprint: () => {}, onafterprint: () => {} };
  const confirm = vi.fn(() => true);
  runScript(doc.querySelectorAll("script")[0]!.textContent, { doc, clipboard: { writeText: async (text) => void copied.push(text) }, window, storage, session, confirm });
  const id = (name: string): FakeElement => {
    const element = doc.getElementById(name);
    if (element === null) throw new Error(`요소가 없다: ${name}`);
    return element;
  };
  const by = (name: string, value: string) => doc.querySelectorAll(`[${name}="${value}"]`)[0]!;
  const submit = (name: string) => id(name).onsubmit!({ preventDefault() {} });
  const type = (name: string, value: string) => {
    id(name).value = value;
    id(name).oninput!();
  };
  return { doc, session, copied, window, confirm, id, by, submit, type, notice: () => id("notice").textContent, main: () => id("main").textContent.replace(/\s+/g, " ") };
}
type Page = ReturnType<typeof open>;

const sheetOf = (sitting: Sitting, round: 2 | 3): Sheet => engine.sheet(jobsFor("ko").find((job) => job.id === sitting.job)!, sitting, round, "ko");
/** 정답에서 적은 문항(0부터)만 형식에 맞는 오답으로 바꾼 답 */
const answersOf = (sheet: Sheet, wrong: number[] = []): string[] => sheet.questions.map((q, i) => (!wrong.includes(i) ? q.key : q.kind === "number" ? String(Number(q.key) + 1) : q.kind === "set" ? q.key.slice(1) : q.key === "A" ? "B" : "A"));
const lineOf = (sheet: Sheet, answers: string[]): string => [sheet.code, ...answers].join("|");

function begin(page: Page, storage: ReturnType<typeof memory>, job = "dev"): Sitting {
  page.by("data-job", job).onclick!();
  page.type("model", "시험용 AI");
  page.submit("start");
  return storage.saved().active!;
}
/** 저장소를 볼 수 없을 때 화면에 적힌 2교시 문제지의 번호와 제목에서 회차를 되살린다 */
function shown(page: Page, job: string): Sitting {
  const title = page.id("preview").querySelector("summary")!.textContent;
  const first = jobsFor("ko").find((item) => item.id === job)!.topics.findIndex((topic) => title.includes(topic)) as 0 | 1;
  return { id: /JG-([0-9A-F]{8})-2/.exec(page.main())![1]!, job, ai: "시험용 AI", first, started: 1 };
}
function bring(page: Page, sheet: Sheet, wrong: number[] = []): void {
  page.type("answer", lineOf(sheet, answersOf(sheet, wrong)));
  page.submit("import");
}
/** 검토 화면의 답 칸에 적고(라디오는 고르고) 확인을 누른다 */
function decide(page: Page, value?: string): void {
  const form = page.id("decision");
  if (value !== undefined) {
    const fields = form.querySelectorAll('[name="value"]');
    if (fields[0]!.getAttribute("type") === "radio") for (const field of fields) field.checked = field.value === value;
    else fields[0]!.value = value;
    form.oninput!();
  }
  page.submit("decision");
}
/** 시작부터 성적까지. 적은 문항만 틀리고, 검토에서 fix에 적은 문항을 바꾼다 */
function take(page: Page, storage: ReturnType<typeof memory>, { job = "dev", solo = [] as number[], draft = [] as number[], final = [] as number[] } = {}): Sitting {
  const sitting = begin(page, storage, job);
  bring(page, sheetOf(sitting, 2), solo);
  const team = sheetOf(sitting, 3);
  bring(page, team, draft);
  const [before, after] = [answersOf(team, draft), answersOf(team, final)];
  for (let i = 0; i < 8; i++) decide(page, before[i] === after[i] ? undefined : after[i]);
  page.id("finish").onclick!();
  return storage.saved().history[0]!;
}
const marks = (page: Page) => page.doc.querySelectorAll(".marks")[0]!.children.map((box) => box.querySelector("strong")!.textContent);

describe("응시와 저장", () => {
  it("두 교시를 풀면 점수와 차이의 부호를 맞게 적고, 끝난 시험만 성적으로 남긴다", () => {
    const storage = memory();
    const page = open(storage);
    // 1교시(AI 단독)에서 4번과 8번(15점씩), 초안에서 1번(10점)을 틀리고 검토에서 1번을 고친다
    const first = take(page, storage, { solo: [3, 7], draft: [0], final: [] });
    expect(marks(page)).toEqual(["70점", "100점", "+30점"]);
    expect(page.main()).toContain("가져온 초안 90점 → 최종 100점. 오답을 고친 문항 1개, 정답을 오답으로 바꾼 문항 0개.");
    expect(storage.saved()).toEqual({ history: [first] });
    expect(first).toMatchObject({ job: "dev", ai: "시험용 AI" });
    expect(first.checked).toEqual(Array(8).fill(true));

    // 다시 도전하면 과제의 차례가 바뀌고, 맞은 초안을 틀리게 고치면 차이가 빼기로 나온다
    page.id("again").onclick!();
    const second = take(page, storage, { solo: [], draft: [], final: [7] });
    expect(second.first).toBe(first.first === 0 ? 1 : 0);
    expect(second.id.at(-1)).not.toBe(first.id.at(-1));
    expect(marks(page)).toEqual(["100점", "85점", "-15점"]);
    expect(page.main()).toContain("오답을 고친 문항 0개, 정답을 오답으로 바꾼 문항 1개.");

    // 차이가 없으면 부호를 붙이지 않는다
    page.id("again").onclick!();
    take(page, storage);
    expect(marks(page)).toEqual(["100점", "100점", "0점"]);

    // 새로 열면 시험장에서 시작하고 성적 목록은 새것부터 같은 점수를 보인다
    const again = open(storage);
    expect(again.doc.getElementById("resume")).toBeNull();
    again.id("records").onclick!();
    expect(again.doc.querySelectorAll(".record").map((row) => row.querySelector("strong")!.textContent.replace(/\s+/g, " "))).toEqual([
      "AI 단독 100 → 함께 풀기 100 (0) ›",
      "AI 단독 100 → 함께 풀기 85 (-15) ›",
      "AI 단독 70 → 함께 풀기 100 (+30) ›",
    ]);
    again.by("data-index", "2").onclick!();
    expect(marks(again)).toEqual(["70점", "100점", "+30점"]);
  });

  it("새로고침해도 적던 답과 지시가 그 탭에 남고, 제출하거나 새로 시작하면 지운다. 성적과 함께 보관하지는 않는다", async () => {
    const storage = memory();
    const page = open(storage);
    const sitting = begin(page, storage);
    page.type("answer", "JG-적는 중");
    const second = open(storage, page.session);
    expect(second.main()).toContain("2교시 · AI 단독");
    expect(second.id("answer").value).toBe("JG-적는 중");

    bring(second, sheetOf(sitting, 2));
    expect(second.session.data.size).toBe(0);
    second.type("direct", '표부터 <b>"검산"</b>해 줘');
    second.type("answer", "붙여넣던 답");
    expect(storage.data.get(KEY)).not.toMatch(/검산|붙여넣던/);
    const third = open(storage, second.session);
    expect(third.main()).toContain("3교시 · 함께 풀기");
    expect(third.id("direct").value).toBe('표부터 <b>"검산"</b>해 줘');
    expect(third.id("answer").value).toBe("붙여넣던 답");
    await third.id("copy").onclick!();
    expect(third.copied).toEqual([engine.packet(sheetOf(sitting, 3), "ko", '표부터 <b>"검산"</b>해 줘')]);

    // 새로 시작하면 앞 시험에 적던 글을 이어받지 않는다
    third.id("home").onclick!();
    begin(third, storage);
    expect(third.confirm).toHaveBeenCalledTimes(1);
    expect(third.id("answer").value).toBe("");
    expect(third.session.data.size).toBe(0);
  });

  it("검토하던 문항부터 이어 풀고, 다시 고친 문항은 확인하기 전에는 제출하지 않는다", () => {
    const storage = memory();
    const page = open(storage);
    const sitting = begin(page, storage);
    bring(page, sheetOf(sitting, 2));
    const team = sheetOf(sitting, 3);
    bring(page, team, [1]);
    decide(page);
    const again = open(storage);
    expect(again.main()).toContain("문항 2 / 8");
    decide(again, team.questions[1]!.key);
    for (let i = 2; i < 8; i++) decide(again);
    again.by("data-q", "4").onclick!();
    const form = again.id("decision");
    form.querySelectorAll('[name="value"]')[0]!.value = "12";
    form.oninput!();
    expect(storage.saved().active!.checked).toEqual([true, true, true, true, false, true, true, true]);
    expect(open(storage).main()).toContain("문항 5 / 8");
    decide(again, team.questions[4]!.key);
    again.id("finish").onclick!();
    expect(marks(again)).toEqual(["100점", "100점", "0점"]);
  });

  it("적던 글이 다른 회차나 교시의 것이거나 읽을 수 없으면 빈 칸으로 연다", () => {
    const storage = memory();
    const page = open(storage);
    const sitting = begin(page, storage);
    page.type("answer", "2교시에 적던 답");
    const stale = page.session.data.get(KEY)!;
    // 다른 창에서 2교시를 제출한 뒤 이 탭을 새로고침한 것이다
    bring(open(storage), sheetOf(sitting, 2));
    for (const text of [stale, "{깨진 글", "null", JSON.stringify([`${sitting.id}3`, 5, ["답"]]), JSON.stringify([`00000000${3}`, "지시", "답"])]) {
      const next = open(storage, memory(text));
      expect([next.id("direct").value, next.id("answer").value, next.notice()], text).toEqual(["", "", ""]);
    }
    const kept = open(storage, memory(JSON.stringify([`${sitting.id}3`, "지시", "답"])));
    expect([kept.id("direct").value, kept.id("answer").value]).toEqual(["지시", "답"]);
  });

  it("다른 창에서 기록이 바뀌면 덮어쓰지 않고 알리며, 지우지도 않는다", () => {
    const storage = memory();
    const page = open(storage);
    const sitting = begin(page, storage);
    const other = JSON.stringify({ history: [] });
    storage.data.set(KEY, other);
    bring(page, sheetOf(sitting, 2));
    expect(storage.data.get(KEY)).toBe(other);
    expect(page.notice()).toContain("다른 창에서 기록이 바뀌어");
    page.id("records").onclick!();
    page.id("forget").onclick!();
    expect(storage.data.get(KEY)).toBe(other);
    expect(page.notice()).toBe("기록이 바뀌었습니다. 다시 열어 확인하세요.");
    page.id("lang").onclick!();
    expect(page.notice()).toBe("Records changed. Reopen before clearing.");
  });

  it("기록을 지우면 저장한 것과 적던 글이 모두 사라진다", () => {
    const storage = memory();
    const page = open(storage);
    const sitting = begin(page, storage);
    bring(page, sheetOf(sitting, 2));
    page.type("direct", "지시");
    page.id("records").onclick!();
    page.confirm.mockReturnValueOnce(false);
    page.id("forget").onclick!();
    expect(storage.data.size).toBe(1);
    expect(page.session.data.size).toBe(1);
    page.id("forget").onclick!();
    expect([storage.data.size, page.session.data.size]).toEqual([0, 0]);
    expect(page.main()).toContain("아직 완료한 시험이 없어요.");
    page.id("home").onclick!();
    expect(page.doc.getElementById("resume")).toBeNull();
    expect(page.id("model").value).toBe("");
  });

  it("저장소를 쓸 수 없어도 끝까지 풀 수 있고, 같은 알림을 다시 넣어 화면 낭독기가 되풀이해 읽게 하지 않는다", () => {
    const page = open(memory(undefined, true), memory(undefined, true));
    expect(page.notice()).toContain("이 창에서만 진행할 수 있습니다.");
    page.by("data-job", "shop").onclick!();
    page.type("model", "시험용 AI");
    page.submit("start");
    const node = page.id("notice").childNodes[0];
    const sitting = shown(page, "shop");
    page.type("answer", "적는 중");
    bring(page, sheetOf(sitting, 2));
    page.type("direct", "지시");
    bring(page, sheetOf(sitting, 3), [4]);
    for (let i = 0; i < 8; i++) decide(page, i === 4 ? answersOf(sheetOf(sitting, 3))[4] : undefined);
    expect(page.id("notice").childNodes[0]).toBe(node);
    page.id("finish").onclick!();
    expect(marks(page)).toEqual(["100점", "100점", "0점"]);
  });
});

describe("언어와 인쇄", () => {
  it("언어를 바꾸면 떠 있던 알림도 그 언어로 바뀌고 적던 글은 남는다", () => {
    const notices = [
      { storage: memory("{깨진 글"), ko: "기존 기록을 읽을 수 없습니다.", en: "Stored data is unreadable." },
      { storage: memory(JSON.stringify({ history: [{ id: "x" }] })), ko: "읽을 수 없는 응시 기록을 제외했습니다.", en: "Unreadable attempts were skipped." },
      { storage: memory(undefined, true), ko: "이 창에서만 진행할 수 있습니다.", en: "This window only." },
    ];
    for (const { storage, ko, en } of notices) {
      const page = open(storage);
      expect(page.notice()).toContain(ko);
      page.id("lang").onclick!();
      expect(page.notice()).toContain(en);
      expect(page.notice()).not.toMatch(/[가-힣]/);
      page.id("lang").onclick!();
      expect(page.notice()).toContain(ko);
    }
    const storage = memory();
    const page = open(storage);
    begin(page, storage);
    page.type("answer", "적던 답");
    page.id("lang").onclick!();
    expect(page.id("answer").value).toBe("적던 답");
    expect(page.main()).toContain("2 · AI alone");
  });

  it("인쇄하는 동안만 접힌 풀이를 펼치고, 사용자가 펼쳐 둔 것은 그대로 둔다", () => {
    const storage = memory();
    const page = open(storage);
    take(page, storage);
    const boxes = page.doc.querySelectorAll("details");
    expect(boxes.map((box) => box.open)).toEqual([false, false]);
    boxes[1]!.open = true;
    page.window.onbeforeprint();
    expect(boxes.map((box) => box.open)).toEqual([true, true]);
    page.window.onafterprint();
    expect(boxes.map((box) => box.open)).toEqual([false, true]);
    page.id("print").onclick!();
    expect(page.window.print).toHaveBeenCalledTimes(1);
  });
});
