// 시험 세션(Claude Code·Codex)에 넘기는 환경에서 이 명령을 띄운 Claude Code 세션과 그 세션을 띄운 실행기(Orca)의 연결 변수를 뺀다

/**
 * 시험 세션에 넘기지 않는 환경 변수: 이 명령을 띄운 Claude Code 세션의 연결 정보다(이름은 대문자로 견준다).
 * 넘기면 시험 세션이 부모 세션의 자식·메시지 상대로 묶이거나, 시험 안에서 도는 명령이 Claude Code 안이라고 보고 다르게 움직인다. 평소 새 터미널에서 띄운 도구에는 없는 값이다
 */
export const PARENT_SESSION_KEYS: ReadonlySet<string> = new Set([
  "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_INVOKED_SKILLS", "CLAUDE_CODE_REMOTE_SESSION_ID", "CLAUDE_PID", "CLAUDE_EFFORT",
]);

/** 실행기(Orca)가 터미널에 넣는 변수의 머리. 넘기면 시험 세션의 훅이 사용자의 터미널 탭에 상태를 알린다 */
export const RUNNER_PREFIX = "ORCA_";

/** 부모 세션·실행기 변수를 뺀 환경과, 뺀 실행기 변수의 값(실행기가 다른 목록에 넣은 자기 폴더를 찾는 데 쓴다)을 돌려준다 */
export function withoutParentSession(env: NodeJS.ProcessEnv): { env: Record<string, string>; runnerValues: string[] } {
  const out: Record<string, string> = {};
  const runnerValues: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (upper.startsWith(RUNNER_PREFIX)) {
      runnerValues.push(value);
      continue;
    }
    if (PARENT_SESSION_KEYS.has(upper)) continue;
    out[key] = value;
  }
  return { env: out, runnerValues };
}
