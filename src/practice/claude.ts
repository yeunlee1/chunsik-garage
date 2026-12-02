// Claude Code의 새 실전 세션을 기동하고 구조화된 응시 증거만 읽는다
import { runManaged } from "./process.ts";
import type { CodexRun, runCodexItem } from "./codex.ts";

type ItemOptions = Parameters<typeof runCodexItem>[0];
const tokens = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export async function runClaudeItem(options: ItemOptions, sessionId: string, officialPublicCommand: string): Promise<CodexRun> {
  let buffer = "";
  const state: Omit<CodexRun, "managed"> = { threadId: null, usage: null, completed: false, failed: null, brokenLines: 0 };
  let resultSeen = false;
  const take = (line: string): void => {
    if (!line.trim()) return;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { state.brokenLines++; return; }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) { state.brokenLines++; return; }
    const event = parsed as Record<string, unknown>;
    if (event.session_id !== undefined && event.session_id !== sessionId) {
      state.failed = "session_mismatch";
      return;
    }
    if (event.type === "system" && event.subtype === "init" && state.threadId === null && event.session_id === sessionId) {
      state.threadId = sessionId;
      options.onThread?.(sessionId);
    }
    if (event.type !== "result") return;
    if (resultSeen || event.session_id !== sessionId || event.subtype !== "success" || event.is_error !== false || state.threadId === null) {
      state.failed ??= "turn_failed";
    }
    resultSeen = true;
    state.completed = state.failed === null;
    const usage = event.usage as Record<string, unknown> | null | undefined;
    if (usage && tokens(usage.input_tokens) && tokens(usage.output_tokens) && tokens(usage.cache_read_input_tokens)) {
      state.usage = { inputTokens: usage.input_tokens, cachedInputTokens: usage.cache_read_input_tokens, outputTokens: usage.output_tokens };
    }
  };
  const managed = await (options.run ?? runManaged)({
    command: options.launch.executable,
    args: ["-p", "--session-id", sessionId, "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits", "--permission-prompts", "none", "--allowedTools", "Bash(" + officialPublicCommand + ")"],
    env: Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    cwd: options.dir,
    stdin: options.prompt,
    timeoutMs: options.timeoutMs,
    closeGraceMs: options.closeGraceMs,
    signal: options.signal,
    onSpawn: options.onSpawn,
    onStdout: chunk => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
        take(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
    },
  });
  take(buffer);
  if (state.brokenLines > 0) state.failed ??= "output_unreadable";
  const { stdout: _stdout, stderr: _stderr, ...status } = managed;
  return { ...state, managed: status };
}
