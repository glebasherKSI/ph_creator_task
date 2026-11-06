import { beforeEach, describe, expect, it } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";

import type { AgentSessionTurn } from "@/features/chains/agent-api";
import {
  type AgentTurn,
  MEMORY_TURNS,
  entriesFromHistory,
  turnsFromHistory,
  STORED_ENTRIES_LIMIT,
  loadSession,
  saveSession,
  sessionMemory,
} from "@/features/chains/agent-session";

const turn = (goal: string, extra: Partial<AgentTurn> = {}): AgentTurn => ({
  goal,
  answer: "- Готово",
  status: "done",
  created: [],
  saved: [],
  at: "2026-11-03T10:00:00Z",
  ...extra,
});

beforeEach(() => fakeBrowser.reset());

describe("память чата", () => {
  it("пусто для первого задания", () => {
    expect(sessionMemory([])).toBe("");
  });

  it("задания с созданным, сохранённым, итогом и незавершёнными запусками", () => {
    const memory = sessionMemory([
      turn("Создай черновики", { created: [{ id: "537", name: "Лихорадка" }] }),
      turn("Убери игру", {
        saved: [{ id: "537", fields: ["serialized_main_actions"] }],
        answer: "- Игра убрана\n- Ставка убрана",
      }),
      turn("Ещё", { status: "stopped", answer: null }),
    ]);
    expect(memory).toMatch(/^ПРЕДЫДУЩИЕ ЗАДАНИЯ В ЭТОМ ЧАТЕ/);
    expect(memory).toContain("1. Задание: Создай черновики");
    expect(memory).toContain("Создано: #537 «Лихорадка»");
    expect(memory).toContain("Сохранены правки: #537 (serialized_main_actions)");
    expect(memory).toContain("Итог агента: - Игра убрана\n   - Ставка убрана");
    expect(memory).toContain("Запуск не завершён (остановлен).");
  });

  it("только последние задания, с пометкой об опущенных", () => {
    const turns = Array.from({ length: MEMORY_TURNS + 2 }, (_, i) => turn(`Задание ${i + 1}`));
    const memory = sessionMemory(turns);
    expect(memory).toContain("(ещё 2 более ранних заданий опущено)");
    expect(memory).not.toContain("Задание: Задание 1\n");
    expect(memory).toContain(`${MEMORY_TURNS + 2}. Задание: Задание ${MEMORY_TURNS + 2}`);
  });
});

describe("хранение чата", () => {
  it("по домену: сохранил — загрузил; хвост ленты и длинные тексты обрезаны", async () => {
    const entries = Array.from({ length: STORED_ENTRIES_LIMIT + 10 }, (_, i) => ({
      id: i,
      kind: "note",
      text: i === STORED_ENTRIES_LIMIT + 9 ? "x".repeat(10_000) : `шаг ${i}`,
    }));
    await saveSession("admin.a", { sessionId: "chat-1", entries, turns: [turn("Раз")] });
    const loaded = await loadSession<(typeof entries)[number]>("admin.a");
    expect(loaded?.sessionId).toBe("chat-1");
    expect(loaded?.entries).toHaveLength(STORED_ENTRIES_LIMIT);
    expect(loaded?.entries[0]!.id).toBe(10);
    expect(loaded?.entries.at(-1)!.text.length).toBeLessThan(4100);
    expect(loaded?.turns).toHaveLength(1);
    expect(await loadSession("admin.b")).toBeNull();
  });
});

describe("чат из истории графика", () => {
  const history = (extra: Partial<AgentSessionTurn>): AgentSessionTurn => ({
    run_id: "r",
    goal: "Задание",
    answer: null,
    error: null,
    status: "done",
    steps: 0,
    at: "2026-11-03 10:00:00",
    created: [],
    saved: [],
    ...extra,
  });

  it("задание, пометка о шагах, итог; оборванный — ошибкой с задачами", () => {
    const entries = entriesFromHistory([
      history({ goal: "Создай", answer: "- Готово", steps: 5 }),
      history({
        goal: "Поправь",
        status: "failed",
        saved: [{ id: "537", name: "Лихорадка" }],
      }),
    ]);
    expect(entries).toEqual([
      { kind: "goal", text: "Создай" },
      {
        kind: "note",
        text: "Шагов: 5. Подробный ход работы хранится только в браузере, где шёл чат",
      },
      { kind: "answer", text: "- Готово" },
      { kind: "goal", text: "Поправь" },
      { kind: "error", text: "Запуск не завершён" },
      { kind: "note", text: "По заданию сохранены правки: #537 «Лихорадка»" },
    ]);
  });

  it("память из истории: сохранённые задачи без списка полей", () => {
    const turns = turnsFromHistory([history({ saved: [{ id: "537", name: "" }], answer: "ok" })]);
    expect(turns[0]!.saved).toEqual([{ id: "537", fields: [] }]);
    expect(sessionMemory(turns)).toContain("Сохранены правки: #537");
  });
});
