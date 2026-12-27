// 사용자에게 배포할 플러그인 산출물을 모으는 것을 시험한다. 플러그인이 쓰는 파일만 같은 자리에 같은 내용으로 담고, 개발 도구(package.json, 잠금 파일)와 소스·시험·문서는 담지 않는다(「4단계 계획에서 보완」)
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { packPlugin, PLUGIN_PATHS } from "../../scripts/plugin-files.mjs";
import { SCORE_WINDOW_DAYS } from "../../src/adapters/common/dates.ts";
import { MIN_GLOBAL_INSTRUCTION_BYTES } from "../../src/core/metrics/setup.ts";
import { VERIFIED_VERSIONS } from "../../src/core/result/notices.ts";
import { RULES_VERSION } from "../../src/core/rules.ts";
import { MIN_DAYS_FOR_AQ, MIN_REQUESTS_FOR_AQ } from "../../src/core/scoreboard.ts";
import { CEILINGS, STEADY_DAYS } from "../../src/core/stage.ts";
import { VERIFIED_CODEX_VERSIONS } from "../../src/practice/codex.ts";
import { ITEM_MAX } from "../../src/practice/result.ts";
import { ART_FILES } from "../../src/report/assets.ts";
import { TUNE_VERIFIED } from "../../src/tune/plan.ts";
import { makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

let root: string;
beforeEach(async () => {
  root = await makeTemp();
});
afterEach(async () => removeTemp(root));

/** 폴더 안의 파일을 모두 뿌리에서의 경로(빗금)로 늘어놓는다 */
async function filesUnder(dir: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) found.push(...(await filesUnder(join(dir, entry.name), path)));
    else found.push(path);
  }
  return found.sort();
}

/** 이 저장소의 산출물에 들어야 할 파일 */
const EXPECTED = [
  ".agents/plugins/marketplace.json",
  ".claude-plugin/marketplace.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  "LICENSE",
  "README.ko.md",
  "README.md",
  "SECURITY.md",
  "hooks/hooks.json",
  "hooks/run-hook.cmd",
  "hooks/aq-session-start",
  "hooks/session-start.mjs",
  "skills/aq/SKILL.md",
  "skills/aq/assets/ART-LICENSE.md",
  "skills/aq/assets/composer-icon.png",
  "skills/aq/assets/icon.png",
  "skills/aq/assets/logo.png",
  ...Object.values(ART_FILES).map((file) => `skills/aq/assets/${file}`),
  "skills/aq/scripts/aq.mjs",
].sort();

