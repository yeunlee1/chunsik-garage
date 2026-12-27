// 2교시 상태 저장 계약(옛 홈 그대로 열기, 같은 계획의 중복 시작, 번호를 붙인 직후 끊김, 소유자 잠금, 번호 검증)을 시험한다
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stateDir } from "../../src/state/folder.ts";
import { newState, saveState } from "../../src/state/state.ts";
import {
  approvePlan,
  cancelPlanExamLocked,
  cancelReservation,
  createPlan,
  DAMAGED,
  examDir,
  examUnread,
  findReservation,
  loadExam,
  loadItems,
  loadPlan,
  planFingerprint,
  planPath,
  practiceDir,
  readPracticeIndex,
  RecordUnread,
  saveItem,
  startExam,
  PRACTICE_ID,
  startLinkPath,
  supersedePlan,
  takePracticeLock,
  updateExam,
  type PracticeIndex,
} from "../../src/practice/state.ts";
import { EXAM_RULES_VERSION, SUITE_VERSION, type PlanConditions } from "../../src/practice/types.ts";
import { makeTemp, put, removeTemp, seal } from "../helpers/temp-fs.ts";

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
  policy: { status: "checked", fingerprint: "e".repeat(64) },
  ...over,
});

async function approvedPlan(over: Partial<PlanConditions> = {}) {
  const plan = await createPlan(dir, conditions(over), clock());
  expect(await approvePlan(dir, plan.planId, "start", plan.fingerprint, clock())).toBe("approved");
  return plan;
}

/** 아무 기록도 없는 색인 */
const EMPTY_INDEX: PracticeIndex = { plans: [], exams: [], unread: { plans: new Map(), exams: new Map(), links: new Map() }, links: new Map(), reserved: [], remains: [], listError: null };

