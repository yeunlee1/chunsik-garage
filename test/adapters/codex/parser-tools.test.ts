// Codex 세션 해석 2. 도구(실행 층의 이름별 호출·결과·오류, 턴마다 호출 층과 실행 층 가운데 큰 쪽), 정체 모를 항목 종류, 사람 요청, 모델과 추론 강도, 압축, 끊은 턴, MCP 호출, 지침 크기, 시각이 없는 세는 줄을 시험한다(설계 9.6, 9.7)
import { describe, expect, it } from "vitest";
import { fnv1a64 } from "../../../src/adapters/common/hash.ts";
import { CodexSessionParser, commandTextOf, outputTextOf, skillFiles, skillHeaders, skillReadTexts } from "../../../src/adapters/codex/parser.ts";
import { emptyToolCounts } from "../../../src/adapters/types.ts";
import { codexSkillPlace } from "../../../src/core/stage.ts";

const TZ = "Asia/Seoul";
const T = "2026-11-10T01:00:00Z";
const line = (type: string, payload: Record<string, unknown>, timestamp = T) => JSON.stringify({ timestamp, type, payload });
const meta = () => line("session_meta", { id: "s", thread_source: "user" });
const item = (item: Record<string, unknown>, timestamp = T) => line("event_msg", { type: "item_completed", item }, timestamp);
const started = () => line("event_msg", { type: "task_started", turn_id: "t" });
const completed = () => line("event_msg", { type: "task_complete", turn_id: "t" });
const call = (name: string, timestamp = T) => line("response_item", { type: "custom_tool_call", name, call_id: `c-${name}` }, timestamp);
const usage = (n: number) => ({ input_tokens: n, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: n + 1 });
const record = (id: string, n: number) => line("token_usage_record", { response_id: id, usage: usage(n), thread_token_usage: usage(n) });
function run(lines: string[]) {
  const parser = new CodexSessionParser({ recordId: "r", timeZone: TZ });
  for (const text of lines) parser.line(text);
  return parser.finish(null, false);
}
const day = (lines: string[]) => run(lines).days["2026-11-10"]!;
/** 읽는 명령에 적힌 스킬 파일의 자리들. 어떤 명령인지 모르는 것은 넣지 않는다 */
const skillFilePlaces = (text: string): string[] => skillFiles(text).flatMap(({ read, places }) => (read === true ? places : []));
/** 출력에 나온 머리말의 이름들. 이름이 없으면 설명 글의 지문이다 */
const skillHeaderMarks = (text: string): string[] => skillHeaders(text).map(({ name }) => name).sort();

