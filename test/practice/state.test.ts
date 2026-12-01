// 2교시 상태 저장 계약(옛 홈 그대로 열기, 같은 계획의 중복 시작, 번호를 붙인 직후 끊김, 소유자 잠금, 번호 검증)을 시험한다
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stateDir } from "../../src/state/folder.ts";
import { newState, saveState } from "../../src/state/state.ts";
import {
  approvePlan,
  createPlan,
  loadExam,
  loadItems,
  loadPlan,
  planFingerprint,
  practiceDir,
  readPracticeIndex,
  saveItem,
  startExam,
  startLinkPath,
  takePracticeLock,
  updateExam,
} from "../../src/practice/state.ts";
import { EXAM_RULES_VERSION, SUITE_VERSION, type PlanConditions } from "../../src/practice/types.ts";
import { makeTemp, removeTemp } from "../helpers/temp-fs.ts";

let home: string;
let dir: string;
beforeEach(async () => {
  home = await makeTemp("aq-practice-state-");
  dir = stateDir(home);
});
afterEach(async () => removeTemp(home));

const T0 = Date.parse("2026-12-01T09:00:00.000Z");
let seq = 0;
const clock = (offset = 0) => ({ nowMs: T0 + offset, random: () => (++seq).toString(16).padStart(6, "0") });

const conditions = (over: Partial<PlanConditions> = {}): PlanConditions => ({
  os: "win32 10.0.26300",
  tool: "codex",
  executable: { path: "C:/tools/codex.exe", version: "0.172.0", fingerprint: "a".repeat(64), shellArgs: ["--no-daemon"] },
  configFingerprint: "c".repeat(64),
  permissions: "p".repeat(64),
  costCap: null,
  suiteVersion: SUITE_VERSION,
  examRulesVersion: EXAM_RULES_VERSION,
  runs: 1,
  lang: "ko",
  retestOf: null,
  ...over,
});

async function approvedPlan(over: Partial<PlanConditions> = {}) {
  const plan = await createPlan(dir, conditions(over), clock());
  expect(await approvePlan(dir, plan.planId, "start", plan.fingerprint, clock())).toBe("approved");
  return plan;
}

describe("옛 홈 그대로 열기", () => {
  it("상태 폴더가 없으면 읽기만 하고 아무것도 만들지 않는다", async () => {
    expect(await readPracticeIndex(dir)).toEqual({ plans: [], exams: [] });
    expect(await loadPlan(dir, "2026-12-01T09-00-00-000Z-000001")).toBeNull();
    expect(await loadExam(dir, "2026-12-01T09-00-00-000Z-000001")).toBeNull();
    expect(existsSync(dir)).toBe(false);
  });

  it("0.6.0 상태 파일만 있는 홈을 읽어도 2교시 파일이 생기지 않는다", async () => {
    await saveState(dir, newState());
    expect(await readPracticeIndex(dir)).toEqual({ plans: [], exams: [] });
    expect(await readdir(dir)).toEqual(["state.json"]);
  });
});

describe("계획 지문", () => {
  it("같은 조건은 같은 지문이고 운영체제·실행 파일·권한·상한·버전·횟수·언어 가운데 하나만 바뀌어도 달라진다", () => {
    const base = planFingerprint(conditions());
    expect(planFingerprint(conditions())).toBe(base);
    const changed: Partial<PlanConditions>[] = [
      { os: "darwin 24.0.0" },
      { executable: { path: "C:/tools/codex.exe", version: "0.173.0", fingerprint: "a".repeat(64), shellArgs: ["--no-daemon"] } },
      { executable: { path: "C:/tools/codex.exe", version: "0.172.0", fingerprint: "a".repeat(64), shellArgs: [] } },
      { configFingerprint: "d".repeat(64) },
      { permissions: "q".repeat(64) },
      { costCap: { currency: "USD", amount: 5 } },
      { suiteVersion: "1.0.1" },
      { examRulesVersion: "1.1.0" },
      { runs: 2 },
      { lang: "en" },
    ];
    for (const over of changed) expect(planFingerprint(conditions(over))).not.toBe(base);
  });

  it("상태 파일에 원래 설정이나 인증값이 남지 않는다", async () => {
    const leaky = { ...conditions(), rawConfig: 'model = "x"\napi_key = "SECRET-TOKEN-1"', executable: { ...conditions().executable, token: "SECRET-TOKEN-2" } };
    const plan = await createPlan(dir, leaky as PlanConditions, clock());
    const text = await readFile(join(practiceDir(dir), "plans", `${plan.planId}.json`), "utf8");
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("rawConfig");
    expect(plan.fingerprint).toBe(planFingerprint(conditions()));
  });
});

