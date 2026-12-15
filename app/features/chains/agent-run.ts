/**
 * Запуск агента: шаг модели → инструменты в расширении → следующий шаг, пока модель не ответит текстом.
 * Лента для панели — без UI, чтобы панель и цикл не тянули друг друга.
 */
import { create } from "zustand";

import { loadCountriesData } from "@/features/task-form/country-selector";
import { errorMessage } from "@/lib/auth/errors";
import { loadConditionsSchema } from "@/lib/conditions-schema";
import { loadTaskMeta } from "@/lib/meta";
import { getGraphicProjectForDomain } from "@/lib/storage";

import {
  type AgentMessage,
  type AgentRunStatus,
  agentStep,
  agentSummarize,
  finishAgentRun,
  getAgentSession,
} from "./agent-api";
import {
  type AgentAnswer,
  type AgentContext,
  type AgentQuestion,
  type AgentQuestionOption,
  type CreatedByAgent,
  AGENT_TOOLS,
  describeToolCall,
  runAgentTool,
} from "./agent-tools";
import {
  type AgentTurn,
  entriesFromHistory,
  loadSession,
  newSessionId,
  saveSession,
  sessionMemory,
  turnsFromHistory,
} from "./agent-session";
import { useChainsStore } from "./store";

/** Предел шагов: пакет из 10–15 задач укладывается с запасом, зацикливание — нет. */
export const MAX_STEPS = 80;
/** Ответ инструмента в историю — справочник условий не должен съесть окно модели. */
const TOOL_RESULT_LIMIT = 40_000;
/**
 * Каждый шаг отправляет историю целиком, поэтому длинные ответы инструментов, которые больше не
 * нужны, заменяются короткой пометкой:
 * - справочные (их можно запросить снова) — когда старше последних шагов модели;
 * - состояние задачи (get_draft, list_drafts) — только когда ниже есть более свежий ответ о том же.
 *   На прочитанном состоянии агент строит правки: убери его раньше — и в истории окажутся
 *   значения, «взявшиеся ниоткуда».
 * Пометка всегда одинаковая, поэтому начало истории не меняется от шага к шагу и кэшируется у провайдера.
 */
const KEEP_RECENT_STEPS = 2;
const STALE_RESULT_LIMIT = 1_500;
const REFERENCE_TOOLS: ReadonlySet<string> = new Set([
  "get_reference",
  "find_options",
  "search_docs",
  "read_doc",
  "find_examples",
  "list_packages",
  "list_templates",
]);
const STATE_TOOLS: ReadonlySet<string> = new Set(["get_draft", "list_drafts"]);
/**
 * Заполнение окна контекста, при котором история сжимается в сводку. С запасом: следующий шаг
 * добавит ответы инструментов, а сводке самой нужно место.
 */
export const COMPACT_AT = 0.7;
const DEFAULT_CONTEXT_LENGTH = 128_000;

export type AgentEntry =
  | { id: number; kind: "goal" | "thought" | "answer" | "error" | "note"; text: string }
  | {
      id: number;
      kind: "tool";
      text: string;
      status: "running" | "ok" | "error";
      detail?: string;
      /** Задача, на которую можно перейти из ленты (создана или правится). */
      taskId?: string;
    }
  | {
      id: number;
      /** Вопрос агента пользователю: запуск ждёт ответа. */
      kind: "question";
      text: string;
      options: AgentQuestionOption[];
      status: "waiting" | "answered" | "cancelled";
      answer?: string;
      taskId?: string;
    };

type NewEntry = AgentEntry extends infer E ? (E extends AgentEntry ? Omit<E, "id"> : never) : never;

export interface AgentContextUsage {
  /** Токены последнего шага (запрос + ответ) или оценка после сжатия. */
  used: number;
  limit: number;
  /** Сколько раз история сжималась в этом запуске. */
  compactions: number;
}