describe("스킬 파일 읽기(규칙 2.0.0)", () => {
  // Codex는 스킬을 쓸 때 SKILL.md를 읽는 명령을 남긴다. 읽는 명령에 나온 스킬 폴더의 자리를, 그 호출의 출력에 스킬 머리말이 나왔을 때만 지문으로 날마다 센다. 셋팅 단계의 스킬 종류가 쓴다(짝 4~6차)
  const exec = (callId: string, input: string, timestamp = T) => line("response_item", { type: "custom_tool_call", name: "exec", call_id: callId, input }, timestamp);
  const command = (callId: string, args: Record<string, unknown>) => line("response_item", { type: "function_call", name: "exec_command", call_id: callId, arguments: JSON.stringify(args) });
  const output = (callId: string, text: unknown) => line("response_item", { type: "function_call_output", call_id: callId, output: text });
  const header = (name: string) => `---\nname: ${name}\ndescription: 시험용 스킬\n---\n\n# ${name}\n`;
  const shown = (callId: string, name = "helper") => output(callId, header(name));
  // 열쇠는 스킬 폴더 경로의 끝 셋(작은 글자)과 출력에 나온 머리말 이름의 짝의 지문이다. 평가가 깐 스킬의 설치 자리·이름과 맞춘다(짝 5~7차)
  const read = (place: string, name: string) => fnv1a64(`${place}|${name}`);
  it("읽는 명령에 나온 SKILL.md의 자리를, 출력에 스킬 머리말이 나온 호출마다 한 번씩 센다. 경로 구분은 빗금과 역빗금 둘 다다", () => {
    const cell = day([
      meta(),
      exec("c1", "Get-Content -Raw 'C:/Users/u/.agents/skills/orca-cli/SKILL.md'"),
      shown("c1", "orca-cli"),
      exec("c2", "cat ~/.codex/skills/pair-working/SKILL.md ~/.codex/skills/pair-working/SKILL.md"),
      shown("c2", "pair-working"),
      line("response_item", { type: "function_call", name: "shell", call_id: "c3", arguments: JSON.stringify({ command: ["powershell", "-c", String.raw`type C:\Users\u\.codex\skills\agent-desktop\SKILL.md`] }) }),
      // 옛 꼴의 출력은 {output, metadata}를 담은 JSON 글이다
      output("c3", JSON.stringify({ output: header("agent-desktop"), metadata: { exit_code: 0 } })),
    ]);
    expect(cell.skillReads).toEqual({ [read(".codex/skills/agent-desktop", "agent-desktop")]: 1, [read(".agents/skills/orca-cli", "orca-cli")]: 1, [read(".codex/skills/pair-working", "pair-working")]: 1 });
    // 폴더 이름의 글은 요약에 남기지 않는다(짝 4차)
    expect(JSON.stringify(run([meta(), exec("c9", "cat ~/.codex/skills/secret-folder-77/SKILL.md"), shown("c9", "secret-folder-77")]))).not.toContain("secret-folder-77");
  });
  it("실행 명령의 이름은 버전마다 다르다(0.149까지의 shell_command). 출력 앞의 끝 코드와 걸린 시간은 머리말을 가리지 않는다(16차)", () => {
    for (const name of ["exec_command", "shell_command", "shell", "local_shell", "unified_exec"]) {
      const cell = day([meta(), line("response_item", { type: "function_call", name, call_id: "c1", arguments: JSON.stringify({ command: "Get-Content ~/.codex/skills/helper/SKILL.md", workdir: "C:/w" }) }), output("c1", `Exit code: 0\nWall time: 0.2 seconds\nOutput:\n${header("helper")}`)]);
      expect(cell.skillReads, name).toEqual({ [read(".codex/skills/helper", "helper")]: 1 });
    }
  });
  it("실행 명령이 아닌 호출(파일 고치기, 계획, 메모)에 경로가 나오기만 한 것은 세지 않는다(짝 4차)", () => {
    const other = (callId: string, name: string, input: string) => line("response_item", { type: "custom_tool_call", name, call_id: callId, input });
    const cell = day([meta(), other("c1", "apply_patch", "*** Update File: ~/.codex/skills/a/SKILL.md"), shown("c1"), other("c2", "update_plan", "see ~/.codex/skills/b/SKILL.md"), shown("c2"), exec("c3", "cat ~/.codex/skills/c/SKILL.md"), shown("c3", "c")]);
    expect(cell.skillReads).toEqual({ [read(".codex/skills/c", "c")]: 1 });
  });
  it("경로를 찍기만 하거나 다른 파일(.bak)이거나 명령이 아닌 칸(작업 폴더, 사유)에 나온 것은 출력이 어떻든 세지 않는다(짝 5차)", () => {
    const raw = "/home/u/.codex/skills/helper/SKILL.md";
    const cases = [{ cmd: `Write-Output ${raw}` }, { cmd: `echo "${raw}"` }, { cmd: `Get-Content ${raw}.bak` }, { cmd: "pwd", workdir: raw, justification: `read ${raw}` }, { cmd: `Copy-Item ./SKILL.md ${raw}` }, { cmd: `cat notes.txt; Write-Output ${raw}` }, { cmd: `cat ~/.claude/agents/reviewer.md; ls ${raw}` }];
    const cell = day([meta(), ...cases.flatMap((args, index) => [command(`c${index}`, args), shown(`c${index}`)])]);
    expect(cell.skillReads).toEqual({});
  });
  it("읽는 명령이 보여도 출력에 스킬 머리말이 없으면 세지 않는다. 명령을 글로 찍기, 다른 파일에서 경로 찾기, 주석, 읽기 실패, 출력이 없는 호출이다(짝 6차)", () => {
    const raw = "/home/u/.codex/skills/helper/SKILL.md";
    const cell = day([
      meta(),
      command("c1", { cmd: `Write-Output 'Get-Content ${raw}'` }),
      output("c1", `Get-Content ${raw}`),
      command("c2", { cmd: `rg -F '${raw}' README.md` }),
      output("c2", `README.md:12: see ${raw}`),
      command("c3", { cmd: `cat README.md # ${raw}` }),
      output("c3", "# 안내\n이 저장소의 쓰는 법\n"),
      command("c4", { cmd: `Get-Content ${raw}` }),
      output("c4", `Get-Content: Cannot find path '${raw}' because it does not exist.\nProcess exited with code 1`),
      command("c5", { cmd: `cat ${raw}` }),
    ]);
    expect(cell.skillReads).toEqual({});
  });
  it("파이프·여러 명령·빈칸이 든 따옴표 경로, 줄 번호가 붙은 출력, 묶음 폴더 안의 스킬도 센다(짝 5·6차)", () => {
    const cell = day([
      meta(),
      command("c1", { cmd: String.raw`Get-Content -Raw "C:\Users\John Doe\.codex\skills\helper\SKILL.md"`, workdir: "C:/work" }),
      shown("c1"),
      command("c2", { cmd: "nl -ba /home/u/.codex/skills/helper/SKILL.md | sed -n '1,120p'" }),
      output("c2", "     1\t---\n     2\tname: helper\n     3\tdescription: 시험용\n     4\t---"),
      command("c3", { cmd: "echo start; sed -n '1,200p' /home/u/.codex/skills/other/SKILL.md" }),
      shown("c3", "other"),
      command("c4", { cmd: "cat ~/.codex/skills/team/review/SKILL.md" }),
      shown("c4", "review"),
    ]);
    expect(cell.skillReads).toEqual({ [read(".codex/skills/helper", "helper")]: 2, [read(".codex/skills/other", "other")]: 1, [read("skills/team/review", "review")]: 1 });
  });
  it("경로는 따옴표로 감쌌으면 여는 따옴표부터다. 폴더 이름의 빈칸·괄호·& 같은 글자에서 끊지 않는다. 역빗금으로 가린 글자와 다음 줄로 이은 명령도 같다(짝 12차)", () => {
    const [posix, windows] = ["/home/u/.codex/skills", String.raw`C:\Users\u\.agents\skills`];
    const cases: [string, string][] = [
      [String.raw`Get-Content -Raw -LiteralPath '${windows}\team tools\reply\SKILL.md' -Encoding UTF8`, `${posix}/team tools/reply`],
      [String.raw`Get-Content "$HOME\.codex\skills\team tools\SKILL.md"`, `${posix}/team tools`],
      [`cat "${posix}/R&D (old), a=b; bob's/reply/SKILL.md"`, `${posix}/R&D (old), a=b; bob's/reply`],
      [String.raw`cat ${posix}/R\&D\ \(old\)\ bob\'s/reply/SKILL.md`, `${posix}/R&D (old) bob's/reply`],
      [`bash -lc "cat '${posix}/team tools/reply/SKILL.md'"`, `${posix}/team tools/reply`],
      [String.raw`bash -lc "cat ${posix}/team\ tools/reply/SKILL.md"`, `${posix}/team tools/reply`],
      [String.raw`bash -lc "cat \"${posix}/team tools/reply/SKILL.md\""`, `${posix}/team tools/reply`],
      ["await fs.readFile(`${home}/.codex/skills/team tools/reply/SKILL.md`, 'utf8')", `${posix}/team tools/reply`],
      // 윈도우 경로의 역빗금은 가림 글자가 아니다
      [String.raw`type ${windows}\@team\reply\SKILL.md`, `${posix}/@team/reply`],
      // 바깥 따옴표가 명령 전체를 감쌌으면 경로는 그 안에서 시작한다
      [`bash -lc "sed -n 1,200p ${posix}/team/reply/SKILL.md"`, `${posix}/team/reply`],
      // 이름의 한쪽만 감싼 경로
      [`cat ${posix}/"team tools"/reply/SKILL.md`, `${posix}/team tools/reply`],
      [`cat "$HOME"/.codex/skills/reply/SKILL.md`, `${posix}/reply`],
      [`sed -n '1,200p' \\\n  ${posix}/team/reply/SKILL.md`, `${posix}/team/reply`],
      [String.raw`Get-Content -Raw ${"`"}${"\n"}  '${windows}\reply\SKILL.md'`, "/home/u/.agents/skills/reply"],
    ];
    for (const [text, path] of cases) expect(skillFilePlaces(text), text).toEqual([codexSkillPlace(path)]);
    // 닫힌 따옴표 안의 명령 구분 글자는 명령을 가르지 않는다
    for (const text of [`sed -n '1,120p;120q' ${posix}/reply/SKILL.md`, `rg -n "name|description" '${posix}/reply/SKILL.md'`]) expect(skillFilePlaces(text), text).toEqual([codexSkillPlace(`${posix}/reply`)]);
    expect(skillFilePlaces(`cat 'a;b.txt'; ls ${posix}/reply/SKILL.md`)).toEqual([]);
    // 따옴표가 있으면 맨 앞 폴더의 빈칸이 이름의 것인지 모르므로 두 자리를 다 낸다
    expect(skillFilePlaces(`cat '${posix}/my skills/pack/reply/SKILL.md'`)).toContain(codexSkillPlace(`${posix}/my skills/pack/reply`));
    // 여러 파일을 함께 읽어도 저마다 제 따옴표에서 시작한다
    expect(skillFilePlaces(`cat '${posix}/team tools/a/SKILL.md' "${posix}/b c/SKILL.md" ${posix}/d/SKILL.md`)).toEqual(["skills/team tools/a", ".codex/skills/b c", ".codex/skills/d"]);
    // 인자 배열의 빈칸은 한 인자의 것이다
    const cell = day([meta(), command("c1", { cmd: cases[0]![0] }), shown("c1", "reply"), command("c2", { command: ["cat", `${posix}/team tools/reply/SKILL.md`] }), shown("c2", "reply"), command("c3", { command: ["bash", "-lc", `cat "${posix}/b c/SKILL.md"`] }), shown("c3", "b c")]);
    expect(cell.skillReads).toEqual({ [read("skills/team tools/reply", "reply")]: 2, [read(".codex/skills/b c", "b c")]: 1 });
  });
  it("이름이 없는 머리말은 설명 글의 지문으로 남긴다. 다른 문서의 머리말일 수 있어 폴더 이름으로 단정하지 않는다. 경로가 여럿이어도 같다(짝 12·13차)", () => {
    const nameless = "---\ndescription: 이름이 없는 스킬\n---\n\n# 본문\n";
    const mark = `|${fnv1a64("이름이 없는 스킬")}`;
    expect([skillHeaderMarks(nameless), skillHeaderMarks("---\nname:\ndescription: 빈 이름\n---"), skillHeaderMarks("---\nname: |\n  x\ndescription: 읽지 못한 이름\n---"), skillHeaderMarks("---\ntitle: 스킬이 아님\n---")]).toEqual([[mark], [`|${fnv1a64("빈 이름")}`], [], []]);
    // 값이 여러 줄이면 이어서 견준다. 따옴표와 블록 표시는 풀지 않는다
    expect(skillHeaderMarks("---\ndescription: >\n  첫 줄\n\n  둘째 줄\nlicense: MIT\n---")).toEqual([`|${fnv1a64("> 첫 줄 둘째 줄")}`]);
    const cell = day([
      meta(),
      command("c1", { cmd: "cat '/home/u/.codex/skills/Team Reply/SKILL.md'" }),
      output("c1", nameless),
      command("c2", { cmd: "cat ~/.codex/skills/a/SKILL.md ~/.codex/skills/b/SKILL.md" }),
      output("c2", `${nameless}${header("b")}`),
    ]);
    // 둘째 명령은 폴더 이름과 짝이 맞지 않는 머리말이 섞여 이름이 있는 것은 설명까지 잇는다(짝 14차)
    const b = `b|${fnv1a64("시험용 스킬")}`;
    expect(cell.skillReads).toEqual({ [read(".codex/skills/team reply", mark)]: 1, [read(".codex/skills/a", b)]: 1, [read(".codex/skills/b", b)]: 1, [read(".codex/skills/a", mark)]: 1, [read(".codex/skills/b", mark)]: 1 });
  });
  it("줄 번호는 번호를 붙여 낸 출력에서만 뗀다. 설명 글의 「10:30」 같은 앞머리를 번호로 떼면 그 줄이 열쇠가 아닌 줄이 되어 머리말을 잃는다(13차)", () => {
    const file = "---\nname: plan\ndescription: |\n 일정\n\n 10:30 회의\n 12| 표\n 3\t탭\n---\n# 본문\n";
    const nameless = file.replace("name: plan\n", "");
    const mark = `|${fnv1a64("| 일정 10:30 회의 12| 표 3\t탭")}`;
    const numbered = (text: string, prefix: (line: number) => string): string => text.split("\n").map((line, index) => prefix(index + 1) + line).join("\n");
    // 번호 뒤에 빈칸만 두는 꼴(awk의 NR, Format 문자열)도 읽는다. 빈 줄은 번호만 남는다(짝 14차)
    for (const prefix of [() => "", (n: number) => `${String(n).padStart(6)}\t`, (n: number) => `${n}:`, (n: number) => `${n}: `, (n: number) => `L${n}: `, (n: number) => `${n}| `, (n: number) => `${n} `, (n: number) => `${String(n).padStart(4)}  `]) {
      expect([skillHeaderMarks(numbered(file, prefix)), skillHeaderMarks(numbered(nameless, prefix))], prefix(1)).toEqual([["plan"], [mark]]);
    }
    // 번호를 붙인 파일과 붙이지 않은 파일이 한 출력에 있어도 저마다 읽는다
    expect(skillHeaderMarks(`${numbered(file, (n) => `${n}:`)}\n${file.replace("plan", "later")}`)).toEqual(["later", "plan"]);
    // 번호 없는 가로줄 뒤에 번호를 붙인 파일이 나와도 읽는다
    expect(skillHeaderMarks(`앞 문서\n---\n${numbered(file, (n) => `${n}:`)}`)).toEqual(["plan"]);
  });
  it("상대 경로와 아주 긴 경로, 풀어 쓴 한글로 적은 폴더 이름도 같은 자리다(13차)", () => {
    // 글 앞에 접두어가 붙어도 따옴표 바로 뒤가 경로의 시작이다
    expect(skillFilePlaces(commandTextOf("await fs.readFile(String.raw`.agents\\skills\\reply\\SKILL.md`, 'utf8')"))).toContain(".agents/skills/reply");
    // 맨 앞 폴더가 skills인 묶음 폴더의 스킬. 이름 안의 따옴표 때문에 앞의 글까지 볼 때도 skills 폴더를 알아본다
    expect(skillFilePlaces(`cat 'skills/pack/team'\\''s tools/SKILL.md'`)).toContain(codexSkillPlace("/home/u/.codex/skills/pack/team's tools"));
    const [group, long] = ["묶음".repeat(60), "a".repeat(200)];
    expect(skillFilePlaces(`cat /home/u/skills/${group}/${long}/SKILL.md`)).toEqual([`skills/${group}/${long}`]);
    const name = "한글 이름";
    expect(name.normalize("NFD")).not.toBe(name);
    for (const [written, installed] of [[name.normalize("NFD"), name], [name, name.normalize("NFD")]] as const) {
      expect(skillFilePlaces(`cat "/Users/u/.codex/skills/${written}/SKILL.md"`)).toContain(codexSkillPlace(`/Users/u/.codex/skills/${installed}`));
    }
  });
  it("빈칸이 아주 길게 이어진 줄이 있어도 길이에 비례해 끝난다(13차)", () => {
    const wide = `x${" ".repeat(400_000)}y`;
    expect(skillHeaderMarks(`${wide}\n---\nname: a\ndescription: b\n${wide}\n---\n${wide}`)).toEqual([]);
    expect(skillHeaderMarks(`${wide}\n---\nname: a\ndescription: b\n  ${wide}\n---\n${wide}`)).toEqual(["a"]);
    expect(skillFilePlaces(`echo ${"\\".repeat(400_000)}; cat /home/u/.codex/skills/a/SKILL.md`)).toEqual([".codex/skills/a"]);
    for (const cmd of [`x ${" ".repeat(400_000)}echo`, `x = (${" ".repeat(400_000)}echo`, `x [${" ".repeat(400_000)}`]) expect(skillFiles(`${cmd} /home/u/.codex/skills/a/SKILL.md`)).toHaveLength(1);
    // 이름이 아주 길게 이어져도 같다. 상한보다 길게 이어진 것은 사본의 이름으로 보지 않는다
    for (const text of ["SKILL.md".repeat(50_000), `SKILL.md.${"a".repeat(400_000)}`]) expect(skillFiles(`cat ${text}; cat /home/u/.codex/skills/a/SKILL.md`)).toHaveLength(1);
    // 한 줄에 스킬 파일 이름이 아주 많아도 같다(짝 14차)
    expect(skillFiles(`${"SKILL.md ".repeat(50_000)}; cat /home/u/.codex/skills/a/SKILL.md`)).toEqual([{ folder: "", places: [], read: null }, { folder: "a", places: [".codex/skills/a"], read: true }]);
  });
  it("폴더 이름에 든 기호와 셸이 그것을 적는 법, 명령을 감싸는 꼴이 어떻게 만나도 깐 스킬의 자리를 찾는다(짝 13차)", () => {
    const names = ["reply", "team tools", "team's tools", "it's 'new'", "R&D", "a;b", "a|b", "(초안) 답장", "[x] y", "a,b=c", "$x y", "#1 {b}", "백`틱 이름", "@team", "-dash", "cat tools"];
    const single = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;
    const double = (text: string): string => `"${text.replace(/["\\$`]/g, "\\$&")}"`;
    // 셸이 문서로 정한 적는 법이다. 작은따옴표, 큰따옴표, 기호마다 가림, 이름만 감쌈
    const posix = [single, double, (path: string) => path.replace(/[^\p{L}\p{N}._/~:-]/gu, "\\$&"), (path: string) => `${path.slice(0, 22)}${double(path.slice(22))}`];
    const powershell = [(path: string) => `'${path.replaceAll("'", "''")}'`, (path: string) => `"${path.replace(/[`"$]/g, "`$&")}"`, (path: string) => path.replace(/[^\p{L}\p{N}._\\:-]/gu, "`$&")];
    const code = (literal: string): string => `const r = await tools.exec_command({cmd:${literal}}); text(r.output)`;
    const wrapped = (cmd: string): string[] => [JSON.stringify({ cmd }), JSON.stringify({ cmd: `cd /x && git status; ${cmd} | head -5` }), code(JSON.stringify(cmd)), code(`'${cmd.replace(/['\\]/g, "\\$&")}'`), ...(/[`]|\$\{/.test(cmd) ? [] : [code(`String.raw\`${cmd}\``)])];
    let seen = 0;
    const missed: string[] = [];
    const look = (inputs: string[], folder: string): void => {
      for (const input of inputs) {
        seen++;
        if (!skillFilePlaces(commandTextOf(input)).includes(codexSkillPlace(folder)!)) missed.push(input);
      }
    };
    for (const name of names) for (const path of [[name], ["pack", name], [name, "reply"]]) {
      const [unix, windows] = [["/home/u/.codex/skills", ...path].join("/"), [String.raw`C:\Users\u\.codex\skills`, ...path].join("\\")];
      for (const quote of posix) {
        const cat = `cat ${quote(`${unix}/SKILL.md`)}`;
        for (const cmd of [cat, `bash -lc ${single(cat)}`, `bash -lc ${double(cat)}`]) look(wrapped(cmd), unix);
      }
      for (const quote of powershell) look(wrapped(`Get-Content -Raw -LiteralPath ${quote(`${windows}\\SKILL.md`)}`), windows);
      look([JSON.stringify({ command: ["cat", `${unix}/SKILL.md`] }), JSON.stringify({ command: ["bash", "-lc", `cat ${double(`${unix}/SKILL.md`)}`] })], unix);
    }
    expect([missed, seen > 3000]).toEqual([[], true]);
  });
  it("원문 글(String.raw)의 역빗금은 경로 구분 그대로 둔다. PowerShell이 겹쳐 적은 작은따옴표와 억음 부호로 가린 빈칸도 푼다(짝 13차)", () => {
    const skills = String.raw`C:\Users\u\.agents\skills`;
    const raw = (inner: string): string => `text((await tools.exec_command({cmd:String.raw\`${inner}\`})).output)`;
    const places = (code: string): string[] => skillFilePlaces(commandTextOf(code));
    const reply = [".agents/skills/reply"];
    expect(places(raw(`Get-Content -Raw -LiteralPath '${skills}\\reply\\SKILL.md'`))).toEqual(reply);
    expect(places(raw(`Get-Content ${skills}\\reply\\SKILL.md`))).toEqual(reply);
    // 원문 글 앞뒤의 보통 글은 전처럼 탈출 글자를 푼다. 원문 글 안의 \n은 줄바꿈이 아니다
    expect(places(`const a = "ls\\nGet-Date"; ${raw(`Get-Content '${skills}\\reply\\SKILL.md'`)}; tools.exec_command({cmd:"ls\\ncat /home/u/.codex/skills/b/SKILL.md"})`)).toEqual([...reply, ".codex/skills/b"]);
    expect(places(raw(`Get-Content '${skills}\\name\\SKILL.md'`))).toEqual([".agents/skills/name"]);
    // 원문 글이 아니면 역빗금 둘이 하나다
    expect(places(`tools.exec_command({cmd:"Get-Content '${skills.replaceAll("\\", "\\\\")}\\\\reply\\\\SKILL.md'"})`)).toEqual(reply);
    // 따옴표 글자는 셸마다 적는 법이 달라 깐 스킬의 자리와 함께 떼고 견준다
    const team = [codexSkillPlace("/home/u/.agents/skills/team's tools/reply")];
    expect(team).toEqual(["skills/teams tools/reply"]);
    expect(skillFilePlaces(`Get-Content -Raw -LiteralPath '${skills}\\team''s tools\\reply\\SKILL.md'`)).toEqual(team);
    expect(skillFilePlaces(`Get-Content '${skills}\\it''s ''new''\\reply\\SKILL.md'`)).toEqual([codexSkillPlace("/h/skills/it's 'new'/reply")]);
    expect(skillFilePlaces(`Get-Content ${skills}\\team\` tools\\reply\\SKILL.md`)).toEqual(["skills/team tools/reply"]);
    expect(skillFilePlaces(`Get-Content ${skills}\\team\`'s\` tools\\reply\\SKILL.md`)).toEqual(team);
    // 바로 앞의 다른 글을 감싼 따옴표까지 거슬러 가지 않는다
    expect(skillFilePlaces(`Select-String 'a''b' '${skills}\\reply\\SKILL.md'`)).toEqual(reply);
    expect(skillFilePlaces("''cat '/home/u/.codex/skills/b/SKILL.md'")).toEqual([".codex/skills/b"]);
  });
  it("코드 실행 도구의 코드 안 명령은 탈출 글자(\\n)를 풀어 가르고, 파일 읽기 함수(readFile)도 읽는 것으로 본다. 출력이 글 조각의 배열이어도 된다(짝 5·6차)", () => {
    const code = (callId: string, input: string) => line("response_item", { type: "custom_tool_call", name: "exec", call_id: callId, input });
    const pieces = (callId: string, name: string) => line("response_item", { type: "custom_tool_call_output", call_id: callId, output: [{ type: "input_text", text: "실행 결과" }, { type: "input_text", text: header(name) }] });
    const cell = day([
      meta(),
      code("c1", String.raw`const out = await tools.exec_command({cmd:"git status --short\nGet-Content -LiteralPath '.agents/skills/team-style/SKILL.md' -Encoding UTF8"});`),
      pieces("c1", "team-style"),
      code("c2", String.raw`var txt = await fsx.readFile('C:\\Users\\nancy\\.codex\\skills\\helper\\SKILL.md', 'utf8');`),
      pieces("c2", "helper"),
      code("c3", String.raw`await tools.exec_command({cmd:"git add -- .agents/skills/team-style/SKILL.md"}); console.log("done")`),
      pieces("c3", "team-style"),
    ]);
    expect(cell.skillReads).toEqual({ [read(".agents/skills/team-style", "team-style")]: 1, [read(".codex/skills/helper", "helper")]: 1 });
  });
  it("SKILL.md가 아닌 파일, skills 폴더가 아닌 곳, 글이 없는 호출은 세지 않는다", () => {
    const cell = day([meta(), exec("c1", "cat ~/.codex/skills/x/README.md ~/notes/SKILL.md"), shown("c1", "x"), line("response_item", { type: "custom_tool_call", name: "exec", call_id: "c2" }), shown("c2")]);
    expect(cell.skillReads).toEqual({});
    expect(skillFilePlaces("cat /home/u/work/docs/reply/SKILL.md; cat /home/u/.codex/skills/reply/xSKILL.md")).toEqual([]);
  });
  it("한 호출에 여러 스킬의 경로가 있으면 출력에 머리말이 나온 스킬의 이름과 짝지은 열쇠만 남는다. 다른 스킬의 머리말은 그 이름이라 깐 스킬과 맞지 않는다(짝 7차)", () => {
    const other = `other|${fnv1a64("시험용 스킬")}`;
    const cell = day([
      meta(),
      command("c1", { cmd: "Get-Content /tmp/kit/skills/other/SKILL.md # /home/u/.codex/skills/helper/SKILL.md" }),
      shown("c1", "other"),
      command("c2", { cmd: "Get-Content /tmp/kit/skills/other/SKILL.md, /home/u/.codex/skills/helper/SKILL.md | Select-Object -First 4" }),
      shown("c2", "other"),
    ]);
    // 주석에 적힌 경로는 없는 것과 같다. 머리말이 하나 모자란 둘째 명령은 설명까지 잇는다(짝 14차)
    expect(cell.skillReads).toEqual({ [read("kit/skills/other", "other")]: 1, [read("kit/skills/other", other)]: 1, [read(".codex/skills/helper", other)]: 1 });
  });
  it("이름이 같은 다른 스킬을 읽은 명령에 적히기만 한 스킬은 읽은 것이 아니다. 어느 파일의 머리말인지 분명할 때만 이름으로 견준다(짝 14차)", () => {
    const [kit, mine] = ["/tmp/kit/skills/helper", "/home/u/.codex/skills/helper"];
    const file = (name: string, description: string): string => `---\nname: ${name}\ndescription: ${description}\n---\n\n# 본문\n`;
    const [ofKit, ofMine] = [file("helper", "다른 도구의 것"), file("helper", "깐 것")];
    const whole = (description: string, name = "helper"): string => `${name}|${fnv1a64(description)}`;
    const texts = (cmd: string, ...shown: string[]): string[] => skillReadTexts(skillFiles(cmd), skillHeaders(shown.join("\n"))).sort();
    const [kitOnly, both] = [["kit/skills/helper|helper"], [".codex/skills/helper|helper", "kit/skills/helper|helper"]];
    const unclear = [`.codex/skills/helper|${whole("다른 도구의 것")}`, `kit/skills/helper|${whole("다른 도구의 것")}`];
    // 주석에 적힌 경로. 따옴표 안의 #이나 낱말 가운데의 #은 주석이 아니다
    for (const cmd of [`cat ${kit}/SKILL.md # ${mine}/SKILL.md`, `# cat ${mine}/SKILL.md\ncat ${kit}/SKILL.md`, `Get-Content '${kit}/SKILL.md' #'${mine}/SKILL.md'`, `cat ${kit}/SKILL.md; # cat ${mine}/SKILL.md`]) expect(texts(cmd, ofKit), cmd).toEqual(kitOnly);
    for (const cmd of [`grep -v '^ #' ${mine}/SKILL.md`, `echo a#b; cat ${mine}/SKILL.md`, `echo "# 제목"; cat '${mine}/SKILL.md'`]) expect(texts(cmd, ofMine), cmd).toEqual([both[0]]);
    expect(texts("cat '/home/u/a #b/.codex/skills/helper/SKILL.md'", ofMine)).toEqual([both[0]]);
    // 돌지 않은 갈래, 찾기만 한 명령, 실패한 읽기, 있는지만 본 것, 어느 폴더의 것인지 모르게 적은 것
    const parts = [
      `if (Test-Path ${kit}/SKILL.md) { Get-Content ${kit}/SKILL.md } else { Get-Content ${mine}/SKILL.md }`,
      `Get-Content ${kit}/SKILL.md; Select-String -Quiet helper ${mine}/SKILL.md`,
      `cat ${kit}/SKILL.md || cat ${mine}/SKILL.md`,
    ];
    for (const cmd of parts) expect(texts(cmd, ofKit), cmd).toEqual(unclear);
    for (const cmd of [`cd ${kit} && cat SKILL.md; grep -c x ${mine}/SKILL.md`, `cat /tmp/kit/skills/*/SKILL.md; grep -c x ${mine}/SKILL.md`, `for f in /tmp/kit/skills/*; do cat $f/SKILL.md; done; grep -c x ${mine}/SKILL.md`]) {
      expect(texts(cmd, ofKit), cmd).toContain(unclear[0]);
      expect(texts(cmd, ofKit), cmd).not.toContain(both[0]);
    }
    expect(texts(`ls ${kit}/SKILL.md; cat ${mine}/SKILL.md`, ofMine)).toEqual([`.codex/skills/helper|${whole("깐 것")}`]);
    // 스킬 파일의 옛 사본(SKILL.md.bak)은 이름이 같은 머리말을 낸다. 사본을 읽고 깐 것은 찾기만 했으면 읽은 것이 아니고, 둘 다 읽었으면 이름으로 맞는다(짝 15차)
    for (const tail of [".bak", ".old", "~", "-2026", ".bak.1"]) {
      const old = `${mine}/SKILL.md${tail}`;
      for (const cmd of [`if (Test-Path ${old}) { Get-Content ${old} } else { Get-Content ${mine}/SKILL.md }`, `cat '${old}'; Select-String -Quiet 없는말 '${mine}/SKILL.md'`]) expect(texts(cmd, ofKit), cmd).toEqual([unclear[0]]);
      expect(texts(`cat ${old} ${mine}/SKILL.md`, ofKit, ofMine)).toEqual([both[0]]);
      expect(texts(`cat ${old}`, ofMine)).toEqual([]);
    }
    // 다른 이름의 끝이 SKILL.md인 파일은 스킬 파일이 아니다
    expect(texts(`cat /tmp/xSKILL.md ${mine}/SKILL.md`, ofMine)).toEqual([both[0]]);
    // 여러 폴더를 한꺼번에 가리켜 머리말의 수가 우연히 맞아도 분명하지 않다
    expect(texts(`cat /tmp/kit/skills/*/SKILL.md; grep -c x ${mine}/SKILL.md`, ofKit, file("other", "z"))).not.toContain(both[0]);
    // 끝 셋이 같은 다른 폴더의 것도, 빈칸 뒤가 같은 다른 폴더의 것도 다른 파일이다
    const spaced = texts("cat '/tmp/kit/skills/team tools/helper/SKILL.md' || cat '/home/u/.codex/skills/my tools/helper/SKILL.md'", ofKit);
    expect(spaced).toEqual([`skills/my tools/helper|${whole("다른 도구의 것")}`, `skills/team tools/helper|${whole("다른 도구의 것")}`]);
    expect(texts(`cat /p/.codex/skills/helper/SKILL.md || cat ${mine}/SKILL.md`, ofKit)).toEqual([unclear[0]]);
    // 적힌 파일마다 머리말이 나왔으면 설명을 고친 뒤에도 맞도록 이름만 잇는다. 같은 파일을 두 번 적은 것은 하나다
    expect([texts(`cat ${kit}/SKILL.md ${mine}/SKILL.md`, ofKit, ofMine), texts(`test -f ${mine}/SKILL.md && cat ${mine}/SKILL.md`, ofMine)]).toEqual([both, [both[0]]]);
    // 짝이 맞아도 제 이름이 아닌 머리말과는 설명까지 잇는다
    expect(texts("cat /h/skills/a/SKILL.md /h/skills/b/SKILL.md", file("a", "1"), file("b", "2"))).toEqual([`h/skills/a|a`, `h/skills/a|${whole("2", "b")}`, `h/skills/b|${whole("1", "a")}`, `h/skills/b|b`]);
    // 이름을 폴더와 다르게 지은 스킬은 하나일 때만 남은 머리말과 짝짓는다
    const alias = "/home/u/.codex/skills/alias";
    expect(texts(`cat ${alias}/SKILL.md`, ofMine)).toEqual([".codex/skills/alias|helper"]);
    expect(texts(`cat ${alias}/SKILL.md ${mine}/SKILL.md`, file("renamed", "x"), ofMine)).toEqual([`.codex/skills/alias|${whole("깐 것")}`, ".codex/skills/alias|renamed", `.codex/skills/helper|${whole("깐 것")}`, `.codex/skills/helper|${whole("x", "renamed")}`]);
    // 스킬이 아닌 문서의 머리말이 함께 나왔으면 분명하지 않다
    expect(texts(`cat ${mine}/SKILL.md; cat /tmp/agents/reviewer.md`, ofMine, file("reviewer", "y"))).toEqual([`.codex/skills/helper|${whole("깐 것")}`, `.codex/skills/helper|${whole("y", "reviewer")}`]);
  });
  it("스킬 파일 셋까지의 모든 조합에서, 읽지 않은 파일에는 이름만 이은 열쇠가 남지 않고 읽은 파일에는 이름이나 설명까지 이은 열쇠가 남는다(짝 14차)", () => {
    const kinds = ["a", "b"].flatMap((folder) => ["a", "b", "c"].map((name) => ({ folder, name })));
    const sets = [1, 2, 3].flatMap((size) => Array.from({ length: kinds.length ** size }, (_, n) => Array.from({ length: size }, (_, i) => kinds[Math.floor(n / kinds.length ** i) % kinds.length]!)));
    const wrong: string[] = [];
    let named = 0;
    for (const set of sets) for (let mask = 0; mask < 2 ** set.length; mask++) for (const extra of [[], [{ name: "문서", whole: "문서|0" }]]) {
      const files = set.map(({ folder }, i) => ({ folder, places: [`p${i}`], read: true }));
      const seen = new Set(skillReadTexts(files, [...set.map(({ name }, i) => ({ name, whole: `${name}|${i}` })).filter((_, i) => (mask >> i) % 2 === 1), ...extra]));
      for (const [i, { name }] of set.entries()) {
        const [byName, byWhole, read] = [seen.has(`p${i}|${name}`), seen.has(`p${i}|${name}|${i}`), (mask >> i) % 2 === 1];
        if (byName) named++;
        if (read ? !byName && !byWhole : byName || byWhole) wrong.push(JSON.stringify([set, mask, extra.length, i]));
      }
    }
    expect([sets.length, wrong, named > 0]).toEqual([258, [], true]);
  });
  it("닷넷과 스크립트 언어의 읽기 함수로 스킬 파일을 연 것도 읽은 것이다. 찍기, 있는지만 보기, 옮기기, 쓰기는 읽지 않은 것이고 그 밖은 모르는 것이다(짝 14차)", () => {
    const [windows, unix] = [String.raw`C:\Users\u\.codex\skills\helper\SKILL.md`, "/home/u/.codex/skills/helper/SKILL.md"];
    const reads = [
      `[IO.File]::ReadAllText('${windows}',[Text.Encoding]::UTF8)`,
      `[System.IO.File]::ReadAllText("${windows}")`,
      `[System.IO.File]::ReadAllLines('${windows}') | Select-Object -First 80`,
      `$t = [IO.File]::OpenText('${windows}').ReadToEnd()`,
      `(New-Object System.IO.StreamReader('${windows}')).ReadToEnd()`,
      `[System.IO.StreamReader]::new('${windows}').ReadToEnd()`,
      `python -c "print(open('${unix}', encoding='utf-8').read())"`,
      `ruby -e 'puts File.read("${unix}")'`,
      `php -r 'echo file_get_contents("${unix}");'`,
      `iconv -f cp949 -t utf-8 ${unix}`,
      // 읽는 이름 앞뒤에 빈칸이 없어도 같다. 중괄호 바로 뒤의 명령, 화살표 함수와 배열과 쉼표와 물음표 뒤의 함수, 꺾쇠로 넣은 파일(짝 15차)
      `if(Test-Path '${windows}'){Get-Content -Raw -LiteralPath '${windows}'}`,
      `if($a){'없음'}gc '${windows}'`,
      `node -e "const f=()=>readFileSync('${unix}','utf8');console.log(f())"`,
      `node -e "console.log([readFileSync('${unix}','utf8')].join())"`,
      `node -e "console.log('',readFileSync('${unix}','utf8'))"`,
      `node -e "console.log(''+readFileSync('${unix}','utf8'))"`,
      `node -e "console.log(existsSync('${unix}')?readFileSync('${unix}','utf8'):'')"`,
      `cat<${unix}`,
      // 읽는 이름이 함께 있으면 찍거나 있는지 보는 명령이 앞에 있어도 읽은 것이다. 한 번이라도 읽었으면 읽은 것이다
      `Write-Output (Get-Content -Raw ${unix})`,
      `ls ${unix}; test -f ${unix} && cat ${unix}; ls ${unix}`,
    ];
    const names = ["echo", "printf '%s'", "Write-Output", "Write-Host", "ls -la", "dir", "gci", "Get-ChildItem", "Get-Item", "Get-FileHash", "stat", "wc -l", "md5sum", "sha256sum", "shasum -a 256", "test -f", "if (Test-Path", "[ -f", "[[ ! -e", "cp a", "Copy-Item a", "copy a", "mv a", "move a", "Move-Item a", "rm", "del", "Remove-Item", "ln -s a", "New-Item", "mkdir -p", "touch", "chmod 644", "cat a | tee", "Get-Content a | Tee-Object", "Set-Content -Path", "Add-Content", "Get-Content a | Out-File", "diff a", "cmp a", "git diff --", "cat a >", "cat a >>"];
    const others = [...names.map((name) => `${name} ${unix}`), `cat a >'${unix}'`, `python -c "import os; print(os.path.exists('${unix}'))"`, `fs.existsSync("${unix}")`, `[IO.File]::Exists('${windows}')`, `[IO.File]::Copy('${windows}','x')`, `fs.copyFileSync("${unix}", "x")`, `fs.writeFileSync("${unix}", text)`, `[IO.File]::WriteAllText('${windows}', $text)`, `os.path.isfile("${unix}")`, `os.stat("${unix}")`];
    const unknown = [`$f = '${windows}'; Get-Content $f`, `$f = Get-Item '${windows}'; Get-Content $f`, `f=$(ls ${unix}); cat "$f"`, `$files = @('${windows}'); foreach ($f in $files) { Get-Content $f }`, `show "${unix}"`, `python validate.py ${unix}`, `my-echo ${unix}`, `./test ${unix}`, `--copy ${unix}`, `dir = "${unix}"`, `ls = "${unix}"`, `Path("${unix}").read_text()`, `await Bun.file("${unix}").text()`, `(a) => "${unix}"`, `ls ${unix}; show ${unix}; ls ${unix}`];
    for (const [cmds, state] of [[reads, true], [others, false], [unknown, null]] as const) for (const cmd of cmds) expect(skillFiles(cmd), cmd).toEqual([{ folder: "helper", places: [".codex/skills/helper"], read: state }]);
  });
  it("읽는 방법을 모르는 자리는 출력에 나온 머리말의 이름과 설명이 모두 깐 스킬과 같을 때만 맞는다. 이름만으로는 맞추지 않는다(짝 14차)", () => {
    const path = "/home/u/.codex/skills/helper/SKILL.md", key = `.codex/skills/helper|helper`, whole = `${key}|${fnv1a64("깐 것")}`;
    const shown = skillHeaders("---\nname: helper\ndescription: 깐 것\n---\n");
    for (const cmd of [`$f = '${path}'; Get-Content $f`, `$files = @('${path}'); foreach ($f in $files) { Get-Content $f }`, `show "${path}"`]) expect(skillReadTexts(skillFiles(cmd), shown), cmd).toEqual([whole]);
    expect(skillReadTexts(skillFiles(`cat ${path}`), shown)).toEqual([key]);
    expect(skillReadTexts(skillFiles(`ls ${path}; cat docs/helper.md`), shown)).toEqual([]);
    // 읽는 자리와 모르는 자리가 함께 있으면 읽는 자리만 이름으로 견준다
    const other = "---\nname: other\ndescription: 다른 것\n---\n";
    expect(skillReadTexts(skillFiles(`cat ${path}; show /home/u/.codex/skills/other/SKILL.md`), [...shown, ...skillHeaders(other)]).sort()).toEqual([key, `.codex/skills/helper|other|${fnv1a64("다른 것")}`, `.codex/skills/other|helper|${fnv1a64("깐 것")}`, `.codex/skills/other|other|${fnv1a64("다른 것")}`]);
  });
  it("여러 파일을 함께 읽은 출력에서 앞 파일의 가로줄이나 잘린 코드 울타리 때문에 뒤 파일의 머리말을 놓치지 않는다. 닫힌 울타리 안의 머리말은 예시다", () => {
    const names = (...parts: string[]) => skillHeaderMarks(parts.join("\n"));
    // 본문의 가로줄 하나는 다음 파일 머리말의 첫 줄과 짝이 아니다. 본문에 description 줄이 있어도 같다
    expect(names(header("a"), "앞 글", "", "---", "", "뒤 글", header("b"), "---", "description: 본문의 줄", "글", header("c"))).toEqual(["a", "b", "c"]);
    // 읽은 머리말의 닫는 줄은 다른 머리말의 첫 줄이 아니다
    expect(names(header("a"), "description: 본문의 줄", "---", "끝")).toEqual(["a"]);
    // 울타리 안에서 잘린 출력. 다음 울타리 줄에 글이 붙었으면 닫는 줄이 아니고, 끝까지 닫는 줄이 없을 수도 있다
    expect(names(header("a"), "```js", "const x = 1;", "…120 tokens truncated…", header("b"), "```bash", "ls", "```")).toEqual(["a", "b"]);
    expect(names(header("a"), "~~~", "…120 tokens truncated…", header("b"))).toEqual(["a", "b"]);
    // 닫힌 울타리 안은 예시다. 울타리를 겹쳐 적은 것도 바깥 울타리로 본다
    expect(names("본문", "```markdown", header("x"), "```", "````markdown", "```yaml", header("y"), "```", header("z"), "````", "~~~", "```", header("w"), "~~~")).toEqual([]);
    // 한 줄에 적은 울타리 글자는 울타리가 아니다
    expect(names("```x``` 는 한 줄이다", header("a"), "```")).toEqual(["a"]);
  });
  it("버린 출력 줄은 스킬 읽기를 기다리는 동안이면 스킬 줄을 버린 것으로 센다(짝 7차)", () => {
    const parser = new CodexSessionParser({ recordId: "r", timeZone: TZ });
    for (const text of [meta(), command("c1", { cmd: "cat ~/.codex/skills/helper/SKILL.md" })]) parser.line(text);
    parser.tooLong(new Set(["output"]));
    parser.tooLong(new Set(["mcp"]));
    expect(parser.finish(null, false).missing).toMatchObject({ tooLongLines: 2, tooLongSkillLines: 1, tooLongMcpLines: 1 });
    const idle = new CodexSessionParser({ recordId: "r", timeZone: TZ });
    // 스킬 파일의 이름만 나온 명령은 읽기를 기다리는 것이 아니다(짝 14차)
    for (const text of [meta(), command("c0", { cmd: "ls ~/.codex/skills/helper/SKILL.md; cat SKILL.md" })]) idle.line(text);
    idle.tooLong(new Set(["output"]));
    expect(idle.finish(null, false).missing).toMatchObject({ tooLongSkillLines: 0 });
    // 버린 줄이 다른 호출의 출력이었고 기다리던 스킬 읽기는 제 출력을 받았으면 빈틈이 아니다(짝 8차)
    const other = new CodexSessionParser({ recordId: "r", timeZone: TZ });
    for (const text of [meta(), command("c1", { cmd: "cat ~/.codex/skills/helper/SKILL.md" }), command("c2", { cmd: "cat README.md" })]) other.line(text);
    other.tooLong(new Set(["output"]));
    other.line(output("c1", "cat: /home/u/.codex/skills/helper/SKILL.md: No such file or directory"));
    expect(other.finish(null, false).missing).toMatchObject({ tooLongLines: 1, tooLongSkillLines: 0 });
  });
  it("머리말은 description 줄이 있어야 하고 name 줄의 값을 견주는 꼴로 모은다. 줄 앞 번호는 떼고 본다", () => {
    expect([skillHeaderMarks(header("X")), skillHeaderMarks('11:---\n12:name: "Pair  Working" # 보이는 이름\n13:description: y\n14:---'), skillHeaderMarks("name: x"), skillHeaderMarks("the name: x\ndescription: z"), skillHeaderMarks("")]).toEqual([["x"], ["pair working"], [], [], []]);
  });
  it("머리말은 들여쓰지 않은 --- 줄로 시작하는 머리말 묶음만 읽는다. 코드 울타리 안이나 머리말 뒤 본문의 예시 이름 줄은 머리말이 아니다(짝 8차)", () => {
    const other = ["---", "name: other", "description: 다른 스킬", "---", "", "예시:", "name: release-notes", "```yaml", "---", "name: release-notes", "description: 예시", "---", "```"].join("\n");
    expect(skillHeaderMarks(other)).toEqual(["other"]);
    // 여러 줄 description(접은 글)도 머리말이다
    expect(skillHeaderMarks(["---", "name: folded", "description: >", "  여러 줄", "---"].join("\n"))).toEqual(["folded"]);
    // 들여쓴 --- 줄로 시작하는 것은 머리말이 아니다
    expect(skillHeaderMarks(["    ---", "    name: indented", "    description: x", "    ---"].join("\n"))).toEqual([]);
    expect([outputTextOf("plain"), outputTextOf(JSON.stringify({ output: "inner" })), outputTextOf([{ text: "a" }, { text: "b" }]), outputTextOf({ content: "c" }), outputTextOf(3)]).toEqual(["plain", "inner", "a\nb", "c", ""]);
  });
});