describe("승인", () => {
  it("승인은 그 단계와 지금 지문에만 붙는다. 지문이 다르면 낡은 승인이다", async () => {
    const plan = await createPlan(dir, conditions(), clock());
    expect(await approvePlan(dir, plan.planId, "policy", "0".repeat(64), clock())).toBe("stale");
    expect(await approvePlan(dir, plan.planId, "policy", plan.fingerprint, clock())).toBe("approved");
    const loaded = await loadPlan(dir, plan.planId);
    expect(loaded?.approvals.policy?.fingerprint).toBe(plan.fingerprint);
    expect(loaded?.approvals.start).toBeNull();
    expect(await approvePlan(dir, "../../evil", "start", plan.fingerprint, clock())).toBe("invalid");
  });
});

describe("시작", () => {
  it("응시 승인이 없으면 시작하지 않고 시험 번호도 만들지 않는다", async () => {
    const plan = await createPlan(dir, conditions(), clock());
    expect(await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, clock())).toMatchObject({ status: "not_approved" });
    expect(existsSync(join(practiceDir(dir), "exams"))).toBe(false);
  });

  it("같은 계획을 동시에 두 번 시작해도 시험 번호는 하나다", async () => {
    const plan = await approvedPlan();
    const request = { planId: plan.planId, fingerprint: plan.fingerprint };
    const [a, b] = await Promise.all([startExam(dir, request, clock(1)), startExam(dir, request, clock(2))]);
    expect(a.status).toBe("started");
    expect(b.status).toBe("started");
    if (a.status !== "started" || b.status !== "started") return;
    expect(a.examId).toBe(b.examId);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(await readdir(join(practiceDir(dir), "exams"))).toEqual([a.examId]);
    const again = await startExam(dir, request, clock(3));
    expect(again).toMatchObject({ status: "started", examId: a.examId, created: false });
  });

  it("번호를 붙인 직후 끊겨도 다시 부르면 같은 번호에 실행 예약 하나만 남는다", async () => {
    const plan = await approvedPlan();
    const examId = "2026-12-01T09-00-00-000Z-0abcde";
    // 번호와 계획을 잇는 연결만 남기고 시험 기록을 쓰기 전에 끊긴 상태
    const link = startLinkPath(dir, plan.planId);
    await import("node:fs/promises").then((fs) => fs.mkdir(join(link, ".."), { recursive: true }));
    await writeFile(link, JSON.stringify({ planId: plan.planId, examId, fingerprint: plan.fingerprint }));
    const request = { planId: plan.planId, fingerprint: plan.fingerprint };
    const first = await startExam(dir, request, clock(5));
    expect(first).toMatchObject({ status: "started", examId, created: true });
    const second = await startExam(dir, request, clock(6));
    expect(second).toMatchObject({ status: "started", examId, created: false });
    expect(await readdir(join(practiceDir(dir), "exams"))).toEqual([examId]);
    expect((await loadExam(dir, examId))?.phase).toBe("reserved");
  });

  it("다른 계획의 시험이 진행 중이면 경합이고, 끝난 뒤에는 시작한다", async () => {
    const first = await approvedPlan();
    const started = await startExam(dir, { planId: first.planId, fingerprint: first.fingerprint }, clock());
    if (started.status !== "started") throw new Error("시작 실패");
    const second = await approvedPlan({ lang: "en" });
    const busy = await startExam(dir, { planId: second.planId, fingerprint: second.fingerprint }, clock());
    expect(busy).toMatchObject({ status: "busy", examId: started.examId });
    await updateExam(dir, started.examId, (exam) => ({ ...exam, phase: "done", finishedAt: new Date(T0).toISOString() }));
    expect(await startExam(dir, { planId: second.planId, fingerprint: second.fingerprint }, clock())).toMatchObject({ status: "started", created: true });
  });

  it("승인한 뒤 조건 지문이 바뀌면 새 동의가 필요하다", async () => {
    const plan = await approvedPlan();
    const now = planFingerprint(conditions({ permissions: "z".repeat(64) }));
    expect(await startExam(dir, { planId: plan.planId, fingerprint: now }, clock())).toMatchObject({ status: "consent_required" });
    expect(existsSync(join(practiceDir(dir), "exams"))).toBe(false);
  });

  it("바뀐 계획(새 번호로 대체된 계획)은 시작하지 않는다", async () => {
    const plan = await approvedPlan();
    const text = await readFile(join(practiceDir(dir), "plans", `${plan.planId}.json`), "utf8");
    await writeFile(join(practiceDir(dir), "plans", `${plan.planId}.json`), JSON.stringify({ ...JSON.parse(text), supersededBy: "2026-12-01T09-00-00-000Z-ffffff" }));
    expect(await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, clock())).toMatchObject({ status: "superseded" });
  });

  it("깨진 시험 기록은 덮어쓰지 않고 깨졌다고 알린다", async () => {
    const plan = await approvedPlan();
    const started = await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, clock());
    if (started.status !== "started") throw new Error("시작 실패");
    const path = join(practiceDir(dir), "exams", started.examId, "exam.json");
    await writeFile(path, "{broken");
    expect(await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, clock())).toMatchObject({ status: "broken", examId: started.examId });
    expect(await readFile(path, "utf8")).toBe("{broken");
  });

  it("번호 꼴이 아닌 것은 경로에 쓰지 않는다", async () => {
    expect(await startExam(dir, { planId: "..\\..\\x", fingerprint: "f" }, clock())).toMatchObject({ status: "invalid" });
    expect(await loadPlan(dir, "../plans/x")).toBeNull();
    expect(await loadExam(dir, "a/../../b")).toBeNull();
    expect(existsSync(dir)).toBe(false);
  });
});

