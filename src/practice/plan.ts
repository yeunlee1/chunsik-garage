// 2교시 로컬 계획: 로컬 파일만 읽어 실행 파일·셸이 보태는 인수·설정·권한 요약과 예상 부담을 만들고 계획 번호를 준다(자식·통신·모델 기동 0건)
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { codexHome } from "../adapters/codex/locate.ts";
import { isTable, parseCodexConfig, type TomlTable } from "../scan/codex-config.ts";
import { safetyOf } from "../scan/codex-settings.ts";
import { BUDGETS } from "./process.ts";
import { createPlan, type PracticeClock } from "./state.ts";
import { EXAM_RULES_VERSION, SUITE_VERSION, type CostCap, type PlanConditions, type PlanRecord, type PracticeLang } from "./types.ts";

/** 이 버전에서 확인한, 셸이 보태도 그대로 넘겨도 되는 인수 */
export const VERIFIED_SHELL_ARGS: readonly string[] = ["--no-daemon"];

export interface PlanEnvironment {
  env: Record<string, string | undefined>;
  homedir: string;
  platform: NodeJS.Platform;
  /** 운영체제 버전(os.release()) */
  osRelease: string;
}

export interface ShellFacts {
  /** 인수를 보태는 셸 정의를 찾은 파일의 종류 */
  source: "powershell-profile" | "posix-rc" | null;
  verifiedArgs: string[];
  /** 확인하지 않은 인수(넘기지 않고 계획에 보인다) */
  unverifiedArgs: string[];
}

export interface ConfigFacts {
  status: "ok" | "missing" | "unparsable";
  approval: string | null;
  sandbox: string | null;
  reviewer: string | null;
  windowsSandbox: string | null;
  mcpServers: number;
  /** 사용자 명령 규칙 파일 수와 그 안의 허용(allow) 규칙 수 */
  rulesFiles: number;
  allowRules: number;
  personalInstructions: boolean;
  /** 설정·규칙·지침 파일 바이트의 지문. 원문은 두지 않는다 */
  fingerprint: string | null;
}

export interface LocalFacts {
  os: string;
  executable: { path: string | null; fingerprint: string | null };
  shell: ShellFacts;
  config: ConfigFacts;
}

const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