describe("도구", () => {
  it("실행 층의 종류를 공통 이름으로 세고, 상태를 보는 종류만 결과와 오류를 낸다(셸은 0이 아닌 종료 코드, 파일 고치기와 MCP 호출은 failed)", () => {
    const tools = day([
      meta(),
      item({ type: "CommandExecution", id: "1", exit_code: 0, status: "completed" }),
      item({ type: "CommandExecution", id: "2", exit_code: 2, status: "failed" }),
      item({ type: "FileChange", id: "3", status: "completed" }),
      item({ type: "FileChange", id: "4", status: "failed" }),
      item({ type: "McpToolCall", id: "5", server: "github", status: "completed" }),
      item({ type: "ImageView", id: "6" }),
      item({ type: "WebSearch", id: "7" }),
      item({ type: "Extension", id: "8" }),
    ]).tools;
    expect(tools.shell).toMatchObject({ calls: 2, results: 2, errors: 1 });
    expect(tools.file_change).toMatchObject({ calls: 2, results: 2, errors: 1 });
    expect(tools.mcp__github).toMatchObject({ calls: 1, results: 1, errors: 0 });
    expect(tools.image_view).toMatchObject({ calls: 1, results: 0, errors: 0 });
    expect(tools.web_search).toMatchObject({ calls: 1, results: 0 });
    expect(tools.extension).toMatchObject({ calls: 1, results: 0 });
  });

  it("거절되거나 취소돼 돌지 않은 실행은 결과에도 오류에도 넣지 않는다. 불렀는데 실패한 것은 오류다", () => {
    const mcp = (id: string, extra: Record<string, unknown>) => item({ type: "McpToolCall", id, server: "db", status: "failed", ...extra });
    const none = { secs: 0, nanos: 0 };
    const refused = day([
      meta(),
      item({ type: "FileChange", id: "1", status: "declined" }),
      item({ type: "CommandExecution", id: "2", status: "declined", exit_code: -1 }),
      mcp("3", { duration: none, error: { message: "user rejected MCP tool call" } }),
      mcp("4", { duration: none, error: { message: "user cancelled MCP tool call" } }),
      mcp("5", { duration: none, error: { message: "자동 검토가 막음" } }),
    ]);
    expect(refused.tools.file_change).toEqual({ ...emptyToolCounts(), calls: 1, unknownDenial: 1 });
    expect(refused.tools.shell).toEqual({ ...emptyToolCounts(), calls: 1, unknownDenial: 1 });
    expect(refused.tools.mcp__db).toEqual({ ...emptyToolCounts(), calls: 3, unknownDenial: 3 });
    // 서버에 닿지 않았으므로 그 서버를 부른 것도 아니다
    expect(refused.mcpCalls).toEqual({});
    const failed = day([
      meta(),
      mcp("1", { duration: { secs: 0, nanos: 412_300 }, error: { message: "tool call error: tool call failed" } }),
      mcp("2", { duration: { secs: 3, nanos: 0 }, error: { message: "tool call error: timed out" } }),
      mcp("3", { duration: none, result: { content: [], isError: true } }),
      mcp("4", { duration: none, error: { message: "MCP tool `db/none` is not available to the model" } }),
      mcp("5", { duration: none, error: { message: "This app tool requires a non-empty string link_id argument" } }),
      mcp("6", { error: { message: "옛 기록처럼 걸린 시간이 없음" } }),
    ]);
    expect(failed.tools.mcp__db).toEqual({ ...emptyToolCounts(), calls: 6, results: 6, errors: 6 });
    expect(failed.mcpCalls).toEqual({ db: 6 });
    expect(failed.mcpSuccesses).toEqual({});
  });

  it("턴마다 호출 층이 실행 층보다 많으면 그 차이를 이름 모름(?)의 호출로 더한다. 실행 층이 많거나 같으면 실행 층만이다", () => {
    const more = day([meta(), started(), call("apply_patch"), call("shell"), call("shell"), item({ type: "CommandExecution", id: "1", exit_code: 0 }), item({ type: "FileChange", id: "2", status: "completed" }), completed()]).tools;
    expect(more.shell!.calls + more.file_change!.calls + (more["?"]?.calls ?? 0)).toBe(3);
    expect(more["?"]).toMatchObject({ calls: 1, results: 0 });
    const fewer = day([meta(), started(), call("shell"), item({ type: "CommandExecution", id: "1", exit_code: 0 }), item({ type: "CommandExecution", id: "2", exit_code: 0 }), completed()]).tools;
    expect(fewer.shell!.calls).toBe(2);
    expect(fewer["?"]).toBeUndefined();
  });

  it("턴 밖의 사건은 한 묶음으로 같은 방법을 쓴다", () => {
    const tools = day([meta(), call("a"), call("b"), item({ type: "CommandExecution", id: "1", exit_code: 0 })]).tools;
    expect(tools.shell!.calls + (tools["?"]?.calls ?? 0)).toBe(2);
  });

  it("정체 모를 항목 종류는 도구 수에 넣지 않고 종류별로 센다. 도구가 아닌 종류는 세지 않는다", () => {
    const summary = run([meta(), item({ type: "Teleport", id: "1" }), item({ type: "Teleport", id: "2" }), item({ type: "AgentMessage", id: "3" }), item({ type: "Reasoning", id: "4" }), item({ type: "ContextCompaction", id: "5" })]);
    expect(summary.days["2026-11-10"]?.tools ?? {}).toEqual({});
    expect(summary.codex?.unknownItemTypes).toEqual({ Teleport: 2 });
  });
});

