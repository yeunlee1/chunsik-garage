// Claude Code의 새 실전 세션을 기동하고 구조화된 응시 증거만 읽는다. 동의 뒤 버전·로그인·관리 정책을 확인해 무인 응시 가능 여부를 판단한다
import { WINDOWS_DIR, windowsPowerShell, type PolicyQuery } from "./consent.ts";
import { claudeManagedFiles, type Presence } from "./plan.ts";
import { runManaged } from "./process.ts";
import type { CodexRun, Runner, runCodexItem } from "./codex.ts";

export type { Presence };
type ItemOptions = Parameters<typeof runCodexItem>[0];
const tokens = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** 시험 세션에 주는 권한 모드. 세션의 시작 이벤트가 다른 모드를 알리면 그 문항을 멈춘다(평소 설정이 명령줄 인수를 이긴 경우) */
export const CLAUDE_PERMISSION_MODE = "acceptEdits";

/**
 * 시험 세션에 넘기지 않는 환경 변수: 이 명령을 띄운 Claude Code 세션과 그 세션을 띄운 실행기(Orca)의 연결 정보다.
 * 넘기면 시험 세션이 부모 세션의 자식·메시지 상대로 묶이거나 사용자의 터미널 탭에 상태를 알린다. 평소 새 터미널에서 띄운 claude에는 없는 값이다
 */
const PARENT_SESSION_KEYS = new Set([
  "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_INVOKED_SKILLS", "CLAUDE_CODE_REMOTE_SESSION_ID", "CLAUDE_PID", "CLAUDE_EFFORT",
]);
const RUNNER_PREFIX = "ORCA_";
const PLUGIN_DIRS = "CLAUDE_CODE_PLUGIN_DIRS";

/** 폴더를 견주는 꼴: 따옴표와 끝 구분자를 떼고 구분자를 \로 맞춘 소문자(Windows 경로는 대소문자를 가리지 않는다) */
const folderKey = (value: string): string => value.trim().replace(/^"(.*)"$/, "$1").replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

/** 시험 세션과 정책 확인에 넘기는 환경. 부모 세션 연결 변수를 빼고, 실행기가 플러그인 폴더 목록에 넣은 자기 폴더도 뺀다(사용자가 넣은 폴더는 둔다) */
export function claudeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  const injected = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (upper.startsWith(RUNNER_PREFIX)) {
      if (value.trim() !== "") injected.add(folderKey(value));
      continue;
    }
    if (PARENT_SESSION_KEYS.has(upper)) continue;
    out[key] = value;
  }
  for (const key of Object.keys(out)) {
    if (key.toUpperCase() !== PLUGIN_DIRS) continue;
    const kept = out[key]!.split(";").filter(dir => dir.trim() !== "" && !injected.has(folderKey(dir)));
    if (kept.length === 0) delete out[key];
    else out[key] = kept.join(";");
  }
  return out;
}

/** 실기기에서 응시 인수와 시작 이벤트를 확인한 Claude Code 버전. 이보다 낮으면 미지원이고, 높은 다른 버전은 경고로 알린다 */
export const VERIFIED_CLAUDE_VERSIONS: readonly string[] = ["2.1.335"];
const MIN_CLAUDE_VERSION = [2, 1, 335] as const;
/** 버전 꼴: 숫자 셋과 미리 보기 꼬리(-…). 꼬리도 버전의 일부로 둔다 */
const VERSION_SHAPE = /(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/;

const atLeastMin = (version: string): boolean => {
  const match = VERSION_SHAPE.exec(version);
  if (match === null) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let index = 0; index < MIN_CLAUDE_VERSION.length; index++) {
    if (parts[index] !== MIN_CLAUDE_VERSION[index]) return parts[index]! > MIN_CLAUDE_VERSION[index]!;
  }
  // 같은 번호의 미리 보기 버전은 정식 버전보다 앞이다
  return match[4] === undefined;
};

/** claude --version의 버전(미리 보기 꼬리 포함). 읽지 못하면 null이다 */
export async function claudeVersion(executable: string, env: NodeJS.ProcessEnv, run: Runner = runManaged): Promise<string | null> {
  const result = await run({ command: executable, args: ["--version"], env: claudeEnv(env), timeoutMs: 30_000, closeGraceMs: 5000 });
  if (result.outcome !== "exited" || result.exit?.code !== 0) return null;
  return VERSION_SHAPE.exec(result.stdout)?.[0] ?? null;
}

