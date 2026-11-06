/**
 * Лента агента блоками: подряд идущие шаги работы (мысли, вызовы инструментов, служебные заметки)
 * — один блок «хода работы», он сворачивается до текущего шага. Задание, ответ и ошибки запуска
 * остаются отдельными строками: их нужно видеть всегда.
 */
import type { AgentEntry } from "./agent-run";

const WORK_KINDS: ReadonlySet<AgentEntry["kind"]> = new Set(["thought", "tool", "note"]);

export type FeedItem =
  { type: "entry"; entry: AgentEntry } | { type: "work"; id: number; entries: AgentEntry[] };

export function groupFeed(entries: ReadonlyArray<AgentEntry>): FeedItem[] {
  const items: FeedItem[] = [];
  for (const entry of entries) {
    const last = items.at(-1);
    if (!WORK_KINDS.has(entry.kind)) {
      items.push({ type: "entry", entry });
    } else if (last?.type === "work") {
      last.entries.push(entry);
    } else {
      // id блока — id первого шага: не меняется, пока блок растёт, состояние раскрытия держится
      items.push({ type: "work", id: entry.id, entries: [entry] });
    }
  }
  return items;
}

export interface WorkStats {
  /** Вызовы инструментов. */
  actions: number;
  failed: number;
  running: boolean;
}

export function workStats(entries: ReadonlyArray<AgentEntry>): WorkStats {
  let actions = 0;
  let failed = 0;
  let running = false;
  for (const entry of entries) {
    if (entry.kind !== "tool") continue;
    actions += 1;
    if (entry.status === "error") failed += 1;
    if (entry.status === "running") running = true;
  }
  return { actions, failed, running };
}

/** «1 действие», «3 действия», «12 действий». */
export function actionsWord(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} действие`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} действия`;
  return `${count} действий`;
}