describe("도구 묶음의 날짜와 경계", () => {
  it("날짜를 넘는 턴은 이름 모름의 호출을 날짜 차례로, 그날 호출 층이 실행 층보다 많은 만큼까지 그날에 나눈다", () => {
    const summary = run([meta(), started(), call("a", "2026-11-11T14:59:00Z"), call("b", "2026-11-11T15:01:00Z"), completed()]);
    expect(summary.days["2026-11-11"]?.tools["?"]).toMatchObject({ calls: 1 });
    expect(summary.days["2026-11-12"]?.tools["?"]).toMatchObject({ calls: 1 });
    const mixed = run([meta(), started(), call("a", "2026-11-11T14:59:00Z"), item({ type: "CommandExecution", id: "1", exit_code: 0 }, "2026-11-11T14:59:30Z"), call("b", "2026-11-11T15:01:00Z"), call("c", "2026-11-11T15:02:00Z"), completed()]);
    expect(mixed.days["2026-11-11"]?.tools["?"]).toBeUndefined();
    expect(mixed.days["2026-11-12"]?.tools["?"]).toMatchObject({ calls: 2 });
  });

  it("날짜마다 나눈 이름 모름의 합은 턴 전체에서 호출 층이 실행 층보다 많은 만큼이다. 호출 층이 많은 날과 실행 층이 많은 날이 따로 있어도 넘지 않는다", () => {
    const summary = run([meta(), started(), call("a", "2026-11-11T14:58:00Z"), call("b", "2026-11-11T14:59:00Z"), item({ type: "CommandExecution", id: "1", exit_code: 0 }, "2026-11-11T15:01:00Z"), completed()]);
    expect(summary.days["2026-11-11"]?.tools["?"]).toMatchObject({ calls: 1 });
    expect(summary.days["2026-11-12"]?.tools["?"]).toBeUndefined();
    expect(summary.days["2026-11-12"]?.tools.shell).toMatchObject({ calls: 1 });
    const calls = Object.values(summary.days).reduce((sum, cell) => sum + Object.values(cell.tools).reduce((inner, tool) => inner + tool.calls, 0), 0);
    expect(calls).toBe(2);
  });

  it("턴이 세 날짜를 넘으면 남은 차이를 이른 날짜부터 나눈다", () => {
    const summary = run([meta(), started(), call("a", "2026-11-10T01:00:00Z"), call("b", "2026-11-11T01:00:00Z"), item({ type: "CommandExecution", id: "1", exit_code: 0 }, "2026-11-12T01:00:00Z"), completed()]);
    expect(summary.days["2026-11-10"]?.tools["?"]).toMatchObject({ calls: 1 });
    expect(summary.days["2026-11-11"]?.tools["?"]).toBeUndefined();
    expect(summary.days["2026-11-12"]?.tools.shell).toMatchObject({ calls: 1 });
  });

  it("날짜를 몰라 세지 못한 호출은 이름 모름의 호출로 다시 세지 않는다", () => {
    const raw = (type: string, payload: Record<string, unknown>) => JSON.stringify({ type, payload });
    const summary = run([raw("session_meta", { id: "s", thread_source: "user" }), raw("response_item", { type: "custom_tool_call", name: "x", call_id: "u1" }), call("y")]);
    expect(summary.notes.undatedLines).toBe(1);
    expect(summary.days["2026-11-10"]?.tools["?"]).toMatchObject({ calls: 1 });
  });

  it("호출 층은 function_call, custom_tool_call, web_search_call 셋이다", () => {
    for (const type of ["function_call", "custom_tool_call", "web_search_call"]) {
      const tools = day([meta(), line("response_item", { type, name: "x", call_id: `c-${type}` })]).tools;
      expect(tools["?"], type).toMatchObject({ calls: 1 });
    }
  });

  it("턴 시작은 도구 묶음을 닫는다. 턴 밖의 호출과 다음 턴의 실행을 한 묶음으로 상쇄하지 않는다", () => {
    const tools = day([meta(), call("a"), started(), item({ type: "CommandExecution", id: "1", exit_code: 0 }), completed()]).tools;
    expect(tools["?"]).toMatchObject({ calls: 1 });
    expect(tools.shell).toMatchObject({ calls: 1 });
  });
});

