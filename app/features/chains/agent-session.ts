/**
 * Чат панели агента: лента и прошлые задания переживают перезагрузку страницы (chrome.storage по
 * домену), а новый запуск получает память чата — что просили раньше и что агент сделал. Модель
 * видит не переписку целиком, а итоги прошлых заданий: актуальное состояние задач она читает
 * инструментами.
 */
import { browser } from "wxt/browser";

import type { AgentRunStatus, AgentSessionTurn } from "./agent-api";

/** Итог одного задания в чате — из него собирается память для следующих запусков. */
export interface AgentTurn {
  goal: string;
  answer: string | null;
  status: AgentRunStatus;
  created: Array<{ id: string; name: string }>;
  /** Задачи на бэке, правки которых агент сохранил, и какие поля. */
  saved: Array<{ id: string; fields: string[] }>;
  at: string;
}

export interface StoredSession<Entry> {
  version: 1;
  sessionId: string;
  entries: Entry[];
  turns: AgentTurn[];
  updatedAt: string;
}

const KEY_PREFIX = "ph_agent_session_";
/** Хранится хвост ленты: чат на сотни шагов не должен съесть хранилище расширения. */
export const STORED_ENTRIES_LIMIT = 400;
const STORED_TEXT_LIMIT = 4000;
/** В память нового запуска — последние задания чата, ответ каждого — не длиннее этого. */
export const MEMORY_TURNS = 5;
const MEMORY_ANSWER_LIMIT = 1500;

export function newSessionId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return `chat_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function sessionKey(domain: string): string {
  return `${KEY_PREFIX}${domain}`;
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

export async function loadSession<Entry>(domain: string): Promise<StoredSession<Entry> | null> {
  if (!domain) return null;
  try {
    const value = (await browser.storage.local.get(sessionKey(domain)))[sessionKey(domain)] as
      StoredSession<Entry> | undefined;
    if (value?.version !== 1 || !value.sessionId || !Array.isArray(value.entries)) return null;
    return { ...value, turns: Array.isArray(value.turns) ? value.turns : [] };
  } catch {
    return null;
  }
}

export async function saveSession<Entry extends { text: string; detail?: string }>(
  domain: string,
  session: Omit<StoredSession<Entry>, "version" | "updatedAt">,
): Promise<void> {
  if (!domain) return;
  const entries = session.entries.slice(-STORED_ENTRIES_LIMIT).map((entry) => ({
    ...entry,
    text: clip(entry.text, STORED_TEXT_LIMIT),
    ...(entry.detail ? { detail: clip(entry.detail, STORED_TEXT_LIMIT) } : {}),
  }));
  const stored: StoredSession<Entry> = {
    version: 1,
    sessionId: session.sessionId,
    entries,
    turns: session.turns.slice(-MEMORY_TURNS * 4),
    updatedAt: new Date().toISOString(),
  };
  try {
    await browser.storage.local.set({ [sessionKey(domain)]: stored });
  } catch (err) {
    console.warn("[agent] чат не сохранён:", err);
  }
}

/**
 * Память чата для первого сообщения запуска: прошлые задания и что по ним сделано.
 * Пусто — первое задание в чате.
 */
export function sessionMemory(turns: ReadonlyArray<AgentTurn>): string {
  const recent = turns.slice(-MEMORY_TURNS);
  if (!recent.length) return "";
  const skipped = turns.length - recent.length;
  const lines = [
    "ПРЕДЫДУЩИЕ ЗАДАНИЯ В ЭТОМ ЧАТЕ — чтобы понимать уточнения пользователя («как выше», «то же для",
    "остальных»). Актуальное состояние задач читай инструментами, не по этой памяти.",
  ];
  if (skipped > 0) lines.push(`(ещё ${skipped} более ранних заданий опущено)`);
  recent.forEach((turn, index) => {
    lines.push(`${skipped + index + 1}. Задание: ${turn.goal}`);
    if (turn.status !== "done") {
      lines.push(`   Запуск не завершён (${turn.status === "stopped" ? "остановлен" : "ошибка"}).`);
    }
    if (turn.created.length) {
      lines.push(`   Создано: ${turn.created.map((t) => `#${t.id} «${t.name}»`).join(", ")}`);
    }
    if (turn.saved.length) {
      const saved = turn.saved.map((t) =>
        t.fields.length ? `#${t.id} (${t.fields.join(", ")})` : `#${t.id}`,
      );
      lines.push(`   Сохранены правки: ${saved.join(", ")}`);
    }
    if (turn.answer) {
      lines.push(
        `   Итог агента: ${clip(turn.answer, MEMORY_ANSWER_LIMIT).replace(/\n/g, "\n   ")}`,
      );
    }
  });
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Чат из истории (журнал графика): задания и итоги без шагов
// ---------------------------------------------------------------------------

/** Строка ленты без id — id выдаёт лента при открытии чата. */
export type HistoryEntry = { kind: "goal" | "answer" | "error" | "note"; text: string };

const STATUS_TEXT: Record<AgentRunStatus, string> = {
  done: "Готово",
  stopped: "Остановлено по запросу",
  failed: "Запуск не завершён",
};

function tasksText(tasks: ReadonlyArray<{ id: string; name: string }>): string {
  return tasks.map((t) => (t.name ? `#${t.id} «${t.name}»` : `#${t.id}`)).join(", ");
}

export function entriesFromHistory(turns: ReadonlyArray<AgentSessionTurn>): HistoryEntry[] {
  const out: HistoryEntry[] = [];
  for (const turn of turns) {
    out.push({ kind: "goal", text: turn.goal });
    if (turn.steps) {
      out.push({
        kind: "note",
        text: `Шагов: ${turn.steps}. Подробный ход работы хранится только в браузере, где шёл чат`,
      });
    }
    if (turn.answer) out.push({ kind: "answer", text: turn.answer });
    else if (turn.status === "done") out.push({ kind: "answer", text: STATUS_TEXT.done });
    else out.push({ kind: "error", text: turn.error || STATUS_TEXT[turn.status] });
    if (!turn.answer && (turn.created.length || turn.saved.length)) {
      const parts = [
        turn.created.length ? `создано: ${tasksText(turn.created)}` : "",
        turn.saved.length ? `сохранены правки: ${tasksText(turn.saved)}` : "",
      ].filter(Boolean);
      out.push({ kind: "note", text: `По заданию ${parts.join("; ")}` });
    }
  }
  return out;
}

export function turnsFromHistory(turns: ReadonlyArray<AgentSessionTurn>): AgentTurn[] {
  return turns.map((turn) => ({
    goal: turn.goal,
    answer: turn.answer ?? turn.error,
    status: turn.status,
    created: turn.created,
    saved: turn.saved.map((task) => ({ id: task.id, fields: [] })),
    at: turn.at ?? "",
  }));
}
