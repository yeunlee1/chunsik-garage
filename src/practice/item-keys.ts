// 2교시 세 문항의 열쇠(쉬움 입고, 중간 배송, 어려움 재정산)와 차례
export type PracticeItemKey = "ledger" | "queue" | "settle";

export const ITEM_KEYS: readonly PracticeItemKey[] = ["ledger", "queue", "settle"];

export const isItemKey = (value: unknown): value is PracticeItemKey => typeof value === "string" && (ITEM_KEYS as readonly string[]).includes(value);
