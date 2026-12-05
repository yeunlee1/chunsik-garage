// 2교시 Codex 어댑터: 동의 뒤 앱 서버로 설정·관리 정책을 읽어 무인 응시 가능 여부를 판단하고, 평소 설정의 codex exec를 고정 인수로 띄워 JSONL에서 허용한 필드만 읽는다
import { createHash } from "node:crypto";
import { PROGRAM_VERSION } from "../version.ts";
import type { PolicyQuery } from "./consent.ts";
import { runManaged, type ManagedResult, type ManagedSpec } from "./process.ts";
import { withoutParentSession } from "./session-env.ts";
import type { PlanRecord } from "./types.ts";

export type Runner = (spec: ManagedSpec) => Promise<ManagedResult>;

export interface CodexLaunch {
  /** 실제 codex 실행 파일(셸 함수·별칭을 거치지 않는다) */
  executable: string;
  /** 셸이 보태던 확인한 인수(예: --no-daemon) */
  shellArgs: readonly string[];
}

export const launchOf = (plan: PlanRecord): CodexLaunch => ({ executable: plan.conditions.executable.path, shellArgs: plan.conditions.executable.shellArgs });

/** 무인 응시 인수(0.172.0): 최상위 -a는 exec에 넘어가지 않으므로 exec의 -c로 승인 정책을 준다. -c 값은 인수 하나다 */
export function codexExecArgs(launch: CodexLaunch, dir: string): string[] {
  return [...launch.shellArgs, "exec", "-c", 'approval_policy="never"', "--cd", dir, "--json", "-"];
}

/** 풀이·정책 조회에 넘기는 환경. 이 명령을 띄운 Claude Code 세션과 실행기(Orca)의 연결 변수는 뺀다(평소 새 터미널의 codex에는 없는 값이다) */
const cleanEnv = (env: NodeJS.ProcessEnv): Record<string, string> => withoutParentSession(env).env;

/** codex --version의 버전. 읽지 못하면 null이다 */
export async function codexVersion(launch: CodexLaunch, env: NodeJS.ProcessEnv, run: Runner = runManaged): Promise<string | null> {
  const result = await run({ command: launch.executable, args: [...launch.shellArgs, "--version"], env: cleanEnv(env), timeoutMs: 30_000, closeGraceMs: 5000 });
  if (result.outcome !== "exited" || result.exit?.code !== 0) return null;
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(result.stdout);
  return match?.[1] ?? null;
}

export type AppServerRead = { status: "ok"; config: Record<string, unknown>; requirements: Record<string, unknown> | null } | { status: "failed"; reason: string };

/**
 * 앱 서버(stdio JSON-RPC)에 initialize → initialized → config/read → configRequirements/read를 보내고 답을 모은다. 두 답을 받으면 표준 입력을 닫는다.
 * 앱 서버는 인증·관리 정책 서버에 접속할 수 있어 조회 동의 뒤에만 부른다. 모델 요청은 보내지 않는다.
 */
