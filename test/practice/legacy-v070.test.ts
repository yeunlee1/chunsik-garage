// 0.7.0이 쓴 실전 시험 기록 시료를 지금 코드가 0.7.0과 같게 읽고 다루는지 본다. 기대값은 같은 동선을 0.7.0으로 돌린 출력이다(test/fixtures/practice-0.7.0/make-fixture.mjs가 만든다)
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readPracticeIndex } from "../../src/practice/state.ts";
import { main } from "../../src/cli.ts";
import { requestPublic } from "../../src/practice/public.ts";
import { MARKER_DIR, REPORT_FILE, SUITE } from "../../src/practice/suite.ts";
import { variantOf, writerEvidence } from "../../src/practice/supervisor.ts";
import { FIXTURE_DIR, LEGACY_MODES, legacyHarness, loadLegacyFixture, runLegacyMode, T1, type LegacyMode, type LegacyModules } from "../helpers/practice-legacy.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

const current = { main, requestPublic, MARKER_DIR, REPORT_FILE, SUITE, variantOf } as unknown as LegacyModules;
const expected = JSON.parse(readFileSync(join(FIXTURE_DIR, "expected.json"), "utf8")) as Record<LegacyMode, Record<string, unknown>>;
const fixtureIds = JSON.parse(readFileSync(join(FIXTURE_DIR, "ids.json"), "utf8")) as Record<string, string>;
/** 31일·91일 정리에서 상세 기록이 지워지며 작성자 종료 증거를 따로 남기는 회차(끝난 B와 취소한 C) */
const KEPT_EXAMS = ["B.exam", "C.exam"] as const;

/** 문항 기록을 지운 회차의 상태 글. 0.7.0은 몇 문항을 처리했는지 모르면서 0/3이라고 했다 */
const EXPIRED_STATUS: Partial<Record<LegacyMode, readonly [string, string]>> = {
  read: ["A.exam status ko", "Codex · 완료 · 상세 성적 만료"],
  damaged: ["A.exam status ko", "Codex · 완료 · 상세 성적 만료"],
  later31: ["status C ko", "Codex · 취소 · 상세 성적 만료"],
};

function withExpiredStatus(mode: LegacyMode): Record<string, unknown> {
  const [key, text] = EXPIRED_STATUS[mode] ?? [null, null];
  if (key === null) return expected[mode];
  const answer = expected[mode][key] as { body: { text: string } };
  expect(answer.body.text).toContain(" · 0/3 · ");
  return { ...expected[mode], [key]: { ...answer, body: { ...answer.body, text } } };
}

/** 감독자가 없이 멈춘 예약(L)의 조회. 0.7.0은 예약이라고만 했고, 지금은 멈췄다고 알리고 취소 명령을 더한다. 다른 홈의 경로로 계획한 시료라 지금 설정과 달라서(stale) 이어 가는 명령은 없다 */
function withStopped(mode: LegacyMode, base: Record<string, unknown>): Record<string, unknown> {
  if (mode !== "read" && mode !== "damaged") return base;
  const stopped = { reason: "stale", next: { cancel: "practice cancel L.exam" } };
  const answers = ["L.exam status ko", "L.exam result ko", "L.exam result en"].map((key) => {
    const answer = base[key] as { body: { text?: string; phase: string } };
    expect(answer.body.phase).toBe("reserved");
    const text = answer.body.text?.replace(/예약$/, "감독 프로그램 멈춤");
    return [key, { ...answer, body: { ...answer.body, ...(text === undefined ? {} : { text }), ...stopped } }];
  });
  return { ...base, ...Object.fromEntries(answers) };
}

/**
 * 0.7.0과 일부러 다르게 한 것만 기대값에 더한다. 문항 기록을 지운 회차의 상태 글과 감독자 없이 멈춘 예약의 안내(위), 상세 기록을 정리할 때 회차 폴더에 따로 남기는 작성자 종료 증거(writers.json)다
 * (접수의 다음 도구를 띄우기 전에, 상세 기록이 지워진 뒤에도 앞 작성자의 종료를 같은 근거로 판정하도록)
 */
function withIntended(mode: LegacyMode): Record<string, unknown> {
  const base = withStopped(mode, withExpiredStatus(mode));
  if (mode !== "later31" && mode !== "later91") return base;
  const kept = KEPT_EXAMS.map((name) => `added practice/exams/${name}/writers.json`);
  return { ...base, "files changed": [...(base["files changed"] as string[]), ...kept].sort(), "file count after": (base["file count after"] as number) + kept.length };
}