describe("옛 홈 그대로 열기", () => {
  it("상태 폴더가 없으면 읽기만 하고 아무것도 만들지 않는다", async () => {
    expect(await readPracticeIndex(dir)).toEqual(EMPTY_INDEX);
    expect(await loadPlan(dir, "2026-12-01T09-00-00-000Z-000001")).toBeNull();
    expect(await loadExam(dir, "2026-12-01T09-00-00-000Z-000001")).toBeNull();
    expect(existsSync(dir)).toBe(false);
  });

  it("0.6.0 상태 파일만 있는 홈을 읽어도 2교시 파일이 생기지 않는다", async () => {
    await saveState(dir, newState());
    expect(await readPracticeIndex(dir)).toEqual(EMPTY_INDEX);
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
      { policy: { status: "pending", fingerprint: null } },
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

describe("시작 연결을 잃은 회차", () => {
  const at = new Date(T0 + 1000).toISOString();
  const cancel = (planId: string, known: string | null = null) => cancelPlanExamLocked(dir, planId, at, async () => true, known);
  const startOther = async () => {
    const other = await approvedPlan({ lang: "en" });
    return startExam(dir, { planId: other.planId, fingerprint: other.fingerprint }, clock());
  };
  const finish = (examId: string) => updateExam(dir, examId, (exam) => ({ ...exam, phase: "done", finishedAt: at }));
  /** 시작한 뒤 연결을 지우거나 깨뜨린다 */
  const lost = async (how: "missing" | "damaged") => {
    const plan = await approvedPlan();
    const request = { planId: plan.planId, fingerprint: plan.fingerprint };
    const started = await startExam(dir, request, clock());
    if (started.status !== "started") throw new Error(started.status);
    const link = startLinkPath(dir, plan.planId);
    await (how === "missing" ? rm(link) : writeFile(link, "{"));
    return { examId: started.examId, planId: plan.planId, request };
  };

  it.each(["missing", "damaged"] as const)("같은 계획은 이미 시작한 그 회차이고 끝난 뒤에도 다시 시작하지 않는다. 다른 계획은 그 회차가 진행 중일 때만 기다린다(%s)", async (how) => {
    const { examId, planId, request } = await lost(how);
    const again = { status: "started", examId, created: false };
    expect(await startExam(dir, request, clock(1))).toEqual(again);
    expect(await startOther()).toEqual({ status: "busy", examId });
    // 회차 기록에서 찾은 번호를 넘기면 그 회차를 취소한다
    expect(await cancel(planId, examId)).toEqual({ state: "requested", examId });
    await finish(examId);
    expect(await startExam(dir, request, clock(2))).toEqual(again);
    expect(examUnread(await readPracticeIndex(dir), planId)).toBeNull();
    expect(await startOther()).toMatchObject({ status: "started", created: true });
    expect(await readdir(join(practiceDir(dir), "exams"))).toHaveLength(2);
  });

  it("연결이 깨지고 회차도 없으면 띄운 것이 없어 다른 계획을 막지 않고, 취소할 회차가 없다고 한다", async () => {
    const { examId, planId, request } = await lost("damaged");
    await rm(examDir(dir, examId), { recursive: true });
    // 번호를 알 수 없으므로 그 계획으로는 새 번호도 붙이지 않는다
    expect(await startExam(dir, request, clock(1))).toEqual({ status: "broken", examId: null });
    expect(examUnread(await readPracticeIndex(dir), planId)).toBeNull();
    expect(await cancel(planId)).toEqual({ state: "none", examId: null });
    expect(await startOther()).toMatchObject({ status: "started", created: true });
  });

  it("깨진 연결의 회차일 수 있는 기록을 읽지 못하면 없는 회차로 다루지 않고, 다른 계획의 회차면 상관하지 않는다", async () => {
    const other = await startOther();
    if (other.status !== "started") throw new Error(other.status);
    await finish(other.examId);
    const { examId, planId, request } = await lost("damaged");
    const codeOfPlan = async () => examUnread(await readPracticeIndex(dir), planId);
    const record = (id: string) => join(examDir(dir, id), "exam.json");
    const release = await seal(record(examId));
    expect(await codeOfPlan()).toBe("EISDIR");
    expect(await startExam(dir, request, clock(1))).toEqual({ status: "broken", examId });
    await release();
    const releaseOther = await seal(record(other.examId));
    expect(await codeOfPlan()).toBeNull();
    await releaseOther();
    await writeFile(record(examId), "{");
    expect(await codeOfPlan()).toBe(DAMAGED);
    // 연결 자체를 지금 읽지 못하면 번호를 짐작하지 않는다
    await writeFile(record(other.examId), "{");
    const releaseLink = await seal(startLinkPath(dir, planId));
    expect(await codeOfPlan()).toBe("EISDIR");
    expect(await cancel(planId)).toEqual({ state: "broken", examId: null });
    await releaseLink();
  });
});

describe("회차 기록이 없는 시작 연결", () => {
  /** 시작한 뒤 회차 폴더를 지워 연결만 남긴다 */
  const linkOnly = async () => {
    const plan = await approvedPlan();
    const request = { planId: plan.planId, fingerprint: plan.fingerprint };
    const started = await startExam(dir, request, clock());
    if (started.status !== "started") throw new Error("시작 실패");
    await rm(examDir(dir, started.examId), { recursive: true });
    return { examId: started.examId, planId: plan.planId, request };
  };
  const startOther = async () => {
    const other = await approvedPlan({ lang: "en" });
    return startExam(dir, { planId: other.planId, fingerprint: other.fingerprint }, clock());
  };
  const at = new Date(T0 + 1000).toISOString();

  it("번호를 붙인 직후 끊긴 예약은 회차 번호로 찾아 취소로 닫고, 저장하다 만 임시 파일은 돈 흔적으로 보지 않는다", async () => {
    const { examId, planId } = await linkOnly();
    await put(join(examDir(dir, examId), "exam.json.1234.tmp"), "{");
    expect(await findReservation(dir, examId)).toMatchObject({ examId, planId, phase: "reserved" });
    const index = await readPracticeIndex(dir);
    expect([index.exams, index.reserved.map((exam) => exam.examId), index.remains, index.links.get(planId)]).toEqual([[], [examId], [], examId]);
    expect(await startOther()).toEqual({ status: "busy", examId });
    expect(await cancelReservation(dir, examId, at)).toBe("closed");
    expect(await loadExam(dir, examId)).toMatchObject({ phase: "cancelled", cancelRequestedAt: at, finishedAt: at, reason: "user_cancelled" });
    expect(await findReservation(dir, examId)).toBeNull();
    expect(await cancelReservation(dir, examId, at)).toBe("missing");
    expect((await startOther()).status).toBe("started");
  });

  it("한 번 돈 회차의 연결만 남았으면(남은 파일이나 출처 등록) 승인이 남아 있어도 다시 시작하지 않고, 다른 시험도 막지 않는다", async () => {
    for (const trace of ["items", "origin"] as const) {
      const { examId, planId, request } = await linkOnly();
      await put(trace === "items" ? join(examDir(dir, examId), "items", "ledger.json") : join(practiceDir(dir), "origins", `${examId}.json`), "{}");
      expect(await findReservation(dir, examId)).toBeNull();
      expect(await cancelReservation(dir, examId, at)).toBe("missing");
      expect((await readPracticeIndex(dir)).remains).toContainEqual({ examId, planId });
      expect(await startExam(dir, request, clock())).toEqual({ status: "missing" });
      expect(existsSync(join(examDir(dir, examId), "exam.json"))).toBe(false);
      const other = await startOther();
      if (other.status !== "started") throw new Error(other.status);
      await updateExam(dir, other.examId, (exam) => ({ ...exam, phase: "done", finishedAt: at }));
    }
  });

  it("연결이나 계획, 회차 목록을 지금 읽지 못하면 예약이 없다고 하지 않고, 새 시험도 시작하지 않는다", async () => {
    const { examId, planId, request } = await linkOnly();
    const other = await approvedPlan({ lang: "en" });
    const start = () => startExam(dir, { planId: other.planId, fingerprint: other.fingerprint }, clock());
    const exams = join(practiceDir(dir), "exams");
    for (const [path, kind, outcome] of [
      [startLinkPath(dir, planId), "file", { status: "broken", examId: null }],
      [planPath(dir, planId), "file", { status: "busy", examId }],
      [exams, "dir", { status: "broken", examId: null }],
    ] as const) {
      const unseal = await seal(path, kind);
      await expect(findReservation(dir, examId)).rejects.toThrow(RecordUnread);
      await expect(cancelReservation(dir, examId, at)).rejects.toThrow(RecordUnread);
      expect([path, await start()]).toEqual([path, outcome]);
      await unseal();
    }
    // 내용이 깨진 것은 뒤에도 읽을 수 없으므로 예약이 없는 것이다
    const text = await readFile(planPath(dir, planId), "utf8");
    await writeFile(planPath(dir, planId), "{ broken");
    expect(await findReservation(dir, examId)).toBeNull();
    await writeFile(planPath(dir, planId), text);
    expect(await startExam(dir, request, clock())).toEqual({ status: "started", examId, created: true });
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

describe("짝 검토 1차 반례", () => {
  const lockPath = () => join(practiceDir(dir), "lock");
  const writeLock = async (body: string, oldMs = 0) => {
    await mkdir(practiceDir(dir), { recursive: true });
    await writeFile(lockPath(), body);
    if (oldMs > 0) {
      const when = new Date(Date.now() - oldMs);
      await utimes(lockPath(), when, when);
    }
  };

  it("버려진 잠금을 두 사람이 같이 봐도 한 사람만 잡는다(먼저 잡은 사람의 잠금을 지우지 않는다)", async () => {
    await writeLock(JSON.stringify({ pid: 999_999_998, token: "dead", at: new Date().toISOString() }));
    const alive = (pid: number) => pid !== 999_999_998;
    let a: Awaited<ReturnType<typeof takePracticeLock>> = null;
    const b = await takePracticeLock(dir, {
      waitMs: 60,
      alive,
      onStale: async () => {
        if (a === null) a = await takePracticeLock(dir, { waitMs: 0, alive });
      },
    });
    expect(a).not.toBeNull();
    expect(b).toBeNull();
    expect(JSON.parse(await readFile(lockPath(), "utf8")).pid).toBe(process.pid);
    await a!.release();
  });

  it("내용을 못 읽는 잠금은 오래됐을 때만 치우고, 살아 있는 주인의 잠금은 오래돼도 치우지 않는다", async () => {
    await writeLock("");
    expect(await takePracticeLock(dir, { waitMs: 30 })).toBeNull();
    await writeLock("", 20 * 60_000);
    const one = await takePracticeLock(dir, { waitMs: 0 });
    expect(one).not.toBeNull();
    await one!.release();
    await writeLock(JSON.stringify({ pid: process.pid, token: "reused", at: new Date(Date.now() - 20 * 60_000).toISOString() }));
    expect(await takePracticeLock(dir, { waitMs: 0, alive: () => true })).toBeNull();
    expect(JSON.parse(await readFile(lockPath(), "utf8")).token).toBe("reused");
  });

  it("잠금 자리에 이상한 것(폴더)이 있어도 기한 안에 돌아오고, 읽지 못하는 잠금은 치우지 않는다", async () => {
    await mkdir(join(lockPath(), "inner"), { recursive: true });
    // 정한 한도를 쓴다. 정하지 않았을 때의 3초보다 짧은지만 본다(바쁜 PC에서는 0.05초도 길어진다)
    const spent = async (): Promise<number> => {
      const begun = Date.now();
      expect(await takePracticeLock(dir, { waitMs: 50 })).toBeNull();
      return Date.now() - begun;
    };
    expect(await spent()).toBeLessThan(2900);
    // 읽기 자체가 실패하는 잠금(여기서는 폴더)은 주인이 끝났다는 근거가 없어 오래돼도 치우지 않는다
    const when = new Date(Date.now() - 20 * 60_000);
    await utimes(lockPath(), when, when);
    expect(await spent()).toBeLessThan(2900);
    expect(existsSync(join(lockPath(), "inner"))).toBe(true);
  });

  it("연결만 남은 예약도 진행 중으로 보아 다른 계획을 시작하지 않고, 되살린 뒤에도 활성 회차는 하나다", async () => {
    const a = await approvedPlan();
    const examId = "2026-12-01T09-00-00-000Z-0abc01";
    await mkdir(join(practiceDir(dir), "starts"), { recursive: true });
    await writeFile(startLinkPath(dir, a.planId), JSON.stringify({ planId: a.planId, examId, fingerprint: a.fingerprint }));
    const b = await approvedPlan({ lang: "en" });
    expect(await startExam(dir, { planId: b.planId, fingerprint: b.fingerprint }, clock())).toMatchObject({ status: "busy", examId });
    expect(await startExam(dir, { planId: a.planId, fingerprint: a.fingerprint }, clock())).toMatchObject({ status: "started", examId, created: true });
    const index = await readPracticeIndex(dir);
    expect(index.exams.filter((exam) => exam.phase === "reserved").map((exam) => exam.examId)).toEqual([examId]);
  });

  it("승인 뒤 저장된 조건이 바뀐 계획은 깨진 것으로 보고 승인·시작하지 않는다", async () => {
    const plan = await approvedPlan();
    const path = join(practiceDir(dir), "plans", `${plan.planId}.json`);
    const record = JSON.parse(await readFile(path, "utf8"));
    record.conditions.runs = 2;
    await writeFile(path, JSON.stringify(record));
    expect(await approvePlan(dir, plan.planId, "start", plan.fingerprint, clock())).toBe("broken");
    expect(await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, clock())).toMatchObject({ status: "broken" });
  });

  it("잠금을 기다리는 사이 계획이 대체되면 시작하지 않는다", async () => {
    const plan = await approvedPlan();
    const held = await takePracticeLock(dir, { waitMs: 0 });
    const pending = startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, clock(), { waitMs: 3000 });
    const path = join(practiceDir(dir), "plans", `${plan.planId}.json`);
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), supersededBy: "2026-12-01T09-00-00-000Z-fffff0" }));
    await held!.release();
    expect(await pending).toMatchObject({ status: "superseded" });
    expect(existsSync(join(practiceDir(dir), "exams"))).toBe(false);
  });

  it("조회 승인과 응시 승인을 동시에 적어도 둘 다 남는다", async () => {
    const plan = await createPlan(dir, conditions(), clock());
    const results = await Promise.all([approvePlan(dir, plan.planId, "policy", plan.fingerprint, clock()), approvePlan(dir, plan.planId, "start", plan.fingerprint, clock())]);
    expect(results).toEqual(["approved", "approved"]);
    const loaded = await loadPlan(dir, plan.planId);
    expect(loaded?.approvals.policy).not.toBeNull();
    expect(loaded?.approvals.start).not.toBeNull();
  });

  it("연결이 다른 계획의 시험 번호를 가리키면 그 번호를 돌려주지 않는다", async () => {
    const b = await approvedPlan({ lang: "en" });
    const started = await startExam(dir, { planId: b.planId, fingerprint: b.fingerprint }, clock());
    if (started.status !== "started") throw new Error("시작 실패");
    await updateExam(dir, started.examId, (exam) => ({ ...exam, phase: "done" }));
    const a = await approvedPlan();
    await writeFile(startLinkPath(dir, a.planId), JSON.stringify({ planId: a.planId, examId: started.examId, fingerprint: a.fingerprint }));
    expect(await startExam(dir, { planId: a.planId, fingerprint: a.fingerprint }, clock())).toMatchObject({ status: "broken", examId: started.examId });
  });

  it("번호가 우연히 겹쳐도 앞 계획·앞 시험을 덮지 않는다", async () => {
    const fixed = { nowMs: T0, random: () => "00aa00" };
    const first = await createPlan(dir, conditions(), fixed);
    expect(await approvePlan(dir, first.planId, "start", first.fingerprint, fixed)).toBe("approved");
    const second = await createPlan(dir, conditions({ lang: "en" }), fixed);
    expect(second.planId).not.toBe(first.planId);
    expect((await loadPlan(dir, first.planId))?.approvals.start).not.toBeNull();
    const one = await startExam(dir, { planId: first.planId, fingerprint: first.fingerprint }, fixed);
    if (one.status !== "started") throw new Error("시작 실패");
    await updateExam(dir, one.examId, (exam) => ({ ...exam, phase: "done" }));
    expect(await approvePlan(dir, second.planId, "start", second.fingerprint, fixed)).toBe("approved");
    const two = await startExam(dir, { planId: second.planId, fingerprint: second.fingerprint }, fixed);
    expect(two).toMatchObject({ status: "started", created: true });
    if (two.status === "started") expect(two.examId).not.toBe(one.examId);
    expect((await loadExam(dir, one.examId))?.planId).toBe(first.planId);
  });

  it("모양이 덜 된 계획·시험 기록은 정상으로 보지 않고, 활성 여부를 모르면 새 예약을 멈춘다", async () => {
    const plan = await approvedPlan();
    const path = join(practiceDir(dir), "plans", `${plan.planId}.json`);
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), approvals: {} }));
    expect(await loadPlan(dir, plan.planId)).toBeNull();
    expect(await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, clock())).toMatchObject({ status: "broken" });

    const other = await approvedPlan({ lang: "en" });
    const odd = "2026-12-01T09-00-00-000Z-0dd001";
    await mkdir(join(practiceDir(dir), "exams", odd), { recursive: true });
    await writeFile(join(practiceDir(dir), "exams", odd, "exam.json"), JSON.stringify({ examId: odd, planId: other.planId, phase: "runing" }));
    expect(await loadExam(dir, odd)).toBeNull();
    expect(await startExam(dir, { planId: other.planId, fingerprint: other.fingerprint }, clock())).toMatchObject({ status: "broken", examId: odd });
  });
});