describe("문항 기록", () => {
  it("문항은 시험 기록과 따로 두고 다시 읽으면 같다", async () => {
    const plan = await approvedPlan();
    const started = await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, clock());
    if (started.status !== "started") throw new Error("시작 실패");
    await saveItem(dir, { examId: started.examId, key: "queue", phase: "delivered", updatedAt: new Date(T0).toISOString(), reason: null });
    expect(await loadItems(dir, started.examId)).toEqual([{ examId: started.examId, key: "queue", phase: "delivered", updatedAt: new Date(T0).toISOString(), reason: null }]);
    const index = await readPracticeIndex(dir);
    expect(index.exams.map((exam) => exam.examId)).toEqual([started.examId]);
    expect(index.plans.map((p) => p.planId)).toEqual([plan.planId]);
  });
});

describe("잠금", () => {
  it("두 번째는 기다리다 못 잡고, 남이 바꿔 넣은 잠금은 풀지 않는다", async () => {
    const first = await takePracticeLock(dir, { waitMs: 0 });
    expect(first).not.toBeNull();
    expect(await takePracticeLock(dir, { waitMs: 30 })).toBeNull();
    const path = join(practiceDir(dir), "lock");
    await writeFile(path, JSON.stringify({ pid: process.pid, token: "someone-else", at: new Date(T0).toISOString() }));
    await first!.release();
    expect(existsSync(path)).toBe(true);
  });

  it("끝난 프로세스가 남긴 잠금은 치우고 잡는다", async () => {
    const first = await takePracticeLock(dir, { waitMs: 0 });
    await first!.release();
    const path = join(practiceDir(dir), "lock");
    await writeFile(path, JSON.stringify({ pid: 999_999_999, token: "gone", at: new Date(T0).toISOString() }));
    const lock = await takePracticeLock(dir, { waitMs: 0, alive: () => false });
    expect(lock).not.toBeNull();
    await lock!.release();
    expect(existsSync(path)).toBe(false);
  });
});