interface AgentPanelState {
  open: boolean;
  /** Заполнение окна контекста модели; null — запуска ещё не было. */
  context: AgentContextUsage | null;
  /** История сейчас сжимается в сводку. */
  compacting: boolean;
  /** Панель в DOM: после закрытия остаётся, пока не доиграет анимация ухода. */
  shown: boolean;
  running: boolean;
  stopRequested: boolean;
  entries: AgentEntry[];
  /** Созданные за последний запуск — сводка под лентой. */
  created: CreatedByAgent[];
  /** Чат: запуски одной ленты — одна сессия; turns — итоги прошлых заданий для памяти агента. */
  sessionId: string;
  turns: AgentTurn[];
  /** Текст в поле ввода: его подставляют и подсказки пустого чата. */
  draft: string;
  /** id строки ленты с вопросом, на который агент ждёт ответа; null — не ждёт. */
  waitingQuestion: number | null;
  setDraft: (draft: string) => void;
  toggle: () => void;
  close: () => void;
  exited: () => void;
  /** Новый чат: лента и память агента с чистого листа. */
  newChat: () => void;
  requestStop: () => void;
}

let nextId = 1;

export const useAgentPanel = create<AgentPanelState>((set) => ({
  open: false,
  context: null,
  compacting: false,
  shown: false,
  running: false,
  stopRequested: false,
  entries: [],
  created: [],
  sessionId: newSessionId(),
  turns: [],
  draft: "",
  waitingQuestion: null,
  setDraft: (draft) => set({ draft }),
  toggle: () => set((s) => (s.open ? { open: false } : { open: true, shown: true })),
  close: () => set({ open: false }),
  exited: () => set((s) => (s.open ? {} : { shown: false })),
  newChat: () =>
    set((s) =>
      s.running
        ? {}
        : { entries: [], created: [], context: null, turns: [], sessionId: newSessionId() },
    ),
  requestStop: () => {
    set((s) => (s.running ? { stopRequested: true } : {}));
    // Агент ждёт ответа — без отмены вопроса «Стоп» не сработал бы никогда.
    settleQuestion({ answer: "", option: null, cancelled: true });
  },
}));

// ---------------------------------------------------------------------------
// Чат переживает перезагрузку страницы: лента и итоги заданий — в chrome.storage по домену
// ---------------------------------------------------------------------------

/** Домен, в чат которого пишется лента; пусто — чат ещё не загружен, сохранять нечего. */
let sessionDomain = "";
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const SAVE_DELAY_MS = 600;

/** Шаг или вопрос, которые шли при перезагрузке страницы, не закончатся — в ленте они прерваны. */
export function restoreEntries(entries: AgentEntry[]): AgentEntry[] {
  return entries.map((entry) => {
    if (entry.kind === "tool" && entry.status === "running") {
      return { ...entry, status: "error", detail: "Прервано: страница перезагружена" };
    }
    if (entry.kind === "question" && entry.status === "waiting") {
      return { ...entry, status: "cancelled", answer: "Без ответа: страница перезагружена" };
    }
    return entry;
  });
}

// ---------------------------------------------------------------------------
// Вопрос пользователю: запуск ждёт, пока он выберет вариант или ответит своими словами
// ---------------------------------------------------------------------------

let pendingAnswer: ((answer: AgentAnswer) => void) | null = null;

function settleQuestion(answer: AgentAnswer): void {
  const resolve = pendingAnswer;
  pendingAnswer = null;
  resolve?.(answer);
}

/** Ответ из ленты (кнопка варианта) или из поля ввода (свой ответ). */
export function answerQuestion(answer: string, option: string | null = null): void {
  if (!pendingAnswer || !answer.trim()) return;
  settleQuestion({ answer: answer.trim(), option });
}