describe("짝 검토 1차 재확인 반례", () => {
  const lockPath = () => join(practiceDir(dir), "lock");

  it("살아 있는 주인의 잠금은 몇 분 지나도(10분 미만) 치우지 않는다", async () => {
    await mkdir(practiceDir(dir), { recursive: true });
    await writeFile(lockPath(), JSON.stringify({ pid: process.pid, token: "busy", at: new Date(Date.now() - 3 * 60_000).toISOString() }));
    expect(await takePracticeLock(dir, { waitMs: 30, alive: () => true })).toBeNull();
    expect(JSON.parse(await readFile(lockPath(), "utf8")).token).toBe("busy");
  });

  it("치우는 사람 표시가 살아 있으면 건드리지 않고, 주인이 끝났으면 치운 뒤 잠금을 잡는다", async () => {
    await mkdir(practiceDir(dir), { recursive: true });
    await writeFile(lockPath(), JSON.stringify({ pid: 999_999_997, token: "dead", at: new Date().toISOString() }));
    await writeFile(`${lockPath()}.break`, JSON.stringify({ pid: process.pid, token: "breaker-alive", at: new Date().toISOString() }));
    const alive = (pid: number) => pid === process.pid;
    expect(await takePracticeLock(dir, { waitMs: 40, alive })).toBeNull();
    expect(JSON.parse(await readFile(`${lockPath()}.break`, "utf8")).token).toBe("breaker-alive");
    await writeFile(`${lockPath()}.break`, JSON.stringify({ pid: 999_999_996, token: "breaker-dead", at: new Date().toISOString() }));
    const lock = await takePracticeLock(dir, { waitMs: 200, alive });
    expect(lock).not.toBeNull();
    expect(existsSync(`${lockPath()}.break`)).toBe(false);
    await lock!.release();
  });

  it("연결만 남은 계획을 대체하면 그 예약을 취소로 닫아 새 계획이 시작된다", async () => {
    const a = await approvedPlan();
    const examId = "2026-12-01T09-00-00-000Z-0abc02";
    await mkdir(join(practiceDir(dir), "starts"), { recursive: true });
    await writeFile(startLinkPath(dir, a.planId), JSON.stringify({ planId: a.planId, examId, fingerprint: a.fingerprint }));
    const b = await approvedPlan({ lang: "en" });
    expect(await supersedePlan(dir, a.planId, b.planId, clock())).toBe("superseded");
    expect((await loadExam(dir, examId))).toMatchObject({ phase: "cancelled", reason: "superseded_before_start" });
    expect(await startExam(dir, { planId: a.planId, fingerprint: a.fingerprint }, clock())).toMatchObject({ status: "superseded" });
    expect(await startExam(dir, { planId: b.planId, fingerprint: b.fingerprint }, clock())).toMatchObject({ status: "started", created: true });
  });

  it("진행 중인 회차가 있는 계획은 대체하지 않는다", async () => {
    const a = await approvedPlan();
    const started = await startExam(dir, { planId: a.planId, fingerprint: a.fingerprint }, clock());
    expect(started.status).toBe("started");
    const b = await createPlan(dir, conditions({ lang: "en" }), clock());
    expect(await supersedePlan(dir, a.planId, b.planId, clock())).toBe("busy");
  });

  it("주입한 난수가 번호 꼴이 아니면 무작위 값으로 바꿔 쓴다", async () => {
    const plan = await createPlan(dir, conditions(), { nowMs: T0, random: () => "zzzzzz" });
    expect(plan.planId).toMatch(PRACTICE_ID);
    expect(await approvePlan(dir, plan.planId, "start", plan.fingerprint, { nowMs: T0, random: () => "zzzzzz" })).toBe("approved");
    const started = await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, { nowMs: T0, random: () => "../../" });
    expect(started).toMatchObject({ status: "started", created: true });
  });

  it("형식 버전이 다르거나 조건 자료형이 어긋난 계획, 형식 버전이 없는 시험 기록은 깨진 것이다", async () => {
    const plan = await approvedPlan();
    const path = join(practiceDir(dir), "plans", `${plan.planId}.json`);
    const original = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...original, examSchema: 999 }));
    expect(await loadPlan(dir, plan.planId)).toBeNull();
    await writeFile(path, JSON.stringify({ ...original, conditions: { ...original.conditions, runs: "1" } }));
    expect(await loadPlan(dir, plan.planId)).toBeNull();
    await writeFile(path, JSON.stringify(original));
    const started = await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, clock());
    if (started.status !== "started") throw new Error("시작 실패");
    const examFile = join(practiceDir(dir), "exams", started.examId, "exam.json");
    const exam = JSON.parse(await readFile(examFile, "utf8"));
    delete exam.examSchema;
    await writeFile(examFile, JSON.stringify(exam));
    expect(await startExam(dir, { planId: plan.planId, fingerprint: plan.fingerprint }, clock())).toMatchObject({ status: "broken", examId: started.examId });
  });
});