describe("시각이 없는 줄", () => {
  const raw = (type: string, payload: Record<string, unknown>) => JSON.stringify({ type, payload });
  const bare = (item: Record<string, unknown>) => raw("event_msg", { type: "item_completed", item });

  it("시각이 없는 사람 요청, 도구, 끊은 턴, 압축은 바로 앞 줄의 날짜 칸에 든다(1단계와 같다)", () => {
    const cell = day([meta(), bare({ type: "UserMessage", id: "u1" }), bare({ type: "CommandExecution", id: "x1", exit_code: 1 }), raw("event_msg", { type: "turn_aborted", turn_id: "t" }), raw("compacted", {})]);
    expect(cell).toMatchObject({ humanRequests: 1, interruptedTurns: 1, autoCompactions: 1 });
    expect(cell.tools.shell).toMatchObject({ calls: 1, results: 1, errors: 1 });
  });

  it("앞의 줄이 모두 시각이 없으면 사람 요청, 도구, 호출 층, 끊은 턴, 압축의 줄을 날짜를 몰라 세지 못한 줄로 센다. 도구가 아닌 종류와 정체 모를 종류는 세지 않는다", () => {
    const summary = run([
      raw("session_meta", { id: "s", thread_source: "user" }),
      bare({ type: "AgentMessage", id: "a1" }),
      bare({ type: "Teleport", id: "t1" }),
      bare({ type: "UserMessage", id: "u1" }),
      raw("response_item", { type: "custom_tool_call", name: "shell", call_id: "c1" }),
      bare({ type: "CommandExecution", id: "x1", exit_code: 0 }),
      raw("event_msg", { type: "turn_aborted", turn_id: "t" }),
      raw("compacted", {}),
      item({ type: "UserMessage", id: "u2" }),
    ]);
    expect(summary.notes.undatedLines).toBe(5);
    expect(summary.days).toEqual({ "2026-11-10": expect.objectContaining({ humanRequests: 1, tools: {}, interruptedTurns: 0, autoCompactions: 0 }) });
  });
});