function askUser(question: AgentQuestion): Promise<AgentAnswer> {
  settleQuestion({ answer: "", option: null, cancelled: true });
  const id = push({
    kind: "question",
    text: question.question,
    options: question.options,
    status: "waiting",
    ...(question.taskId ? { taskId: question.taskId } : {}),
  });
  useAgentPanel.setState({ waitingQuestion: id, open: true, shown: true });
  return new Promise((resolve) => {
    pendingAnswer = (answer) => {
      useAgentPanel.setState((s) => ({
        waitingQuestion: null,
        entries: s.entries.map((e) =>
          e.id === id && e.kind === "question"
            ? {
                ...e,
                status: answer.cancelled ? "cancelled" : "answered",
                answer: answer.cancelled ? "Без ответа: агент остановлен" : answer.answer,
              }
            : e,
        ),
      }));
      resolve(answer);
    };
  });
}

/** Чат домена из хранилища (или новый). Во время запуска не переключается — тот допишет свой. */
export async function openSession(domain: string): Promise<void> {
  // Без домена чата нет: лента остаётся как есть (канва ещё не выбрана, витрина)
  if (!domain || useAgentPanel.getState().running) return;
  sessionDomain = "";
  const stored = await loadSession<AgentEntry>(domain);
  if (useAgentPanel.getState().running) return;
  const entries = restoreEntries(stored?.entries ?? []);
  for (const entry of entries) nextId = Math.max(nextId, entry.id + 1);
  useAgentPanel.setState({
    sessionId: stored?.sessionId ?? newSessionId(),
    entries,
    turns: stored?.turns ?? [],
    created: [],
    context: null,
  });
  sessionDomain = domain;
}

/**
 * Чат из истории: задания и итоги — в ленту, итоги — в память агента; дальше чат продолжается
 * с тем же session_id. Шагов в нём нет — они хранились только в браузере.
 */
export async function openHistorySession(sessionId: string): Promise<void> {
  if (useAgentPanel.getState().running) return;
  const session = await getAgentSession(sessionId);
  if (useAgentPanel.getState().running) return;
  const entries = entriesFromHistory(session.turns).map(
    (entry) => ({ ...entry, id: nextId++ }) as AgentEntry,
  );
  useAgentPanel.setState({
    sessionId: session.session_id,
    entries,
    turns: turnsFromHistory(session.turns),
    created: [],
    context: null,
  });
}

useAgentPanel.subscribe((state, prev) => {
  if (!sessionDomain) return;
  if (
    state.entries === prev.entries &&
    state.turns === prev.turns &&
    state.sessionId === prev.sessionId
  ) {
    return;
  }
  const domain = sessionDomain;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const { sessionId, entries, turns } = useAgentPanel.getState();
    void saveSession(domain, { sessionId, entries, turns });
  }, SAVE_DELAY_MS);
});

function push(entry: NewEntry): number {
  const id = nextId++;
  useAgentPanel.setState((s) => ({ entries: [...s.entries, { ...entry, id } as AgentEntry] }));
  return id;
}

