// aq clean이 지우지 못하는 항목을 만나도 다른 항목은 계속 지우고 알리는지, aq where가 세지 못한 항목을 표시하고 나머지를 세는지, 명령이 던지면 이유를 담은 JSON과 종료 코드 1을 내는지, 지우는 도중의 바꿔치기에 멈추는지 시험한다(설계 19.2, 20.1). 파일 시스템 오류는 꾸며서 낸다
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.ts";
import { clean } from "../../src/commands/clean.ts";
import { where } from "../../src/commands/where.ts";
import { waitingUpTo } from "../../src/state/held.ts";
import { emptyPc } from "../helpers/empty-pc.ts";
import { makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, unlink: vi.fn(real.unlink), lstat: vi.fn(real.lstat) };
});
const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const busy = (message: string): NodeJS.ErrnoException => Object.assign(new Error(message), { code: "EBUSY" });

let root: string;
let dir: string;
beforeEach(async () => {
  root = await makeTemp();
  dir = join(root, ".chunsik-garage");
});
afterEach(async () => {
  vi.mocked(fsp.unlink).mockImplementation(actual.unlink);
  vi.mocked(fsp.lstat).mockImplementation(actual.lstat);
  vi.restoreAllMocks();
  await removeTemp(root);
});

describe("지우다가 오류가 날 때", () => {
  it("한 항목에서 지우지 못해도 다른 항목은 지우고, 오류 난 항목과 코드를 알린다", async () => {
    await put(join(dir, "cache", "locked.json"), "1");
    await put(join(dir, "tune", "job.json"), "{}");
    vi.mocked(fsp.unlink).mockImplementation(async (path) => {
      if (String(path).endsWith("locked.json")) throw busy("EBUSY: resource busy or locked");
      return actual.unlink(path);
    });
    const report = await clean(dir, "all", { environment: emptyPc(root) });
    expect(report.failed).toEqual([{ name: "cache", code: "EBUSY" }]);
    expect(report.removed.map((r) => r.name)).toEqual(["tune"]);
    await expect(actual.access(join(dir, "tune"))).rejects.toThrow();
  });

  it("명령이 던지면 표준 출력에 이유를 담은 JSON을 내고 1을 돌려준다", async () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.mocked(fsp.lstat).mockImplementationOnce(async () => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    });
    expect(await main(["where"], { env: {}, homedir: root })).toBe(1);
    expect(JSON.parse(String(write.mock.calls[0]![0]))).toEqual({ error: { code: "EACCES", message: "EACCES: permission denied" } });
  });
});

describe("다른 명령과 겹치지 않게 지우는 차례", () => {
  /** 지운 파일의 차례. 차례 표시가 있는 동안 지운 것에는 별표를 붙인다 */
  const erasing = (): string[] => {
    const seen: string[] = [];
    vi.mocked(fsp.unlink).mockImplementation(async (path) => {
      seen.push(`${relative(dir, String(path)).replaceAll("\\", "/")}${existsSync(join(dir, "state.lock")) ? "*" : ""}`);
      return actual.unlink(path);
    });
    return seen;
  };
  const [older, newer] = ["2026-11-10T03-00-00-000Z.json", "2026-11-12T03-00-00-000Z.json"];

  it("전체 정리는 점검이 한 차례에 쓰는 것을 한 차례에 지우고, 그 화면이 잇는 성적표는 그보다 먼저 지운다", async () => {
    const turned = [`reports/${newer}`, "history.jsonl", "state.json", "badge.svg", "web-exports.json", "web-exports.json.7.tmp"];
    for (const name of [...turned, "cache/a.json", "tune/job.json", "practice/views/x.html"]) await put(join(dir, name), "1");
    const seen = erasing();
    const report = await clean(dir, "all", { environment: emptyPc(root) });
    // 결과를 알리는 차례는 aq where가 보이는 차례 그대로다
    expect([report.failed, report.removed.map((item) => item.name)]).toEqual([[], ["cache", "reports", "history.jsonl", "state.json", "tune", "badge.svg", "web-exports.json", "practice"]]);
    const from = seen.indexOf(`${turned[0]}*`);
    expect(seen.slice(from, from + 7)).toEqual([...turned, "state.lock"].map((name) => `${name}*`));
    expect(seen.filter((name) => name.startsWith("state.lock"))).toHaveLength(1);
    expect(seen.indexOf("practice/views/x.html")).toBeLessThan(from);
    // 2교시 잠금이 있던 빈 폴더만 남는다
    expect([await actual.readdir(dir), await actual.readdir(join(dir, "practice"))]).toEqual([["practice"], []]);
  });

  it("일반 정리도 오래된 결과는 차례를 잡고 지우고, 차례가 오지 않으면 결과만 남겨 알린다", async () => {
    for (const name of [older, newer]) await put(join(dir, "reports", name), "1");
    await put(join(dir, "state.json"), "{}");
    await put(join(dir, "state.lock"), "");
    const blocked = await waitingUpTo(20, () => clean(dir, "clean", { environment: emptyPc(root) }));
    expect(blocked.failed).toEqual([{ name: "reports", code: "ELOCKED" }]);
    expect(blocked.kept.map((item) => item.name)).toEqual(["state.json", "state.lock"]);
    await actual.rm(join(dir, "state.lock"));
    const seen = erasing();
    expect(await clean(dir, "clean", { environment: emptyPc(root) })).toMatchObject({ failed: [], removed: [{ name: "reports", files: 1 }], kept: [{ name: "reports", files: 1 }, { name: "state.json" }] });
    expect(seen).toEqual([`reports/${older}*`, "state.lock*"]);
  });
});

