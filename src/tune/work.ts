// 정비 작업 기록(tune/<작업 ID>.json), 잠금(tune/lock), 끊긴 작업 맞추기(설계 16.4, 16.5의 3.1, 「6단계 2부 계획 전 결정」 6·7·9번)
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ToolId } from "../adapters/types.ts";
import { open, orBusy, readdir, readFile, readText, rename, rm, StateBusy, unlink } from "../state/held.ts";
import { blockOf, fingerprintOf, readTarget, sameSlot, slotOf, type Slot, type TargetRead, type TuneItem, type TuneKey } from "./items.ts";

/** 확인됨(verified)과 되돌림(undone)은 확인과 되돌리기가 적는다 */
export type WorkState = "planned" | "writing" | "written" | "rejected" | "not_applied" | "unknown" | "verified" | "undone";

export interface WorkItem {
  id: string;
  unit: TuneItem["unit"];
  tool: ToolId;
  target: string;
  file: string;
  key: TuneKey;
  /** 바꾸기 전과 쓸 것. 되돌리기는 적용의 둘을 맞바꾼 것이다 */
  before: Slot;
  after: Slot;
  state: WorkState;
  /** 거절됨, 적용 안 됨, 모름의 까닭. 고칠 수 없는 까닭(TuneBlock), 이 단계의 까닭, 쓰기의 오류 코드다. 썼음의 unconfirmed는 쓴 뒤 그 값을 다시 보지 못한 것이다 */
  reason: string | null;
}

export interface WorkFile {
  path: string;
  items: string[];
  /** 바꾸기 전 지문. 파일이 없었으면 null이다 */
  before: string | null;
  /** 후보의 지문. 후보를 만들지 않았으면 null이다 */
  candidate: string | null;
}

export interface TuneWork {
  workId: string;
  kind: "apply" | "undo";
  planId: string | null;
  /** 되돌리기면 되돌린 적용의 작업 ID다 */
  of: string | null;
  createdAt: string;
  appVersion: string;
  items: WorkItem[];
  files: WorkFile[];
  /** 스킬이나 플러그인을 끈 적용이 알던 작업 폴더. 그 기록이 없어지거나 다른 기록 폴더를 쓰는 환경에서도 확인이 그 프로젝트의 설정을 다시 본다(설계 16.7). 이 칸이 없는 앞 버전의 기록은 확인할 때 채운다 */
  projects?: string[];
}

/** 계획 ID와 작업 ID의 꼴. 경로로 쓰이는 글이라 이 밖의 글자는 받지 않는다 */
export const ID_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{6}$/;
export const TUNE_DIR = "tune";
export const LOCK_FILE = join(TUNE_DIR, "lock");

/** 임시 파일에 쓰고 fsync한 뒤 이름을 바꾼다. mode를 주면 POSIX에서 그 권한 비트를 옮긴다. 실패하면 임시 파일을 남기지 않는다 */
export async function writeDurable(path: string, data: string, mode?: number): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    const handle = await open(temporary, "w");
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (mode !== undefined && process.platform !== "win32") await chmod(temporary, mode);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export const workPath = (stateDir: string, workId: string): string => join(stateDir, TUNE_DIR, `${workId}.json`);

/** 작업 기록을 쓴다. 지금 쓰지 못하면 StateBusy를 낸다 */
export const saveWork = (stateDir: string, work: TuneWork): Promise<void> =>
  orBusy(async () => {
    await mkdir(join(stateDir, TUNE_DIR), { recursive: true });
    await writeDurable(workPath(stateDir, work.workId), `${JSON.stringify(work, null, 2)}\n`);
  });

const isWork = (value: unknown): value is TuneWork => {
  const work = value as TuneWork | null;
  return typeof work === "object" && work !== null && typeof work.workId === "string" && Array.isArray(work.items) && Array.isArray(work.files);
};

/** 작업 기록 하나. 작업 ID 꼴이 아니거나, 없거나, 풀리지 않으면 null이다. 지금 읽지 못한 것이면 StateBusy를 낸다 */
export async function loadWork(stateDir: string, workId: string): Promise<TuneWork | null> {
  if (!ID_PATTERN.test(workId)) return null;
  const text = await readText(workPath(stateDir, workId));
  try {
    const value: unknown = JSON.parse(text ?? "null");
    return isWork(value) && value.workId === workId ? value : null;
  } catch {
    return null;
  }
}