/** 로그인 상태에서 판단에 쓰는 값만(계정 주소·조직 이름 같은 값은 읽지 않는다). 알려진 값이 아니면 other다 */
export interface ClaudeAuth {
  loggedIn: boolean;
  authMethod: string;
  apiProvider: string;
  subscriptionType: string;
}

const AUTH_METHODS = ["claude.ai", "api_key", "oauth_token", "none"];
const API_PROVIDERS = ["firstParty", "bedrock", "vertex", "foundry"];
const PLANS = ["free", "pro", "max", "team", "enterprise"];
const known = (value: unknown, list: readonly string[]): string => (typeof value === "string" && list.includes(value) ? value : "other");

/**
 * claude auth status --json에서 로그인 여부·방식·제공자·요금제만 읽는다. 답을 읽지 못하면 null이다.
 * 로그인했는데 방식·제공자가 없거나 claude.ai 로그인인데 요금제가 없으면 읽지 못한 것이다(지원 밖인 값과 가른다)
 */
export async function claudeAuth(executable: string, env: NodeJS.ProcessEnv, run: Runner = runManaged): Promise<ClaudeAuth | null> {
  const result = await run({ command: executable, args: ["auth", "status", "--json"], env: claudeEnv(env), timeoutMs: 30_000, closeGraceMs: 5000 });
  if (result.outcome !== "exited") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || typeof (parsed as { loggedIn?: unknown }).loggedIn !== "boolean") return null;
  const status = parsed as Record<string, unknown>;
  if (status.loggedIn === true && (typeof status.authMethod !== "string" || typeof status.apiProvider !== "string" || (status.authMethod === "claude.ai" && typeof status.subscriptionType !== "string"))) return null;
  return { loggedIn: status.loggedIn === true, authMethod: known(status.authMethod, AUTH_METHODS), apiProvider: known(status.apiProvider, API_PROVIDERS), subscriptionType: known(status.subscriptionType, PLANS) };
}

/** Claude Code가 읽는 관리 정책 위치마다 있는지(내용은 읽지 않는다) */
export interface ClaudeManaged {
  settingsFile: Presence;
  settingsFolder: Presence;
  mcpFile: Presence;
  registryMachine: Presence;
  registryUser: Presence;
}

/**
 * 레지스트리 정책 값(HKLM·HKCU의 SOFTWARE\Policies\ClaudeCode에 있는 Settings)이 있는지 줄마다 「HKLM present」 꼴로 적는 Windows PowerShell 명령.
 * reg.exe는 값이 없을 때와 읽지 못할 때(접근 거부) 모두 종료 코드 1이라 가르지 못한다. .NET 레지스트리 함수는 키가 없으면 null, 읽지 못하면 예외라 가를 수 있다.
 * 모듈을 불러오는 명령(Get-Item 등)은 쓰지 않는다(PowerShell 7에서 물려받은 모듈 경로가 Windows PowerShell의 모듈 불러오기를 망칠 수 있다)
 */
const REGISTRY_SCRIPT =
  "foreach($e in @(@('HKLM',[Microsoft.Win32.Registry]::LocalMachine),@('HKCU',[Microsoft.Win32.Registry]::CurrentUser))){ " +
  "try { $k=$e[1].OpenSubKey('SOFTWARE\\Policies\\ClaudeCode'); if($null -eq $k -or $null -eq $k.GetValue('Settings')){ $e[0]+' missing' } else { $e[0]+' present' } } " +
  "catch { $e[0]+' unreadable' } }";

