/**
 * Панель агента в витрине: чат на демо-данных — задание, ход работы с ошибкой админки, ответ,
 * созданные задачи. Открывается и отдельно по #agent (для скриншотов).
 */
import { AuthProvider } from "@/features/auth/AuthModal";
import { AgentPanel, useAgentPanel } from "@/features/chains/AgentPanel";
import type { AgentEntry } from "@/features/chains/agent-run";

const ERROR_422 = `HTTP 422: ${JSON.stringify({
  conditions: [
    {
      label: "Страна в профиле",
      name: "profile_country",
      collection: Array.from({ length: 40 }, (_, i) => ({ id: `C${i}`, name: `Страна ${i}` })),
      errors: ["Список не может быть пустым"],
    },
  ],
})}`;

const DEMO_ENTRIES: AgentEntry[] = [
  { id: 9001, kind: "goal", text: "Убери из таргетинга ограничения по странам для этой таски" },
  { id: 9002, kind: "thought", text: "Посмотрю задачу и её таргетинг" },
  {
    id: 9003,
    kind: "tool",
    text: "Изучаю «Золотая лихорадка LEGEND SEASON 3»",
    status: "ok",
    taskId: "1454",
  },
  { id: 9004, kind: "tool", text: "Справочник: conditions · profile_country", status: "ok" },
  {
    id: 9005,
    kind: "tool",
    text: "Правлю «Золотая лихорадка LEGEND SEASON 3»: conditions",
    status: "ok",
  },
  {
    id: 9006,
    kind: "tool",
    text: "Сохраняю правки на бэке «Золотая лихорадка LEGEND SEASON 3»",
    status: "error",
    detail: ERROR_422,
  },
  {
    id: 9007,
    kind: "tool",
    text: "Сохраняю правки на бэке «Золотая лихорадка LEGEND SEASON 3»",
    status: "ok",
    detail: "Сохранено на бэке: conditions",
  },
  {
    id: 9008,
    kind: "answer",
    text: [
      "Задача #1454 обновлена и сохранена в статусе draft.",
      "",
      "- Из таргетинга убраны условия по стране: `profile_country` BR (включая) и KZ, PE (исключая).",
      "- Флаги исключения fraud, gambling_addict, no_bonus, no_bonus_sport оставлены.",
      "",
      "Что проверить человеку: `available_from` уже в прошлом — окно начнётся сразу.",
      "",
      "Активные задачи SEASON 8 — проверено 4 из 4:",
      "| Задача | Награда | Старт | Таргетинг |",
      "|---|---|---|---|",
      "| #1476 На донышке HERO | 20 pts | 31.10 23:59 | 4 флага, группы: VIP |",
      "| #1493 Раз деп, два деп LOW | 10 pts | 31.10 23:59 | 4 флага |",
      "| #1510 Властелин банка LEGEND | 50 pts | 31.10 23:59 | **нет no_bonus** |",
      "| #1511 Разбил копилку | 10 pts | 31.10 23:59 | 4 флага |",
    ].join("\n"),
  },
];

const QUESTION_ENTRIES: AgentEntry[] = [
  DEMO_ENTRIES[0]!,
  { id: 9102, kind: "tool", text: "Изучаю «Хет-трик Тест»", status: "ok", taskId: "1454" },
  { id: 9103, kind: "tool", text: "Спрашиваю вас", status: "running" },
  {
    id: 9104,
    kind: "question",
    status: "waiting",
    taskId: "1454",
    text:
      "#1454 «Хет-трик Тест»: в поле брифа **минимальная ставка 50 €**, а в описании — " +
      "«3 ставки **на общую сумму от 150 €**». Для игрока это разное: 140 + 5 + 5 € пройдёт " +
      "только по описанию. Как настроить?",
    options: [
      { id: "field", label: "Оставить как в поле брифа: каждая ставка от 50 €" },
      { id: "text", label: "Как в описании: сумма ставок от 150 €" },
      { id: "both", label: "И то и другое: каждая от 50 € и сумма от 150 €" },
    ],
  },
];

let seeded = false;

/** Демо-чат кладётся в состояние панели один раз — до первого рендера витрины. */
export function seedAgentDemo(): void {
  if (seeded) return;
  seeded = true;
  // #agent-empty — пустой чат с подсказками, #agent-question — агент ждёт решения
  const empty = location.hash === "#agent-empty";
  const question = location.hash === "#agent-question";
  useAgentPanel.setState({
    open: true,
    shown: true,
    running: question,
    waitingQuestion: question ? 9104 : null,
    entries: empty ? [] : question ? QUESTION_ENTRIES : DEMO_ENTRIES,
    created:
      empty || question
        ? []
        : [{ localId: "local_x", id: "1456", name: "Цепочка: ставки на спорт" }],
    context: empty ? null : { used: 61_000, limit: 128_000, compactions: 0 },
  });
}

export function AgentPanelDemo() {
  return (
    <AuthProvider>
      <div className="h-[760px] w-fit">
        <AgentPanel onFocusNode={() => {}} />
      </div>
    </AuthProvider>
  );
}