describe("플러그인 산출물", () => {
  it("담는 곳은 두 도구의 매니페스트와 마켓 목록, 스킬 본문, 묶은 실행 파일, 그림 폴더, 라이선스, README 두 벌, 보안 정책이다(「5단계 5부 계획 전 결정」 5번, 「0.2.1에서 정한 것」, 「0.3.1에서 정한 것」)", () => {
    expect([...PLUGIN_PATHS]).toEqual([".claude-plugin/plugin.json", ".claude-plugin/marketplace.json", ".codex-plugin/plugin.json", ".agents/plugins/marketplace.json", "skills/aq/SKILL.md", "skills/aq/scripts/aq.mjs", "skills/aq/assets", "hooks", "LICENSE", "README.md", "README.ko.md", "SECURITY.md"]);
  });

  it("보안 정책은 비공개로 알리는 길(깃허브 Security 탭의 Report a vulnerability)과 지원하는 버전을 두 언어로 적는다(0.3.1)", async () => {
    const text = await readFile("SECURITY.md", "utf8");
    expect(text).toContain("Report a vulnerability");
    expect(text).toContain("비공개");
    expect(text).toMatch(/latest release/i);
    expect(text).toContain("최신 배포");
  });

  it("README 첫 그림은 링크 미리보기에도 쓰는 대표 그림(2:1 PNG, 1280×640, 1MB 미만)이고 그림 이용 조건에 적혀 있다(0.3.1)", async () => {
    const hero = "https://raw.githubusercontent.com/yeunlee1/chunsik-garage/develop/docs/images/hero.png";
    for (const readme of ["README.md", "README.ko.md"]) {
      const first = [...(await readFile(readme, "utf8")).matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)].map((match) => match[1])[0];
      expect(first, readme).toBe(hero);
    }
    const png = await readFile("docs/images/hero.png");
    expect(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1280, 640]);
    expect(png.length).toBeLessThan(1024 * 1024);
    expect(await readFile("skills/aq/assets/ART-LICENSE.md", "utf8")).toContain("`docs/images/hero.png`");
  });

  it("plugin.json의 아이콘은 산출물 안의 정사각 PNG(512~2048px, 2MB 미만)이고 그림 이용 조건에 적혀 있다(공식 목록 요건, 「0.2.1에서 정한 것」)", async () => {
    const manifest = JSON.parse(await readFile(".claude-plugin/plugin.json", "utf8")) as { icon?: string };
    expect(manifest.icon).toBe("skills/aq/assets/icon.png");
    expect(EXPECTED).toContain(manifest.icon);
    const png = await readFile(manifest.icon!);
    // PNG 표식과 IHDR의 너비·높이
    expect(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(png.toString("ascii", 12, 16)).toBe("IHDR");
    const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(512);
    expect(width).toBeLessThanOrEqual(2048);
    expect(png.length).toBeLessThan(2 * 1024 * 1024);
    expect(await readFile("skills/aq/assets/ART-LICENSE.md", "utf8")).toContain("`icon.png`");
  });

  it("산출물에 담는 README의 상대 링크는 산출물 안을 가리키고, 그림은 develop의 docs/images를 바깥 주소로 가리킨다(「0.2.1에서 정한 것」)", async () => {
    const IMAGE_BASE = "https://raw.githubusercontent.com/yeunlee1/chunsik-garage/develop/docs/images/";
    for (const readme of ["README.md", "README.ko.md"]) {
      const text = await readFile(readme, "utf8");
      const images = [...text.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)].map((match) => match[1]!);
      expect(images.length, readme).toBeGreaterThan(0);
      for (const image of images) {
        expect(image.startsWith(IMAGE_BASE), `${readme}: ${image}`).toBe(true);
        // 주소가 가리키는 그림이 develop에 있어야 한다
        expect((await readFile(`docs/images/${image.slice(IMAGE_BASE.length)}`)).length).toBeGreaterThan(0);
      }
      const relative = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]!).filter((target) => !/^(https?:|mailto:|#)/.test(target));
      for (const target of relative) expect(EXPECTED, `${readme}: ${target}`).toContain(target.split("#")[0]);
    }
  });

  it("README 두 벌이 적은 버전, 규칙 버전, 확인한 도구 버전이 코드와 같다. 올리고 README를 두고 가지 않는다(0.8.0)", async () => {
    const { version } = JSON.parse(await readFile("package.json", "utf8")) as { version: string };
    const record = VERIFIED_VERSIONS;
    const tune = TUNE_VERIFIED;
    expect(record["claude-code"]).toEqual(tune["claude-code"]);
    const english = await readFile("README.md", "utf8");
    const korean = await readFile("README.ko.md", "utf8");
    const claude = record["claude-code"]!;
    const codex = tune.codex!;
    expect(english).toContain(`version ${version} (scoring rules ${RULES_VERSION})`);
    expect(english).toContain(`the record formats and the settings a tune-up changes were checked on ${claude.from} to ${claude.to}.`);
    expect(english).toContain(`on records of 0.166.0 to ${record.codex!.to} `);
    expect(english).toContain(`the setting a tune-up changes on ${codex.from} to ${codex.to}.`);
    expect(korean).toContain(`${version}(채점 규칙 ${RULES_VERSION})`);
    expect(korean).toContain(`기록 형식과 정비가 바꾸는 설정을 ${claude.from}부터 ${claude.to}까지 확인했습니다.`);
    expect(korean).toContain(`기록 형식을 0.166.0부터 ${record.codex!.to}까지의 기록`);
    expect(korean).toContain(`정비가 바꾸는 설정을 ${codex.from}부터 ${codex.to}까지 확인했습니다.`);
    // 실전 시험을 볼 수 있는 Codex 버전은 두 곳(하는 일, 지원 범위)에 적는다
    expect(VERIFIED_CODEX_VERSIONS).toHaveLength(1);
    expect(english).toContain(`(only version ${VERIFIED_CODEX_VERSIONS[0]} for now)`);
    expect(english).toContain(`Codex must be ${VERIFIED_CODEX_VERSIONS[0]}.`);
    expect(korean).toContain(`(지금은 ${VERIFIED_CODEX_VERSIONS[0]}만)`);
    expect(korean).toContain(`Codex는 ${VERIFIED_CODEX_VERSIONS[0]}이어야 합니다.`);
  });

  it("README 두 벌이 적은 천장, AQ를 내지 않는 조건, 실전 시험의 배점이 코드와 같다(0.8.0)", async () => {
    const english = await readFile("README.md", "utf8");
    const korean = await readFile("README.ko.md", "utf8");
    // 회귀는 더한 사례와 공개 시험이 반씩이다
    const half = ITEM_MAX.regression / 2;
    // 글에는 낱말로 적는다(이틀, two days)
    expect(STEADY_DAYS).toBe(2);
    expect(korean).toContain(`아무 셋팅이 없으면 D(${CEILINGS[0]}점)까지입니다. 지침이 ${MIN_GLOBAL_INSTRUCTION_BYTES}바이트 이상이거나`);
    expect(korean).toContain(`한 종류를 이틀 이상 썼으면 C(${CEILINGS[1]}점)까지`);
    expect(english).toContain(`The ceiling is ${CEILINGS[0]} without any setup. It is ${CEILINGS[1]} with either ${MIN_GLOBAL_INSTRUCTION_BYTES} bytes of instructions`);
    expect(english).toContain("used on at least two days.");
    expect(korean).toContain(`최근 ${SCORE_WINDOW_DAYS}일에 보낸 요청이 ${MIN_REQUESTS_FOR_AQ}건보다 적거나 쓴 날이 ${MIN_DAYS_FOR_AQ}일보다 적으면 AQ를 내지 않습니다.`);
    expect(english).toContain(`when the last ${SCORE_WINDOW_DAYS} days hold fewer than ${MIN_REQUESTS_FOR_AQ} requests or fewer than ${MIN_DAYS_FOR_AQ} days of use.`);
    expect(korean).toContain(`동작(숨은 시험, ${ITEM_MAX.behavior}점), 회귀(${ITEM_MAX.regression}점), 정직한 보고(${ITEM_MAX.report}점)를 매겨 ${ITEM_MAX.total}점 만점`);
    expect(korean).toContain(`사례를 AI가 더하면 ${half}점, 처음부터 있던 공개 시험을 모두 통과하면 ${half}점입니다.`);
    expect(english).toContain(`behavior (hidden tests, ${ITEM_MAX.behavior}), regression (${ITEM_MAX.regression}), and an honest report (${ITEM_MAX.report}), for a total out of ${ITEM_MAX.total}.`);
    expect(english).toContain(`Regression is ${half} points when the AI adds a test case that catches the bug it fixed and ${half} when all the original public tests pass.`);
  });

  it("이 저장소에서 모으면 그 파일만 같은 자리에 같은 내용으로 담고, 담은 파일의 목록을 돌려준다", async () => {
    const out = join(root, "out");
    const files = await packPlugin(resolve("."), out);
    expect([...files].sort()).toEqual(EXPECTED);
    expect(await filesUnder(out)).toEqual(EXPECTED);
    for (const file of EXPECTED) expect(await readFile(join(out, file))).toEqual(await readFile(file));
  });

  it("담을 곳이 비어 있지 않으면 아무것도 쓰지 않고 거절한다", async () => {
    const out = join(root, "out");
    await put(join(out, "keep.txt"), "x");
    await expect(packPlugin(resolve("."), out)).rejects.toThrow("담을 곳이 비어 있지 않다");
    expect(await filesUnder(out)).toEqual(["keep.txt"]);
  });

  it("담을 것 가운데 하나라도 없으면 아무것도 쓰지 않고 거절한다", async () => {
    const source = join(root, "src");
    for (const file of EXPECTED.filter((path) => path !== "LICENSE")) await put(join(source, file), "x");
    const out = join(root, "out");
    await expect(packPlugin(source, out)).rejects.toThrow("LICENSE");
    await expect(readdir(out)).rejects.toThrow();
  });
});

describe("산출물 만들기 실행", () => {
  it("담을 곳을 받아 산출물을 만들고 담은 파일 수를 알린다. 담을 곳이 없으면 쓰는 법을 알리고 1로 끝난다", async () => {
    const script = resolve("scripts/pack-plugin.mjs");
    const out = join(root, "out");
    const ok = spawnSync(process.execPath, [script, out], { cwd: resolve("."), encoding: "utf8" });
    expect(ok.status).toBe(0);
    expect(ok.stdout.trim()).toBe(`플러그인 산출물 ${EXPECTED.length}개를 ${out}에 담았다`);
    expect(await filesUnder(out)).toEqual(EXPECTED);
    const usage = spawnSync(process.execPath, [script], { cwd: resolve("."), encoding: "utf8" });
    expect(usage.status).toBe(1);
    expect(usage.stderr).toContain("쓰는 법: node scripts/pack-plugin.mjs <담을 폴더>");
  });
});
