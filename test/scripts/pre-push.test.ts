// 올리기 전 훅(.githooks/pre-push)이 원격 main·develop으로 가는 올리기와 지우기를 막고 다른 브랜치는 막지 않는지, 임시 저장소에서 실제 훅을 돌려 시험한다(2026-12-05 사용자 결정, 과제 78)
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const hook = fileURLToPath(new URL("../../.githooks/pre-push", import.meta.url));

// 훅은 Git과 함께 깔리는 sh로 돈다. PATH에 없으면(Windows) Git 설치 폴더에서 찾는다
function findSh(): string | null {
  if (spawnSync("sh", ["-c", "exit 0"], { windowsHide: true }).status === 0) return "sh";
  try {
    const root = dirname(dirname(dirname(execFileSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true }).trim())));
    return [join(root, "bin", "sh.exe"), join(root, "usr", "bin", "sh.exe")].find((p) => existsSync(p)) ?? null;
  } catch {
    return null;
  }
}
const sh = findSh();

// 훅 안에서 불린 시험이 실제 저장소를 건드리지 않도록 Git이 내보낸 저장소 위치 변수를 지운다
const env = { ...process.env };
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX", "GIT_NAMESPACE", "GIT_QUARANTINE_PATH"]) delete env[name];

const zero = "0".repeat(40);
const some = "1".repeat(40);
let work = "";

// Git이 올리기 훅에 넘기는 것과 같은 줄(로컬 참조, 로컬 커밋, 원격 참조, 원격 커밋)을 표준 입력으로 넣는다
function prePush(lines: string[]): { code: number | null; text: string } {
  const run = spawnSync(sh!, [hook, "origin", "https://example.invalid/repo.git"], { cwd: work, env, input: lines.join("\n") + "\n", encoding: "utf8", windowsHide: true });
  return { code: run.status, text: `${run.stdout}${run.stderr}` };
}

describe.skipIf(!sh)("main·develop 직접 올리기 막기", () => {
  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "pre-push-"));
    execFileSync("git", ["init", "-q", work], { env, windowsHide: true });
  });
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it.each([
    ["main 올리기", [`refs/heads/work/a ${some} refs/heads/main ${zero}`], "main"],
    ["develop 올리기", [`refs/heads/develop ${some} refs/heads/develop ${some}`], "develop"],
    ["main 지우기", [`(delete) ${zero} refs/heads/main ${some}`], "main"],
    ["develop 지우기", [`(delete) ${zero} refs/heads/develop ${some}`], "develop"],
    ["다른 줄 뒤의 develop 올리기", [`(delete) ${zero} refs/heads/work/a ${some}`, `refs/heads/work/a ${some} refs/heads/develop ${some}\r`], "develop"],
  ])("%s는 막는다", (_name, lines, branch) => {
    const result = prePush(lines);
    expect(result.code).not.toBe(0);
    expect(result.text).toContain(`원격 ${branch}에는 직접 올리거나 지우지 않습니다`);
  });

  it.each([
    ["작업 브랜치 올리기", [`refs/heads/work/a ${some} refs/heads/work/a ${zero}`]],
    ["배포 산출물 브랜치 올리기", [`refs/heads/배포-산출물-0.8.0 ${some} refs/heads/배포-산출물-0.8.0 ${zero}`]],
    ["작업 브랜치 지우기", [`(delete) ${zero} refs/heads/work/a ${some}`]],
    ["이름이 비슷한 브랜치와 태그", [`(delete) ${zero} refs/heads/main-old ${some}`, `refs/heads/work/develop ${some} refs/heads/work/develop ${zero}`, `refs/tags/main ${some} refs/tags/main ${zero}`]],
  ])("%s는 막지 않는다", (_name, lines) => {
    expect(prePush(lines)).toEqual({ code: 0, text: "" });
  });
});
