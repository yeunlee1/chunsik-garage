// 스킬이나 MCP 서버가 켜진 곳을 낸다. 프로젝트 밖에서 켜져 있는지와, 켜짐이 그와 다른 프로젝트다(순수 함수, 설계 「셋팅 단계」)
import type { EnabledPlaces } from "./types.ts";

/**
 * 설정을 합쳐 볼 맥락마다 켜졌는지를 보아 낸다. 맥락의 projectRoot는 프로젝트 밖이면 null, 프로젝트면 그 정규화한 뿌리다.
 * contexts에 없는 프로젝트(프로젝트 설정을 쓰지 않거나 읽지 못함)는 프로젝트 밖과 같은 것으로 남는다
 */
export function enabledPlacesIn<T extends { projectRoot: string | null }>(contexts: readonly T[], on: (context: T) => boolean): EnabledPlaces {
  const outside = contexts.some((context) => context.projectRoot === null && on(context));
  return { outside, except: contexts.flatMap((context) => (context.projectRoot === null || on(context) === outside ? [] : [context.projectRoot])).sort() };
}

/** 한 프로젝트에서만 쓰는 것(프로젝트·로컬 범위)의 켜진 곳 */
export const onlyIn = (projectRoot: string, on: boolean): EnabledPlaces => enabledPlacesIn([{ projectRoot }], () => on);

/** 어디서도 켜져 있지 않다 */
export const NOWHERE: EnabledPlaces = { outside: false, except: [] };

/** 어느 곳에서든 켜져 있는지 */
export const enabledAnywhere = ({ outside, except }: EnabledPlaces): boolean => outside || except.length > 0;