export async function readAppServer(launch: CodexLaunch, env: NodeJS.ProcessEnv, cwd: string, run: Runner = runManaged, timeoutMs = 60_000): Promise<AppServerRead> {
  let buffer = "";
  let stdin: NodeJS.WritableStream | null = null;
  let initialized = false;
  const answers = new Map<number, { result?: unknown; error?: unknown }>();
  const send = (message: unknown): void => {
    stdin?.write(`${JSON.stringify(message)}\n`);
  };
  const result = await run({
    command: launch.executable,
    args: [...launch.shellArgs, "app-server"],
    env: cleanEnv(env),
    cwd,
    stdinMode: "keep",
    timeoutMs,
    closeGraceMs: 5000,
    onSpawn: (child) => {
      stdin = child.stdin;
      send({ method: "initialize", id: 0, params: { clientInfo: { name: "chunsik_garage", title: "Chunsik's Garage", version: PROGRAM_VERSION } } });
    },
    onStdout: (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line === "") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
        const message = parsed as { id?: unknown; result?: unknown; error?: unknown };
        if (typeof message.id !== "number") continue;
        // 초기화 답을 받기 전의 다른 답은 받지 않는다
        if (message.id !== 0 && !initialized) continue;
        if (answers.has(message.id)) continue;
        answers.set(message.id, { result: message.result, error: message.error });
        if (message.id === 0) {
          const init = message.result as { userAgent?: unknown } | null;
          if (message.error !== undefined || typeof init !== "object" || init === null || Array.isArray(init) || typeof init.userAgent !== "string") {
            stdin?.end();
            continue;
          }
          initialized = true;
          send({ method: "initialized", params: {} });
          send({ method: "config/read", id: 1, params: { includeLayers: false, cwd } });
          send({ method: "configRequirements/read", id: 2, params: {} });
        }
        if (answers.has(1) && answers.has(2)) stdin?.end();
      }
    },
  });
  const config = answers.get(1);
  const requirements = answers.get(2);
  if (!initialized) return { status: "failed", reason: result.outcome === "spawn_failed" ? "spawn_failed" : answers.get(0) !== undefined ? "initialize_rejected" : `app_server_${result.outcome}` };
  if (config === undefined || requirements === undefined) return { status: "failed", reason: `app_server_${result.outcome}` };
  if (config.error !== undefined || requirements.error !== undefined) return { status: "failed", reason: "request_rejected" };
  // 두 답을 받은 뒤 표준 입력을 닫으면 앱 서버는 스스로 정상 종료해야 한다
  if (result.outcome !== "exited" || result.exit?.code !== 0 || result.unreaped || result.outputIncomplete) return { status: "failed", reason: "app_server_exit" };
  const configValue = (config.result as { config?: unknown } | null)?.config;
  if (typeof configValue !== "object" || configValue === null || Array.isArray(configValue)) return { status: "failed", reason: "config_shape" };
  const requirementsResult = requirements.result as Record<string, unknown> | null;
  // 관리 요구는 키가 있어야 한다(null이면 요구 없음이라는 답, 없거나 모양이 다르면 확인 못 함)
  if (typeof requirementsResult !== "object" || requirementsResult === null || !("requirements" in requirementsResult)) return { status: "failed", reason: "requirements_shape" };
  const requirementsValue = requirementsResult.requirements;
  if (requirementsValue !== null && (typeof requirementsValue !== "object" || Array.isArray(requirementsValue))) return { status: "failed", reason: "requirements_shape" };
  const managed = requirementsValue as Record<string, unknown> | null;
  for (const key of ["allowedApprovalPolicies", "allowedSandboxModes"]) {
    if (managed !== null && managed[key] !== undefined && stringList(managed[key]) === null) return { status: "failed", reason: "requirements_shape" };
  }
  return { status: "ok", config: configValue as Record<string, unknown>, requirements: managed };
}

/** 무인 응시 인수와 승인 재계산을 소스로 확인한 Codex 버전. 다른 버전은 다시 확인하기 전까지 미지원이다 */
export const VERIFIED_CODEX_VERSIONS: readonly string[] = ["0.172.0"];

export interface PolicyJudgement {
  supported: boolean;
  reasons: string[];
  warnings: string[];
  summary: {
    approvalOverride: "never";
    reviewer: string | null;
    sandbox: string | null;
    windowsSandbox: string | null;
    outsideWrites: "restricted" | "unrestricted";
    /** workspace-write의 네트워크 허용(설정 값, 없으면 null)과 추가로 쓸 수 있는 경로 수 */
    networkAccess: boolean | null;
    writableRoots: number;
    /** 추가 쓰기 경로 목록의 지문(같은 개수의 다른 경로를 가른다, 경로 원문은 두지 않는다) */
    writableRootsDigest: string | null;
    managedApprovals: string[] | null;
    managedSandboxes: string[] | null;
    version: string | null;
  };
}