describe("세다가 오류가 날 때", () => {
  it("aq where는 한 항목을 세지 못해도 그 항목에 표시하고 나머지를 센다", async () => {
    await put(join(dir, "cache", "a.json"), "12");
    await put(join(dir, "state.json"), "{}");
    vi.mocked(fsp.lstat).mockImplementation(async (path) => {
      if (String(path) === join(dir, "cache")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return actual.lstat(path);
    });
    const report = await where(dir);
    expect(report.entries.find((e) => e.name === "cache")).toMatchObject({ unreadable: true, files: 0, bytes: 0 });
    expect(report.entries.find((e) => e.name === "state.json")).toMatchObject({ exists: true, unreadable: false, files: 1, bytes: 2 });
  });

  it("바꿔 쓰다 남은 임시 파일을 세지 못해도 그 기록에 표시하고 나머지를 센다", async () => {
    await put(join(dir, "state.json"), "{}");
    await put(join(dir, "state.json.7.tmp"), "1234");
    await put(join(dir, "badge.svg"), "<svg/>");
    vi.mocked(fsp.lstat).mockImplementation(async (path) => {
      if (String(path).endsWith(".tmp")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return actual.lstat(path);
    });
    const report = await where(dir);
    expect(report.entries.find((e) => e.name === "state.json")).toMatchObject({ exists: true, unreadable: true, files: 1, bytes: 2 });
    expect(report.entries.find((e) => e.name === "badge.svg")).toMatchObject({ exists: true, unreadable: false, files: 1, bytes: 6 });
    expect(report.others).toEqual([]);
  });
});

describe("지우는 도중의 바꿔치기", () => {
  const linkType = process.platform === "win32" ? "junction" : "dir";
  const exists = (path: string): Promise<boolean> => actual.access(path).then(() => true, () => false);

  it("검사한 바로 뒤에 상태 폴더가 바깥을 가리키는 링크로 바뀌면 아무것도 지우지 않는다", async () => {
    const outside = join(root, "outside");
    await put(join(outside, "cache", "protected.txt"), "keep");
    await put(join(dir, "cache", "a.json"), "1");
    vi.mocked(fsp.lstat).mockImplementationOnce(async (path) => {
      const stats = await actual.lstat(path);
      await actual.rename(dir, `${dir}.moved`);
      await actual.symlink(outside, dir, linkType);
      return stats;
    });
    const report = await clean(dir, "all", { environment: emptyPc(root) });
    expect(report.link).toBe(true);
    expect(await exists(join(outside, "cache", "protected.txt"))).toBe(true);
  });

  it("한 항목을 지우기 직전에 바뀌면 그 항목을 EOUTSIDE로 멈추고 바깥 파일을 지우지 않는다", async () => {
    const outside = join(root, "outside");
    await put(join(outside, "cache", "protected.txt"), "keep");
    await put(join(dir, "cache", "a.json"), "1");
    vi.mocked(fsp.lstat).mockImplementation(async (path) => {
      if (String(path) === join(dir, "cache") && !(await exists(`${dir}.moved`))) {
        const stats = await actual.lstat(path);
        await actual.rename(dir, `${dir}.moved`);
        await actual.symlink(outside, dir, linkType);
        return stats;
      }
      return actual.lstat(path);
    });
    const report = await clean(dir, "all", { environment: emptyPc(root) });
    expect(report.failed).toContainEqual({ name: "cache", code: "EOUTSIDE" });
    expect(await exists(join(outside, "cache", "protected.txt"))).toBe(true);
  });

  it("다시 본 바로 뒤, 지우기 전에 바꿔치면 이 도구는 알지 못하고 바깥 파일이 지워진다(설계 19.2의 한계를 드러내는 시험)", async () => {
    const outside = join(root, "outside");
    await put(join(outside, "cache", "victim.txt"), "x");
    await put(join(dir, "cache", "victim.txt"), "1");
    let swapped = false;
    vi.mocked(fsp.unlink).mockImplementation(async (path) => {
      if (!swapped && String(path).endsWith("victim.txt")) {
        swapped = true;
        await actual.rename(dir, `${dir}.moved`);
        await actual.symlink(outside, dir, linkType);
      }
      return actual.unlink(path);
    });
    await clean(dir, "all", { environment: emptyPc(root) });
    expect(swapped).toBe(true);
    expect(await exists(join(outside, "cache", "victim.txt"))).toBe(false);
  });
});