/** 작업 기록의 ID 전부(시각 차례). 폴더가 없으면 비었고, 지금 읽지 못한 것이면 StateBusy를 낸다 */
export async function workIds(stateDir: string): Promise<string[]> {
  try {
    const names = await readdir(join(stateDir, TUNE_DIR));
    return names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length)).filter((id) => ID_PATTERN.test(id)).sort();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw new StateBusy(code);
  }
}

/** 작업 기록 전부(작업 ID 차례). 작업 ID 꼴이 아닌 파일, 풀리지 않는 것, 지금 읽지 못한 것은 건너뛴다(끊긴 작업을 맞추거나 세는 데만 쓰고, 다음에 다시 본다) */
export async function listWorks(stateDir: string): Promise<TuneWork[]> {
  const works: TuneWork[] = [];
  for (const workId of await workIds(stateDir).catch(() => [])) {
    const work = await loadWork(stateDir, workId).catch(() => null);
    if (work !== null) works.push(work);
  }
  return works;
}

const isPending = (item: WorkItem): boolean => item.state === "planned" || item.state === "writing";
export const unfinished = (work: TuneWork): boolean => work.items.some(isPending);
/** 설정에 쓴 채 남아 있어 되돌릴 수 있는 항목 */
export const isUndoable = (item: WorkItem): boolean => item.state === "written" || item.state === "verified";
/** 되돌리기에서 원래 값이 된 항목. 쓴 것(다시 보지 못한 것은 아직 모른다)과, 사용자가 먼저 되돌려 놓아 이미 원래 값이던 것이다 */
export const isReverted = (item: WorkItem): boolean => (item.state === "written" && item.reason !== "unconfirmed") || item.reason === "already-set";

/**
 * 지금 바이트로 본, 그 항목을 바꾸지 않는 상태와 까닭. 바꿀 수 있으면 null이다. 쓸 것이 없으면 고칠 수 없는 꼴인지는 상관없어 값을 먼저 본다.
 * 이미 바꿀 값이거나(되돌리기에서는 사용자가 직접 원래 값으로 돌려놓은 경우다, 0.1.1), 되돌리기인데 적용한 뒤 그 값이 바뀌었거나(덮어쓰지 않는다, 16.6), 자동으로 고칠 수 없는 꼴이다(16.3의 앞 두 줄)
 */
export function stopOf(now: TargetRead, item: WorkItem, kind: TuneWork["kind"]): [WorkState, string] | null {
  const slot = slotOf(now, item.key);
  const seen = typeof slot === "string" ? null : slot;
  if (seen !== null && sameSlot(seen, item.after)) return ["not_applied", "already-set"];
  if (kind === "undo" && seen !== null && !sameSlot(seen, item.before)) return ["not_applied", "changed-since-apply"];
  // 값을 보지 못하는 꼴은 모두 고칠 수 없는 꼴이다
  const block = blockOf(now, item.key);
  return block === null ? null : ["rejected", block];
}

/**
 * 쓴 뒤 다시 읽은 파일로 본 항목의 상태와 까닭. 쓴 값이 남았으면 썼음, 남지 않았으면 적용 안 됨이고, 값을 보지 못했으면 다시 보아야 하는 썼음이다.
 * 새 계획은 지금 값으로 다시 짓지만 되돌리기는 적용이 쓴 값만 되돌린다. 그래서 다시 되돌려도 안 되는 것이면 다시 되돌리라고 하지 않고 그 까닭을 적는다(짝 9차)
 */
export function writtenOr(now: TargetRead, item: WorkItem, kind: TuneWork["kind"]): [WorkState, string | null] {
  const slot = slotOf(now, item.key);
  if (typeof slot === "string") return ["written", "unconfirmed"];
  if (slot !== null && sameSlot(slot, item.after)) return ["written", null];
  const stop = kind === "undo" ? stopOf(now, item, kind) : null;
  if (stop === null) return ["not_applied", "overwritten"];
  return stop[1] === "changed-since-apply" ? ["not_applied", "changed-after-write"] : stop;
}

export interface Lock {
  release(): Promise<void>;
}

