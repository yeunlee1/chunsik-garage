// 지침을 읽는 차례와 읽지 못한 것보다 앞선 파일의 수, 관리 정책을 읽지 못한 까닭을 시험한다. 다른 프로그램이 쥐고 있거나 권한이 없는 파일과 폴더를 가짜로 만든다(짝 17차)
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readCodexProjectInstructions } from "../../src/scan/codex-instructions.ts";
import { markdownFilesUnder, readGlobalInstructions, readInstructionSet, readProjectInstructions, type InstructionSet } from "../../src/scan/instructions.ts";
import { readManagedLayer } from "../../src/scan/settings.ts";
import { linkDir, makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

/** 지금 다른 프로그램이 쥐고 있어 읽지 못하는 파일과 폴더. code는 운영체제가 내는 까닭이다. links는 네트워크를 가리킨다고 꾸민 연결이고, followed는 연결을 따라가 조회한 경로다 */
const busy = vi.hoisted(() => ({ paths: [] as string[], code: "EBUSY", links: new Map<string, string>(), followed: [] as string[], unresolved: [] as string[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const unlessBusy = <T extends (path: never, ...rest: never[]) => unknown>(call: T) =>
    ((path: string, ...rest: never[]) => (busy.paths.includes(path) ? Promise.reject(Object.assign(new Error(busy.code), { code: busy.code })) : call(path as never, ...rest))) as unknown as T;
  const stat = unlessBusy(real.stat);
  return {
    ...real,
    readFile: unlessBusy(real.readFile),
    readdir: unlessBusy(real.readdir),
    realpath: (path: string) => (busy.unresolved.includes(path) ? Promise.reject(Object.assign(new Error("EPERM"), { code: "EPERM" })) : real.realpath(path)),
    readlink: (path: string) => Promise.resolve(busy.links.get(path) ?? real.readlink(path)),
    stat: (path: string) => {
      busy.followed.push(path);
      return stat(path);
    },
  };
});

let root: string;
beforeEach(async () => {
  Object.assign(busy, { paths: [], code: "EBUSY", links: new Map(), followed: [], unresolved: [] });
  root = await makeTemp();
});
afterEach(async () => removeTemp(root));

const names = (base: string, paths: readonly string[]): string[] => paths.map((path) => relative(base, path).replace(/\\/g, "/"));
/** 읽은 파일, 읽지 못한 것보다 앞선 파일의 수, 읽지 못한 것 */
const shown = (base: string, set: InstructionSet) => [names(base, set.files.map((file) => file.path)), set.settled, names(base, [...set.unreadable, ...set.unreadableDirs])];

describe("읽는 차례와 읽지 못한 것보다 앞선 파일의 수", () => {
  it("프로젝트 지침은 뿌리의 지침 파일, 규칙 파일(경로 차례), 가져온 파일의 차례로 읽는다", async () => {
    const homedir = join(root, "home");
    const proj = join(root, "proj");
    const at = (...parts: string[]) => join(proj, ...parts);
    await put(at("CLAUDE.md"), "@AGENTS.md\n@docs/a.md\n");
    await put(at("AGENTS.md"), "공통 지침\n");
    await put(at("docs", "a.md"), "문서 지침\n");
    await put(at("CLAUDE.local.md"), "내 지침\n");
    await put(at(".claude", "CLAUDE.md"), "폴더 지침\n");
    await put(at(".claude", "rules", "b.md"), "규칙 하나\n");
    await put(at(".claude", "rules", "m", "deep.md"), "규칙 둘\n");
    await put(at(".claude", "rules", "z.md"), "규칙 셋\n");
    const none = (await readGlobalInstructions(join(root, "no-home"), [])).set;
    const read = async (...locked: string[]) => {
      busy.paths = locked;
      return shown(proj, await readProjectInstructions(proj, none, { homedir }));
    };
    const all = ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md", ".claude/rules/b.md", ".claude/rules/m/deep.md", ".claude/rules/z.md", "AGENTS.md", "docs/a.md"];
    const without = (...lost: string[]) => all.filter((name) => !lost.includes(name));
    expect(await read()).toEqual([all, 8, []]);
    expect(await read(at(".claude", "rules", "b.md"))).toEqual([without(".claude/rules/b.md"), 3, [".claude/rules/b.md"]]);
    // 하나라도 읽지 못한 뒤의 것은 몇 개를 읽었든 세지 않는다
    expect(await read(at(".claude", "rules", "z.md"), at(".claude", "CLAUDE.md"))).toEqual([without(".claude/CLAUDE.md", ".claude/rules/z.md"), 1, [".claude/CLAUDE.md", ".claude/rules/z.md"]]);
    // 목록을 읽지 못한 폴더는 그 안의 파일이 올 자리에 있는 것으로 본다
    expect(await read(at(".claude", "rules", "m"))).toEqual([without(".claude/rules/m/deep.md"), 4, [".claude/rules/m"]]);
    expect(await read(at(".claude", "rules"))).toEqual([without(".claude/rules/b.md", ".claude/rules/m/deep.md", ".claude/rules/z.md"), 3, [".claude/rules"]]);
    // 가져온 파일은 가져온 글의 차례로 맨 뒤에 온다. 뿌리의 지침을 못 읽으면 그것이 무엇을 가져오는지도 모른다
    expect(await read(at("AGENTS.md"))).toEqual([without("AGENTS.md"), 6, ["AGENTS.md"]]);
    expect(await read(at("CLAUDE.md"))).toEqual([without("CLAUDE.md", "AGENTS.md", "docs/a.md"), 0, ["CLAUDE.md"]]);
  });

  it("전역 지침은 CLAUDE.md가 규칙 파일보다 앞이다. 준 파일이 여럿이면 준 차례대로 읽는다", async () => {
    const home = join(root, ".claude");
    await put(join(home, "CLAUDE.md"), "전역 지침\n");
    await put(join(home, "rules", "ui.md"), "규칙\n");
    busy.paths = [join(home, "rules", "ui.md")];
    expect(shown(home, (await readGlobalInstructions(home, [])).set)).toEqual([["CLAUDE.md"], 1, ["rules/ui.md"]]);
    busy.paths = [join(home, "rules")];
    expect(shown(home, (await readGlobalInstructions(home, [])).set)).toEqual([["CLAUDE.md"], 1, ["rules"]]);
    busy.paths = [join(home, "CLAUDE.md")];
    expect(shown(home, (await readGlobalInstructions(home, [])).set)).toEqual([["rules/ui.md"], 0, ["CLAUDE.md"]]);
    await put(join(root, "g", "Z.md"), "하나\n");
    await put(join(root, "g", "A.md"), "둘\n");
    busy.paths = [];
    expect(shown(join(root, "g"), (await readInstructionSet(["Z.md", "none.md", "A.md"].map((name) => join(root, "g", name)))).set)).toEqual([["Z.md", "A.md"], 2, []]);
    busy.paths = [join(root, "g", "A.md")];
    expect(shown(join(root, "g"), (await readInstructionSet(["Z.md", "none.md", "A.md"].map((name) => join(root, "g", name)))).set)).toEqual([["Z.md"], 1, ["A.md"]]);
  });

  it("규칙 폴더 안의 연결이 가리키는 곳을 열지 못하면 읽지 못한 것이다. 승인하지 않은 바깥의 것이면 어차피 싣지 않는다(짝 18차)", async () => {
    const proj = join(root, "proj");
    const [inside, outside] = [join(proj, ".claude", "rules", "in"), join(proj, ".claude", "rules", "out")];
    await put(join(proj, ".claude", "rules", "a.md"), "규칙\n");
    await put(join(proj, "docs", "b.md"), "안의 규칙\n");
    await put(join(proj, "docs", "deep", "d.md"), "안의 깊은 규칙\n");
    await put(join(root, "shared", "c.md"), "밖의 규칙\n");
    await put(join(root, "shared", "deep", "d.md"), "밖의 깊은 규칙\n");
    await linkDir(join(proj, "docs"), inside);
    await linkDir(join(root, "shared"), outside);
    const none = (await readGlobalInstructions(join(root, "no-home"), [])).set;
    const read = async (approved: boolean | null, ...locked: string[]) => {
      busy.paths = locked;
      const set = await readProjectInstructions(proj, none, { homedir: join(root, "home"), outside: approved });
      return [...shown(proj, set), set.loading];
    };
    const at = (...parts: string[]) => [".claude/rules", ...parts].join("/");
    const own = [at("a.md"), at("in", "b.md"), at("in", "deep", "d.md")];
    expect(await read(false)).toEqual([own, 3, [], "known"]);
    expect(await read(true)).toEqual([[...own, at("out", "c.md"), at("out", "deep", "d.md")], 5, [], "known"]);
    // 무엇을 가리키는지 살피지 못한 연결
    expect(await read(false, inside)).toEqual([[at("a.md")], 1, [at("in")], "known"]);
    expect(await read(false, outside)).toEqual([own, 3, [], "known"]);
    expect(await read(null, outside)).toEqual([own, 3, [], "more"]);
    expect(await read(true, outside)).toEqual([own, 3, [at("out")], "known"]);
    // 연결은 열었는데 그 안의 폴더 목록을 읽지 못했다
    expect(await read(false, join(inside, "deep"))).toEqual([own.slice(0, 2), 2, [at("in", "deep")], "known"]);
    expect(await read(false, join(outside, "deep"))).toEqual([own, 3, [], "known"]);
    expect(await read(true, join(outside, "deep"))).toEqual([[...own, at("out", "c.md")], 4, [at("out", "deep")], "known"]);
    // 이름이 .md인 연결은 지침 파일일 수 있어 파일로 적는다
    await linkDir(join(proj, "docs"), join(proj, ".claude", "rules", "n.md"));
    const named = await (async () => {
      busy.paths = [join(proj, ".claude", "rules", "n.md")];
      return readProjectInstructions(proj, none, { homedir: join(root, "home") });
    })();
    expect([names(proj, named.unreadable), named.unreadableDirs]).toEqual([[at("n.md")], []]);
  });

  it("네트워크를 가리키는 연결은 따라가는 조회 없이 뺀다. 규칙 폴더가 스스로 네트워크에 있으면 그대로 따라간다(짝 18차)", async () => {
    const home = join(root, ".claude");
    await put(join(home, "rules", "a.md"), "규칙\n");
    await put(join(root, "elsewhere", "b.md"), "규칙\n");
    await linkDir(join(root, "elsewhere"), join(home, "rules", "net"));
    const read = async () => shown(home, (await readGlobalInstructions(home, [])).set)[0];
    expect(await read()).toEqual(["rules/a.md", "rules/net/b.md"]);
    busy.followed.length = 0;
    busy.links.set(join(home, "rules", "net"), "\\\\review.invalid\\share");
    expect(await read()).toEqual(["rules/a.md"]);
    expect(busy.followed).not.toContain(join(home, "rules", "net"));
    // 이 PC의 폴더를 네트워크 꼴의 경로로 적는다. 연결을 따라가면 네트워크에 닿는다고 볼 까닭이 없다
    busy.links.clear();
    const far = `${process.platform === "win32" ? "\\\\?\\" : "/"}${join(home, "rules")}`;
    expect((await markdownFilesUnder(far)).paths.map((path) => path.slice(path.indexOf("rules")).replace(/\\/g, "/"))).toEqual(["rules/a.md", "rules/net/b.md"]);
  });

  it("실제 경로를 풀지 못한 규칙 파일은 프로젝트 밖의 것이라고 하지 않는다(짝 18차)", async () => {
    const proj = join(root, "proj");
    const file = join(proj, ".claude", "rules", "a.md");
    await put(file, "규칙\n");
    const none = (await readGlobalInstructions(join(root, "no-home"), [])).set;
    const read = async (outside: boolean | null) => {
      const set = await readProjectInstructions(proj, none, { homedir: join(root, "home"), outside });
      return [...shown(proj, set), set.loading];
    };
    busy.unresolved = [file];
    for (const outside of [false, null, true]) expect([outside, await read(outside)]).toEqual([outside, [[".claude/rules/a.md"], 1, [], "known"]]);
  });

  it("무늬가 폴더 자체를 가리켜도 그 안의 지침은 실린다. 목록을 읽지 못한 폴더는 무늬에 맞아도 읽지 못한 것이다(짝 18차)", async () => {
    const home = join(root, ".claude");
    await put(join(home, "rules", "m", "a.md"), "규칙\n");
    const read = async (...locked: string[]) => {
      busy.paths = locked;
      return shown(home, (await readGlobalInstructions(home, [], { homedir: root, excludes: ["**/rules/m"] })).set);
    };
    expect(await read()).toEqual([["rules/m/a.md"], 1, []]);
    expect(await read(join(home, "rules", "m"))).toEqual([[], 0, ["rules/m"]]);
  });

  it("Codex의 프로젝트 지침은 파일 하나라, 읽지 못하면 앞선 것이 없다", async () => {
    await put(join(root, "p", "AGENTS.md"), "지침\n");
    expect(shown(join(root, "p"), await readCodexProjectInstructions(join(root, "p"), []))).toEqual([["AGENTS.md"], 1, []]);
    busy.paths = [join(root, "p", "AGENTS.md")];
    expect(shown(join(root, "p"), await readCodexProjectInstructions(join(root, "p"), []))).toEqual([[], 0, ["AGENTS.md"]]);
  });
});

describe("관리 정책을 읽지 못한 까닭", () => {
  it("파일이든 드롭인 폴더든 권한이 없다는 거절만 표시한다. 도구는 그때만 그 정책 없이 돈다", async () => {
    const [file, folder] = [join(root, "managed-settings.json"), join(root, "managed-settings.d")];
    await put(file, "{}");
    await put(join(folder, "10.json"), "{}");
    expect((await readManagedLayer(root)).parts).toEqual([{ path: file, status: "ok" }, { path: join(folder, "10.json"), status: "ok" }]);
    for (const [code, denied] of [["EPERM", true], ["EACCES", true], ["EBUSY", undefined], ["EIO", undefined]] as const) {
      Object.assign(busy, { paths: [file, folder], code });
      expect((await readManagedLayer(root)).parts).toEqual([file, folder].map((path) => ({ path, status: "unreadable", ...(denied && { denied }) })));
    }
  });
});
