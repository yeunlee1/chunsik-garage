// 점검을 시작할 때 상태 파일을 열고, 점검 뒤에 마지막 점검 시각과 설치마다의 관측 기록을 고친 상태를 만든다. 상태 파일이 깨졌으면 새 상태로 시작한다(설계 18.1, 20.1)
import type { LocalDate } from "../adapters/common/dates.ts";
import { codexInstallKeysOf, codexUnseenInUnreadablePlace, installKeysOf, unseenInUnreadablePlace } from "../scan/identity.ts";
import type { ClaudeSetupFacts, CodexSetupFacts } from "../scan/types.ts";
import { StateBusy } from "./held.ts";
import { updateInstalls } from "./observations.ts";
import { loadState, newState, saveState, type StateFile } from "./state.ts";
import { rewrite } from "./turn.ts";

export interface OpenedState {
  state: StateFile;
  /** 상태 파일이 없었다. 이 도구의 첫 점검이거나 상태를 지운 뒤다 */
  fresh: boolean;
  /** 상태 파일이 풀리지 않거나 모양이 달라 새 상태로 시작했다. 관측 기록이 처음부터 다시 쌓인다 */
  broken: boolean;
  /** broken 가운데 내용이 깨진 것이 아니라 지금 읽지 못한 것의 오류 코드(다른 프로그램이 쥐고 있는 것 따위). 이 상태를 저장하면 멀쩡한 기록을 덮는다 */
  unread?: string;
}

export async function openState(stateDir: string): Promise<OpenedState> {
  const loaded = await loadState(stateDir);
  if (loaded.status === "ok") return { state: loaded.state, fresh: false, broken: false };
  return { state: newState(), fresh: loaded.status === "missing", broken: loaded.status === "broken", ...(loaded.status === "broken" && loaded.unread !== undefined ? { unread: loaded.unread } : {}) };
}

/** 상태로 답하거나 상태를 고치는 명령이 연다. 지금 읽지 못한 것이면 StateBusy를 낸다(꺼짐이나 빈 목록으로 답하지 않는다) */
export async function openReadable(stateDir: string): Promise<OpenedState> {
  const opened = await openState(stateDir);
  if (opened.unread !== undefined) throw new StateBusy(opened.unread);
  return opened;
}

/** 상태 파일을 읽어 고쳐 쓴다. 읽는 것부터 바꿔치기까지 한 명령씩 한다. change가 null을 돌려주면 쓰지 않는다. 쓴(안 썼으면 읽은) 상태를 돌려준다 */
export async function updateState(stateDir: string, change: (opened: OpenedState) => StateFile | null): Promise<StateFile> {
  const { now, next } = await rewrite(stateDir, { read: () => openReadable(stateDir), change, write: (state) => saveState(stateDir, state) });
  return next ?? now.state;
}

/** 설치 열쇠의 도구 칸(installKey로 만든 목록의 둘째 칸). 읽지 못하면 null이다 */
function toolOfKey(key: string): string | null {
  try {
    const parts = JSON.parse(key) as unknown;
    return Array.isArray(parts) && typeof parts[1] === "string" ? parts[1] : null;
  } catch {
    return null;
  }
}

/**
 * 점검 뒤의 상태(순수). 무작위 값은 그대로 두고, 마지막 점검 시각과 관측 기록을 고친다.
 * 관측 기록은 두 도구의 스캐너가 본 모든 설치로 고친다. 점수에 넣는 도구인지, 켜져 있는지와 상관없다. 읽지 못한 곳에 든 설치의 기록은 남기고,
 * 읽지 못한 곳에 든 것인지는 열쇠의 도구 칸으로 도구를 가려 그 도구의 판정으로 본다(설계 18.1, 「5단계 3부 계획 전 결정」 12번).
 */
export function nextState(state: StateFile, facts: { claude: ClaudeSetupFacts; codex: CodexSetupFacts }, today: LocalDate, startedAt: string): StateFile {
  const claudeUnseen = unseenInUnreadablePlace(facts.claude);
  const codexUnseen = codexUnseenInUnreadablePlace(facts.codex);
  const keys = [...installKeysOf(facts.claude), ...codexInstallKeysOf(facts.codex)];
  const keepUnseen = (key: string): boolean => (toolOfKey(key) === "codex" ? codexUnseen(key) : claudeUnseen(key));
  return { ...state, lastCheckupAt: startedAt, installs: updateInstalls(state.installs, keys, today, keepUnseen) };
}
