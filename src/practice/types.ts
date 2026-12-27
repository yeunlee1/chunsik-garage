// 2교시(실전 시험)의 버전 상수와 계획·회차·문항 기록의 모양
import type { PracticeItemKey } from "./item-keys.ts";

export { ITEM_KEYS, type PracticeItemKey } from "./item-keys.ts";

/** 2교시 저장 형식. 1교시의 RESULT_SCHEMA와 따로 센다 */
export const EXAM_SCHEMA = 1;
/** 2교시 채점 규칙 버전. 1교시 RULES_VERSION과 따로다 */
export const LEGACY_EXAM_RULES_VERSION = "1.0.0";
export const EXAM_RULES_VERSION = "1.0.1";
/** 문항 묶음(세 저장소·생성기) 버전 */
export const SUITE_VERSION = "1.0.0";

export type PracticeTool = "codex" | "claude-code";
export const isPracticeTool = (value: unknown): value is PracticeTool => value === "codex" || value === "claude-code";
export const practiceToolName = (tool: PracticeTool): string => tool === "claude-code" ? "Claude Code" : "Codex";
export type PracticeLang = "ko" | "en";

export interface CostCap {
  currency: string;
  amount: number;
}

/** 계획 지문에 묶는 조건. 원래 설정 글이나 인증값은 넣지 않고 요약과 지문만 둔다 */
export interface PlanConditions {
  /** 운영체제와 버전(예: win32 10.0.26300) */
  os: string;
  tool: PracticeTool;
  groupId?: string;
  executable: {
    /** 실제 실행 파일의 절대 경로 */
    path: string;
    version: string | null;
    /** 실행 파일 바이트의 지문. 읽지 못하면 null이다 */
    fingerprint: string | null;
    /** 사용자 셸이 보태는 인수(예: --no-daemon) */
    shellArgs: string[];
  };
  /** 로컬 설정 파일들의 지문. 원문은 두지 않는다 */
  configFingerprint: string | null;
  /** 권한 요약의 지문 */
  permissions: string | null;
  costCap: CostCap | null;
  suiteVersion: string;
  examRulesVersion: string;
  /** 회차 수. 기본 1, 재시험 2 */
  runs: number;
  lang: PracticeLang;
  /** 재시험이면 원시험 번호 */
  retestOf: string | null;
  /** 원격 관리 정책: 로컬 계획은 확인 대기, 조회 승인 뒤 확인한 결과의 지문이 들어간 새 계획이 된다 */
  policy: { status: "pending" | "checked"; fingerprint: string | null };
}

export interface Approval {
  at: string;
  /** 승인한 때의 계획 지문 */
  fingerprint: string;
}

export interface PlanRecord {
  examSchema: number;
  planId: string;
  createdAt: string;
  fingerprint: string;
  conditions: PlanConditions;
  approvals: { policy: Approval | null; start: Approval | null };
  /** 조건이 바뀌어 새 계획으로 바뀌었으면 그 번호다. 바뀐 계획은 더 쓰지 않는다 */
  supersededBy: string | null;
}

/** 회차 단계. 예약·진행·채점은 진행 중이고, 완료·취소·미측정은 끝난 것이다 */
export type ExamPhase = "reserved" | "running" | "grading" | "done" | "cancelled" | "unmeasured";
export const ACTIVE_EXAM_PHASES: readonly ExamPhase[] = ["reserved", "running", "grading"];

export interface ExamRecord {
  examSchema: number;
  examId: string;
  planId: string;
  planFingerprint: string;
  createdAt: string;
  phase: ExamPhase;
  /** 취소를 받은 때. 여러 번 받아도 처음 것을 둔다 */
  cancelRequestedAt: string | null;
  finishedAt: string | null;
  /** 끝난 까닭(미측정·취소의 사유 코드) */
  reason: string | null;
  /** 회차의 공통 숨은 난수. 세 문항이 모두 끝나고 제출을 고정한 뒤에 한 번만 만든다(그 전에는 없다) */
  hiddenSeed?: string | null;
}

/** 문항 단계. 등록→인도→고정→채점 차례이고, 인도 경계의 장애는 불명이다 */
export type ItemPhase = "pending" | "registered" | "delivered" | "frozen" | "graded" | "cancelled" | "unmeasured" | "unknown";

export interface ItemRecord {
  examId: string;
  key: PracticeItemKey;
  /** 회차(재시험 계획은 2회). 없으면 1회차다 */
  round?: number;
  /** 응시 CLI를 띄우기 직전에 적는다. 없으면 띄우지 않은 것이 확실하다 */
  launchedAt?: string | null;
  /** 띄운 응시 CLI의 프로세스 번호(살아 있는지만 본다, 이 번호로 종료하지 않는다) */
  writerPid?: number | null;
  /** 직접 자식은 끝났어도 출력을 물려받은 자식 등 작성자가 남았을 수 있다(폴더를 지우지 않고 숨은 채점을 미룬다) */
  writerUnverified?: boolean;
  phase: ItemPhase;
  updatedAt: string;
  reason: string | null;
  /** 문항 폴더(등록 뒤) */
  workspace?: string | null;
  /** 이 인도의 일회용 값 */
  itemToken?: string | null;
  /** 응시 CLI의 첫 스레드 ID */
  threadId?: string | null;
  deliveredAt?: string | null;
  /** 고정한 제출 묶음(풀이 폴더 밖)과 감독자가 따로 보관한 목록 지문 */
  frozen?: { dir: string; fingerprint: string } | null;
  /** 실행 상태 요약(원시 출력 없음) */
  run?: { outcome: string; exitCode: number | null; usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number } | null; brokenLines: number; outputIncomplete: boolean; unreaped: boolean; exited?: boolean; inputBasis?: "total" } | null;
}