describe("짝 검토 1차 2회 재확인 반례", () => {
  const lockPath = () => join(practiceDir(dir), "lock");

  it("살아 있는 주인의 치우는 사람 표시는 오래돼도 치우지 않는다", async () => {
    await mkdir(practiceDir(dir), { recursive: true });
    await writeFile(lockPath(), JSON.stringify({ pid: 999_999_995, token: "dead", at: new Date().toISOString() }));
    await writeFile(`${lockPath()}.break`, JSON.stringify({ pid: process.pid, token: "breaker-old", at: new Date(Date.now() - 30 * 60_000).toISOString() }));
    expect(await takePracticeLock(dir, { waitMs: 40, alive: (pid) => pid === process.pid })).toBeNull();
    expect(JSON.parse(await readFile(`${lockPath()}.break`, "utf8")).token).toBe("breaker-old");
  });

  it("대체할 계획의 연결 지문이 다르거나 같은 시험 번호를 다른 계획이 가리키면 예약을 닫지 않는다", async () => {
    const a = await approvedPlan();
    const b = await approvedPlan({ lang: "en" });
    const examId = "2026-12-01T09-00-00-000Z-0abc03";
    await mkdir(join(practiceDir(dir), "starts"), { recursive: true });
    await writeFile(startLinkPath(dir, b.planId), JSON.stringify({ planId: b.planId, examId, fingerprint: b.fingerprint }));
    await writeFile(startLinkPath(dir, a.planId), JSON.stringify({ planId: a.planId, examId, fingerprint: "0".repeat(64) }));
    const c = await createPlan(dir, conditions({ runs: 2 }), clock());
    expect(await supersedePlan(dir, a.planId, c.planId, clock())).toBe("broken");
    await writeFile(startLinkPath(dir, a.planId), JSON.stringify({ planId: a.planId, examId, fingerprint: a.fingerprint }));
    expect(await supersedePlan(dir, a.planId, c.planId, clock())).toBe("broken");
    expect(await loadExam(dir, examId)).toBeNull();
    await rm(startLinkPath(dir, a.planId));
    expect(await startExam(dir, { planId: b.planId, fingerprint: b.fingerprint }, clock())).toMatchObject({ status: "started", examId, created: true });
  });
});