/** 레지스트리 두 곳. 명령이 실패했거나 답의 꼴이 다르면 둘 다 읽지 못한 것이다 */
async function registryPolicy(env: NodeJS.ProcessEnv, run: Runner, windowsDir: string): Promise<Pick<ClaudeManaged, "registryMachine" | "registryUser">> {
  const unreadable = { registryMachine: "unreadable", registryUser: "unreadable" } as const;
  const result = await run({
    command: windowsPowerShell(windowsDir),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", REGISTRY_SCRIPT],
    env: claudeEnv(env),
    timeoutMs: 30_000,
    closeGraceMs: 2000,
  });
  // 출력을 끝까지 받지 못했으면(출력 통로가 남음·잘림) 빠진 줄이 있을 수 있어 읽지 못한 것으로 본다
  if (result.outcome !== "exited" || result.exit?.code !== 0 || result.outputIncomplete || result.truncated || result.limitReached) return unreadable;
  const seen = new Map<string, Presence>();
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const match = /^(HKLM|HKCU) (present|missing|unreadable)$/.exec(line.trim());
    if (match === null || seen.has(match[1]!)) return unreadable;
    seen.set(match[1]!, match[2] as Presence);
  }
  const machine = seen.get("HKLM");
  const user = seen.get("HKCU");
  return machine === undefined || user === undefined ? unreadable : { registryMachine: machine, registryUser: user };
}

/** 관리 정책 파일·폴더와 레지스트리 정책 값이 있는지 본다 */
export async function claudeManaged(env: NodeJS.ProcessEnv, run: Runner = runManaged, windowsDir: string = WINDOWS_DIR): Promise<ClaudeManaged> {
  return { ...(await claudeManagedFiles(env)), ...(await registryPolicy(env, run, windowsDir)) };
}

export interface ClaudePolicyJudgement {
  supported: boolean;
  reasons: string[];
  warnings: string[];
  summary: { permissionMode: typeof CLAUDE_PERMISSION_MODE; permissionPrompts: "none"; version: string; authMethod: string; apiProvider: string; subscriptionType: string; managed: ClaudeManaged };
}

/**
 * 첫 시범이 확인한 조합(Windows 11·claude.ai 로그인·Anthropic 직접 연결·개인 요금제(Pro·Max)·관리 정책 없음)만 응시를 연다.
 * 접속 주소를 바꾸는 설정은 계획 단계가 막는다(plan.ts unsupportedReason). 관리 정책은 명령줄 권한 인수를 덮을 수 있고
 * 팀·기업 요금제는 서버에서 내려오는 정책을 이 PC에서 확인할 수 없어 미지원이다
 */
export function judgeClaudePolicy(input: { version: string; auth: ClaudeAuth; managed: ClaudeManaged }): ClaudePolicyJudgement {
  const reasons: string[] = [];
  const warnings: string[] = [];
  if (!atLeastMin(input.version)) reasons.push("claude_version_too_old");
  else if (!VERIFIED_CLAUDE_VERSIONS.includes(input.version)) warnings.push("claude_version_unverified");
  if (!input.auth.loggedIn) reasons.push("not_logged_in");
  else {
    if (input.auth.authMethod !== "claude.ai" || input.auth.apiProvider !== "firstParty") reasons.push("sign_in_unverified");
    if (input.auth.subscriptionType !== "pro" && input.auth.subscriptionType !== "max") reasons.push("plan_unverified");
  }
  const places = Object.values(input.managed);
  if (places.includes("present")) reasons.push("managed_settings_present");
  else if (places.includes("unreadable")) reasons.push("managed_settings_unreadable");
  return {
    supported: reasons.length === 0,
    reasons,
    warnings,
    summary: { permissionMode: CLAUDE_PERMISSION_MODE, permissionPrompts: "none", version: input.version, authMethod: input.auth.authMethod, apiProvider: input.auth.apiProvider, subscriptionType: input.auth.subscriptionType, managed: input.managed },
  };
}