describe("그 밖의 지표", () => {
  it("사람 요청은 UserMessage다", () => {
    expect(day([meta(), item({ type: "UserMessage", id: "u1" }), item({ type: "UserMessage", id: "u2" })]).humanRequests).toBe(2);
  });

  it("turn_context의 모델과 추론 강도를 그 창(앞 턴이 끝난 뒤부터 이 턴이 끝날 때까지)의 응답에 붙인다. 창에서 문맥보다 앞에 온 응답에도 붙이고, 강도가 없으면 모르는 강도로 센다", () => {
    const cell = day([meta(), record("r0", 5), line("turn_context", { model: "gpt-6.1-sol", effort: "xhigh" }), record("r1", 10), record("r2", 20), line("turn_context", { model: "gpt-6.1-sol" }), record("r3", 30)]);
    expect(cell.models).toEqual({ "gpt-6.1-sol": 4 });
    expect(cell.efforts).toEqual({ xhigh: 3 });
    expect(cell.unknownEffort).toBe(1);
  });

  it("문맥은 턴이 끝나면 닫힌다. 다음 창에 문맥이 없으면 앞 턴의 모델과 강도를 쓰지 않고 모르는 것으로 센다. 턴 시작 앞에 온 문맥은 그 턴의 것이다", () => {
    const cell = day([
      meta(),
      started(),
      line("turn_context", { model: "m", effort: "high" }),
      record("r1", 10),
      completed(),
      started(),
      record("r2", 20),
      completed(),
      line("turn_context", { model: "m", effort: "low" }),
      started(),
      record("r3", 30),
      completed(),
    ]);
    expect(cell.efforts).toEqual({ high: 1, low: 1 });
    expect(cell.unknownEffort).toBe(1);
    expect(cell.models).toEqual({ m: 2 });
  });
  it("창에서 문맥보다 앞에 온 응답이 같은 날에 여럿이면 하나하나 그 창의 문맥을 붙인다", () => {
    const cell = day([meta(), record("r1", 10), record("r2", 10), line("turn_context", { model: "m", effort: "high" })]);
    expect(cell.models).toEqual({ m: 2 });
    expect(cell.efforts).toEqual({ high: 2 });
    expect(cell.unknownEffort).toBe(0);
  });

  it("같은 창의 새 문맥에 모델이 없으면 앞 문맥의 모델을 이어 쓰지 않는다", () => {
    const cell = day([meta(), line("turn_context", { model: "m", effort: "high" }), record("r1", 10), line("turn_context", { effort: "low" }), record("r2", 10)]);
    expect(cell.models).toEqual({ m: 1 });
    expect(cell.efforts).toEqual({ high: 1, low: 1 });
  });

  it("compacted는 압축으로, turn_aborted는 끊은 턴으로 센다", () => {
    const cell = day([meta(), line("compacted", {}), line("event_msg", { type: "turn_aborted", turn_id: "t" })]);
    expect(cell).toMatchObject({ autoCompactions: 1, interruptedTurns: 1 });
  });

  it("실행 실패와 성공 모두 정비 기록에 남기고 완료된 호출만 점수에 쓴다", () => {
    const result = day([meta(), item({ type: "McpToolCall", id: "1", server: "db", status: "failed" }), item({ type: "McpToolCall", id: "2", server: "db", status: "completed" })]);
    expect(result.mcpCalls).toEqual({ db: 2 });
    expect(result.mcpSuccesses).toEqual({ db: 1 });
  });
  it("MCP 호출은 McpToolCall의 server로 센다", () => {
    expect(day([meta(), item({ type: "McpToolCall", id: "1", server: "github", status: "completed" }), item({ type: "McpToolCall", id: "2", server: "github", status: "completed" })]).mcpCalls).toEqual({ github: 2 });
  });

  it("지침 크기는 world_state의 agents_md 글자 수다(아스키와 그 밖으로 나눠 센다). 처음 것만 쓴다", () => {
    const summary = run([meta(), line("world_state", { state: { agents_md: { text: "ab가" } } }), line("world_state", { state: { agents_md: { text: "zzzz" } } })]);
    expect(summary.instructionChars).toEqual({ ascii: 2, other: 1 });
  });
});