async function hashFile(path: string): Promise<string | null> {
  return new Promise((resolve) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", () => resolve(null));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** PATH에서 실제 codex 실행 파일을 찾는다(Windows는 codex.exe). 셸 함수·별칭은 따로 본다 */
export async function findCodexExecutable(environment: PlanEnvironment): Promise<string | null> {
  const name = environment.platform === "win32" ? "codex.exe" : "codex";
  const path = environment.env.PATH ?? environment.env.Path ?? "";
  for (const dir of path.split(environment.platform === "win32" ? ";" : delimiter)) {
    if (dir.trim() === "") continue;
    const candidate = join(dir.trim(), name);
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

/** 셸 정의(PowerShell 프로필의 function codex, POSIX rc의 alias/function codex)에서 codex에 보태는 --인수를 찾는다 */
export function shellArgsFrom(text: string): string[] {
  const out: string[] = [];
  const blocks: string[] = [];
  const fn = /function\s+(?:global:)?codex\b[^{]*\{([\s\S]*?)\n\}/gi;
  for (const match of text.matchAll(fn)) blocks.push(match[1]!);
  const alias = /alias\s+codex=(['"])(.*?)\1/g;
  for (const match of text.matchAll(alias)) blocks.push(match[2]!);
  for (const block of blocks) for (const flag of block.matchAll(/(?<![\w-])--[a-z][a-z0-9-]*/g)) if (!out.includes(flag[0])) out.push(flag[0]);
  return out;
}

async function readShellFacts(environment: PlanEnvironment): Promise<ShellFacts> {
  const files =
    environment.platform === "win32"
      ? [
          join(environment.homedir, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1"),
          join(environment.homedir, "Documents", "PowerShell", "profile.ps1"),
          join(environment.homedir, "Documents", "WindowsPowerShell", "Microsoft.PowerShell_profile.ps1"),
        ]
      : [".zshrc", ".bashrc", ".bash_profile", ".profile"].map((name) => join(environment.homedir, name));
  for (const file of files) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    const args = shellArgsFrom(text);
    if (args.length === 0) continue;
    return {
      source: environment.platform === "win32" ? "powershell-profile" : "posix-rc",
      verifiedArgs: args.filter((arg) => VERIFIED_SHELL_ARGS.includes(arg)),
      unverifiedArgs: args.filter((arg) => !VERIFIED_SHELL_ARGS.includes(arg)),
    };
  }
  return { source: null, verifiedArgs: [], unverifiedArgs: [] };
}

async function readConfigFacts(environment: PlanEnvironment): Promise<ConfigFacts> {
  const home = codexHome(environment.env, environment.homedir);
  const parts: Buffer[] = [];
  let doc: TomlTable | null = null;
  let status: ConfigFacts["status"] = "missing";
  try {
    const bytes = await readFile(join(home, "config.toml"));
    parts.push(Buffer.from("config.toml\0"), bytes);
    doc = parseCodexConfig(bytes.toString("utf8").replace(/^﻿/, ""));
    status = doc === null ? "unparsable" : "ok";
  } catch {
    status = "missing";
  }
  let rulesFiles = 0;
  let allowRules = 0;
  try {
    for (const name of (await readdir(join(home, "rules"))).sort()) {
      if (!name.endsWith(".rules")) continue;
      const bytes = await readFile(join(home, "rules", name));
      rulesFiles++;
      allowRules += (bytes.toString("utf8").match(/decision\s*=\s*["']allow["']/g) ?? []).length;
      parts.push(Buffer.from(`rules/${name}\0`), bytes);
    }
  } catch {
    // 규칙 폴더가 없다
  }
  let personalInstructions = false;
  try {
    const bytes = await readFile(join(home, "AGENTS.md"));
    personalInstructions = true;
    parts.push(Buffer.from("AGENTS.md\0"), bytes);
  } catch {
    // 개인 지침이 없다
  }
  const safety = doc === null ? null : safetyOf([doc]);
  const windows = doc !== null && isTable(doc.windows) ? doc.windows : null;
  return {
    status,
    approval: safety?.approval ?? null,
    sandbox: safety?.fullAccess ? "danger-full-access" : (safety?.sandbox ?? null),
    reviewer: doc !== null && typeof doc.approvals_reviewer === "string" ? doc.approvals_reviewer : null,
    windowsSandbox: windows !== null && typeof windows.sandbox === "string" ? windows.sandbox : null,
    mcpServers: doc !== null && isTable(doc.mcp_servers) ? Object.keys(doc.mcp_servers).length : 0,
    rulesFiles,
    allowRules,
    personalInstructions,
    fingerprint: parts.length === 0 ? null : sha(Buffer.concat(parts)),
  };
}

/** 로컬 파일만 읽는다. 자식 실행·통신·앱 서버·모델·훅·MCP 기동은 하지 않는다 */
export async function readLocalFacts(environment: PlanEnvironment): Promise<LocalFacts> {
  const path = await findCodexExecutable(environment);
  return {
    os: `${environment.platform} ${environment.osRelease}`,
    executable: { path, fingerprint: path === null ? null : await hashFile(path) },
    shell: await readShellFacts(environment),
    config: await readConfigFacts(environment),
  };
}

/** --max-cost <통화:금액>. 없으면 null, 꼴이 틀리면 invalid다 */
export function parseCostCap(value: string | null): CostCap | null | "invalid" {
  if (value === null) return null;
  const match = /^([A-Za-z]{3}):(\d+(?:\.\d{1,2})?)$/.exec(value.trim());
  if (match === null) return "invalid";
  return { currency: match[1]!.toUpperCase(), amount: Number(match[2]) };
}

/**
 * 요구한 비용 상한을 제공자가 집행할 수 있는지. Codex CLI는 한 회차의 사용 금액 상한을 받는 수단이 없어(0.172.0) 집행 불가다.
 * 집행 불가·불명이면 응시를 승인해도 시작하지 않는다(설계 2절). 횟수·시간 제한으로 대신하지 않는다.
 */
export function costCapEnforcement(tool: string, cap: CostCap | null): "not_requested" | "enforced" | "unenforceable" | "unknown" {
  if (cap === null) return "not_requested";
  return tool === "codex" ? "unenforceable" : "unknown";
}

export interface PlanOptions {
  lang: PracticeLang;
  runs: number;
  costCap: CostCap | null;
  retestOf: string | null;
}

/** 로컬 사실로 계획 조건을 만든다. 원격 정책은 늘 확인 대기다 */
export function conditionsFrom(facts: LocalFacts, options: PlanOptions): PlanConditions {
  const permissions = sha(JSON.stringify([facts.config.approval, facts.config.sandbox, facts.config.reviewer, facts.config.windowsSandbox, facts.config.allowRules]));
  return {
    os: facts.os,
    tool: "codex",
    executable: { path: facts.executable.path ?? "", version: null, fingerprint: facts.executable.fingerprint, shellArgs: facts.shell.verifiedArgs },
    configFingerprint: facts.config.fingerprint,
    permissions,
    costCap: options.costCap,
    suiteVersion: SUITE_VERSION,
    examRulesVersion: EXAM_RULES_VERSION,
    runs: options.runs,
    lang: options.lang,
    retestOf: options.retestOf,
    policy: { status: "pending", fingerprint: null },
  };
}

/** 예상 부담. 회차마다 3세션, 풀이 16분, 준비·정리·채점 포함 21분 15초. 토큰·금액은 첫 실행에 미측정이다 */
export function expectedLoad(runs: number): { sessions: number; solveMs: number; totalMs: number; usage: "unmeasured" } {
  return { sessions: 3 * runs, solveMs: BUDGETS.toolSolveMs * runs, totalMs: BUDGETS.toolTotalMs * runs, usage: "unmeasured" };
}

/** 지원 여부: Windows·codex.exe·설정을 읽을 수 있을 때만 이 시범의 대상이다 */
export function unsupportedReason(facts: LocalFacts, platform: NodeJS.Platform): string | null {
  if (platform !== "win32") return "os_not_supported_yet";
  if (facts.executable.path === null) return "codex_not_found";
  if (facts.config.status === "unparsable") return "config_unparsable";
  return null;
}

export interface LocalPlan {
  plan: PlanRecord;
  facts: LocalFacts;
  load: ReturnType<typeof expectedLoad>;
  costCap: ReturnType<typeof costCapEnforcement>;
  unsupported: string | null;
}

/** 로컬 계획을 만들어 저장하고 번호를 준다 */
export async function makeLocalPlan(stateDir: string, environment: PlanEnvironment, options: PlanOptions, clock: PracticeClock): Promise<LocalPlan> {
  const facts = await readLocalFacts(environment);
  const plan = await createPlan(stateDir, conditionsFrom(facts, options), clock);
  return { plan, facts, load: expectedLoad(options.runs), costCap: costCapEnforcement("codex", options.costCap), unsupported: unsupportedReason(facts, environment.platform) };
}
