// 훅 명령의 지문. 기록의 훅 실행과 셋팅의 훅 정의를 명령의 글 없이 잇는다. 명령의 글은 요약과 캐시에 남기지 않는다(규칙 2.0.0)
import { createHash } from "node:crypto";

/** 명령이 없는 훅 실행(HTTP·프롬프트 처리기, 명령 칸이 없는 기록)을 세는 열쇠. 지문 꼴(16진 16자)과 겹치지 않는다 */
export const NO_HOOK_COMMAND = "-";

/** 앞뒤 공백을 뗀 명령 글의 SHA-256 앞 16자(16진). 글이 아니거나 비면 null이다 */
export function hookFingerprint(command: unknown): string | null {
  if (typeof command !== "string") return null;
  const text = command.trim();
  if (text === "") return null;
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}