describe("Codex 0.166.0~0.169.0의 나머지 실행 항목 종류(0.3.0, 다른 PC 피드백 8번)", () => {
  it("도구 호출인 넷(DynamicToolCall, CollabAgentToolCall, ImageGeneration, FunctionCallOutput)은 호출만 세고, 도구가 아닌 다섯(Plan, HookPrompt, SubAgentActivity, EnteredReviewMode, ExitedReviewMode)은 세지 않으며 모르는 종류로도 두지 않는다", () => {
    const summary = run([
      meta(),
      item({ type: "DynamicToolCall", id: "1", tool: "x", status: "failed" }),
      item({ type: "CollabAgentToolCall", id: "2", tool: "spawn", status: "completed" }),
      item({ type: "ImageGeneration", id: "3", status: "completed", result: "" }),
      item({ type: "FunctionCallOutput", id: "4", name: "f", output: {} }),
      item({ type: "Plan", id: "5", text: "p" }),
      item({ type: "HookPrompt", id: "6", fragments: [] }),
      item({ type: "SubAgentActivity", id: "7", kind: "started" }),
      item({ type: "EnteredReviewMode", id: "8" }),
      item({ type: "ExitedReviewMode", id: "9" }),
    ]);
    const tools = summary.days["2026-11-10"]!.tools;
    expect(Object.keys(tools).sort()).toEqual(["collab_agent", "dynamic_tool", "function", "image_generation"]);
    for (const name of ["collab_agent", "dynamic_tool", "function", "image_generation"]) expect(tools[name], name).toMatchObject({ calls: 1, results: 0, errors: 0 });
    expect(summary.codex?.unknownItemTypes ?? {}).toEqual({});
  });
});