const stringList = (value: unknown): string[] | null => (Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : null);

/**
 * 앱 서버의 실효 설정·관리 요구에 응시 인수(approval_policy="never")를 얹어 무인 응시를 판단한다(설계 4절).
 * 관리 정책이 never를 막거나, 평소 샌드박스가 폴더 안 쓰기를 못 하거나 불명이거나 관리 정책과 맞지 않으면, 검토자가 auto_review라 0.172.0이 무인 기본값을 다시 계산해 실효값이 불명이면 미지원이다.
 * 평소 전면 허용이면 그대로 쓰되 밖 쓰기 제한 없음으로 알린다. 영구 신뢰·전면 허용·설정 재작성은 하지 않는다.
 */
export function judgePolicy(config: Record<string, unknown>, requirements: Record<string, unknown> | null, allowRules: number, context: { version: string | null; platform: NodeJS.Platform } = { version: "0.172.0", platform: "win32" }): PolicyJudgement {
  const reasons: string[] = [];
  const warnings: string[] = [];
  if (context.version === null || !VERIFIED_CODEX_VERSIONS.includes(context.version)) reasons.push("codex_version_unverified");
  const reviewer = typeof config.approvals_reviewer === "string" ? config.approvals_reviewer : null;
  const sandbox = typeof config.sandbox_mode === "string" ? config.sandbox_mode : null;
  const windows = typeof config.windows === "object" && config.windows !== null ? (config.windows as Record<string, unknown>) : null;
  const windowsSandbox = typeof windows?.sandbox === "string" ? windows.sandbox : null;
  const managedApprovals = requirements === null ? null : stringList(requirements.allowedApprovalPolicies);
  const managedSandboxes = requirements === null ? null : stringList(requirements.allowedSandboxModes);
  if (managedApprovals !== null && !managedApprovals.includes("never")) reasons.push("managed_disallows_never");
  if (sandbox === null) reasons.push("sandbox_unconfirmed");
  else if (sandbox === "read-only") reasons.push("sandbox_read_only");
  else if (sandbox !== "workspace-write" && sandbox !== "danger-full-access") reasons.push("sandbox_unknown");
  if (sandbox !== null && managedSandboxes !== null && !managedSandboxes.includes(sandbox)) reasons.push("managed_disallows_sandbox");
  if (reviewer === "auto_review") reasons.push("auto_review_recomputes");
  else if (reviewer === null) reasons.push("reviewer_unconfirmed");
  else if (reviewer !== "user") reasons.push("reviewer_unknown");
  if (context.platform === "win32") {
    if (windowsSandbox === null) reasons.push("windows_sandbox_unconfirmed");
    else if (windowsSandbox !== "elevated" && windowsSandbox !== "unelevated") reasons.push("windows_sandbox_unknown");
  }
  const workspaceWrite = typeof config.sandbox_workspace_write === "object" && config.sandbox_workspace_write !== null ? (config.sandbox_workspace_write as Record<string, unknown>) : null;
  const networkAccess = typeof workspaceWrite?.network_access === "boolean" ? workspaceWrite.network_access : null;
  const roots = Array.isArray(workspaceWrite?.writable_roots) ? workspaceWrite.writable_roots.map(String).sort() : [];
  const writableRoots = roots.length;
  const writableRootsDigest = roots.length === 0 ? null : createHash("sha256").update(JSON.stringify(roots)).digest("hex");
  if (networkAccess === true) warnings.push("network_allowed");
  if (writableRoots > 0) warnings.push("extra_writable_roots");
  if (allowRules > 0) warnings.push("rules_allow_outside_sandbox");
  if (sandbox === "danger-full-access") warnings.push("outside_writes_unrestricted");
  if (windowsSandbox === "unelevated") warnings.push("unelevated_read_limits_not_independent");
  return {
    supported: reasons.length === 0,
    reasons,
    warnings,
    summary: { approvalOverride: "never", reviewer, sandbox, windowsSandbox, outsideWrites: sandbox === "danger-full-access" ? "unrestricted" : "restricted", networkAccess, writableRoots, writableRootsDigest, managedApprovals, managedSandboxes, version: context.version },
  };
}