/** 그 번호의 프로세스가 살아 있는지. 권한이 없어 못 보는 것도 살아 있는 것이다 */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 잠금을 잡는다(16.5의 3.1). 살아 있는 프로세스가 잡고 있으면 null이다. 끝난 프로세스가 남긴 잠금은 지우고 한 번 더 잡는다. 내용을 읽지 못하는 잠금은 살아 있는 것으로 보고, 지금 만들지 못하면 StateBusy를 낸다 */
export async function takeLock(stateDir: string, alive: (pid: number) => boolean = isAlive): Promise<Lock | null> {
  const path = join(stateDir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await orBusy(async () => {
        await mkdir(join(stateDir, TUNE_DIR), { recursive: true });
        const handle = await open(path, "wx");
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
        } finally {
          await handle.close();
        }
      });
      return { release: () => unlink(path).catch(() => undefined) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let pid: unknown;
    try {
      pid = (JSON.parse(await readFile(path, "utf8")) as { pid?: unknown }).pid;
    } catch {
      return null;
    }
    if (typeof pid !== "number" || alive(pid)) return null;
    await unlink(path).catch(() => undefined);
  }
  return null;
}

/** 끊긴 뒤 다른 프로그램이 고친 파일에서 그 자리의 지금 값으로 본 상태. 쓸 값이면 썼음, 바꾸기 전 값이면 적용 안 됨, 어느 쪽도 아니거나 보지 못했으면 모름이다 */
function seenState(now: TargetRead, item: WorkItem): WorkState {
  const slot = slotOf(now, item.key);
  if (typeof slot === "string" || slot === null) return "unknown";
  return sameSlot(slot, item.after) ? "written" : sameSlot(slot, item.before) ? "not_applied" : "unknown";
}

/**
 * 끊긴 작업 맞추기(16.4). 예정이나 쓰는 중으로 남은 항목을 파일마다 실제 파일로 맞추고 기록을 다시 쓴다. 맞춘 작업 ID를 돌려준다.
 * 그 파일을 지금 읽지 못했으면 그대로 둔다(모름으로 적으면 뒤에도 되돌릴 수 없다). 되돌리기를 끝냈는데 그 적용의 기록에 되돌림으로 적지 못한 것도 적는다.
 * 후보를 만들기 전에 끊겼으면 적용 안 됨, 지문이 후보와 같으면 썼음, 바꾸기 전과 같으면(없던 파일이 여전히 없는 것을 포함한다) 적용 안 됨, 어느 쪽도 아니면 그 자리의 지금 값을 본다
 */
export async function reconcileWorks(stateDir: string, read: (path: string) => Promise<TargetRead> = readTarget): Promise<string[]> {
  const done = new Set<string>();
  const works = await listWorks(stateDir);
  for (const work of works) {
    if (!unfinished(work)) continue;
    const before = work.items.filter(isPending).length;
    const left = new Set<WorkItem>();
    for (const file of work.files) {
      const pending = work.items.filter((item) => item.file === file.path && isPending(item));
      if (pending.length === 0) continue;
      let stateOf = (_: WorkItem): WorkState => "not_applied";
      if (file.candidate !== null) {
        const now = await read(file.path);
        if (now.status === "unreadable") {
          for (const item of pending) left.add(item);
          continue;
        }
        const fingerprint = now.status === "ok" ? fingerprintOf(now.bytes) : null;
        stateOf = (item) => (fingerprint === file.candidate ? "written" : fingerprint === file.before ? "not_applied" : seenState(now, item));
      }
      for (const item of pending) {
        item.state = stateOf(item);
        item.reason = "interrupted";
      }
    }
    if (left.size === before) continue;
    // 파일로 묶기 전에 끊긴 항목은 손대지 않은 것이다
    for (const item of work.items) {
      if (!isPending(item) || left.has(item)) continue;
      item.state = "not_applied";
      item.reason = "interrupted";
    }
    await saveWork(stateDir, work);
    done.add(work.workId);
  }
  for (const undo of works) {
    const target = undo.kind === "undo" ? works.find((work) => work.workId === undo.of) : undefined;
    if (target === undefined) continue;
    const open = target.items.filter(isUndoable).map((item) => ({ item, own: undo.items.find((own) => own.id === item.id) }));
    // 되돌린 뒤 값을 다시 보지 못한 항목은 지금 값으로 맞춘다. 아직도 보지 못하면 그대로 둔다
    let looked = false;
    for (const { own } of open) {
      if (own?.state !== "written" || own.reason !== "unconfirmed") continue;
      [own.state, own.reason] = writtenOr(await read(own.file), own, undo.kind);
      looked ||= own.reason !== "unconfirmed";
    }
    if (looked) {
      await saveWork(stateDir, undo);
      done.add(undo.workId);
    }
    const left = open.filter(({ own }) => own !== undefined && isReverted(own));
    if (left.length === 0) continue;
    for (const { item } of left) item.state = "undone";
    await saveWork(stateDir, target);
    if (!done.has(undo.workId)) done.add(target.workId);
  }
  return [...done];
}
