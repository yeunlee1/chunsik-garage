// 정비 계획의 모양, 정비가 바꾸는 열쇠의 뜻을 확인한 버전 범위, 계획 ID, 상태 폴더에 저장하기(설계 16.2 끝, 16.5의 1번, 「6단계 1부 계획 전 결정」 5·7번)
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ToolId } from "../adapters/types.ts";
import { compareVersions, parseVersion } from "../adapters/common/version.ts";
import { resultStamp, writeJson } from "../state/reports.ts";
import type { TargetRead, TuneItem } from "./items.ts";

/** 정비가 바꾸는 열쇠의 뜻을 확인한 범위. 위쪽 끝은 합성 홈에서 두 도구를 실제로 돌려, 끄거나 막은 것만 실리지 않는 것을 본 버전이다(설계 「6단계 1부 계획 전 결정」 7번) */
export const TUNE_VERIFIED: Record<ToolId, { from: string; to: string } | null> = {
  "claude-code": { from: "2.1.220", to: "2.1.358" },
  codex: { from: "0.166.0", to: "0.180.0" },
  // 제미나이는 정비하지 않는다. 기록에 버전이 없어 늘 범위 밖이다(설계 「0.4.0에서 정한 것」)
  gemini: { from: "0.68.0", to: "0.68.0" },
  // 웹 채팅은 셋팅이 없어 정비하지 않는다(설계 「0.5.0에서 정한 것」)
  "web-chatgpt": null,
  "web-claude": null,
};

/** 그 도구의 버전(가장 높은 기록 버전)이 확인한 범위 안인지. 버전을 모르면 범위 밖이다 */
export function versionVerified(tool: ToolId, version: string | null): boolean {
  const parsed = parseVersion(version);
  if (parsed === null) return false;
  const range = TUNE_VERIFIED[tool];
  if (range === null) return false;
  return compareVersions(parsed, parseVersion(range.from)!) >= 0 && compareVersions(parsed, parseVersion(range.to)!) <= 0;
}

/** 바꿀 파일 하나. 지문은 계획 때 읽은 원본 바이트의 SHA-256이고, 읽지 못했으면 null이다 */
export interface TunePlanFile {
  path: string;
  status: TargetRead["status"];
  fingerprint: string | null;
  /** 이 파일의 항목 ID */
  items: string[];
}

export interface TunePlan {
  /** 저장하지 않았거나 저장하지 못했으면 null이다(그 계획은 적용할 수 없다) */
  planId: string | null;
  createdAt: string;
  appVersion: string;
  items: TuneItem[];
  files: TunePlanFile[];
}

/**
 * 계획의 실행 알림. 저장하지 않은 계획과 저장하지 못한 계획은 적용할 수 없다.
 * setup_unread(셋팅을 읽지 못함), skills_unnamed(이름을 모르는 스킬), plugins_unread(다 보지 못한 플러그인), unjudged(기록을 다 읽지 못함), state_broken(지켜본 기록이 없음), practice_unknown은 안 쓰는 것을 다 판정하지 못한 것이라, 항목이 없어도 끌 것이 없는 것이 아니다.
 * impact_unread는 함께 꺼지는 것을 다 세지 못한 것이다
 */
export type TuneRunNotice =
  | { kind: "not_saved" }
  | { kind: "plan_unsaved"; code: string }
  | { kind: "unfinished_work"; count: number }
  | { kind: "setup_unread" | "skills_unnamed"; tool: ToolId; paths: string[] }
  | { kind: "plugins_unread"; tool: ToolId; plugins: string[] }
  | { kind: "state_broken"; path: string }
  | { kind: "impact_unread"; paths: string[] }
  | { kind: "unjudged"; tool: ToolId }
  | { kind: "practice_unknown" };

/** 계획 ID. 결과 파일과 같은 시각 꼴에 무작위 여섯 글자를 붙인다 */
export function planIdOf(nowMs: number, random: string): string {
  return `${resultStamp(nowMs)}-${random}`;
}

export const PLANS_DIR = join("tune", "plans");

/** 상태 폴더의 tune/plans/<계획 ID>.json에 임시 파일에 쓰고 이름을 바꾸는 방식으로 쓰고 경로를 돌려준다. 쓰지 못하면 던진다 */
export async function writePlan(stateDir: string, plan: TunePlan & { planId: string }): Promise<string> {
  const dir = join(stateDir, PLANS_DIR);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${plan.planId}.json`);
  await writeJson(path, plan);
  return path;
}