function patchTool(id: number, patch: Partial<Extract<AgentEntry, { kind: "tool" }>>) {
  useAgentPanel.setState((s) => ({
    entries: s.entries.map((e) => (e.id === id && e.kind === "tool" ? { ...e, ...patch } : e)),
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseToolArgs(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw || "{}");
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export function toolResultText(result: unknown): string {
  const text = JSON.stringify(result ?? null);
  return text.length > TOOL_RESULT_LIMIT
    ? `${text.slice(0, TOOL_RESULT_LIMIT)}… [обрезано: уточните запрос]`
    : text;
}

/** О чём ответ: get_draft — о конкретной задаче, list_drafts — о канве целиком. */
function stateKey(name: string, rawArgs: string): string {
  if (name !== "get_draft") return name;
  return `${name}:${String(parseToolArgs(rawArgs)?.id ?? "")}`;
}

export function compactHistory(messages: AgentMessage[]): AgentMessage[] {
  const steps = messages.flatMap((m, i) => (m.role === "assistant" ? [i] : []));
  const cutoff = steps.length > KEEP_RECENT_STEPS ? steps[steps.length - KEEP_RECENT_STEPS]! : -1;
  const calls = new Map<string, { name: string; key: string }>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const call of m.tool_calls ?? []) {
      const name = call.function.name;
      calls.set(call.id, { name, key: stateKey(name, call.function.arguments) });
    }
  }
  const lastStateAt = new Map<string, number>();
  messages.forEach((m, i) => {
    const call = m.role === "tool" ? calls.get(m.tool_call_id) : undefined;
    if (call && STATE_TOOLS.has(call.name)) lastStateAt.set(call.key, i);
  });
  return messages.map((m, i) => {
    if (m.role !== "tool" || m.content.length <= STALE_RESULT_LIMIT) return m;
    const call = calls.get(m.tool_call_id);
    if (!call) return m;
    let omitted: string | null = null;
    if (REFERENCE_TOOLS.has(call.name) && i <= cutoff) {
      omitted =
        `Ответ ${call.name} (${m.content.length} симв.) ты уже получил и учёл; он убран из истории ` +
        `для экономии. Нужен снова — вызови инструмент ещё раз.`;
    } else if (STATE_TOOLS.has(call.name) && (lastStateAt.get(call.key) ?? i) > i) {
      omitted =
        `Ответ ${call.name} (${m.content.length} симв.) ты уже получил и учёл; ниже есть более ` +
        `свежий ответ о том же — он актуален.`;
    }
    return omitted ? { ...m, content: JSON.stringify({ omitted }) } : m;
  });
}

/** Грубая оценка токенов (≈3,5 символа на токен) — пока бэк не вернул точное число. */
export function estimateTokens(messages: AgentMessage[]): number {
  return Math.ceil(JSON.stringify(messages).length / 3.5);
}

/**
 * История после сжатия: задача пользователя и сводка одним сообщением, затем последний шаг модели
 * с ответами инструментов целиком — с него работа продолжается. Ничего из сделанного не теряется:
 * факты — в сводке, задачи — на канве и в админке, ответы инструментов можно запросить снова.
 */
export function rebuildHistory(
  firstMessage: string,
  summary: string,
  messages: AgentMessage[],
): AgentMessage[] {
  let lastStep = -1;
  messages.forEach((m, i) => {
    if (m.role === "assistant") lastStep = i;
  });
  return [
    {
      role: "user",
      content:
        `${firstMessage}\n\nСВОДКА ПРЕДЫДУЩЕЙ РАБОТЫ — история сжата, чтобы освободить контекст. ` +
        `Ответы инструментов из прошлых шагов можно запросить снова.\n\n${summary}`,
    },
    ...(lastStep >= 0 ? messages.slice(lastStep) : []),
  ];
}

/** Итог вызова для ленты: успех, отказ инструмента или ошибка схемы. */
export function toolOutcome(
  name: string,
  result: unknown,
): Pick<Extract<AgentEntry, { kind: "tool" }>, "status" | "detail" | "taskId"> {
  if (!isRecord(result)) return { status: "ok" };
  if (Array.isArray(result.errors) && result.errors.length && result.ok === false) {
    return { status: "error", detail: result.errors.map(String).join("; ") };
  }
  if (name === "ask_user") {
    return result.cancelled
      ? { status: "error", detail: "Без ответа" }
      : { status: "ok", detail: `Ответ: ${String(result.answer ?? "")}` };
  }
  if (
    name === "save_draft_on_backend" &&
    result.ok === true &&
    Array.isArray(result.saved_fields)
  ) {
    return { status: "ok", detail: `Сохранено на бэке: ${result.saved_fields.join(", ")}` };
  }
  if (name === "create_draft_on_backend" && result.ph_backend_id) {
    const id = String(result.ph_backend_id);
    return { status: "ok", detail: `Создана #${id} (черновик)`, taskId: id };
  }
  if (typeof result.warning === "string") return { status: "error", detail: result.warning };
  if (Array.isArray(result.rejected) && result.rejected.length) {
    return { status: "error", detail: result.rejected.map(String).join("; ") };
  }
  return { status: "ok" };
}

function firstMessage(goal: string, ctx: AgentContext, memory: string): string {
  const scope = ctx.scope
    ? `только выделенные задачи: ${[...ctx.scope].join(", ")}`
    : "все черновики на канве (локальные и на бэке в статусе draft)";
  return [
    ...(memory ? [memory, ""] : []),
    `Задача от пользователя: ${goal}`,
    `Админка PromoHub: ${ctx.domain}. Сегодня ${new Date().toISOString().slice(0, 10)}.`,
    `Область работы: ${scope}.`,
  ].join("\n");
}

function newRunId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return `run_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Окно почти заполнено, а работа не закончена: история заменяется сводкой хода работы и последним
 * шагом. Не вышло — продолжаем с полной историей (старые ответы инструментов уже сжаты пометками).
 */
async function compactRun(
  runId: string,
  opening: string,
  messages: AgentMessage[],
  usage: AgentContextUsage,
): Promise<boolean> {
  const percent = Math.round((usage.used / usage.limit) * 100);
  push({ kind: "note", text: `Контекст заполнен на ${percent}% — сжимаю историю в сводку` });
  useAgentPanel.setState({ compacting: true });
  try {
    const summary = await agentSummarize(runId, compactHistory(messages));
    const before = messages.length;
    messages.splice(0, messages.length, ...rebuildHistory(opening, summary, messages));
    useAgentPanel.setState({
      context: {
        used: estimateTokens(messages),
        limit: usage.limit,
        compactions: usage.compactions + 1,
      },
    });
    push({
      kind: "note",
      text: `История сжата: ${before} → ${messages.length} сообщений, сделанное — в сводке`,
    });
    return true;
  } catch (err) {
    push({
      kind: "error",
      text: `Не удалось сжать историю (${errorMessage(err)}) — продолжаю с полной`,
    });
    return false;
  } finally {
    useAgentPanel.setState({ compacting: false });
  }
}

export async function runAgent({
  goal,
  ensureAuthenticated,
}: {
  goal: string;
  ensureAuthenticated: AgentContext["ensureAuthenticated"];
}): Promise<void> {
  const text = goal.trim();
  if (!text || useAgentPanel.getState().running) return;
  const store = useChainsStore.getState();
  const domain = store.domain;
  push({ kind: "goal", text });
  if (!domain) {
    push({ kind: "error", text: "Не выбран домен админки PromoHub" });
    return;
  }

  // Выделение — область работы целиком: читать можно любые выделенные задачи. Менять агент
  // всё равно может только черновики — это проверяют сами инструменты правки.
  const selected = store.selectedIds.filter((id) => store.canvas[id]);
  const draftsInSelection = selected.filter((id) => {
    const card = store.canvas[id]!;
    if (card.localOnly) return true;
    return String(card.full?.state ?? store.catalog[id]?.state ?? "").toLowerCase() === "draft";
  }).length;
  const runId = newRunId();
  useAgentPanel.setState({ running: true, stopRequested: false, created: [], context: null });
  if (selected.length) {
    push({
      kind: "note",
      text: `Работаю только с выделенными задачами: ${selected.length} (черновиков среди них: ${draftsInSelection})`,
    });
  }

  let status: AgentRunStatus = "failed";
  let summary: string | null = null;
  let error: string | null = null;
  const { sessionId, turns } = useAgentPanel.getState();
  const saved: AgentTurn["saved"] = [];
  try {
    // Справочники — для подстановок (тег, бонусы) и ответов get_reference; без них агент скажет, чего нет.
    const [meta, conditionsSchema, countries, projectCode] = await Promise.all([
      loadTaskMeta(domain).catch(() => null),
      loadConditionsSchema(domain).catch(() => null),
      loadCountriesData(domain).catch(() => null),
      // Для журнала запусков; бэк предпочитает проект, у которого в «Проектах» указан этот домен.
      getGraphicProjectForDomain(domain).catch(() => ""),
    ]);
    const ctx: AgentContext = {
      runId,
      domain,
      refs: { meta, conditionsSchema, countries },
      scope: selected.length ? new Set(selected) : null,
      ensureAuthenticated,
      onCreated: (entry) => useAgentPanel.setState((s) => ({ created: [...s.created, entry] })),
      backendDrafts: new Map(),
      createdBriefs: new Map(),
      readCache: new Map(),
      askUser,
    };
    const opening = firstMessage(text, ctx, sessionMemory(turns));
    const messages: AgentMessage[] = [{ role: "user", content: opening }];
    let compactFailed = false;

    for (let step = 0; ; step++) {
      if (useAgentPanel.getState().stopRequested) {
        status = "stopped";
        push({ kind: "note", text: "Остановлено по запросу" });
        break;
      }
      if (step >= MAX_STEPS) {
        error = `Агент не уложился в ${MAX_STEPS} шагов`;
        push({ kind: "error", text: `${error} — остановлен` });
        break;
      }
      const usage = useAgentPanel.getState().context;
      if (
        usage &&
        !compactFailed &&
        usage.used / usage.limit >= COMPACT_AT &&
        messages.some((m) => m.role === "assistant")
      ) {
        compactFailed = !(await compactRun(runId, opening, messages, usage));
      }
      const reply = await agentStep({
        run_id: runId,
        session_id: sessionId,
        domain,
        project_code: projectCode || null,
        goal: text,
        messages: compactHistory(messages),
        tools: AGENT_TOOLS,
      });
      messages.push(reply.message);
      const used = reply.usage.prompt_tokens + reply.usage.completion_tokens;
      useAgentPanel.setState((s) => ({
        context: {
          used: used || estimateTokens(messages),
          limit: reply.context_length || DEFAULT_CONTEXT_LENGTH,
          compactions: s.context?.compactions ?? 0,
        },
      }));
      const calls = reply.message.tool_calls ?? [];
      if (!calls.length) {
        summary = reply.message.content ?? "";
        push({ kind: "answer", text: summary || "Готово" });
        status = "done";
        break;
      }
      if (reply.message.content) push({ kind: "thought", text: reply.message.content });

      // На каждый вызов — ответ в историю, иначе следующий шаг модель не примет.
      for (const call of calls) {
        const name = call.function.name;
        const args = parseToolArgs(call.function.arguments);
        const entryId = push({
          kind: "tool",
          text: describeToolCall(name, args ?? {}),
          status: "running",
          ...(typeof args?.id === "string" ? { taskId: args.id } : {}),
        });
        let result: unknown;
        if (!args) {
          result = { error: "Аргументы — не объект JSON" };
          patchTool(entryId, { status: "error", detail: "Модель прислала неверные аргументы" });
        } else {
          try {
            result = await runAgentTool(ctx, name, args);
            if (
              name === "save_draft_on_backend" &&
              isRecord(result) &&
              result.ok === true &&
              Array.isArray(result.saved_fields)
            ) {
              saved.push({ id: String(result.id), fields: result.saved_fields.map(String) });
            }
            const outcome = toolOutcome(name, result);
            patchTool(entryId, {
              ...outcome,
              // Черновик после создания получил настоящий id — ссылка ведёт на него.
              taskId: outcome.taskId ?? (typeof args.id === "string" ? args.id : undefined),
            });
          } catch (err) {
            result = { error: errorMessage(err) };
            patchTool(entryId, { status: "error", detail: errorMessage(err) });
          }
        }
        messages.push({ role: "tool", tool_call_id: call.id, content: toolResultText(result) });
      }
    }
  } catch (err) {
    error = errorMessage(err);
    push({ kind: "error", text: error });
  } finally {
    settleQuestion({ answer: "", option: null, cancelled: true });
    // Итог задания — в память чата: следующий запуск поймёт уточнения пользователя.
    const turn: AgentTurn = {
      goal: text,
      answer: summary ?? error,
      status,
      created: useAgentPanel.getState().created.map(({ id, name }) => ({ id, name })),
      saved,
      at: new Date().toISOString(),
    };
    useAgentPanel.setState((s) =>
      s.sessionId === sessionId
        ? { running: false, stopRequested: false, turns: [...s.turns, turn] }
        : { running: false, stopRequested: false },
    );
    void finishAgentRun(runId, status, summary, error);
  }
}
