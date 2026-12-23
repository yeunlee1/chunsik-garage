// Codex가 스킬을 읽은 날을 실제 파일에서 평가까지 이어 시험한다. SKILL.md와 세션 기록을 임시 홈에 두고, 해석기가 남긴 읽기와 스캐너가 낸 스킬이 S6의 사용일로 맞는지 본다(설계 「규칙 2.0.0」의 스킬, 짝 12·13차)
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gatherCheckupInput } from "../../src/commands/checkup-input.ts";
import { evaluate } from "../../src/core/evaluate.ts";
import { NO_SELF } from "../../src/core/installs/candidates.ts";
import { makeTemp, put, removeTemp } from "../helpers/temp-fs.ts";

const NOW = Date.parse("2026-11-12T03:00:00Z");
const DAY = "2026-11-11T03:00:00Z";
let root: string;
let home: string;
let work: string;

beforeEach(async () => {
  root = await makeTemp();
  home = join(root, "home");
  work = join(root, "work");
  await put(join(work, ".git", "HEAD"), "ref: refs/heads/main\n");
  await put(join(home, ".codex", "config.toml"), `[projects.${JSON.stringify(work)}]\ntrust_level = "trusted"\n`);
});
afterEach(async () => removeTemp(root));

const line = (type: string, payload: Record<string, unknown>): string => JSON.stringify({ timestamp: DAY, type, payload });
interface Call {
  /** 명령 글이거나 코드 실행 도구의 코드 */
  command: string;
  code?: boolean;
  output: string;
}
/** 세션 기록 하나. 부모를 주면 하위 세션이다 */
async function session(id: number, cwd: string, calls: Call[], parent: number | null = null): Promise<void> {
  const uuid = (n: number): string => `019a0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
  const usage = { input_tokens: 100, cached_input_tokens: 60, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 101 };
  const lines = [
    line("session_meta", { id: uuid(id), cwd, cli_version: "0.166.0", ...(parent === null ? { thread_source: "user" } : { thread_source: "subagent", parent_thread_id: uuid(parent) }) }),
    ...calls.flatMap(({ command, code = false, output }, index) => {
      const call_id = `c${id}-${index}`;
      return code
        ? [line("response_item", { type: "custom_tool_call", name: "exec", call_id, input: command }), line("response_item", { type: "custom_tool_call_output", call_id, output })]
        : [line("response_item", { type: "function_call", name: "exec_command", call_id, arguments: JSON.stringify({ cmd: command }) }), line("response_item", { type: "function_call_output", call_id, output })];
    }),
    line("token_usage_record", { response_id: `r${id}`, usage, thread_token_usage: usage }),
  ];
  const path = join(home, ".codex", "sessions", "2026", "11", "11", `rollout-2026-11-11T12-00-0${id}-${uuid(id)}.jsonl`);
  await put(path, `${lines.join("\n")}\n`);
  await utimes(path, Date.parse(DAY) / 1000, Date.parse(DAY) / 1000);
}
/** 점검의 S6이 센 스킬 사용일. 다 보지 못했으면 'incomplete' */
async function skillDays(): Promise<number | string> {
  const { input } = await gatherCheckupInput({
    env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(root, "none", "settings.json"), GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(root, "none", "defaults.json") },
    homedir: home, tmpdir: join(root, "os-tmp"), platform: process.platform, clock: { nowMs: NOW, timeZone: "Asia/Seoul" },
    cacheDir: null, rescan: false, state: { salt: "5a".repeat(32), installs: null }, self: NO_SELF, managedDir: join(root, "managed"),
  });
  const s6 = evaluate(input).findings.find((finding) => finding.ruleId === "S6")!;
  return s6.status === "unmeasured" ? s6.reason! : (s6.evidence as { skillDays: number }).skillDays;
}

describe("Codex가 읽은 SKILL.md", () => {
  const BODY = "\n# 본문\n글을 다듬는다.\n";
  const REPLY = `---\nname: reply\ndescription: 자료 정리\n---\n${BODY}`;
  const NAMELESS = `---\ndescription: 자료 정리\n---\n${BODY}`;
  /** 이름 없이 설명만 적은 명령 문서 */
  const STAGE = `---\ndescription: 작업을 묶음\n---\n\n변경을 묶으세요.\n`;
  const at = (...parts: string[]): string => join(home, ".agents", "skills", ...parts, "SKILL.md");
  const read = (path: string): string => `Get-Content -Raw -LiteralPath '${path}'`;




  it("하위 세션이 읽은 프로젝트 스킬은 띄운 세션의 프로젝트로 센다. 하위 폴더나 따로 뗀 작업 폴더에서 돌아도 같다(짝 13차)", async () => {
    const skill = join(work, ".agents", "skills", "reply", "SKILL.md");
    await put(skill, REPLY);
    await mkdir(join(work, "app"), { recursive: true });
    await put(join(root, "tree", ".git"), `gitdir: ${join(work, ".git", "worktrees", "tree")}\n`);
    await put(join(work, ".git", "worktrees", "tree", "commondir"), "../..\n");
    await writeFile(join(work, ".git", "worktrees", "tree", "gitdir"), `${join(root, "tree", ".git")}\n`);
    await session(1, work, []);
    for (const cwd of [work, join(work, "app"), join(root, "tree")]) {
      await session(2, cwd, [{ command: read(skill), output: REPLY }], 1);
      expect(await skillDays(), cwd).toBe(1);
    }
    // 하위 세션이 띄운 하위 세션도 맨 위 세션의 프로젝트다
    await session(2, join(work, "app"), [], 1);
    await session(3, join(root, "tree"), [{ command: read(skill), output: REPLY }], 2);
    expect(await skillDays()).toBe(1);
  });
});