/** 정책 확인 단계의 조회 함수(동의 뒤에만 부른다). 모델은 부르지 않는다. 판단에 필요한 값을 읽지 못하면 다시 시도할 수 있는 실패다 */
export function claudePolicyQuery(options: { env: NodeJS.ProcessEnv; run?: Runner; windowsDir?: string }): PolicyQuery {
  return async (plan) => {
    const run = options.run ?? runManaged;
    const executable = plan.conditions.executable.path;
    const version = await claudeVersion(executable, options.env, run);
    if (version === null) return { status: "failed", reason: "version_unreadable" };
    const auth = await claudeAuth(executable, options.env, run);
    if (auth === null) return { status: "failed", reason: "auth_unreadable" };
    const managed = await claudeManaged(options.env, run, options.windowsDir);
    // 읽지 못한 위치만 있고 정책이 확인된 곳은 없으면 다시 시도할 수 있는 실패다(정책이 있는 곳이 하나라도 있으면 미지원)
    if (Object.values(managed).includes("unreadable") && !Object.values(managed).includes("present")) return { status: "failed", reason: "managed_settings_unreadable" };
    const judgement = judgeClaudePolicy({ version, auth, managed });
    // 성적표는 이유 하나를 문구로 보여 준다. 판단 순서(버전·로그인·로그인 방식·요금제·관리 정책)의 첫 이유를 돌려준다
    if (!judgement.supported) return { status: "unsupported", reason: judgement.reasons[0]! };
    return { status: "ok", version, summary: { ...judgement.summary, warnings: judgement.warnings } };
  };
}

/**
 * 한 문항의 Claude Code 세션. 시작 이벤트(system/init)마다 세션 번호와 권한 모드를 본다. 시험 모드가 아니거나, 다른 세션의 이벤트·세션 번호 없는 시작 이벤트가 오면
 * 그 뒤 출력은 읽지 않고(인도하지 않고) 세션을 바로 끝내며, onHalt로 감독자에게 알려 공개 창구를 닫게 한다
 */
export async function runClaudeItem(options: ItemOptions & { onHalt?: () => void }, sessionId: string, officialPublicCommand: string): Promise<CodexRun> {
  let buffer = "";
  const state: Omit<CodexRun, "managed"> = { threadId: null, usage: null, completed: false, failed: null, brokenLines: 0 };
  let resultSeen = false;
  let halted = false;
  // 권한 모드가 다르면 이 세션을 바로 끝낸다(감독자의 취소 신호도 함께 받는다)
  const stop = new AbortController();
  const onOuterAbort = (): void => stop.abort();
  if (options.signal?.aborted) stop.abort();
  else options.signal?.addEventListener("abort", onOuterAbort, { once: true });
  // 멈추면 그 뒤 출력은 읽지 않고 세션을 끝내며 감독자에게 알린다. 멈춘 이유가 그 문항의 미측정 이유다
  const halt = (reason: string): void => {
    halted = true;
    state.failed = reason;
    stop.abort();
    options.onHalt?.();
  };
  const take = (line: string): void => {
    if (halted || !line.trim()) return;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { state.brokenLines++; return; }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) { state.brokenLines++; return; }
    const event = parsed as Record<string, unknown>;
    const init = event.type === "system" && event.subtype === "init";
    // 다른 세션의 이벤트와 세션 번호 없는 시작 이벤트는 이 세션의 출력으로 볼 수 없다
    if ((init || event.session_id !== undefined) && event.session_id !== sessionId) {
      halt("session_mismatch");
      return;
    }
    if (init) {
      if (event.permissionMode !== CLAUDE_PERMISSION_MODE) {
        halt("permission_mode_mismatch");
        return;
      }
      if (state.threadId === null) {
        state.threadId = sessionId;
        options.onThread?.(sessionId);
      }
      return;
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
  let managed: Awaited<ReturnType<Runner>>;
  try {
    managed = await (options.run ?? runManaged)({
      command: options.launch.executable,
      args: ["-p", "--session-id", sessionId, "--output-format", "stream-json", "--verbose", "--permission-mode", CLAUDE_PERMISSION_MODE, "--permission-prompts", "none", "--allowedTools", "Bash(" + officialPublicCommand + ")"],
      env: claudeEnv(options.env),
      cwd: options.dir,
      stdin: options.prompt,
      timeoutMs: options.timeoutMs,
      closeGraceMs: options.closeGraceMs,
      signal: stop.signal,
      onSpawn: options.onSpawn,
      onStdout: chunk => {
        buffer += chunk;
        for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
          take(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
        }
      },
    });
  } finally {
    options.signal?.removeEventListener("abort", onOuterAbort);
  }
  take(buffer);
  if (state.brokenLines > 0) state.failed ??= "output_unreadable";
  const { stdout: _stdout, stderr: _stderr, ...status } = managed;
  return { ...state, managed: status };
}