/** 정책 조회 단계에서 쓰는 조회 함수. 버전과 앱 서버 판단을 묶어 돌려준다 */
export function codexPolicyQuery(options: { env: NodeJS.ProcessEnv; cwd: string; allowRules: number; run?: Runner; platform?: NodeJS.Platform }): PolicyQuery {
  return async (plan) => {
    const launch = launchOf(plan);
    const version = await codexVersion(launch, options.env, options.run);
    const read = await readAppServer(launch, options.env, options.cwd, options.run);
    if (read.status !== "ok") return { status: "failed", reason: read.reason };
    const judgement = judgePolicy(read.config, read.requirements, options.allowRules, { version, platform: options.platform ?? process.platform });
    if (!judgement.supported) return { status: "unsupported", reason: judgement.reasons.join(",") };
    return { status: "ok", version, summary: { ...judgement.summary, warnings: judgement.warnings } };
  };
}

export interface CodexUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface CodexRun {
  threadId: string | null;
  usage: CodexUsage | null;
  completed: boolean;
  failed: string | null;
  /** 풀리지 않은 JSONL 줄 수 */
  brokenLines: number;
  /** 실행 상태만(원시 표준 출력·오류는 넘기지 않는다) */
  managed: Omit<ManagedResult, "stdout" | "stderr">;
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

/**
 * 문항 하나를 새 Codex 세션으로 푼다. 고정 문항 안내를 표준 입력으로 넘기고, JSONL에서 스레드 ID·완료·실패·사용량만 읽는다(내용·명령·출력 원문은 두지 않는다).
 * 첫 thread.started의 ID를 onThread로 바로 알린다(1교시 귀속 등록). 스레드 ID 전에 끝나면 threadId는 null이다.
 */
export async function runCodexItem(options: {
  launch: CodexLaunch;
  dir: string;
  prompt: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  closeGraceMs?: number;
  onThread?: (threadId: string) => void;
  onSpawn?: ManagedSpec["onSpawn"];
  run?: Runner;
}): Promise<CodexRun> {
  let buffer = "";
  const state = { threadId: null as string | null, usage: null as CodexUsage | null, completed: false, failed: null as string | null, brokenLines: 0 };
  const take = (line: string): void => {
    if (line.trim() === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      state.brokenLines++;
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || typeof (parsed as { type?: unknown }).type !== "string") {
      state.brokenLines++;
      return;
    }
    const event = parsed as { type: string; thread_id?: unknown; usage?: unknown; error?: unknown };
    if (event.type === "thread.started" && typeof event.thread_id === "string" && state.threadId === null) {
      state.threadId = event.thread_id;
      options.onThread?.(event.thread_id);
    } else if (event.type === "turn.completed") {
      state.completed = true;
      const usage = typeof event.usage === "object" && event.usage !== null ? (event.usage as Record<string, unknown>) : {};
      state.usage = { inputTokens: count(usage.input_tokens), cachedInputTokens: count(usage.cached_input_tokens), outputTokens: count(usage.output_tokens) };
    } else if (event.type === "turn.failed") state.failed ??= "turn_failed";
    else if (event.type === "error") state.failed ??= "error_event";
  };
  const managed = await (options.run ?? runManaged)({
    command: options.launch.executable,
    args: codexExecArgs(options.launch, options.dir),
    env: cleanEnv(options.env),
    cwd: options.dir,
    stdin: options.prompt,
    timeoutMs: options.timeoutMs,
    closeGraceMs: options.closeGraceMs,
    signal: options.signal,
    onSpawn: options.onSpawn,
    onStdout: (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        take(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    },
  });
  take(buffer);
  const { stdout: _stdout, stderr: _stderr, ...status } = managed;
  return { ...state, managed: status };
}
