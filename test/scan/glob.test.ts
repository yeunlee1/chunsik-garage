// 경로를 글로브 무늬로 견주는 법을 시험한다. 표의 기대는 실제 Claude Code 2.1.356이 claudeMdExcludes의 무늬로 지침을 싣거나 뺀 것과 같다(짝 17차)
import { describe, expect, it } from "vitest";
import { globHits } from "../../src/scan/glob.ts";

const guide = "C:\\Dev\\Work\\App\\CLAUDE.md";
const hits = (patterns: readonly string[], path: string, platform: NodeJS.Platform = "win32"): string[] => patterns.filter((pattern) => globHits(pattern, path, platform));

describe("globHits", () => {
  it("**는 폴더 몇 개든(점으로 시작하는 폴더도) 지나고, *와 ?는 한 칸 안의 글자만 맞는다", () => {
    const yes = ["**/CLAUDE.md", "**/App/CLAUDE.md", "**/Work/**/CLAUDE.md", "**/App/**", "**", "C:/**/CLAUDE.md", "C:/Dev/Work/App/**/CLAUDE.md", "**/App*/CLAUDE*.md", "**/CLAUDE*", "**/Ap?/CLAUDE.md", "*:/Dev/**/App/CLAUDE.md"];
    expect(hits(yes, guide)).toEqual(yes);
    expect(hits(["*", "*/CLAUDE.md", "/*/App/CLAUDE.md", "**CLAUDE.md", "**/A?/CLAUDE.md", "**/App", "**/App/", "**/*/App", "C:/*/CLAUDE.md"], guide)).toEqual([]);
    expect(hits(["**/App/**", "**/.claude/rules/**", "**/*.md", "**/App/*/rules/*.md", "**/?claude/**"], "C:\\Dev\\App\\.claude\\rules\\.hidden.md")).toHaveLength(5);
    expect(globHits("**/CLAUDE.md", "C:\\Users\\u\\.claude\\CLAUDE.md", "win32")).toBe(true);
    expect(globHits("**/App/CLAUDE.md/**", guide, "win32")).toBe(true);
  });

  it("별표로 끝난 이름 뒤에 오는 맨 끝의 **는 그 아래의 것에만 맞는다. 폴더 바로 아래의 파일은 두고 안쪽 폴더의 것만 빼는 무늬가 된다", () => {
    const below = ["**/App/*/**", "C:/Dev/Work/App/*/**", "**/App/**/*/**", "**/App/?*/**", "**/App/***/**", "**/App/*/**/**", "**/App/{*/**,x}"];
    expect(hits(below, "C:\\Dev\\Work\\App\\.claude\\rules\\ui.md")).toEqual(below);
    expect(hits([...below, "**/App/CLAUDE*/**", "**/App/C**/**"], guide)).toEqual([]);
    expect(globHits("!**/App/*/**", guide, "win32")).toBe(true);
    // 별표 말고 다른 것으로 끝난 이름은 그 자신에도 맞는다
    const itself = ["**/App/CLAUDE.md/**", "**/App/CLAUDE.md/**/**", "**/App/C*.md/**", "**/App/*?/**", "**/App/*[a-z]/**", "**/App/{*,x}/**", "**/App/(*)/**"];
    expect(hits(itself, guide)).toEqual(itself);
  });

  it("절대 경로 전체와 견준다. 상대 경로, 홈 표시(~), 줄이지 않은 경로, 앞뒤 빈칸은 맞지 않는다", () => {
    expect(hits(["CLAUDE.md", "./CLAUDE.md", "Work/App/CLAUDE.md", "~/CLAUDE.md", "C:/Dev/Work/./App/CLAUDE.md", "C:/Dev/Work/../Work/App/CLAUDE.md", "**//App//CLAUDE.md", " **/App/CLAUDE.md ", ""], guide)).toEqual([]);
  });

  it("대소문자를 가린다. 윈도우의 드라이브 글자만 가리지 않고, 윈도우의 역빗금은 모두 폴더 구분이다", () => {
    const yes = ["C:/Dev/Work/App/CLAUDE.md", "c:/Dev/Work/App/CLAUDE.md", "C:\\Dev\\Work\\App\\CLAUDE.md", "c:/Dev/**/App/CLAUDE.md", "**\\App\\CLAUDE.md"];
    expect(hits(yes, guide)).toEqual(yes);
    expect(hits(["**/app/CLAUDE.md", "**/App/claude.md", "c:/DEV/**/App/CLAUDE.md", "C:/dev/Work/App/CLAUDE.md"], guide)).toEqual([]);
    expect(hits(["**/work/app/CLAUDE.md"], "c:\\dev\\work\\app\\CLAUDE.md")).toHaveLength(1);
    // 다른 운영체제에서 역빗금은 다음 글자를 그대로 읽게 한다
    const mono = "/home/u/mono [1]/CLAUDE.md";
    expect(hits(["**/mono \\[1\\]/CLAUDE.md", "/home/*/mono*/CLAUDE.md", "/home/u/mono [1]/CLAUDE.md"], mono, "linux")).toHaveLength(3);
    expect(hits(["**/mono \\[1\\]/CLAUDE.md"], "C:\\w\\mono [1]\\CLAUDE.md")).toEqual([]);
    expect(hits(["/Home/u/**", "*/home/**", "**\\mono*\\CLAUDE.md"], mono, "linux")).toEqual([]);
    expect(globHits("*/CLAUDE.md", "/CLAUDE.md", "linux")).toBe(false);
  });

  it("중괄호는 쉼표로 나눈 것 가운데 하나다. 겹쳐 쓰거나 비워 둘 수 있고, 쉼표가 없으면 글자다", () => {
    const yes = ["**/{App,Other}/CLAUDE.md", "**/{A{pp,bc},Other}/{CLAUDE,X}.md", "**/App{,2}/CLAUDE{.local,}.md", "{**/Work/App,**/x}/CLAUDE.md", "**/Dev/{**,x}/CLAUDE.md", "**/{[x,A]pp,Other}/CLAUDE.md", "**/App/{*,x}*", "**/A{**,x}/CLAUDE.md"];
    expect(hits(yes, guide)).toEqual(yes);
    // 묶음 안의 별표와 그 뒤의 별표는 이어 붙어도 폴더를 넘지 않는다
    expect(hits(["**/{Other,Third}/CLAUDE.md", "**/{App}/CLAUDE.md", "**/{App,Other/CLAUDE.md", "C:/Dev/{*,x}*"], guide)).toEqual([]);
    expect(globHits("**/docs {x}/a.md", "C:\\w\\docs {x}\\a.md", "win32")).toBe(true);
    expect(globHits("**/{a{x},b}/a.md", "C:\\w\\a{x}\\a.md", "win32")).toBe(true);
    const escaped = ["**/\\{a,b\\}/a.md", "**/\\{a,b}/a.md", "**/{x,\\{a\\,b\\}}/a.md"];
    expect(hits(escaped, "/w/{a,b}/a.md", "linux")).toEqual(escaped);
    expect(hits(escaped, "/w/a/a.md", "linux")).toEqual([]);
    expect(hits(["**/{a\\,b,c}/a.md", "**/{a,b,c}/a.md"], "/w/a,b/a.md", "linux")).toEqual(["**/{a\\,b,c}/a.md"]);
  });

  it("대괄호는 그 안의 글자 하나다. ^가 앞에 오면 그 밖의 글자다. 범위가 아니면 적힌 글자 그대로도 맞고, 닫히지 않았으면 글자다", () => {
    expect(hits(["**/[A-B]pp/CLAUDE.md", "**/[^B]pp/CLAUDE.md", "**/[xA]pp/CLAUDE.md"], guide)).toHaveLength(3);
    expect(hits(["**/[^A]pp/CLAUDE.md", "**/[!B]pp/CLAUDE.md", "**/[B-A]pp/CLAUDE.md", "**/[]pp/CLAUDE.md"], guide)).toEqual([]);
    const at = (folder: string) => `C:\\w\\${folder}\\a.md`;
    expect(globHits("**/docs [2024]/a.md", at("docs [2024]"), "win32")).toBe(true);
    expect(globHits("**/docs [2024]/a.md", at("docs 4"), "win32")).toBe(true);
    expect(globHits("**/docs [1-3]/a.md", at("docs 2"), "win32")).toBe(true);
    expect(globHits("**/docs [1-3]/a.md", at("docs [1-3]"), "win32")).toBe(false);
    expect(globHits("**/docs [2024/a.md", at("docs [2024"), "win32")).toBe(true);
    // 절대 경로를 그대로 적었으면 그 안의 기호를 무늬로 읽지 않는다
    for (const folder of ["docs [1-3]", "c++(old)", "{x,y}"]) expect(globHits(`c:/w/${folder}/a.md`, at(folder), "win32")).toBe(true);
  });

  it("괄호는 |로 나눈 것 가운데 하나를 묶는다. 이름에 괄호가 든 폴더는 괄호를 적은 무늬에 맞지 않는다", () => {
    expect(hits(["**/(App|Other)/CLAUDE.md", "**/@(App|Other)/CLAUDE.md", "**/(App)/CLAUDE.md", "**/{(App|x),y}/CLAUDE.md"], guide)).toHaveLength(4);
    expect(hits(["**/(Other|Third)/CLAUDE.md", "**/(App/CLAUDE.md", "**/App)/CLAUDE.md"], guide)).toEqual([]);
    const old = "C:\\Dev\\App (x86)\\CLAUDE.md";
    expect(hits(["**/App (x86)/**", "**/App ?x86?/**", "**/App*/**", "C:/Dev/App (x86)/CLAUDE.md"], old)).toEqual(["**/App ?x86?/**", "**/App*/**", "C:/Dev/App (x86)/CLAUDE.md"]);
  });

  it("@ 밖의 확장 글로브가 든 무늬는 견주지 않는다. 괄호 바로 뒤의 물음표는 글자다", () => {
    expect(hits(["**/!(Other)/CLAUDE.md", "**/+(App)/CLAUDE.md", "**/*(App)/CLAUDE.md", "**/?(x)App/CLAUDE.md", "!(Other)/CLAUDE.md", "**/(?pp)/CLAUDE.md"], guide)).toEqual([]);
  });

  it("앞의 !는 뒤집는다. 두 번이면 그대로다", () => {
    expect(hits(["!**/App/CLAUDE.md", "!!**/App/CLAUDE.md", "!**/Other/CLAUDE.md"], guide)).toEqual(["!!**/App/CLAUDE.md", "!**/Other/CLAUDE.md"]);
  });

  it("별표나 중괄호가 아주 많은 무늬도 곧바로 답한다", () => {
    const long = `C:\\w\\${"a".repeat(240)}\\CLAUDE.md`;
    const deep = `C:\\${Array(120).fill("a").join("\\")}\\CLAUDE.md`;
    const started = process.cpuUsage();
    expect(globHits(`**/${"*a".repeat(60)}b/CLAUDE.md`, long, "win32")).toBe(false);
    expect(globHits(`${"**/a/".repeat(60)}b`, deep, "win32")).toBe(false);
    for (const many of ["{a,b}".repeat(40), "[ab]".repeat(200), "{".repeat(900), "(".repeat(900), "{a".repeat(400), "{".repeat(100_000)]) expect(globHits(`**/${many}/CLAUDE.md`, long, "win32")).toBe(false);
    // 되돌아가며 견주면 끝나지 않는다. 바쁜 PC에서도 같게 이 프로세스가 쓴 시간(0.5초쯤)을 본다
    const spent = process.cpuUsage(started);
    expect((spent.user + spent.system) / 1000).toBeLessThan(5_000);
  });
});
