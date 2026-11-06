import { describe, expect, it } from "vitest";

import type { AgentEntry } from "@/features/chains/agent-run";
import { actionsWord, groupFeed, workStats } from "@/features/chains/feed-groups";

let id = 0;
const goal = (text: string): AgentEntry => ({ id: ++id, kind: "goal", text });
const thought = (text: string): AgentEntry => ({ id: ++id, kind: "thought", text });
const note = (text: string): AgentEntry => ({ id: ++id, kind: "note", text });
const answer = (text: string): AgentEntry => ({ id: ++id, kind: "answer", text });
const error = (text: string): AgentEntry => ({ id: ++id, kind: "error", text });
const tool = (status: "running" | "ok" | "error"): AgentEntry => ({
  id: ++id,
  kind: "tool",
  text: "Изучаю",
  status,
});

describe("лента агента блоками", () => {
  it("шаги работы между заданием и ответом — один блок; задание, ответ и ошибки — отдельно", () => {
    const entries = [
      goal("Создай"),
      note("Работаю только с выделенными"),
      thought("Посмотрю черновики"),
      tool("ok"),
      tool("error"),
      answer("- Готово"),
      goal("Ещё"),
      tool("ok"),
      error("OpenRouter вернул 500"),
    ];
    const items = groupFeed(entries);
    expect(
      items.map((item) => (item.type === "work" ? `work:${item.entries.length}` : item.entry.kind)),
    ).toEqual(["goal", "work:4", "answer", "goal", "work:1", "error"]);
    // id блока — id первого шага, пока блок растёт
    const work = items[1]!;
    expect(work.type === "work" && work.id).toBe(entries[1]!.id);
  });

  it("счётчики блока и склонение", () => {
    expect(workStats([thought("x"), tool("ok"), tool("error"), tool("running")])).toEqual({
      actions: 3,
      failed: 1,
      running: true,
    });
    expect([1, 3, 5, 11, 22, 25].map(actionsWord)).toEqual([
      "1 действие",
      "3 действия",
      "5 действий",
      "11 действий",
      "22 действия",
      "25 действий",
    ]);
  });
});
