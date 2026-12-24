// 지침 파일 읽기를 시험한다. 글자 종류별 수, 겹침 비교의 줄, 전역과 같은 파일, 규칙 폴더와 AGENTS.md, 읽지 못한 폴더, 프로젝트가 나온 횟수(설계 10, 11.3, 17)
import { basename, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizePath } from "../../src/adapters/claude/locate.ts";
import { fnv1a64 } from "../../src/adapters/common/hash.ts";
import {
  countChars,
  countMentions,
  globalInstructionPaths,
  importsOf,
  importTarget,
  instructionWords,
  lineHash,
  linesForOverlap,
  markdownFilesUnder,
  projectInstructionPaths,
  readGlobalInstructions,
  readInstructionSet,
  readProjectInstructions,
  reachesNetwork,
  realPaths,
} from "../../src/scan/instructions.ts";
import { linkDir, makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

let root: string;
beforeEach(async () => {
  root = await makeTemp();
});
afterEach(async () => removeTemp(root));

describe("글자와 줄", () => {
  it("ASCII와 그 밖의 글자를 코드 포인트로 나눠 센다", () => {
    expect(countChars("abc 한글😀")).toEqual({ ascii: 4, other: 3 });
  });
  it("앞뒤 공백을 뗀 20자 이상 줄만 지문을 만든다. CRLF도 같은 줄이다", () => {
    const long = "이 줄은 스무 글자를 넘는 한국어 지침 줄입니다";
    expect(linesForOverlap(`짧은 줄\r\n   ${long}   \r\n${"x".repeat(19)}\n`)).toEqual([lineHash(long)]);
    expect(linesForOverlap("a".repeat(20))).toEqual([lineHash("a".repeat(20))]);
  });
});

describe("readInstructionSet", () => {
  it("파일들의 크기·글자·줄 지문을 합치고 글은 남기지 않는다", async () => {
    const line = "Always run the tests before you say the work is done.";
    await put(join(root, "a.md"), `${line}\n짧다\n`);
    await put(join(root, "b.md"), `${line}\r\n`);
    const { set } = await readInstructionSet([join(root, "b.md"), join(root, "a.md"), join(root, "none.md")]);
    expect(set.files.map((f) => f.path)).toEqual([join(root, "b.md"), join(root, "a.md")]);
    expect(set.bytes).toBe(Buffer.byteLength(`${line}\n짧다\n`) + Buffer.byteLength(`${line}\r\n`));
    expect(set.lineHashes).toEqual([lineHash(line)]);
    expect(JSON.stringify(set)).not.toContain("Always run");
  });

  it("실제 경로가 전역 지침과 같은 파일은 목록과 크기에는 남기고 줄 지문에서만 뺀다(F3에는 있고 F4에서 견주지 않는다)", async () => {
    const line = "global rules line that is long enough to compare";
    await put(join(root, "global", "CLAUDE.md"), line);
    await linkDir(join(root, "global"), join(root, "proj", ".claude"));
    const global = await readInstructionSet([join(root, "global", "CLAUDE.md")]);
    const project = await readInstructionSet([join(root, "proj", ".claude", "CLAUDE.md")], [], realPaths(global.set));
    expect(project.set.files).toEqual([
      { path: join(root, "proj", ".claude", "CLAUDE.md"), realPath: normalizePath(join(root, "global", "CLAUDE.md")), bytes: Buffer.byteLength(line), contentBytes: Buffer.byteLength(line.replace(/\s/gu, "")), words: line.split(" ").map((word) => ({ hash: fnv1a64(word), bytes: Buffer.byteLength(word) })), hasContent: true, sameAsGlobal: true },
    ]);
    expect(project.set.lineHashes).toEqual([]);
    expect(global.set.lineHashes).toEqual([lineHash(line)]);
  });

  it("파일마다 공백을 뺀 내용의 바이트를 싣는다. 공백 199개와 글자 하나인 파일은 1바이트다(규칙 2.0.0, 짝 3차)", async () => {
    await put(join(root, "padded.md"), `${" ".repeat(199)}x`);
    await put(join(root, "korean.md"), "가 나\n다");
    const { set } = await readInstructionSet([join(root, "padded.md"), join(root, "korean.md")]);
    expect(set.files.map((f) => [f.path, f.bytes, f.contentBytes])).toEqual([
      [join(root, "padded.md"), 200, 1],
      [join(root, "korean.md"), Buffer.byteLength("가 나\n다"), 9],
    ]);
  });

  it("글은 공백에서 낱말로 나누고, 띄어 쓰지 않는 글은 그 글의 문장부호 뒤에서도 나눈다. 낱말의 바이트를 더하면 공백을 뺀 글의 바이트다", () => {
    const sizes = (text: string) => instructionWords(text).map((word) => word.bytes);
    expect(sizes("Run  the\ttests.\r\n\n 가나 다 ")).toEqual([3, 3, 6, 6, 3]);
    expect(sizes("\u3042\u3044\u3001\u3046\u3048\u3002\u304a")).toEqual([9, 9, 3]);
    expect(sizes(" \ufeff\n")).toEqual([]);
    for (const text of ["- `npm test`를 돌린다.\n\n| a | b |", "\u3042\u3001\u3002\u3002 x\uff01", "\ud83d\ude00 끝"]) {
      expect(sizes(text).reduce((sum, bytes) => sum + bytes, 0), text).toBe(Buffer.byteLength(text.replace(/\s/gu, "")));
    }
  });

  it("공백이 아닌 글자가 하나라도 있어야 내용이 있는 파일이다(설계 11.3 F3 「지침이 있다는 것」)", async () => {
    await put(join(root, "empty.md"), "");
    await put(join(root, "blank.md"), " \r\n\t\n﻿");
    await put(join(root, "one-line.md"), "\n# 제목\n");
    const { set } = await readInstructionSet([join(root, "empty.md"), join(root, "blank.md"), join(root, "one-line.md")]);
    expect(set.files.map((f) => [f.path, f.hasContent])).toEqual([
      [join(root, "empty.md"), false],
      [join(root, "blank.md"), false],
      [join(root, "one-line.md"), true],
    ]);
  });

  it("폴더처럼 읽을 수 없는 경로는 읽지 못한 것으로 적는다", async () => {
    await put(join(root, "CLAUDE.md", "inside.txt"), "x");
    const { set } = await readInstructionSet([join(root, "CLAUDE.md")]);
    expect(set.unreadable).toEqual([join(root, "CLAUDE.md")]);
  });
});

describe("지침 파일의 위치", () => {
  it("전역 지침은 CLAUDE.md와 rules 아래의 .md다. 다른 폴더를 가리키는 연결도 따라 내려간다(짝 18차)", async () => {
    const home = join(root, ".claude");
    await put(join(home, "rules", "a.md"), "x");
    await put(join(home, "rules", "deep", "b.md"), "x");
    await put(join(home, "rules", "notes.txt"), "x");
    await put(join(root, "elsewhere", "sub", "c.md"), "x");
    await linkDir(join(root, "elsewhere"), join(home, "rules", "linked"));
    expect(await globalInstructionPaths(home)).toEqual({ paths: [join(home, "CLAUDE.md"), join(home, "rules", "a.md"), join(home, "rules", "deep", "b.md"), join(home, "rules", "linked", "sub", "c.md")], unreadableDirs: [] });
  });

  it("CLAUDE 파일이 있으면 AGENTS.md를 넣지 않고, 없으면 넣는다. 규칙 파일만 있어도 지침이다", async () => {
    const withClaude = join(root, "p1");
    await put(join(withClaude, "CLAUDE.local.md"), "x");
    await put(join(withClaude, "AGENTS.md"), "x");
    await put(join(withClaude, ".claude", "rules", "r.md"), "x");
    expect((await projectInstructionPaths(withClaude)).paths).toEqual([join(withClaude, "CLAUDE.local.md"), join(withClaude, ".claude", "rules", "r.md")]);
    const agentsOnly = join(root, "p2");
    await put(join(agentsOnly, "AGENTS.md"), "x");
    expect((await projectInstructionPaths(agentsOnly)).paths).toEqual([join(agentsOnly, "AGENTS.md"), join(agentsOnly, ".claude", "AGENTS.md")]);
    const rulesOnly = join(root, "p3");
    await put(join(rulesOnly, ".claude", "rules", "sub", "deep.md"), "x");
    const global = await readGlobalInstructions(join(root, "no-home"), []);
    const set = await readProjectInstructions(rulesOnly, global.set);
    expect(set.files.map((f) => f.path)).toEqual([join(rulesOnly, ".claude", "rules", "sub", "deep.md")]);
  });

  it("목록을 읽지 못한 규칙 폴더는 따로 적는다(없는 폴더는 적지 않는다)", async () => {
    // 경로에 NUL이 들면 Node.js가 목록 읽기를 거절한다. 어느 OS에서나 "읽지 못함"을 만드는 방법이다
    const bad = join(root, "bad\u0000dir");
    expect(await markdownFilesUnder(bad)).toEqual({ paths: [], unreadableDirs: [bad] });
    expect(await markdownFilesUnder(join(root, "none"))).toEqual({ paths: [], unreadableDirs: [] });
  });
});

describe("가져오기(@경로, 0.3.0)", () => {
  it("줄 어디서나 @경로를 찾고, 코드 칸·코드 블록·따옴표·메일 주소는 가져오기가 아니다. 빈칸은 \\로 이은 것을 푼다", () => {
    const text = [
      "See @README.md for the overview and @docs/git.md for git.",
      "@~/.claude/mine.md",
      "Write `@not-this.md` literally.",
      "```",
      "@inside-fence.md",
      "```",
      "@Design\\ Docs/api.md",
      '@"quoted.md"',
      "mail me at someone@example.com",
    ].join("\n");
    expect(importsOf(text)).toEqual(["README.md", "docs/git.md", "~/.claude/mine.md", "Design Docs/api.md"]);
  });

  it("목록·인용 안의 코드 블록과 여러 줄에 걸친 코드 칸 안은 가져오기가 아니다(짝 검토 1차 필수 1)", () => {
    expect(importsOf(["- ```md", "  @AGENTS.md", "  ```", "> ```", "> @quoted.md", "> ```", "1. ~~~", "   @numbered.md", "   ~~~", "@after.md"].join("\n"))).toEqual(["after.md"]);
    expect(importsOf("문장 `\n@AGENTS.md\n끝` 다음\n@real.md")).toEqual(["real.md"]);
    // 빈 줄로 끝난 문단을 넘는 역따옴표는 코드 칸이 아니다
    expect(importsOf("짝이 없는 ` 하나\n\n@kept.md")).toEqual(["kept.md"]);
  });

  it("네트워크 경로(\\\\서버 또는 //서버)는 가져오기 대상으로 풀지 않는다. 파일 조회조차 하지 않는다(짝 검토 1차 필수 3)", () => {
    const from = join(root, "CLAUDE.md");
    expect(importTarget("\\\\review.invalid\\share\\rules.md", from, root)).toBeNull();
    expect(importTarget("//review.invalid/share/rules.md", from, root)).toBeNull();
    expect(importTarget("rules.md", from, root)).toBe(join(root, "rules.md"));
    expect(importTarget("~/x.md", from, join(root, "home"))).toBe(join(root, "home", "x.md"));
  });

  it("경로의 어느 칸이 네트워크를 가리키는 연결이면, 그 연결을 따라가는 조회 없이 알아본다. 그 뒤의 칸은 조회하지 않는다(짝 검토 2차 필수 1)", async () => {
    const links = new Map<string, string>([
      [join(root, "proj", "linked.md"), "\\\\review.invalid\\share\\rules.md"],
      [join(root, "proj", "net"), "//review.invalid/share"],
      [join(root, "proj", "local"), join(root, "elsewhere")],
    ]);
    const looked: string[] = [];
    const ops = {
      lstat: async (path: string) => {
        looked.push(path);
        return { isSymbolicLink: () => links.has(path) };
      },
      readlink: async (path: string) => links.get(path)!,
    };
    expect(await reachesNetwork(join(root, "proj", "linked.md"), ops)).toBe(true);
    looked.length = 0;
    expect(await reachesNetwork(join(root, "proj", "net", "deep", "rules.md"), ops)).toBe(true);
    expect(looked).not.toContain(join(root, "proj", "net", "deep"));
    expect(await reachesNetwork(join(root, "proj", "local", "rules.md"), ops)).toBe(false);
    expect(await reachesNetwork(join(root, "proj", "plain.md"), ops)).toBe(false);
    expect(await reachesNetwork("\\\\server\\share\\x.md", ops)).toBe(true);
  });

  it("프로젝트 안의 연결 폴더를 거쳐 프로젝트 밖을 가리키는 가져오기는 따르지 않는다. 프로젝트 뿌리 자체가 연결이면 안쪽 가져오기는 따른다(짝 검토 1차 필수 2)", async () => {
    const homedir = join(root, "home");
    const project = join(root, "proj");
    await put(join(root, "outside", "rules.md"), "Outside rules that must not be read\n");
    await linkDir(join(root, "outside"), join(project, "linked"));
    await put(join(project, "CLAUDE.md"), "@linked/rules.md\n@inside.md\n");
    await put(join(project, "inside.md"), "Inside rules that are read\n");
    const global = await readGlobalInstructions(join(root, "no-home"), [], { homedir });
    expect((await readProjectInstructions(project, global.set, { homedir })).files.map((f) => f.path)).toEqual([join(project, "CLAUDE.md"), join(project, "inside.md")]);
    // 뿌리를 연결로 열어도 안쪽 가져오기는 그대로 따른다
    await linkDir(project, join(root, "via-link"));
    expect((await readProjectInstructions(join(root, "via-link"), global.set, { homedir })).files.map((f) => f.path)).toEqual([join(root, "via-link", "CLAUDE.md"), join(root, "via-link", "inside.md")]);
  });

  it("전역 지침은 가져온 파일까지 크기와 줄에 넣는다. ~/는 홈, 상대 경로는 그 파일 기준이고, 네 단계까지 따른다. 돌아오는 가져오기는 한 번만 읽는다", async () => {
    const homedir = join(root, "home");
    const profile = join(root, "profile");
    const line = "Imported rule line that is long enough to compare";
    await put(join(profile, "CLAUDE.md"), "@~/.claude/CLAUDE.md\n");
    await put(join(homedir, ".claude", "CLAUDE.md"), `${line}\n@../.agents/rules.md\n`);
    await put(join(homedir, ".agents", "rules.md"), "@two.md\n");
    await put(join(homedir, ".agents", "two.md"), "@three.md\n@rules.md\n");
    await put(join(homedir, ".agents", "three.md"), "@four.md\n");
    await put(join(homedir, ".agents", "four.md"), "fifth hop is not read\n");
    const { set } = await readGlobalInstructions(profile, [], { homedir });
    expect(set.files.map((f) => f.path)).toEqual([join(profile, "CLAUDE.md"), join(homedir, ".claude", "CLAUDE.md"), join(homedir, ".agents", "rules.md"), join(homedir, ".agents", "two.md"), join(homedir, ".agents", "three.md")]);
    // 읽은 다섯 파일의 글(네 단계 너머의 four.md는 읽지 않는다)
    const read = ["@~/.claude/CLAUDE.md\n", `${line}\n@../.agents/rules.md\n`, "@two.md\n", "@three.md\n@rules.md\n", "@four.md\n"];
    expect(set.bytes).toBe(read.reduce((sum, text) => sum + Buffer.byteLength(text), 0));
    expect(set.lineHashes).toContain(lineHash(line));
    // 홈을 주지 않으면 지금처럼 가져오기를 따르지 않는다
    expect((await readGlobalInstructions(profile, [])).set.files.map((f) => f.path)).toEqual([join(profile, "CLAUDE.md")]);
  });

  it("프로젝트 밖의 가져오기는 그 프로젝트에서 승인했을 때만 따른다. 승인했는지 모르면 지침이 더 있을 수 있다(짝 18차)", async () => {
    const homedir = join(root, "home");
    const project = join(root, "proj");
    await put(join(project, "CLAUDE.md"), "@AGENTS.md\n@~/outside.md\n");
    await put(join(project, "AGENTS.md"), "Project agents rules that are long enough\n");
    await put(join(homedir, "outside.md"), "@deeper.md\n");
    await put(join(homedir, "deeper.md"), "outside\n");
    const global = await readGlobalInstructions(join(root, "no-home"), [], { homedir });
    const read = async (outside?: boolean | null) => {
      const set = await readProjectInstructions(project, global.set, { homedir, ...(outside === undefined ? {} : { outside }) });
      return [set.files.map((f) => relative(root, f.path).replace(/\\/g, "/")), set.loading];
    };
    const inside = ["proj/CLAUDE.md", "proj/AGENTS.md"];
    expect(await read()).toEqual([inside, "known"]);
    expect(await read(false)).toEqual([inside, "known"]);
    expect(await read(true)).toEqual([[...inside, "home/outside.md", "home/deeper.md"], "known"]);
    expect(await read(null)).toEqual([inside, "more"]);
    // 밖의 것이 없으면 승인했는지 몰라도 다 아는 것이다
    await put(join(project, "CLAUDE.md"), "@AGENTS.md\n");
    expect(await read(null)).toEqual([inside, "known"]);
  });
});

describe("규칙 폴더 안의 연결(짝 18차, Claude Code 2.1.356에서 확인)", () => {
  /** 프로젝트 proj와 그 밖의 폴더 shared. 읽은 규칙 파일을 놓인 차례로 낸다 */
  const at = (...parts: string[]) => join(root, ...parts);
  const rule = (path: string) => put(path, `${relative(root, path)}의 규칙\n`);
  const shown = (paths: readonly string[]) => paths.map((path) => relative(root, path).replace(/\\/g, "/"));
  const none = () => readGlobalInstructions(at("no-home"), []).then(({ set }) => set);
  const read = async (options: { outside?: boolean | null; excludes?: string[] } = {}) => {
    const set = await readProjectInstructions(at("proj"), await none(), { homedir: at("home"), ...options });
    return [shown(set.files.map((file) => file.path)), set.loading, shown([...set.unreadable, ...set.unreadableDirs])];
  };

  it("프로젝트 안을 가리키는 연결은 그대로 따라 내려간다. 연결 안의 연결도 같다", async () => {
    await rule(at("proj", "docs", "rules", "base.md"));
    await rule(at("proj", "docs", "more", "deep", "x.md"));
    await linkDir(at("proj", "docs", "rules"), at("proj", ".claude", "rules", "team"));
    await linkDir(at("proj", "docs", "more"), at("proj", "docs", "rules", "more"));
    for (const outside of [false, true, null]) expect(await read({ outside })).toEqual([["proj/.claude/rules/team/base.md", "proj/.claude/rules/team/more/deep/x.md"], "known", []]);
  });

  it("프로젝트 밖을 가리키는 연결의 규칙은 승인했을 때만 싣는다. 안의 규칙은 그대로다", async () => {
    await rule(at("proj", ".claude", "rules", "own.md"));
    await rule(at("shared", "base.md"));
    await linkDir(at("shared"), at("proj", ".claude", "rules", "team"));
    const own = "proj/.claude/rules/own.md";
    expect(await read()).toEqual([[own], "known", []]);
    expect(await read({ outside: false })).toEqual([[own], "known", []]);
    expect(await read({ outside: true })).toEqual([[own, "proj/.claude/rules/team/base.md"], "known", []]);
    expect(await read({ outside: null })).toEqual([[own], "more", []]);
    // 무늬로 뺀 것은 승인과 상관없이 싣지 않으므로 더 있을 것도 없다
    expect(await read({ outside: null, excludes: ["**/team/**"] })).toEqual([[own], "known", []]);
  });

  it("프로젝트 밖의 규칙은 승인해도 paths로 맞는 파일을 정해 둔 것을 싣지 않는다. 안의 규칙과 사용자 범위의 규칙은 싣는다", async () => {
    const scoped = { list: 'paths:\n  - "src/**"', flat: 'paths:\n- "src/**"', flow: 'paths: ["src/**"]', lines: 'paths: [\n  "src/**"\n]', text: "paths: src/**", star: "paths: **/*.ts", quoted: '"paths": ["src/**"]', colon: "paths : docs/**", late: "description: 설명\npaths: # 맞는 파일\n  - docs/**\nother: x", mixed: 'paths: ["**", "docs/**"]', any: 'paths: "**/*"', one: 'paths: "*"', dot: "paths: ./**", pipe: "paths: |\n  src/**", brace: 'paths: "{src,lib}/**"' };
    const open = { plain: null, empty: "paths:", then: "paths:\nother: x", none: "paths: []", blank: 'paths: ""', nothing: "paths: null", tilde: "paths: ~", comment: "paths: # 설명", dash: "paths:\n  -", spread: "paths: [ ]", single: "paths: ''", items: 'paths:\n  - ""\n  - " "', whole: 'paths: "**"', bare: "paths: **", twice: 'paths: [ "**", "/**" ]', listed: "paths:\n  - '**' # 모두\n  - **", comma: 'paths: "**, **"', fold: "paths: >-", literal: "paths: |", yes: "paths: true", object: "paths: {}", no: "paths: false", five: "paths: 5", capital: "paths: [NULL]", upper: 'Paths: ["src/**"]', inside: 'other:\n  paths: ["src/**"]' };
    const texts = { ...Object.fromEntries(Object.entries({ ...scoped, ...open }).map(([name, head]) => [name, head === null ? "규칙\n" : `---\n${head}\n---\n규칙\n`])), body: "규칙\npaths: src/**\n---\n", late2: "---\nother: x\n---\npaths: src/**\n", unclosed: "---\npaths: src/**\n규칙\n", spaced: "---  \npaths: src/**\n---  \n규칙\n" };
    for (const [name, text] of Object.entries(texts)) await put(at("shared", `${name}.md`), name === "plain" ? text : text.replaceAll("\n", name === "list" ? "\r\n" : "\n"));
    const every = Object.keys(texts).sort(), loaded = [...Object.keys(open), "body", "late2", "unclosed"].sort();
    const names = async (options: { outside?: boolean }) => ((await read(options))[0] as string[]).map((path) => basename(path, ".md")).sort();
    await linkDir(at("shared"), at("proj", ".claude", "rules", "team"));
    expect(await names({ outside: true })).toEqual(loaded);
    expect(await names({ outside: false })).toEqual([]);
    await linkDir(at("shared"), at("home", ".claude", "rules", "team"));
    expect((await readGlobalInstructions(at("home", ".claude"), [], { homedir: at("home") })).set.files.map((file) => basename(file.path, ".md")).sort()).toEqual(every);
    // 같은 폴더가 프로젝트 안에 있으면 승인과 상관없이 모두 지침이다
    for (const [name, text] of Object.entries(texts)) await put(at("proj", "docs", `${name}.md`), text);
    await linkDir(at("proj", "docs"), at("proj", ".claude", "rules", "own"));
    expect(await names({ outside: true })).toEqual([...every, ...loaded].sort());
    expect(await names({ outside: false })).toEqual(every);
  });

  it("규칙 폴더나 .claude 자체가 밖을 가리켜도 규칙은 승인을 보고, .claude 안의 CLAUDE.md는 그대로 싣는다", async () => {
    await rule(at("shared", "CLAUDE.md"));
    await rule(at("shared", "rules", "base.md"));
    await linkDir(at("shared"), at("proj", ".claude"));
    expect((await read())[0]).toEqual(["proj/.claude/CLAUDE.md"]);
    expect((await read({ outside: true }))[0]).toEqual(["proj/.claude/CLAUDE.md", "proj/.claude/rules/base.md"]);
  });

  it("사용자 범위의 규칙은 어디를 가리키든 승인 없이 싣는다", async () => {
    await rule(at("shared", "base.md"));
    await linkDir(at("shared"), at("home", ".claude", "rules", "team"));
    expect(shown((await readGlobalInstructions(at("home", ".claude"), [], { homedir: at("home") })).set.files.map((file) => file.path))).toEqual(["home/.claude/rules/team/base.md"]);
  });

  it("같은 파일은 연결이 몇이든 한 번만 싣는다. 한 연결의 경로만 뺐으면 다른 연결로 싣고, 실제 경로를 뺐으면 어느 것으로도 싣지 않는다", async () => {
    await rule(at("proj", "docs", "base.md"));
    await linkDir(at("proj", "docs"), at("proj", ".claude", "rules", "one"));
    await linkDir(at("proj", "docs"), at("proj", ".claude", "rules", "two"));
    const [one, two] = ["proj/.claude/rules/one/base.md", "proj/.claude/rules/two/base.md"];
    expect(shown((await markdownFilesUnder(at("proj", ".claude", "rules"))).paths)).toEqual([one, two]);
    expect((await read())[0]).toEqual([one]);
    expect((await read({ excludes: ["**/one/**"] }))[0]).toEqual([two]);
    expect((await read({ excludes: ["**/docs/**"] }))[0]).toEqual([]);
  });

  it("내려온 길에 있는 폴더를 다시 가리키는 연결에서 멈추고, 끊긴 연결은 없는 것이다", async () => {
    await rule(at("proj", ".claude", "rules", "a", "own.md"));
    await linkDir(at("proj", ".claude", "rules"), at("proj", ".claude", "rules", "a", "up"));
    await linkDir(at("proj", ".claude", "rules", "a"), at("proj", ".claude", "rules", "a", "self"));
    await linkDir(at("gone"), at("proj", ".claude", "rules", "lost"));
    await linkDir(at("gone"), at("proj", ".claude", "rules", "lost.md"));
    expect(await read()).toEqual([["proj/.claude/rules/a/own.md"], "known", []]);
    expect(shown((await markdownFilesUnder(at("proj", ".claude", "rules"))).paths)).toEqual(["proj/.claude/rules/a/own.md"]);
  });

  it("서로 가리키는 연결이 많아도 같은 폴더를 여는 횟수를 묶는다. 파일은 모두 찾는다", async () => {
    // 다섯이면 길의 가짓수가 325라 한도가 없을 때와 갈린다. 폴더를 늘리면 바쁜 컴퓨터에서 시간 한도를 넘긴다
    const folders = Array.from({ length: 5 }, (_, i) => `f${i}`);
    for (const name of folders) await rule(at("proj", ".claude", "rules", name, `${name}.md`));
    for (const from of folders) for (const to of folders) if (from !== to) await linkDir(at("proj", ".claude", "rules", to), at("proj", ".claude", "rules", from, `to-${to}`));
    const { paths } = await markdownFilesUnder(at("proj", ".claude", "rules"));
    expect(new Set(paths.map((path) => path.split(/[\\/]/).at(-1)))).toEqual(new Set(folders.map((name) => `${name}.md`)));
    expect(paths.length).toBeLessThanOrEqual(5 * 8);
  });

  it("하위 폴더는 규칙 폴더에서 여덟 단계까지만 내려간다", async () => {
    const deep = (depth: number) => at("proj", ".claude", "rules", ...Array.from({ length: depth }, () => "d"));
    for (let depth = 0; depth <= 10; depth++) await rule(join(deep(depth), `${depth}.md`));
    const { paths, unreadableDirs } = await markdownFilesUnder(at("proj", ".claude", "rules"));
    expect([paths.map((path) => basename(path)).sort(), unreadableDirs]).toEqual([Array.from({ length: 9 }, (_, depth) => `${depth}.md`), []]);
  });
});

describe("설정이 뺀 지침(claudeMdExcludes, 짝 17차)", () => {
  const names = (base: string, paths: readonly string[]): string[] => paths.map((path) => relative(base, path).replace(/\\/g, "/"));
  const slashed = (...parts: string[]): string => join(...parts).replace(/\\/g, "/");

  it("무늬에 맞는 전역·프로젝트 지침, 규칙 파일, 가져온 파일을 읽지 않는다. 뺀 파일이 가져오는 것도 읽지 않는다", async () => {
    const [homedir, home, proj] = [join(root, "home"), join(root, "home", ".claude"), join(root, "proj")];
    await put(join(home, "CLAUDE.md"), "전역 지침\n@extra.md\n");
    await put(join(home, "extra.md"), "가져온 전역 지침\n");
    await put(join(home, "rules", "g.md"), "전역 규칙\n");
    await put(join(proj, "CLAUDE.md"), "프로젝트 지침\n@docs/a.md\n@docs/b.md\n");
    await put(join(proj, "docs", "a.md"), "문서 하나\n");
    await put(join(proj, "docs", "b.md"), "문서 둘\n");
    await put(join(proj, ".claude", "rules", "r.md"), "프로젝트 규칙\n");
    const globals = async (excludes: string[]) => names(home, (await readGlobalInstructions(home, [], { homedir, excludes })).set.files.map((file) => file.path));
    const none = (await readGlobalInstructions(join(root, "no-home"), [], { homedir })).set;
    const project = async (excludes: string[]) => names(proj, (await readProjectInstructions(proj, none, { homedir, excludes })).files.map((file) => file.path));
    expect([await globals([]), await project([])]).toEqual([["CLAUDE.md", "rules/g.md", "extra.md"], ["CLAUDE.md", ".claude/rules/r.md", "docs/a.md", "docs/b.md"]]);
    expect(await globals(["**/CLAUDE.md"])).toEqual(["rules/g.md"]);
    expect(await globals([slashed(home, "CLAUDE.md"), "**/rules/**"])).toEqual([]);
    expect(await globals(["**/extra.md", "**/other/**"])).toEqual(["CLAUDE.md", "rules/g.md"]);
    expect(await project(["**/proj/CLAUDE.md"])).toEqual([".claude/rules/r.md"]);
    expect(await project(["**/docs/a.md", slashed(proj, ".claude", "rules", "**")])).toEqual(["CLAUDE.md", "docs/b.md"]);
    expect(await project(["**/*.md"])).toEqual([]);
  });

  it("뺀 CLAUDE.md는 없는 것으로 치고 AGENTS.md를 대신 읽는다. 하나라도 남으면 읽지 않는다", async () => {
    const proj = join(root, "proj");
    for (const name of ["CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md", ".claude/AGENTS.md"]) await put(join(proj, name), `${name}\n`);
    const paths = async (excludes: string[]) => names(proj, (await projectInstructionPaths(proj, excludes)).paths);
    expect(await paths([])).toEqual(["CLAUDE.md", ".claude/CLAUDE.md"]);
    expect(await paths(["**/proj/CLAUDE.md"])).toEqual([".claude/CLAUDE.md"]);
    expect(await paths(["**/CLAUDE.md"])).toEqual(["AGENTS.md", ".claude/AGENTS.md"]);
    expect(await paths(["**/CLAUDE.md", "**/proj/AGENTS.md"])).toEqual([".claude/AGENTS.md"]);
  });

  it("규칙 파일은 연결로 찾았으면 그 대상의 경로에 맞아도 뺀다. 그 밖의 지침은 찾은 경로로만 견준다", async () => {
    const proj = join(root, "proj");
    await put(join(proj, "dot", "CLAUDE.md"), "지침\n");
    await put(join(proj, "dot", "rules", "r.md"), "규칙\n");
    await linkDir(join(proj, "dot"), join(proj, ".claude"));
    const paths = async (pattern: string) => names(proj, (await projectInstructionPaths(proj, [pattern])).paths);
    expect(await paths("**/none.md")).toEqual([".claude/CLAUDE.md", ".claude/rules/r.md"]);
    expect(await paths("**/dot/rules/**")).toEqual([".claude/CLAUDE.md"]);
    expect(await paths("**/.claude/rules/**")).toEqual([".claude/CLAUDE.md"]);
    expect(await paths("**/dot/CLAUDE.md")).toEqual([".claude/CLAUDE.md", ".claude/rules/r.md"]);
    // 대소문자만 다르게 적힌 폴더는 연결이 아니다. 도구는 적힌 그대로 견준다
    if (process.platform === "win32") {
      await put(join(root, "Case", ".claude", "rules", "r.md"), "규칙\n");
      expect(names(join(root, "case"), (await projectInstructionPaths(join(root, "case"), ["**/Case/.claude/rules/**"])).paths)).toContain(".claude/rules/r.md");
      expect(names(join(root, "case"), (await projectInstructionPaths(join(root, "case"), ["**/case/.claude/rules/**"])).paths)).not.toContain(".claude/rules/r.md");
    }
  });
});

describe("countMentions", () => {
  const target = (path: string) => ({ root: path, normRoot: normalizePath(path) });
  it("경로는 구분 기호와 대소문자를 맞춰, 폴더 이름은 낱말로 센다", () => {
    const app = target(join(root, "dev", "billing-app"));
    const text = `Use ${join(root, "dev", "billing-app").toUpperCase()} for invoices. billing-app owns payments. my-billing-apps is different.`;
    expect(countMentions(text, [app])).toEqual({ [app.normRoot]: 2 });
  });
  it("세 글자보다 짧은 폴더 이름은 낱말로 세지 않는다", () => {
    const short = target(join(root, "ui"));
    expect(countMentions("the ui is fine", [short])).toEqual({});
  });
});
