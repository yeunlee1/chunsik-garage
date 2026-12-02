// Claude 실전 시험 전후에 전역 스킬·플러그인 사용 집계가 변했는지 읽기 전용으로 가린다
import { createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { claudeJsonPath, readClaudeJson } from "../scan/claude-json.ts";
import { writeDurable } from "../tune/work.ts";
import { isPracticeId, practiceDir } from "./state.ts";

type ClaudeJson = Awaited<ReturnType<typeof readClaudeJson>>;
interface Snapshot {
  status: ClaudeJson["status"];
  skills: ClaudeJson["skillUsage"];
  plugins: ClaudeJson["pluginUsage"];
}
interface Entry {
  key: string;
  before: Snapshot;
  after: Snapshot | null;
}
const directory = (stateDir: string): string => join(practiceDir(stateDir), "claude-attribution");
const pathOf = (stateDir: string, examId: string): string => join(directory(stateDir), examId + ".json");
const validMap = (value: unknown): boolean => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.entries(value).every(([key, entry]) => /^[0-9a-f]{64}$/.test(key) && (entry === null || Number.isFinite(entry)));
const validSnapshot = (value: Snapshot | undefined): boolean => value !== null && value !== undefined &&
  ["ok", "missing", "unparsable", "unreadable"].includes(value.status) && validMap(value.skills) && validMap(value.plugins);
const valid = (value: Entry): boolean => typeof value?.key === "string" && /^[0-9a-f]{64}$/.test(value.key) &&
  validSnapshot(value.before) && (value.after === null || validSnapshot(value.after));
const open = async (path: string): Promise<Entry> => {
  const value = JSON.parse(await readFile(path, "utf8")) as Entry;
  if (!valid(value)) throw new Error("invalid attribution");
  return value;
};
function snapshot(facts: ClaudeJson, key: string): Snapshot {
  function map(kind: string, usage: ClaudeJson["skillUsage"]): ClaudeJson["skillUsage"] {
    return Object.fromEntries(Object.entries(usage).map(([name, stamp]) => [
      createHmac("sha256", key).update(kind).update("\0").update(name).digest("hex"), stamp,
    ] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }
  return { status: facts.status, skills: map("skill", facts.skillUsage), plugins: map("plugin", facts.pluginUsage) };
}
const readable = (snap: Snapshot): boolean => snap.status === "ok" || snap.status === "missing";

export async function beginClaudeAttribution(stateDir: string, examId: string, env: NodeJS.ProcessEnv, homedir: string): Promise<void> {
  if (!isPracticeId(examId)) throw new Error("invalid exam");
  const path = pathOf(stateDir, examId);
  try {
    await open(path);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const key = randomBytes(32).toString("hex");
  const before = snapshot(await readClaudeJson(claudeJsonPath(env, homedir)), key);
  if (!readable(before)) throw new Error("Claude usage baseline unreadable");
  await mkdir(directory(stateDir), { recursive: true });
  await writeDurable(path, JSON.stringify({ key, before, after: null } satisfies Entry) + "\n");
}

export async function finishClaudeAttribution(stateDir: string, examId: string, env: NodeJS.ProcessEnv, homedir: string): Promise<void> {
  const path = pathOf(stateDir, examId);
  const entry = await open(path);
  if (entry.after !== null) return;
  const after = snapshot(await readClaudeJson(claudeJsonPath(env, homedir)), entry.key);
  await writeDurable(path, JSON.stringify({ ...entry, after }) + "\n");
}

export async function inspectClaudeAttribution(stateDir: string): Promise<{ uncertain: boolean; generation: string }> {
  let names: string[];
  try {
    names = (await readdir(directory(stateDir))).filter(name => name.endsWith(".json") && isPracticeId(name.slice(0, -5))).sort();
  } catch (error) {
    return { uncertain: (error as NodeJS.ErrnoException).code !== "ENOENT", generation: "" };
  }
  const states = await Promise.all(names.map(async name => {
    try {
      const entry = await open(join(directory(stateDir), name));
      if (entry.after === null) return "active";
      if (!readable(entry.after) || JSON.stringify(entry.before) !== JSON.stringify(entry.after)) return "uncertain";
      return "stable";
    } catch {
      return "unreadable";
    }
  }));
  return { uncertain: states.some(state => state !== "stable"), generation: JSON.stringify(names.map((name, i) => [name, states[i]])) };
}