const CASES: [LegacyMode, string][] = [
  ["read", "31일 뒤 조회(요약만 남은 원시험, 재시험의 원본, 취소, 예약)와 1교시 점검이 0.7.0과 같고 파일을 바꾸지 않는다(지운 문항 수를 말하지 않고 멈춘 예약을 알리는 것만 다르다)"],
  ["damaged", "깨진 회차와 다음 형식(examSchema 2)의 회차만 기록 없음이고, 나머지 회차는 0.7.0과 같게 읽는다(지운 문항 수를 말하지 않고 멈춘 예약을 알리는 것만 다르다)"],
  ["write", "승인 전 계획의 정책 확인, 재시험 계획, 예약 중 시작, 취소, 예약 회차의 재기동과 감독이 0.7.0과 같다"],
  ["later31", "끝난 지 31일 뒤의 정리와 조회가 0.7.0과 같다(작성자 종료 증거를 따로 남기고 지운 문항 수를 말하지 않는 것만 다르다)"],
  ["later91", "원시험이 끝난 지 91일 뒤의 정리와 조회가 0.7.0과 같다(작성자 종료 증거를 따로 남기는 것만 다르다)"],
];

describe("0.7.0 실전 시험 기록 호환", () => {
  it("시료의 기대값은 시험하는 동선을 모두 담는다", () => {
    expect(Object.keys(expected).sort()).toEqual([...LEGACY_MODES].sort());
    expect(CASES.map(([mode]) => mode).sort()).toEqual([...LEGACY_MODES].sort());
  });

  for (const [mode, title] of CASES) {
    it(title, async () => {
      const home = await makeTemp("aq-practice-legacy-");
      try {
        expect(await runLegacyMode(current, home, mode)).toEqual(withIntended(mode));
        if (mode === "write") {
          const index = await readPracticeIndex(join(home, ".chunsik-garage"));
          const plan = index.plans.find((p) => p.conditions.retestOf === fixtureIds["B.exam"] && !Object.values(fixtureIds).includes(p.planId));
          expect(plan?.conditions.examRulesVersion).toBe("1.0.0");
        }
      } finally {
        await removeTemp(home);
      }
    }, 60_000);
  }

  it("멈춘 예약을 이어 가는 명령은 부르면 이어질 때만 보인다. 이 홈의 설정으로 계획한 것이면 이어지고, 다른 홈의 것이면 시작이 되지 않는다", async () => {
    for (const [rewrite, next, start] of [[true, ["resume", "cancel"], "started"], [false, ["cancel"], "consent_required"]] as const) {
      const home = await makeTemp("aq-practice-legacy-");
      try {
        const ids = await loadLegacyFixture(home, { rewrite });
        const { context, run } = legacyHarness(current, home);
        const ask = async (...args: string[]) => (await run(["practice", ...args], context(T1 + 60_000))).body as { status: string; next: object };
        const seen = await ask("status", ids["L.exam"]!);
        expect([Object.keys(seen.next), (await ask("start", "--plan", ids["L.plan"]!, "--confirm")).status]).toEqual([next, start]);
      } finally {
        await removeTemp(home);
      }
    }
  }, 60_000);

  it("31일·91일 정리가 따로 남긴 작성자 종료 증거는 같은 회차의 정리 전 문항 기록에서 모은 것과 같다", async () => {
    // 정리 전(시료 그대로)의 증거를 지금 코드로 모은다. 이 시료의 B·C는 작성자가 모두 끝나 증거가 빈 목록이라, 여기서는 파일이 그 회차의 것으로 읽히는지를 본다
    // (프로세스 번호가 든 증거의 내용은 practice-cli 시험의 접수 동선이 본다)
    const before = new Map<string, unknown>();
    const pristine = await makeTemp("aq-practice-legacy-");
    try {
      const ids = await loadLegacyFixture(pristine, { rewrite: false });
      for (const name of KEPT_EXAMS) before.set(name, await writerEvidence(join(pristine, ".chunsik-garage"), ids[name]!));
    } finally {
      await removeTemp(pristine);
    }
    for (const mode of ["later31", "later91"] as const) {
      const home = await makeTemp("aq-practice-legacy-");
      try {
        await runLegacyMode(current, home, mode);
        const stateDir = join(home, ".chunsik-garage");
        for (const name of KEPT_EXAMS) {
          const examId = fixtureIds[name]!;
          // 상세 기록이 지워진 뒤에는 남긴 파일만 근거라, 파일이 그 회차의 것으로 읽히고 정리 전과 같은 증거를 담아야 한다
          expect(JSON.parse(await readFile(join(stateDir, "practice", "exams", examId, "writers.json"), "utf8"))).toMatchObject({ examId });
          expect(await writerEvidence(stateDir, examId)).toEqual(before.get(name));
        }
      } finally {
        await removeTemp(home);
      }
    }
  }, 120_000);
});
