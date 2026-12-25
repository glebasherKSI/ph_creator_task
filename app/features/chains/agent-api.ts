/**
 * Шаги агента через бэк Promo Graphic: он добавляет инструкции и передаёт историю в OpenRouter.
 * Формат сообщений — OpenAI chat completions с tools; инструменты выполняет расширение.
 */
import { errorMessage } from "@/lib/auth/errors";
import { graphicApiGet, graphicApiPost, graphicApiPut } from "@/lib/graphic-api";

const STEP_TIMEOUT_MS = 150_000;

/**
 * Запрос к модели с одним повтором, если ответил шлюз (nginx), а не бэк: код без пояснения.
 * Повтор безопасен: шаг ничего не меняет, инструменты выполняет расширение после ответа.
 */
async function postToModel(path: string, body: unknown): Promise<unknown> {
  try {
    return await graphicApiPost(path, body, STEP_TIMEOUT_MS);
  } catch (err) {
    if (!/^HTTP 50[234]$/.test(errorMessage(err))) throw err;
    return graphicApiPost(path, body, STEP_TIMEOUT_MS);
  }
}

export interface AgentToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type AgentMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: AgentToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface AgentToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface AgentStepReply {
  message: Extract<AgentMessage, { role: "assistant" }>;
  model: string;
  finish_reason: string | null;
  /** Сколько токенов занял шаг: запрос (вся история) и ответ. */
  usage: { prompt_tokens: number; completion_tokens: number };
  /** Окно контекста модели в токенах; 0 — бэк не знает. */
  context_length: number;
}

export async function agentStep(request: {
  run_id: string;
  /** Чат панели: запуски одного чата — одна сессия. */
  session_id: string;
  domain: string;
  project_code: string | null;
  goal: string;
  messages: AgentMessage[];
  tools: AgentToolDef[];
}): Promise<AgentStepReply> {
  const data = (await postToModel(
    "/api/promohub-planner/agent/step",
    request,
  )) as Partial<AgentStepReply> | null;
  if (data?.message?.role !== "assistant") throw new Error("Агент не вернул ответ");
  return {
    message: {
      role: "assistant",
      content: data.message.content ?? null,
      ...(data.message.tool_calls?.length ? { tool_calls: data.message.tool_calls } : {}),
    },
    model: String(data.model ?? ""),
    finish_reason: data.finish_reason ?? null,
    usage: {
      prompt_tokens: Number(data.usage?.prompt_tokens) || 0,
      completion_tokens: Number(data.usage?.completion_tokens) || 0,
    },
    context_length: Number(data.context_length) || 0,
  };
}

/** Сводка хода работы: модель пересказывает историю, чтобы продолжить с ней в чистом окне. */
export async function agentSummarize(runId: string, messages: AgentMessage[]): Promise<string> {
  const data = (await postToModel("/api/promohub-planner/agent/summarize", {
    run_id: runId,
    messages,
  })) as { summary?: unknown } | null;
  const summary = String(data?.summary ?? "").trim();
  if (!summary) throw new Error("Сводка не получена");
  return summary;
}

export type AgentRunStatus = "done" | "stopped" | "failed";

/** Чат в истории: заголовок — первое задание. */
export interface AgentSessionItem {
  session_id: string;
  domain: string | null;
  title: string;
  runs: number;
  created: number;
  last_status: AgentRunStatus;
  started_at: string | null;
  updated_at: string | null;
}

export interface AgentSessionTask {
  id: string;
  name: string;
}

/** Задание чата, как его хранит журнал графика: без шагов — только итог и задачи. */
export interface AgentSessionTurn {
  run_id: string;
  goal: string;
  answer: string | null;
  error: string | null;
  status: AgentRunStatus;
  steps: number;
  at: string | null;
  created: AgentSessionTask[];
  saved: AgentSessionTask[];
}

export async function listAgentSessions(domain: string): Promise<AgentSessionItem[]> {
  const data = (await graphicApiGet("/api/promohub-planner/agent/sessions", { domain })) as {
    items?: AgentSessionItem[];
  } | null;
  return Array.isArray(data?.items) ? data.items : [];
}

export async function getAgentSession(
  sessionId: string,
): Promise<{ session_id: string; domain: string | null; turns: AgentSessionTurn[] }> {
  const data = (await graphicApiGet(
    `/api/promohub-planner/agent/sessions/${encodeURIComponent(sessionId)}`,
  )) as { session_id?: string; domain?: string | null; turns?: AgentSessionTurn[] } | null;
  return {
    session_id: String(data?.session_id ?? sessionId),
    domain: data?.domain ?? null,
    turns: Array.isArray(data?.turns) ? data.turns : [],
  };
}

/** Итог запуска в журнал графика; сбой записи работу не прерывает. */
export async function finishAgentRun(
  runId: string,
  status: AgentRunStatus,
  summary: string | null,
  error: string | null = null,
): Promise<void> {
  try {
    await graphicApiPut(`/api/promohub-planner/agent/runs/${encodeURIComponent(runId)}`, {
      status,
      summary,
      error,
    });
  } catch (err) {
    console.warn("[agent] итог запуска не записан:", err);
  }
}
