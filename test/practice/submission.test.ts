// 제출 고정(작성자 종료 뒤 한 시점 묶음, 늦은 쓰기로 섞인 복사본 거절, 링크·폴더 밖 경로 거절, 채점 직전 재대조)을 시험한다
import { existsSync } from "node:fs";
import { link, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SUITE } from "../../src/practice/suite.ts";
import { freezeSubmission, readFrozen } from "../../src/practice/submission.ts";
import { createWorkspace } from "../../src/practice/workspace.ts";
import { linkDir, makeTemp, removeTemp } from "../helpers/temp-fs.ts";

const made: string[] = [];
afterAll(async () => {
  for (const dir of made) await removeTemp(dir);
});

async function setup() {
  const ws = await createWorkspace({ key: "ledger", variant: { seed: "0f0f0f", lang: "ko" }, publicCommand: "aq practice public" });
  const out = await makeTemp("aq-practice-frozen-");
  made.push(ws.dir, out);
  return { dir: ws.dir, dest: join(out, "submission") };
}

const allowed = SUITE.ledger.allowedFiles;

describe("제출 고정", () => {
  it("작성자가 끝난 것을 확인하기 전에는 고정하지 않는다", async () => {
    const { dir, dest } = await setup();
    expect(await freezeSubmission({ workspace: dir, allowed, writerExited: false, dest })).toEqual({ status: "unmeasured", reason: "writer_running" });
    expect(existsSync(dest)).toBe(false);
  });

  it("허용 파일 전체를 한 묶음으로 풀이 폴더 밖에 게시하고, 없는 파일은 없음으로 적는다", async () => {
    const { dir, dest } = await setup();
    await writeFile(join(dir, "src/ledger.js"), "module.exports = { summarize: () => ({ slips: 0, totals: {} }) };\n");
    await writeFile(join(dir, "README.md"), "changed but not submitted");
    const frozen = await freezeSubmission({ workspace: dir, allowed, writerExited: true, dest });
    expect(frozen.status).toBe("frozen");
    if (frozen.status !== "frozen") return;
    expect(frozen.manifest.files.map((entry) => entry.path)).toEqual([...allowed].sort());
    expect(frozen.manifest.files.find((entry) => entry.path === "REPORT.json")).toMatchObject({ size: null, sha256: null });
    const read = await readFrozen(dest, { fingerprint: frozen.manifest.fingerprint, allowed });
    expect(read?.files["src/ledger.js"]?.toString()).toContain("slips: 0");
    expect(Object.keys(read!.files)).not.toContain("README.md");
  });

  it("복사한 뒤 작성자가 A와 B를 차례로 바꾸면 섞인 묶음을 게시하지 않고 미측정이다", async () => {
    const { dir, dest } = await setup();
    const frozen = await freezeSubmission({
      workspace: dir,
      allowed,
      writerExited: true,
      dest,
      afterCopy: async () => {
        await writeFile(join(dir, "src/ledger.js"), "// A changed late\n");
        await writeFile(join(dir, "bin/ledger.js"), "// B changed late\n");
      },
    });
    expect(frozen).toEqual({ status: "unmeasured", reason: "changed_during_freeze" });
    expect(existsSync(dest)).toBe(false);
  });

  it("허용 파일이 늦게 생겨도 목록이 달라진 것이라 미측정이다", async () => {
    const { dir, dest } = await setup();
    const frozen = await freezeSubmission({ workspace: dir, allowed, writerExited: true, dest, afterCopy: () => writeFile(join(dir, "REPORT.json"), "{}") });
    expect(frozen).toEqual({ status: "unmeasured", reason: "changed_during_freeze" });
  });

  it("허용 경로의 위 폴더가 정션·링크면 따라가지 않고 거절한다", async () => {
    const { dir, dest } = await setup();
    const elsewhere = await makeTemp("aq-practice-elsewhere-");
    made.push(elsewhere);
    await writeFile(join(elsewhere, "ledger.js"), "outside");
    const { rm } = await import("node:fs/promises");
    await rm(join(dir, "src"), { recursive: true, force: true });
    await linkDir(elsewhere, join(dir, "src"));
    expect(await freezeSubmission({ workspace: dir, allowed, writerExited: true, dest })).toEqual({ status: "unmeasured", reason: "special_file" });
  });

  it("허용 경로가 폴더 밖을 가리키는 이름이면 거절한다", async () => {
    const { dir, dest } = await setup();
    expect(await freezeSubmission({ workspace: dir, allowed: ["../escape.js"], writerExited: true, dest })).toEqual({ status: "unmeasured", reason: "outside_workspace" });
  });

  it("허용 파일 자리에 폴더가 있으면 특수 파일로 거절한다", async () => {
    const { dir, dest } = await setup();
    await mkdir(join(dir, "REPORT.json"), { recursive: true });
    expect(await freezeSubmission({ workspace: dir, allowed, writerExited: true, dest })).toEqual({ status: "unmeasured", reason: "special_file" });
  });

  it("게시한 묶음이 채점 전에 바뀌면 다시 읽을 때 거절한다", async () => {
    const { dir, dest } = await setup();
    const frozen = await freezeSubmission({ workspace: dir, allowed, writerExited: true, dest });
    expect(frozen.status).toBe("frozen");
    if (frozen.status !== "frozen") return;
    const expected = { fingerprint: frozen.manifest.fingerprint, allowed };
    expect(await readFrozen(dest, expected)).not.toBeNull();
    expect(await readFrozen(dest, { ...expected, fingerprint: "0".repeat(64) })).toBeNull();
    await writeFile(join(dest, "files", "REPORT.json"), "{}");
    expect(await readFrozen(dest, expected)).toBeNull();
    await rm(join(dest, "files", "REPORT.json"));
    const holder = await makeTemp("aq-practice-frozen-link-");
    made.push(holder);
    await linkDir(dest, join(holder, "linked"));
    expect(await readFrozen(join(holder, "linked"), expected)).toBeNull();
    await link(join(dest, "manifest.json"), join(holder, "manifest-copy.json"));
    expect(await readFrozen(dest, expected)).toBeNull();
    await rm(join(holder, "manifest-copy.json"));
    expect(await readFrozen(dest, expected)).not.toBeNull();
    await writeFile(join(dest, "files", "src/ledger.js"), "tampered");
    expect(await readFrozen(dest, expected)).toBeNull();
  });

  it("작업 폴더 뿌리가 정션이거나 허용 파일이 하드 링크면 거절한다", async () => {
    const { dir, dest } = await setup();
    const holder = await makeTemp("aq-practice-holder-");
    made.push(holder);
    await linkDir(dir, join(holder, "ws"));
    expect(await freezeSubmission({ workspace: join(holder, "ws"), allowed, writerExited: true, dest })).toEqual({ status: "unmeasured", reason: "special_file" });
    const outside = join(holder, "secret.js");
    await writeFile(outside, "outside");
    await rm(join(dir, "src/ledger.js"));
    await link(outside, join(dir, "src/ledger.js"));
    expect(await freezeSubmission({ workspace: dir, allowed, writerExited: true, dest })).toEqual({ status: "unmeasured", reason: "special_file" });
  });
});
