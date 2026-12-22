// 모든 직군의 두 과제를 공개 자료로 다시 풀어 보고, 응시 도중의 예외와 실제 명령을 검증한다.
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.ts";
import { practiceArgs } from "../../src/commands/practice.ts";
import { studioEngine, type Sheet, type Sitting } from "../../src/studio/engine.ts";
import { jobsFor } from "../../src/studio/jobs.ts";
import { makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

const engine = studioEngine();
const ko = jobsFor("ko"), en = jobsFor("en");
const sample: Sitting = { id:"2B3C4D5E", first:0, job:"dev", ai:"test", started:1 };
const keys = (sheet: Sheet) => sheet.questions.map(q => q.key);
const paper = engine.sheet(ko[0]!, sample, 2, "ko");
const answers = keys(paper);
const line = [paper.code,...answers].join("|");

// 지문과 표에서 직접 구한 값. 생성기의 계산식·정답 필드는 참조하지 않는다.
function independentCheck(role:string, text:string) {
  const nums = text.match(/\d+/g)!.map(Number);
  const [a,b,c,d,e,f] = nums as [number,number,number,number,number,number];
  switch (role) {
    case "dev": return a + 2*a + 4*a + 8*a;
    case "marketing": return (b-c)*100/a;
    case "design": return (a-2*b-(d-1)*c)/d;
    case "product": return a+Math.max(b,c)+d;
    case "office": return a-b-c+d;
    case "sales": return (a*b+c*d)/100;
    case "shop": return Math.floor((a-b)/c);
    case "management": return a/(b-c);
    case "data": return (b+d)*100/(a+c);
    case "everyday": return (e-a)*60+f-b-c-d;
    default: throw Error(role);
  }
}
function solve(sheet: Sheet, role: string) {
  const q = sheet.questions;
  function letter(i: number, target: string) {
    const choices = q[i]!.choices;
    expect(new Set(choices).size).toBe(4);
    expect(choices).toContain(target);
    return "ABCD"[choices.indexOf(target)]!;
  }
  const counts = [...sheet.memo.matchAll(/(\d+)명/g)].map(m => Number(m[1]));
  const rule = sheet.brief.match(/(≤|≥) (\d+)\./)!;
  const limit = Number(rule[2]);
  const rows = sheet.rows.map(([id,x,y,status,n]) => {
    const rate = ["marketing","management","data"].includes(role);
    const amount = rate ? Number(x)*100/Number(y) : ["sales","shop","product"].includes(role) ? Number(x)-Number(y) : Number(x)+Number(y);
    const ok = status==="완료" && (rule[1]==="≤" ? amount<=limit : amount>=limit);
    return { id, ok, n:Number(n) };
  });
  const accepted = rows.filter(r => r.ok);
  expect(accepted).toHaveLength(3);
  const claims = [...q[5]!.text.matchAll(/([A-F]) (포함|제외)/g)];
  expect(claims.length).toBe(2);
  const wrong = claims.filter(c => rows.find(r => r.id===c[1])!.ok !== (c[2]==="포함"));
  const metric = sheet.brief.split(" = ")[0]!.split(". ").at(-1)!;
  return [
    letter(0, sheet.form ? "운영팀" : "금요일 16:00"),
    String(counts[0]!+counts[1]!-counts[2]!+(sheet.form ? 1 : -1)*counts[3]!),
    letter(2,sheet.form ? "중복을 뺀 전체 초대 인원" : "두 달의 동일 기준 고유 방문자 수"),
    accepted.map(r => r.id).join(""),
    String(accepted.reduce((sum,r) => sum+r.n,0)),
    letter(5,wrong.length===0 ? "둘 다 맞음" : wrong.length===2 ? "둘 다 틀림" : sheet.columns[0]+" "+wrong[0]![1]+"만 틀림"),
    letter(6,metric+" "+(rule[1]==="≤" ? "<" : ">")+" "+limit+" · 보류 제외"),
    String(independentCheck(role,q[7]!.text)),
  ];
}

describe("직군별 시험의 공통 척도", () => {
  it("10개 직군, 두 과제와 두 언어의 수치와 정답을 대조한다", () => {
    expect(new Set(ko.map(j => j.id)).size).toBe(10);
    expect(en.map(j => j.id)).toEqual(ko.map(j=>j.id));
    for (const [i,j] of ko.entries()) {
      for (const id of ["00000000","00000001","FFFFFFFF","1A2B3C4D","CB329FA0"]) {
        const s = {...sample,id,job:j.id};
        const a = engine.sheet(j,s,2,"ko"), b = engine.sheet(j,s,3,"ko");
        expect(a.title).not.toBe(b.title);
        expect(a.rows).not.toEqual(b.rows);
        expect(engine.sheet(j,{...s,first:1},2,"ko").questions).toEqual(b.questions);
        for (const round of [2,3] as const) {
          const sheet = round===2 ? a : b;
          const oracle = solve(sheet,j.id);
          expect(keys(sheet)).toEqual(oracle);
          expect(keys(engine.sheet(en[i]!,s,round,"en"))).toEqual(oracle);
          expect(engine.grade(sheet,oracle)).toEqual({total:100,common:30,work:70,areas:[25,25,20,15,15],points:[10,10,10,15,15,10,15,15]});
        }
      }
    }
  });

  it("직군별 수치 범위와 직무 검산의 16가지 변형을 검증한다", () => {
    for (const job of ko) for (const p of [2,3] as const) {
      const values = new Set<string>();
      for (let n=0;n<16;n++) {
        const id="1122334"+n.toString(16).toUpperCase();
        const s=engine.sheet(job,{...sample,id},p,"ko");
        const task=s.questions[7]!;
        expect(Number(task.key)).toBe(independentCheck(job.id,task.text));
        values.add(task.key);
        for(const row of s.rows) {
          const y=Number(row[2]);
          if(job.id==="product") expect(y>=8 && y<=20).toBe(true);
          if(job.id==="design") expect(y>=24 && y<=64 && y%8===0).toBe(true);
          if(job.id==="everyday") expect(y>=40 && y<=100).toBe(true);
          if(job.id==="sales") expect(y/Number(row[1])).toBeGreaterThan(.4);
          expect(Number(row[1])).toBeGreaterThan(0);
        }
      }
      expect(values.size).toBe(16);
    }
  });

  it("오답마다 그 문항만 감점하고 전부 틀리면 0점이다", () => {
    const wrong = paper.questions.map(q => q.kind==="number" ? "0" : q.key==="A" ? "B" : "A");
    expect(engine.grade(paper,wrong).total).toBe(0);
    for (let i=0;i<8;i++) {
      const one = answers.slice();
      one[i]=wrong[i]!;
      expect(engine.grade(paper,one).total).toBe(i<3 || i===5 ? 90 : 85);
    }
  });

  it("형식 오류, 다른 회차와 다른 교시를 오답으로 채점하지 않는다", () => {
    expect(engine.parse(paper,"답안입니다.\n\x60"+line.replace(answers[3]!,answers[3]!.split("").join(","))+"|\x60")).toEqual(answers);
    expect(engine.parse(paper,line+"\n"+line)).toBeNull();
    expect(engine.parse(paper,line.toLowerCase())).toEqual(answers);
    expect(engine.parse(paper,"\x60\x60\x60text\n"+line+"\n\x60\x60\x60")).toEqual(answers);
    expect(engine.parse(paper,line.replace(answers[3]!,answers[3]!.split("").reverse().join("")))).toEqual(answers);
    for (const bad of ["", line+"|A", line.replace("-2|","-3|"),line.replace(sample.id,"AABBCCDD"),line.replace(answers[3]!,"AA"),line+"명",line.slice(0,line.lastIndexOf("|")),line.repeat(200)]) {
      expect(engine.parse(paper,bad)).toBeNull();
    }
    expect(() => engine.grade(paper,new Array(8))).toThrow();
    expect(() => engine.grade(paper,[])).toThrow();
    const packet = engine.packet(paper,"ko","모두 확인해 줘");
    expect(packet).toContain("모두 확인해 줘");
    expect(packet).not.toContain(line);
    expect(packet).not.toContain(paper.questions[7]!.why);
  });

  it("미완료와 완료 상태를 구별하고 잘못된 저장 기록은 제외한다", () => {
    const team = keys(engine.sheet(ko[0]!,sample,3,"ko"));
    const s = {...sample,solo:answers,draft:team,answers:team,checked:team.map(() => true),finished:9};
    for (const good of [sample,{...sample,solo:answers},s]) expect(engine.valid(good,ko)).toBe(true);
    for (const bad of [null,{}, {...s,job:"other"},{...s,checked:[]},{...s,finished:0},{...s,checked:team.map(() => false)},{...s,solo:undefined},{...s,answers:["A"]},{...s,id:"<tag>"}]) {
      expect(engine.valid(bad,ko)).toBe(false);
    }
  });
});

it("실제 명령은 시험장만 만들고 별도 응시 세션과 이전 결과를 건드리지 않는다",async () => {
  const homedir = await makeTemp();
  const openReport = vi.fn(async () => true);
  const launchSupervisor = vi.fn(async () => {});
  const ctx = { homedir, env:{}, practice:{openReport,launchSupervisor}, entryFile:"test" };
  const stdout = vi.spyOn(process.stdout,"write").mockImplementation(() => true);
  try {
    const base = join(homedir,".chunsik-garage","practice");
    const path = join(base,"studio","index.html");
    await put(join(base,"index.json"),"기존 성적");
    expect(await main(["practice","studio","--lang","ko","--no-open"],ctx)).toBe(0);
    expect(openReport).not.toHaveBeenCalled();
    expect(await readFile(path,"utf8")).toContain('<html lang="ko">');
    expect(await main(["practice","studio","--lang","en"],ctx)).toBe(0);
    expect(openReport).toHaveBeenCalledWith(path,process.platform);
    expect(await readFile(path,"utf8")).toContain('<html lang="en">');
    expect(await readFile(join(base,"index.json"),"utf8")).toBe("기존 성적");
    expect((await readdir(base)).sort()).toEqual(["index.json","studio"]);
    expect(launchSupervisor).not.toHaveBeenCalled();
    for (const arg of ["--confirm","--tools","--lang","start","--open"]) expect(practiceArgs(["studio",arg])).toBeNull();
  } finally {
    stdout.mockRestore();
    await removeTemp(homedir);
  }
});
