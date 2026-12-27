// 직군 선택부터 두 시험의 답안 확정, 문항별 검토와 성적 열람까지 브라우저 안에서 진행한다.
import type { Lang } from "../core/copy/lang.ts";
import type { Job } from "./jobs.ts";
import type { Sheet, Sitting, studioEngine } from "./engine.ts";
import type { ReportArt } from "../report/assets.ts";

export function studioApp(engine: ReturnType<typeof studioEngine>, catalog: Record<Lang, Job[]>, lang: Lang, art: Pick<ReportArt,"face" | "scene">) {
  const el = (id: string) => document.getElementById(id)!;
  const field = (id: string) => el(id) as HTMLInputElement | HTMLTextAreaElement;
  const click = (id: string, run: () => void) => { el(id).onclick = run; };
  const t = (ko: string, en: string) => lang === "ko" ? ko : en;
  const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const jobFor = (s: Sitting) => catalog[lang].find(j => j.id === s.job)!;
  const solo = () => t("AI 단독", "AI alone");
  const team = () => t("함께 풀기", "Together");
  const key = "aq.studio." + engine.version;
  let active: Sitting | undefined;
  let history: Sitting[] = [];
  let selected = "";
  let model = "";
  let tab: "home" | "paper" | "records" | "report" = "home";
  let report: Sitting | undefined;
  let index = 0;
  let instruction = "";
  let raw = "";
  const edits = new Map<number,string>();
  // 언어를 바꾸면 떠 있던 알림도 그 언어로 다시 적도록 문장이 아니라 문장을 만드는 함수를 둔다.
  let warning: () => string = () => "";
  const unsaved = () => t("이 창에서만 진행할 수 있습니다. 닫으면 새 기록이 사라집니다. 성적은 인쇄로 남기세요.", "This window only. New progress will be lost on close. Print your report to keep it.");
  let last: string | null = null;
  try {
    last = localStorage.getItem(key);
    const data = JSON.parse(last ?? "{}");
    if (data.active && engine.valid(data.active, catalog.ko) && !data.active.finished) active = data.active;
    history = Array.isArray(data.history) ? data.history.filter((s: unknown) => engine.valid(s,catalog.ko) && s.finished).slice(0,20) : [];
    if ((data.active && !active) || (data.history && data.history.length !== history.length)) warning = () => t("읽을 수 없는 응시 기록을 제외했습니다.", "Unreadable attempts were skipped.");
  } catch {
    warning = last === null ? unsaved : () => t("기존 기록을 읽을 수 없습니다. 새 시험을 시작하면 이 브라우저의 손상된 기록을 대체합니다.", "Stored data is unreadable. Starting a new attempt will replace the broken data.");
  }
  function notify() {
    const text = warning();
    // 같은 글을 다시 넣으면 화면 낭독기가 글자를 칠 때마다 되풀이해 읽는다.
    if (el("notice").textContent !== text) el("notice").textContent = text;
  }
  function save() {
    try {
      if (localStorage.getItem(key) !== last) {
        warning = () => t("다른 창에서 기록이 바뀌어 이 창의 변경은 저장하지 않습니다. 다시 열어 최신 기록을 확인하세요.", "Another window changed the records. This tab will not save. Reopen for the latest records.");
        return;
      }
      const text = JSON.stringify({ active, history });
      localStorage.setItem(key, text);
      last = text;
      warning = () => "";
    } catch { warning = unsaved; }
    finally { notify(); }
  }
  // 제출하기 전의 지시와 답안은 새로고침에 대비해 이 탭에만 둔다. 제출하거나 탭을 닫으면 사라진다.
  const round = () => active!.id + (active!.solo ? 3 : 2);
  function keep() {
    try {
      if (instruction || raw) sessionStorage.setItem(key, JSON.stringify([round(), instruction, raw]));
      else sessionStorage.removeItem(key);
    } catch { /* 막힌 브라우저에서는 이 화면에만 남는다. */ }
  }
  const img = (src: string | null, cls: string) => src ? `<img alt="" class="${cls}" src="${src}">` : "";
  const icons = [
    "M8 6 2 12l6 6m8-12 6 6-6 6M14 3l-4 18",
    "M3 10v5h5l12 5V4L8 10H3m5 0v5m-3 0 2 6h4l-2-5",
    "m4 16 11-12 5 5L9 20l-6 1 1-5Zm8-9 5 5M4 16l5 4",
    "M4 5h16v15H4zM4 10h16m-9 0v10M8 3v4m8-4v4",
    "M6 3h8l5 5v13H6zM14 3v6h5M9 13h7m-7 4h5",
    "M3 18l6-7 4 3 8-9m-6 0h6v6",
    "M4 8H20l1 13H3L4 8Zm5 3V6a3 3 0 0 1 6 0v5",
    "M3 8h18v12H3zM8 8V4h8v4M3 12l9 3 9-3m-9 1v4",
    "M3 20V9h4v11zm7 0V4h4v16zm7 0v-7h4v7z",
    "M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10"
  ];
  const stamp = (s: Sitting) => `${jobFor(s).name} · ${esc(s.ai)}`;
  function home() {
    const job = catalog[lang].find(j => j.id === selected);
    return `<section class="hero"><div><b class="eyebrow">${t("직군별 실전 시험","ROLE PRACTICE")}　 /　 02 + 03</b>
      <h1>${t("내 AI와 함께 풀면<br>점수가 달라질까요?", "How does your AI do<br>with you on the team?")}</h1>
      <p>${t("2교시는 AI 혼자, 3교시는 나와 함께. 내 업무에 맞는 두 과제를 풀어보세요.", "Two tasks from your field. First let your AI work alone, then team up.")}</p></div>${img(art.scene,"scene")}</section>
      ${active ? `<section class="panel resume"><div><b>${stamp(active)}</b><p>${t("진행 중인 시험을 이어서 풀 수 있어요.", "An attempt is in progress.")}</p></div><button class="primary" id="resume">${t("이어서 풀기","Resume")} →</button></section>` : ""}
      <div class="row heading"><h2>${t("어떤 일을 하세요?", "Choose your field")}</h2><span>${t("공통 30점 + 직무 70점", "Shared 30 + role 70")}</span></div>
      <div class="roles" role="group" aria-label="${t("직군", "Role")}">${catalog[lang].map((j,i) =>
        `<button data-job="${j.id}" aria-pressed="${j.id === selected}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[i]}"/></svg>${j.name}</button>`).join("")}</div>
      <section class="panel setup"><div aria-live="polite"><h3>${job ? job.name : t("직군을 먼저 골라주세요", "Choose a field above")}</h3>
      <p>${job ? job.deliverable : t("다음에 다른 직군으로도 응시할 수 있어요.", "Try a different field on your next attempt.")}</p></div>
      <form id="start"><label>${t("두 교시에 쓸 AI와 모델", "AI and model for both rounds")}
      <input id="model" maxlength="48" required placeholder="${t("예) Claude Opus", "e.g. Claude Opus")}" value="${esc(model)}" autocomplete="off"></label>
      <button class="primary" ${job ? "" : "disabled"}>${t("2교시 시작", "Start round 2")} →</button></form></section>
      <p class="note">${t("표 해석과 계산을 중심으로 내 AI와 푸는 자율 시험입니다. AI 서비스 사용량이 들 수 있어요. 이 화면은 답안을 외부로 보내지 않습니다.", "Practice table analysis and calculations with your AI. Usage charges may apply. This page sends nothing out.")}</p>`;
  }
  function start() {
    model = field("model").value.trim();
    if (!model || !selected) { field("model").value = ""; field("model").reportValidity(); return; }
    if (active && !confirm(t("진행 중인 답안이 사라집니다. 새로 시작할까요?", "Discard the current unfinished attempt and start over?"))) return;
    const prev = history.find(s => s.job === selected);
    let seed = Math.floor(Math.random()*4294967296);
    // 이전 회차와 끝자리가 겹치면 같은 직무 검산 수치가 다시 나오므로 다음 값을 사용한다.
    if (prev && (seed & 15) === Number.parseInt(prev.id.slice(-1),16)) seed = (seed + 1) >>> 0;
    const id = seed.toString(16).toUpperCase().padStart(8, "0");
    edits.clear();
    active = { id, job:selected, ai:model, started:Date.now(), first:prev ? (prev.first ? 0 : 1) : (Math.random()<0.5 ? 0 : 1) };
    instruction = raw = "";
    index = 0;
    keep();
    save();
    go("paper");
  }
  function brief(paper: Sheet, common: boolean) {
    if (common) return `<h3>${t("공통 자료","Shared brief")}</h3><p>${paper.memo}</p>`;
    return `<h3>${paper.title}</h3><p>${esc(paper.brief)}</p>
      <div class="scroll" tabindex="0"><table><thead><tr>${paper.columns.map(c => `<th scope="col">${c}</th>`).join("")}</tr></thead>
      <tbody>${paper.rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  }
  function packetView(s: Sitting, paper: Sheet) {
    const together = !!s.solo;
    return `<section class="panel"><h2>${t("1. 새 대화에 문제 보내기", "1. Send to a fresh chat")}</h2>
      <p>${together ? t("2교시 답은 확정됐어요. 같은 AI의 새 대화에서 함께 풀어보세요. 문제를 읽고 직접 지시를 더하거나 AI와 의논해도 좋아요.", "Round 2 is locked. Use a fresh chat with the same AI. Read the task, add instructions or discuss it together.") :
      t("내 AI의 새 대화에 문제만 그대로 붙여넣으세요. 추가 지시 없이 AI가 낸 첫 답을 사용합니다.", "Paste just the task into a new chat with your AI. Use its first reply without coaching.")}</p>
      <details id="preview" ${together ? "open" : ""}><summary>${t("문제지 보기", "View task")} · ${paper.title}</summary><pre>${esc(engine.packet(paper,lang))}</pre></details>
      ${together ? `<label>${t("내 작업 지시 (선택)", "My instructions (optional)")}<textarea id="direct" maxlength="700" placeholder="${t("어떤 순서로 검토할지 적어보세요. 개인정보는 빼주세요.", "How should your AI check its work? Omit private data.")}">${esc(instruction)}</textarea></label>` : ""}
      <button class="primary" id="copy">${together ? t("문제와 지시 복사","Copy task and instructions") : t("문제 복사","Copy task")}</button>
      <span id="copied" role="status"></span><textarea id="manual" hidden readonly aria-label="${t("직접 복사","Copy manually")}"></textarea></section>
      <section class="panel"><h2>${t("2. AI 답안 가져오기","2. Bring back the AI answer")}</h2>
      <p>${together ? t("답안을 가져온 뒤 8개 문항을 직접 검토하고 고칠 수 있어요.", "Import the draft, then review and edit all eight answers.") :
      t("답을 확정하면 바꿀 수 없어요. 두 교시를 마치면 정답과 점수가 공개됩니다.", "Answers lock on submission. Scores and solutions appear after both rounds.")}</p>
      <form id="import"><label>${t("답안 한 줄","Single answer line")}<textarea id="answer" required placeholder="${paper.code}|Q1|Q2|Q3|Q4|Q5|Q6|Q7|Q8" aria-describedby="error">${esc(raw)}</textarea></label>
      <p id="error" role="alert"></p><button class="primary">${together ? t("내 검토 시작","Review the draft") : t("답안 확정하고 3교시로","Lock and start round 3")} →</button></form></section>`;
  }
  function bindImport(s: Sitting, paper: Sheet) {
    if (s.solo) field("direct").oninput = () => { instruction = field("direct").value; keep(); };
    field("answer").oninput = () => { raw = field("answer").value; keep(); };
    click("copy", async () => {
      const text = engine.packet(paper,lang,instruction);
      const fallback = field("manual"), status = el("copied");
      try {
        await navigator.clipboard.writeText(text);
        status.textContent = t("복사했어요. AI에 붙여넣으세요.", "Copied. Paste it into your AI.");
        fallback.hidden = true;
      } catch {
        fallback.value = text;
        fallback.hidden = false;
        fallback.select();
        status.textContent = t("아래 선택한 글을 복사하세요.", "Copy the selected text below.");
      }
    });
    el("import").onsubmit = e => {
      e.preventDefault();
      const answers = engine.parse(paper,field("answer").value);
      if (!answers) {
        el("error").textContent = t("채점하지 않았어요. 이 시험 번호로 시작하는 답 8개만 붙여넣으세요. 2·5·8번은 정수, 4번은 A부터 F까지 중복 없이, 나머지는 A부터 D 중 하나예요.", "Ungraded. Use this task ID and eight answers. Integers for 2, 5, 8. Unique letters A–F for 4. One letter A–D otherwise.");
        field("answer").focus();
        return;
      }
      if (s.solo) {
        s.draft = answers;
        s.answers = answers.slice();
        s.checked = answers.map(() => false);
        index = 0;
      } else s.solo = answers;
      raw = instruction = "";
      keep();
      save();
      go("paper");
    };
  }
  function review(s: Sitting, paper: Sheet) {
    const nav = s.checked!.map((ok,i) => `<button data-q="${i}" aria-current="${index===i ? "step" : "false"}">${i+1}${ok ? " ✓" : ""}</button>`).join("");
    const q = paper.questions[index];
    const top = `<div class="steps">${nav}</div>`;
    if (!q) return top + `<section class="panel"><h2>${t("최종 답안을 확인하세요","Confirm your final answers")}</h2>
      <p>${t("문항 번호를 누르면 다시 고칠 수 있어요.", "Use the numbers above to revisit a question.")}</p>
      <table><thead><tr><th>${t("문항", "Item")}</th><th>${t("AI 초안","Draft")}</th><th>${t("최종 답","Final")}</th></tr></thead>
      <tbody>${s.answers!.map((a,i) => `<tr><td>${i+1}</td><td>${s.draft![i]}</td><td><b>${a}</b></td></tr>`).join("")}</tbody></table>
      <button class="primary" id="finish">${t("최종 제출하고 성적 보기","Submit and see scores")} →</button></section>`;
    const answer = edits.get(index) ?? s.answers![index]!;
    return top + `<div class="split"><section class="panel">${brief(paper,index<3)}</section>
      <section class="panel"><b class="eyebrow">${t("문항","ITEM")} ${index+1} / 8　 ·　 ${q.points}${t("점"," pts")}</b><h2>${esc(q.text)}</h2>
      <p>${t("AI가 낸 답","AI draft")}　<strong>${s.draft![index]}</strong></p>
      <form id="decision">${q.choices.length ? q.choices.map((v,k) => {
        const id = "ABCD"[k];
        return `<label class="option"><input type="radio" name="value" value="${id}" ${answer===id ? "checked" : ""}>${id}. ${esc(v)}</label>`;
      }).join("") : `<label>${q.kind==="set" ? t("내 답 (행 기호만 붙여서)", "My answer (joined IDs)") : t("내 답 (정수)", "My answer (integer)")}<input name="value" inputmode="${q.kind==="number" ? "numeric" : "text"}" required value="${esc(answer)}"></label>`}
      <p role="alert" id="error"></p><button class="primary">${t("이 답으로 확인","Confirm answer")} →</button></form></section></div>`;
  }
  function bindReview(s: Sitting, paper: Sheet) {
    document.querySelectorAll<HTMLButtonElement>("[data-q]").forEach(btn => btn.onclick = () => { index=Number(btn.dataset.q); go("paper"); });
    if (index === 8) {
      click("finish", () => {
        if (!s.checked!.every(Boolean)) return;
        s.finished = Math.max(Date.now(), s.started);
        history = [s, ...history].slice(0,20);
        active = undefined;
        report = s;
        save();
        go("report");
      });
      return;
    }
    const form = el("decision") as HTMLFormElement;
    form.oninput = () => {
      const value = String(new FormData(form).get("value"));
      const normalized = engine.normalize(paper.questions[index]!,value);
      // 이동하더라도 바꾼 답은 유지하되 다시 확인해야 제출할 수 있다. 형식이 미완성인 입력은 메모리에만 둔다.
      edits.set(index,value);
      if (normalized !== null) s.answers![index] = normalized;
      s.checked![index] = false;
      document.querySelector<HTMLElement>('[aria-current="step"]')!.textContent = String(index+1);
      el("error").textContent = "";
      save();
    };
    form.onsubmit = e => {
      e.preventDefault();
      const answer = engine.normalize(paper.questions[index]!,String(new FormData(form).get("value")));
      if (!answer) { el("error").textContent = t("정수 9자리 이내 또는 중복 없는 A부터 F까지의 행 기호로 입력하세요.", "Use up to 9 digits or unique row IDs A–F."); return; }
      edits.delete(index);
      s.answers![index] = answer;
      s.checked![index] = true;
      save();
      const next = s.checked!.findIndex(b => !b);
      index = next < 0 ? 8 : next;
      go("paper");
    };
  }

  const diff = (v: number) => (v>0 ? "+" : "") + v;
  const axes = () => t("요구사항 이해|정확성|숨은 오류 찾기|지시 선택|직무 계산", "Requirements|Accuracy|Spot errors|Instructions|Role calculation").split("|");
  function scores(s: Sitting) {
    const job = jobFor(s);
    const a = engine.sheet(job,s,2,lang), b = engine.sheet(job,s,3,lang);
    const one = engine.grade(a,s.solo!), two = engine.grade(b,s.answers!), draft = engine.grade(b,s.draft!);
    return { a, b, one, two, draft, gap: two.total - one.total };
  }
  function solutions(paper: Sheet, answers: string[], scores: number[], draft?: string[]) {
    return `<details class="panel"><summary>${draft ? t("3교시","Round 3") : t("2교시","Round 2")} · ${paper.title}</summary>
      ${paper.questions.map((q,i) =>
        (i===0 || i===3 ? brief(paper,i===0) : "") +
        `<article><b>${i+1}. ${esc(q.text)}</b><p>${draft ? t("AI 초안 ","Draft ") + draft[i] + " → " : ""}${t("제출 ","Answer ")}${answers[i]}　·　${t("정답 ","Key ")}${q.key}　·　<strong>${scores[i]} / ${q.points}</strong></p>
        ${q.choices.map((v,k) => `<div>${"ABCD"[k]}. ${esc(v)}</div>`).join("")}
        <p class="why">${esc(q.why)}</p></article>`).join("")}</details>`;
  }
  function result(s: Sitting) {
    const { a,b,one,two,draft,gap } = scores(s);
    const gained = two.points.filter((n,i) => n>draft.points[i]!).length;
    const lost = two.points.filter((n,i) => n<draft.points[i]!).length;
    const row = (name:string,x:number,y:number,max:number) => `<tr><th scope="row">${name}</th><td>${x} / ${max}</td><td>${y} / ${max}</td></tr>`;
    return `<p class="eyebrow">${stamp(s)} · ${new Date(s.finished!).toLocaleDateString(lang)} · ${s.id}</p>
      <h1>${t("우리 팀 성적표","Your team report")}</h1>
      <div class="marks">${[t("2교시 · AI 단독","2 · AI alone"),t("3교시 · 함께","3 · Together"),t("점수 차이","Difference")].map((label,i) =>
       `<div>${label}<strong>${[one.total,two.total,diff(gap)][i]}<small>${t("점"," pts")}</small></strong></div>`).join("")}</div>
      <section class="panel"><h2>${t("내가 검토한 3교시 답안","Your round 3 review")}</h2>
      <p>${t(`가져온 초안 ${draft.total}점 → 최종 ${two.total}점. 오답을 고친 문항 ${gained}개, 정답을 오답으로 바꾼 문항 ${lost}개.`,
        `Imported draft ${draft.total} → final ${two.total}. Errors corrected: ${gained}. Errors introduced: ${lost}.`)}</p>
      <p class="why">${t("두 교시 문제는 다릅니다. 점수 차이에는 문제 난이도와 AI 응답 차이도 섞입니다. 개인의 기여도로 단정하거나 직군끼리 비교할 수 없어요.", "Different tasks and AI replies can affect the gap. It cannot measure personal impact or rank roles.")}</p>
      <table><thead><tr><th>${t("채점 기준", "Breakdown")}</th><th>${solo()}</th><th>${team()}</th></tr></thead>
      <tbody>${row(t("공통","Shared"),one.common,two.common,30)}${row(t("직무","Role"),one.work,two.work,70)}</tbody>
      <tbody>${axes().map((v,i) => row(v,one.areas[i]!,two.areas[i]!,[25,25,20,15,15][i]!)).join("")}</tbody></table>
      <p>${t("마지막 다섯 기준은 같은 100점을 다시 나눈 값입니다. 지시 선택과 직무 계산은 각각 7번과 8번의 답으로 채점합니다.", "The five criteria split the same 100 points. Items 7 and 8 score instruction choice and role calculation.")}</p></section>
      <h2 class="heading">${t("문항별 풀이","Solutions")}</h2>${solutions(a,s.solo!,one.points)}${solutions(b,s.answers!,two.points,s.draft)}
      <div class="row actions"><button id="print">${t("인쇄","Print")}</button><button id="again" class="primary">${t("다시 도전","Try again")} →</button></div>`;
  }
  function records() {
    return `<h1>${t("직군별 성적","Past attempts")}</h1><p>${t("최근 20회까지 이 브라우저에 보관합니다.", "Up to 20 completed attempts in this browser.")}</p>` +
      (history.length ? catalog[lang].map(j => {
        const list = history.filter(s => s.job===j.id);
        if (!list.length) return "";
        return `<h2 class="heading">${j.name}</h2>` + list.map(s => {
          const {one,two,gap} = scores(s);
          return `<button class="record" data-index="${history.indexOf(s)}"><span>${new Date(s.finished!).toLocaleString(lang)} · ${esc(s.ai)}</span><strong>${solo()} ${one.total} → ${team()} ${two.total} (${diff(gap)})　›</strong></button>`;
        }).join("");
      }).join("") : `<section class="panel">${t("아직 완료한 시험이 없어요.", "No completed attempts yet.")}</section>`) +
      `<div class="row actions"><button class="primary" id="back">${t("시험장으로","Back to practice")} →</button>
      ${history.length || active || last ? `<button id="forget">${t("시험 기록 지우기","Clear attempts")}</button>` : ""}</div>`;
  }

  function go(next: typeof tab, focus=true) {
    tab = next;
    document.documentElement.lang = lang;
    document.title = t("춘식이 정비소 · 직군별 실전 시험", "Chunsik's Garage · Role practice");
    const main = el("main");
    el("header").innerHTML = `<button id="home">${img(art.face,"face")}${t("춘식이 정비소", "Chunsik's Garage")}</button><nav><button id="lang">${t("EN","한국어")}</button><button id="records">${t("내 성적","History")}</button></nav>`;
    notify();
    el("foot").textContent = t("자율 시험 · 이 브라우저에 진행 중인 답과 최근 성적 20회 저장 · 버전 ", "Self-guided · One attempt and up to 20 reports stored in this browser · Version ") + engine.version;
    click("lang", () => { lang = lang==="ko" ? "en" : "ko"; go(tab); });
    click("home", () => go("home"));
    click("records", () => go("records"));
    if (tab==="home") {
      main.innerHTML = home();
      if (active) click("resume", () => go("paper"));
      field("model").oninput = () => { model = field("model").value; };
      el("start").onsubmit = e => { e.preventDefault(); start(); };
      document.querySelectorAll<HTMLButtonElement>("[data-job]").forEach(btn => btn.onclick = () => {
        selected = btn.dataset.job!;
        go("home",false);
        document.querySelector<HTMLButtonElement>('[data-job="'+selected+'"]')!.focus({preventScroll:true});
      });
    } else if (tab==="paper") {
      const s = active!;
      const paper = engine.sheet(jobFor(s),s,s.solo ? 3 : 2,lang);
      main.innerHTML = `<p class="eyebrow">${stamp(s)} · ${paper.code}</p>
        <h1>${s.draft ? t("3교시 · 내 답 검토","3 · Review") : s.solo ? t("3교시 · 함께 풀기","3 · Together") : t("2교시 · AI 단독","2 · AI alone")}</h1>` +
        (s.draft ? review(s,paper) : packetView(s,paper));
      if (s.draft) bindReview(s,paper); else bindImport(s,paper);
    } else if (tab==="report") {
      main.innerHTML = result(report!);
      click("print", () => window.print());
      click("again", () => { model=report!.ai; selected=report!.job; go("home"); });
    } else {
      main.innerHTML = records();
      click("back", () => go("home"));
      if (el("forget")) click("forget", () => {
        if (!confirm(t("이 브라우저의 직군 시험 기록과 진행 중인 답을 모두 지울까요? 되돌릴 수 없습니다.", "Clear all role reports and any current attempt in this browser? This cannot be undone."))) return;
        try {
          if (localStorage.getItem(key) !== last) {
            warning = () => t("기록이 바뀌었습니다. 다시 열어 확인하세요.", "Records changed. Reopen before clearing.");
            notify();
            return;
          }
          localStorage.removeItem(key);
          last = null;
          warning = () => "";
        } catch { warning = () => t("브라우저에 저장한 기록은 지우지 못했습니다.", "Could not clear browser storage."); }
        active = report = undefined;
        history = [];
        edits.clear();
        instruction = model = selected = raw = "";
        keep();
        go("records");
      });
      document.querySelectorAll<HTMLButtonElement>("[data-index]").forEach(btn => btn.onclick = () => {
        report = history[Number(btn.dataset.index)]!;
        go("report");
      });
    }
    if (focus) {
      window.scrollTo(0,0);
      main.querySelector("h1")!.setAttribute("tabindex","-1");
      main.querySelector("h1")!.focus({preventScroll:true});
    }
  }
  // 접힌 풀이는 인쇄하면 제목만 남으므로 인쇄하는 동안만 펼친다. 브라우저 메뉴에서 인쇄해도 같다.
  let folded: HTMLDetailsElement[] = [];
  window.onbeforeprint = () => {
    folded = [...document.querySelectorAll("details")].filter(box => !box.open);
    folded.forEach(box => { box.open = true; });
  };
  window.onafterprint = () => folded.forEach(box => { box.open = false; });
  if (active) {
    model = active.ai;
    selected = active.job;
    const next = active.checked?.findIndex(v => !v);
    index = next === -1 ? 8 : next ?? 0;
    try {
      const [at, a, b] = JSON.parse(sessionStorage.getItem(key) ?? "[]");
      // 다른 창에서 다음 교시로 넘어갔으면 앞 교시에 적던 글을 넣지 않는다.
      if (!active.draft && at === round() && typeof a === "string" && typeof b === "string") [instruction, raw] = [a, b];
    } catch { /* 읽지 못하면 빈 칸으로 연다. */ }
  }
  go(active ? "paper" : "home",false);
}
