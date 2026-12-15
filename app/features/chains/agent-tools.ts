/**
 * Инструменты агента — обёртки над теми же функциями, что вызывает интерфейс: открыть пакет,
 * посмотреть и поправить черновик, сохранить его на бэк. Агенту доступны локальные черновики
 * (карточки local_…, на бэк уходят в статусе draft) и задачи на бэке в статусе draft: их правки
 * копятся в рабочей копии запуска и уходят PATCH-ем по save_draft_on_backend.
 */
import { toApiAction, toEditorFields } from "@/features/task-form/actions-builder";
import type { CountriesData } from "@/features/task-form/country-selector";
import { SECTION_TITLES, groupPlannerHints } from "@/features/task-form/task-form";
import {
  ACTION_TYPES,
  buildActionFieldOptionsFromConditionsSchema,
  getActionDef,
} from "@/lib/actions-schema";
import { errorMessage } from "@/lib/auth/errors";
import type { ParsedConditionsSchema } from "@/lib/conditions-schema";
import { searchGames } from "@/lib/games-api";
import { graphicApiGet } from "@/lib/graphic-api";
import {
  actionTypeLabel,
  categoryLabel,
  eventLabel,
  notificationEventLabel,
  priorityLabel,
  typeLabel,
} from "@/lib/labels-ru";
import type { ParsedTaskMeta } from "@/lib/meta";
import { getDomainCanvasTemplates } from "@/lib/storage";
import { createTask, fetchTask, updateTask } from "@/lib/task-api";
import { logTaskEvent } from "@/lib/task-events";
import { validateTaskPayload } from "@/lib/task-schema";
import { SEQUENCE_TASK_TYPE } from "@/lib/constants";
import { mapPlannerTaskToDraft } from "@/lib/graphic-task-map";
import {
  SEQUENCE_FIELD_OVERRIDES,
  buildPatchPayload,
  getGamificationTasksCondition,
  isSequenceType,
} from "@/lib/tasks";
import type { Condition, GamificationTask, TaskAction, TaskLike } from "@/lib/types";

import type { AgentToolDef } from "./agent-api";
import { applyDraftCreated, buildDraftPayload } from "./draft-pipeline";
import { type GraphState, mergeGamificationTasks } from "./graph";
import { extractPackages, packageSubtitle } from "./packages";
import { openPackageOnCanvas } from "./packages-actions";
import { type ChainsStore, useChainsStore } from "./store";
import {
  type ForeignId,
  type TranslateTargets,
  foreignIdText,
  foreignIdsOf,
  sourceGroupIds,
  translateTaskIds,
} from "./template-translate";
import { countTemplateEdges, countTemplateLocalDrafts, countTemplateTasks } from "./templates";
import { addTemplateToCanvas } from "./templates-actions";

type ChainsState = Pick<ChainsStore, "canvas" | "catalog">;

export interface AgentRefs {
  meta: ParsedTaskMeta | null;
  conditionsSchema: ParsedConditionsSchema | null;
  countries: CountriesData | null;
}

export interface CreatedByAgent {
  localId: string;
  id: string;
  name: string;
}

/** Задача на бэке в статусе draft, которую агент правит: копия и список изменённых полей. */
export interface BackendDraft {
  task: TaskLike;
  changed: Set<string>;
  /** Тело с брифом из графика (ключи _planner…) — для brief и подсказок; null — брифа нет. */
  source: TaskLike | null;
}

export interface AgentContext {
  runId: string;
  domain: string;
  refs: AgentRefs;
  /** Задачи, с которыми можно работать (выделенные); null — все черновики на канве. */
  scope: Set<string> | null;
  ensureAuthenticated: (domain: string) => Promise<boolean>;
  onCreated: (entry: CreatedByAgent) => void;
  /** Рабочие копии задач на бэке, которые агент открыл в этом запуске. */
  backendDrafts?: Map<string, BackendDraft>;
  /** Бриф задач, которые агент сам создал в этом запуске: id на бэке → тело черновика. */
  createdBriefs?: Map<string, TaskLike>;
  /** Задачи, прочитанные read_tasks в этом запуске: следующие страницы и повторы не грузятся заново. */
  readCache?: Map<string, TaskLike>;
  /** Вопрос пользователю в чате; ответ приходит, когда он выберет вариант или напишет свой. */
  askUser?: (question: AgentQuestion) => Promise<AgentAnswer>;
}

export interface AgentQuestionOption {
  id: string;
  label: string;
}

export interface AgentQuestion {
  question: string;
  options: AgentQuestionOption[];
  taskId?: string;
}

export interface AgentAnswer {
  answer: string;
  /** id выбранного варианта; null — ответ своими словами. */
  option: string | null;
  /** Пользователь остановил агента, не ответив. */
  cancelled?: boolean;
}

const MAX_QUESTION_OPTIONS = 4;

/** Варианты ответа от модели: id и подпись, без пустых и повторов, не больше четырёх. */
export function questionOptions(raw: unknown): AgentQuestionOption[] {
  const seen = new Set<string>();
  const out: AgentQuestionOption[] = [];
  for (const [index, item] of (Array.isArray(raw) ? raw : []).entries()) {
    const label = String(isRecord(item) ? (item.label ?? "") : (item ?? "")).trim();
    if (!label) continue;
    const id = String(isRecord(item) && item.id ? item.id : `option_${index + 1}`).trim();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label });
  }
  return out.slice(0, MAX_QUESTION_OPTIONS);
}

/** Ошибка, которую агент должен прочитать и учесть, — уходит ему текстом. */
export class ToolError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Без null, пустых строк, списков и объектов — false и 0 остаются. */
export function compactValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(compactValue).filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const next = compactValue(item);
      if (next !== undefined) out[key] = next;
    }
    return Object.keys(out).length ? out : undefined;
  }
  if (value === null || value === undefined || value === "") return undefined;
  return value;
}

// ---------------------------------------------------------------------------
// Черновик глазами агента
// ---------------------------------------------------------------------------

/** Поля задачи, которые агент может менять; связи (gamification_tasks) — только стрелками канвы. */
export const EDITABLE_FIELDS = [
  "name",
  "frontend_identifier",
  "locales",
  "hidden",
  "type",
  "player_consent_required",
  "manual_reward",
  "countries",
  "countries_lists",
  "countries_matching_type",
  "category",
  "priority",
  "tag_id",
  "events",
  "cron",
  "available_from",
  "available_till",
  "max_repetitions",
  "duration",
  "infinite",
  "conditions",
  "serialized_main_actions",
  "serialized_secondary_actions",
  "main_actions_sequential",
  "secondary_actions_sequential",
  "main_bonus_group_id",
  "secondary_bonus_group_id",
  "notification_events",
] as const;

const EDITABLE = new Set<string>(EDITABLE_FIELDS);
const ACTION_KEYS = new Set(["serialized_main_actions", "serialized_secondary_actions"]);
/** Служебное в payload — агенту только шум. */
const HIDDEN_PAYLOAD_KEYS = new Set(["tag", "cross_project", "shared_projects", "filter_id"]);

export interface AgentAction {
  action: string;
  label: string;
  fields: Record<string, unknown>;
}

export function actionsForAgent(list: unknown): AgentAction[] {
  return (Array.isArray(list) ? list : []).filter(isRecord).map((item) => {
    const action = item as unknown as TaskAction;
    return {
      action: String(action.action ?? ""),
      label: actionTypeLabel(String(action.action ?? "")),
      fields: toEditorFields(action),
    };
  });
}

/** Поля задачи, как они уйдут на бэк: действия — плоскими полями, как в форме. */
export function fieldsForAgent(task: TaskLike): Record<string, unknown> {
  const plain: Record<string, unknown> = {};
  const actions: Record<string, AgentAction[]> = {};
  for (const [key, value] of Object.entries(task)) {
    if (key.startsWith("_") || HIDDEN_PAYLOAD_KEYS.has(key)) continue;
    if (ACTION_KEYS.has(key)) {
      const list = actionsForAgent(value);
      if (list.length) actions[key] = list;
    } else {
      plain[key] = value;
    }
  }
  // Действия — без сжатия: пустые fields у действия значат «без условий», это тоже ответ.
  return { ...((compactValue(plain) as Record<string, unknown>) ?? {}), ...actions };
}

/** Бриф из графика: тексты по секциям формы и то, что маппинг не перенёс в поля. */
export function briefForAgent(task: TaskLike): Record<string, unknown> {
  const hints = groupPlannerHints(task);
  const sections: Record<string, string> = {};
  for (const [id, box] of Object.entries(hints.sections)) {
    if (box?.text) sections[SECTION_TITLES[id as keyof typeof SECTION_TITLES]] = box.text;
  }
  return (
    (compactValue({
      planner_task_id: task._plannerTaskId,
      general: hints.top?.text,
      sections,
      tag: task._plannerTag,
      reward_points: task._plannerRewardPoints,
      secondary_reward_points: task._plannerSecondaryRewardPoints,
      prerequisite_name: task._plannerPrerequisiteName,
    }) as Record<string, unknown>) ?? {}
  );
}

/** Чего не хватает черновику по сравнению с брифом — подсказки, не ошибки схемы. */
export function draftWarnings(task: TaskLike, source: TaskLike, linked: boolean): string[] {
  const out: string[] = foreignIdsOf(source).map(foreignIdText);
  const sequence = task.type === SEQUENCE_TASK_TYPE;
  const main = Array.isArray(task.serialized_main_actions) ? task.serialized_main_actions : [];
  if (!main.length) out.push("Нет целевых действий в основном блоке");
  if (source._plannerRewardPoints != null && !task.main_bonus_group_id) {
    out.push(
      `В брифе награда ${String(source._plannerRewardPoints)} pts, а основная группа бонусов не выбрана`,
    );
  }
  if (source._plannerSecondaryRewardPoints != null && !task.secondary_bonus_group_id) {
    out.push(
      `В брифе доп. награда ${String(source._plannerSecondaryRewardPoints)} pts, а доп. группа бонусов не выбрана`,
    );
  }
  if (source._plannerTag && task.tag_id == null) {
    out.push(`В брифе тег «${String(source._plannerTag)}», а тег не выбран`);
  }
  if (!sequence && !task.available_from) out.push("Не задана дата начала (available_from)");
  if (!sequence && !task.available_till) out.push("Не задана дата окончания (available_till)");
  const locales = isRecord(task.locales) ? Object.values(task.locales) : [];
  if (!locales.some((title) => String(title ?? "").trim())) {
    out.push("Нет названий на фронте (locales)");
  }
  if (source._plannerPrerequisiteId != null && !linked) {
    out.push("В графике у задачи есть предшественник, а связи на канве нет");
  }
  return out;
}

export interface DraftPatchResult {
  full: TaskLike;
  conditions: Condition[];
  changed: string[];
  rejected: string[];
}

/**
 * Правка тела черновика. Действия приходят плоскими полями ({action, fields}) и собираются так же,
 * как в форме; условие связей (gamification_tasks) остаётся прежним — его задают стрелки.
 */
export function applyDraftPatch(
  full: TaskLike,
  cardConditions: Condition[] | null,
  fields: Record<string, unknown>,
): DraftPatchResult {
  const next: TaskLike = { ...full };
  const changed: string[] = [];
  const rejected: string[] = [];
  const gt = getGamificationTasksCondition(cardConditions ?? full.conditions);
  let conditions = cardConditions ?? (Array.isArray(full.conditions) ? full.conditions : []);

  // У цепочек админка эти поля не хранит — сборка payload их обнулит, правка ничего не изменит.
  const sequence = isSequenceType(fields.type ?? full.type);
  for (const [key, value] of Object.entries(fields)) {
    if (!EDITABLE.has(key)) {
      rejected.push(`${key}: поле нельзя менять`);
      continue;
    }
    if (sequence && key in SEQUENCE_FIELD_OVERRIDES) {
      rejected.push(`${key}: у задачи-цепочки (type: sequence) админка это поле не хранит`);
      continue;
    }
    if (ACTION_KEYS.has(key)) {
      if (!Array.isArray(value)) {
        rejected.push(`${key}: нужен список действий`);
        continue;
      }
      const actions: TaskAction[] = [];
      const bad = value.filter((item) => {
        const type = String(isRecord(item) ? (item.action ?? "") : "");
        if (!ACTION_TYPES.includes(type)) return true;
        actions.push(toApiAction(type, isRecord(item.fields) ? item.fields : {}));
        return false;
      });
      if (bad.length) {
        rejected.push(`${key}: неизвестный тип действия — смотрите get_reference("actions")`);
        continue;
      }
      next[key] = actions;
    } else if (key === "conditions") {
      if (!Array.isArray(value) || !value.every(isRecord)) {
        rejected.push("conditions: нужен список объектов {<условие>: <значение>}");
        continue;
      }
      const own = (value as Condition[]).filter((item) => !item.gamification_tasks);
      next.conditions = own;
      conditions = mergeGamificationTasks(own, gt);
    } else if (key === "locales") {
      if (!isRecord(value)) {
        rejected.push("locales: нужен объект {код языка: название}");
        continue;
      }
      next.locales = { ...(isRecord(full.locales) ? full.locales : {}), ...value };
    } else {
      next[key] = value;
      // Объект tag (у шаблона — из админки, где его создали) форма читает раньше tag_id.
      if (key === "tag_id") delete next.tag;
    }
    changed.push(key);
  }
  // Поле задали заново — вопрос о его id из исходного проекта решён.
  if (Array.isArray(full._foreignIds)) {
    next._foreignIds = foreignIdsOf(full).filter((entry) => !changed.includes(entry.field));
  }
  return { full: next, conditions, changed, rejected };
}

// ---------------------------------------------------------------------------
// Канва
// ---------------------------------------------------------------------------

function draftIds(state: GraphState, ctx: AgentContext): string[] {
  return Object.values(state.canvas)
    .filter((card) => card.localOnly && card.full && (!ctx.scope || ctx.scope.has(card.id)))
    .map((card) => card.id);
}

function predecessors(state: GraphState, id: string): string[] {
  return state.edges.filter((edge) => edge.to === id).map((edge) => edge.from);
}

function cardLabel(state: GraphState, id: string) {
  const card = state.canvas[id];
  return { id, name: card?.name ?? "", on_backend: card ? !card.localOnly : null };
}

function requireOnCanvas(ctx: AgentContext, id: unknown): string {
  const key = String(id ?? "");
  if (!useChainsStore.getState().canvas[key]) throw new ToolError(`На канве нет задачи ${key}`);
  if (ctx.scope && !ctx.scope.has(key)) {
    throw new ToolError(`Задача ${key} не выделена — пользователь ограничил работу выделенными`);
  }
  return key;
}

function isLocalDraft(id: string): boolean {
  return Boolean(useChainsStore.getState().canvas[id]?.localOnly);
}

function requireDraft(ctx: AgentContext, id: unknown): string {
  const key = requireOnCanvas(ctx, id);
  const card = useChainsStore.getState().canvas[key]!;
  if (!card.localOnly) {
    throw new ToolError(
      `Задача ${key} уже на бэке — правь её через get_draft / update_draft / save_draft_on_backend`,
    );
  }
  if (!card.full) throw new ToolError(`У черновика ${key} нет тела задачи`);
  return key;
}

/** Статус задачи на бэке по данным канвы (точный проверяется по свежей версии перед правкой). */
function canvasState(state: ChainsState, id: string): string {
  const full = state.canvas[id]?.full;
  return String(full?.state ?? state.catalog[id]?.state ?? "").toLowerCase();
}

function backendDraftIds(state: ChainsState, ctx: AgentContext): string[] {
  return Object.values(state.canvas)
    .filter((card) => !card.localOnly && (!ctx.scope || ctx.scope.has(card.id)))
    .filter((card) => canvasState(state, card.id) === "draft")
    .map((card) => card.id);
}

function draftCheck(ctx: AgentContext, id: string) {
  const state = useChainsStore.getState();
  const built = buildDraftPayload(state, id, ctx.refs);
  if (!built) throw new ToolError(`${id} — не локальный черновик`);
  const task = built.payload.gamification_task;
  const linked = predecessors(state, id).length > 0;
  return {
    built,
    validation: {
      errors: built.errors,
      warnings: draftWarnings(task, built.task, linked),
    },
  };
}

function listDrafts(ctx: AgentContext) {
  const state = useChainsStore.getState();
  const backendDrafts = backendDraftIds(state, ctx).map((id) =>
    compactValue({
      id,
      name: state.canvas[id]?.name,
      created_by_agent_in_this_run: ctx.createdBriefs?.has(id) || undefined,
      unsaved_changes: [...(ctx.backendDrafts?.get(id)?.changed ?? [])],
    }),
  );
  const drafts = draftIds(state, ctx).map((id) => {
    const { built, validation } = draftCheck(ctx, id);
    return compactValue({
      id,
      name: state.canvas[id]?.name,
      type: built.payload.gamification_task.type,
      planner_task_id: built.task._plannerTaskId,
      predecessors: predecessors(state, id).map((from) => cardLabel(state, from)),
      errors: validation.errors,
      warnings: validation.warnings,
    });
  });
  return {
    drafts,
    backend_drafts: backendDrafts,
    scope: ctx.scope ? "только выделенные задачи" : "все черновики на канве",
    on_backend_on_canvas: Object.values(state.canvas).filter((card) => !card.localOnly).length,
  };
}

async function getDraft(ctx: AgentContext, args: Record<string, unknown>) {
  const key = requireOnCanvas(ctx, args.id);
  if (!isLocalDraft(key)) return getBackendDraft(ctx, key);
  const id = requireDraft(ctx, key);
  const state = useChainsStore.getState();
  const { built, validation } = draftCheck(ctx, id);
  return {
    id,
    fields: fieldsForAgent(built.payload.gamification_task),
    brief: briefForAgent(built.task),
    links: {
      predecessors: predecessors(state, id).map((from) => cardLabel(state, from)),
      followers: state.edges
        .filter((edge) => edge.from === id)
        .map((edge) => cardLabel(state, edge.to)),
    },
    validation,
  };
}

async function updateDraft(ctx: AgentContext, args: Record<string, unknown>) {
  const key = requireOnCanvas(ctx, args.id);
  if (!isRecord(args.fields) || !Object.keys(args.fields).length) {
    throw new ToolError("fields — объект с полями, которые нужно поменять");
  }
  if (!isLocalDraft(key)) return updateBackendDraft(ctx, key, args.fields);
  const id = requireDraft(ctx, key);
  const card = useChainsStore.getState().canvas[id]!;
  const patch = applyDraftPatch(card.full!, card.conditions, args.fields);
  if (patch.changed.length) {
    useChainsStore.setState((s) => {
      const current = s.canvas[id];
      if (!current) return {};
      return {
        canvas: {
          ...s.canvas,
          [id]: {
            ...current,
            full: patch.full,
            conditions: patch.conditions,
            name: String(patch.full.name ?? current.name),
            frontend_identifier: String(patch.full.frontend_identifier ?? ""),
          },
        },
      };
    });
  }
  const { built, validation } = draftCheck(ctx, id);
  return {
    id,
    changed: patch.changed,
    rejected: patch.rejected,
    after: fieldsAfter(built.payload.gamification_task, patch.changed),
    validation,
  };
}

/**
 * Изменённые поля, как они теперь стоят в задаче. Остаются в истории подтверждением правки:
 * даже когда прочитанный раньше get_draft уже сжат, видно, что именно записано.
 */
function fieldsAfter(task: TaskLike, changed: string[]): Record<string, unknown> {
  const fields = fieldsForAgent(task);
  return Object.fromEntries(changed.map((key) => [key, fields[key] ?? null]));
}

async function createDraftOnBackend(ctx: AgentContext, args: Record<string, unknown>) {
  const id = requireDraft(ctx, args.id);
  const notes = String(args.notes ?? "").trim();
  const state = useChainsStore.getState();
  const pending = predecessors(state, id).filter(
    (from) => state.canvas[from]?.localOnly && (!ctx.scope || ctx.scope.has(from)),
  );
  if (pending.length) {
    throw new ToolError(
      `Сначала создайте предшественников (${pending.join(", ")}) — тогда связь сразу уйдёт на бэк`,
    );
  }
  const { built } = draftCheck(ctx, id);
  if (built.errors.length) return { ok: false, errors: built.errors };
  const foreign = foreignIdsOf(built.task);
  if (foreign.length) {
    return {
      ok: false,
      errors: foreign.map(foreignIdText),
      note: "Спроси пользователя (ask_user), чем заменить или убрать, и задай эти поля через update_draft",
    };
  }

  const plannerTaskId = (built.task._plannerTaskId as number | string | null | undefined) ?? null;
  const event = {
    source: "agent" as const,
    domain: ctx.domain,
    planner_task_id: plannerTaskId,
    draft: built.task,
    payload: built.payload,
    agent_run_id: ctx.runId,
    notes: notes || undefined,
  };
  let created: Awaited<ReturnType<typeof createTask>>;
  try {
    created = await createTask(ctx.domain, built.payload);
  } catch (err) {
    void logTaskEvent({ ...event, event: "create_failed", error: errorMessage(err) });
    throw err;
  }
  const name = String(built.payload.gamification_task.name ?? "");
  if (created.newId == null || !created.task) {
    return {
      ok: true,
      warning:
        "Задача создана, но id не найден. Не создавай её повторно — человек найдёт её в админке.",
    };
  }
  void logTaskEvent({
    ...event,
    event: "created",
    ph_backend_id: created.newId,
    result: created.task,
  });
  applyDraftCreated(created.task, id, plannerTaskId);
  // Созданную задачу агент может тут же поправить: она в области работы, бриф под рукой.
  ctx.scope?.add(String(created.newId));
  ctx.createdBriefs?.set(String(created.newId), built.task);
  ctx.onCreated({ localId: id, id: String(created.newId), name });
  return { ok: true, ph_backend_id: String(created.newId), name, state: "draft" };
}

// ---------------------------------------------------------------------------
// Задачи на бэке в статусе draft
// ---------------------------------------------------------------------------

/** Бриф задачи на бэке: создана агентом в этом запуске — из памяти, иначе — из журнала графика. */
async function backendBrief(ctx: AgentContext, id: string): Promise<TaskLike | null> {
  const own = ctx.createdBriefs?.get(id);
  if (own) return own;
  try {
    const data = await graphicApiGet("/api/promohub-planner/task-events", {
      ph_backend_id: id,
      limit: 50,
    });
    const items = isRecord(data) && Array.isArray(data.items) ? data.items : [];
    const withBrief = items.filter((item) => isRecord(item) && isRecord(item.planner_task)).at(-1);
    return isRecord(withBrief) ? mapPlannerTaskToDraft(withBrief.planner_task) : null;
  } catch {
    return null;
  }
}

async function freshBackendDraft(ctx: AgentContext, id: string): Promise<GamificationTask> {
  const task = await fetchTask(ctx.domain, id);
  const state = String(task.state ?? "").toLowerCase();
  if (state !== "draft") {
    throw new ToolError(
      `Задача ${id} в статусе «${state || "?"}» — на бэке агент правит только черновики (draft)`,
    );
  }
  return task;
}

async function openBackendDraft(ctx: AgentContext, id: string): Promise<BackendDraft> {
  const drafts = (ctx.backendDrafts ??= new Map());
  const opened = drafts.get(id);
  if (opened) return opened;
  const [task, source] = await Promise.all([freshBackendDraft(ctx, id), backendBrief(ctx, id)]);
  const entry: BackendDraft = { task, changed: new Set(), source };
  drafts.set(id, entry);
  return entry;
}

function backendCheck(id: string, entry: BackendDraft) {
  const conditions = (entry.task.conditions as Condition[] | undefined) ?? [];
  const payload = buildPatchPayload(entry.task, conditions);
  payload.gamification_task.state = "draft";
  const linked =
    predecessors(useChainsStore.getState(), id).length > 0 ||
    getGamificationTasksCondition(conditions) != null;
  return {
    payload,
    validation: {
      errors: validateTaskPayload(payload.gamification_task),
      warnings: draftWarnings(payload.gamification_task, entry.source ?? entry.task, linked),
    },
  };
}

async function getBackendDraft(ctx: AgentContext, id: string) {
  const entry = await openBackendDraft(ctx, id);
  const state = useChainsStore.getState();
  const { payload, validation } = backendCheck(id, entry);
  return {
    id,
    on_backend: true,
    state: "draft",
    fields: fieldsForAgent(payload.gamification_task),
    brief: entry.source ? briefForAgent(entry.source) : null,
    links: {
      predecessors: predecessors(state, id).map((from) => cardLabel(state, from)),
      followers: state.edges.filter((e) => e.from === id).map((e) => cardLabel(state, e.to)),
    },
    unsaved_changes: [...entry.changed],
    validation,
  };
}

async function updateBackendDraft(ctx: AgentContext, id: string, fields: Record<string, unknown>) {
  const entry = await openBackendDraft(ctx, id);
  const patch = applyDraftPatch(entry.task, entry.task.conditions as Condition[] | null, fields);
  if (patch.changed.length) {
    entry.task = { ...patch.full, conditions: patch.conditions };
    for (const key of patch.changed) entry.changed.add(key);
  }
  const { payload, validation } = backendCheck(id, entry);
  return {
    id,
    changed: patch.changed,
    rejected: patch.rejected,
    after: fieldsAfter(payload.gamification_task, patch.changed),
    validation,
    note: "Правки пока только в рабочей копии — на бэк их отправит save_draft_on_backend",
  };
}

/**
 * PATCH задачи на бэке: свежая версия (вдруг её правил человек) плюс только поля, которые менял
 * агент. Связи (gamification_tasks) — всегда из свежей версии. Статус остаётся draft.
 */
async function saveDraftOnBackend(ctx: AgentContext, args: Record<string, unknown>) {
  const id = requireOnCanvas(ctx, args.id);
  if (isLocalDraft(id)) {
    throw new ToolError(`${id} — локальный черновик, его создаёт create_draft_on_backend`);
  }
  const entry = ctx.backendDrafts?.get(id);
  if (!entry?.changed.size) return { ok: true, id, note: "Изменений нет — сохранять нечего" };
  if (useChainsStore.getState().dirtyTargets.includes(id)) {
    throw new ToolError(
      `У задачи ${id} несохранённые связи на канве — сначала их сохраняет человек`,
    );
  }
  const notes = String(args.notes ?? "").trim();
  const fresh = await freshBackendDraft(ctx, id);
  const merged: TaskLike = { ...fresh, state: "draft" };
  for (const key of entry.changed) merged[key] = entry.task[key];
  const own = ((merged.conditions as Condition[] | undefined) ?? []).filter(
    (item) => !item.gamification_tasks,
  );
  merged.conditions = mergeGamificationTasks(own, getGamificationTasksCondition(fresh.conditions));
  const payload = buildPatchPayload(merged, merged.conditions as Condition[]);
  payload.gamification_task.state = "draft";
  const errors = validateTaskPayload(payload.gamification_task);
  if (errors.length) return { ok: false, errors };

  const { task: saved } = await updateTask(ctx.domain, id, payload);
  if (saved) useChainsStore.getState().applyUpdatedTask(saved);
  const savedFields = [...entry.changed];
  ctx.backendDrafts!.set(id, { task: saved ?? merged, changed: new Set(), source: entry.source });
  void logTaskEvent({
    event: "updated",
    source: "agent",
    domain: ctx.domain,
    ph_backend_id: id,
    draft: fresh,
    payload,
    result: saved,
    agent_run_id: ctx.runId,
    notes: notes || undefined,
  });
  return { ok: true, id, saved_fields: savedFields, state: "draft" };
}

// ---------------------------------------------------------------------------
// Вопрос пользователю
// ---------------------------------------------------------------------------

/**
 * Поле брифа и текст для игрока противоречат друг другу — решает человек. Запуск ждёт ответа;
 * «Стоп» во время ожидания отменяет вопрос.
 */
async function askUserTool(ctx: AgentContext, args: Record<string, unknown>) {
  const question = String(args.question ?? "").trim();
  if (!question) throw new ToolError("question — вопрос пользователю");
  const options = questionOptions(args.options);
  if (options.length < 2) throw new ToolError("options — 2–4 варианта решения");
  if (!ctx.askUser)
    throw new ToolError("Спросить пользователя сейчас нельзя — опиши проблему в notes");
  const taskId =
    typeof args.task_id === "string" && args.task_id.trim() ? args.task_id.trim() : undefined;
  const reply = await ctx.askUser({ question, options, taskId });
  if (reply.cancelled) {
    return { cancelled: true, note: "Пользователь остановил работу, не ответив. Ничего не меняй." };
  }
  const chosen = options.find((option) => option.id === reply.option);
  return {
    answer: reply.answer,
    chosen_option: chosen ? chosen.id : null,
    note: chosen
      ? "Пользователь выбрал вариант — действуй по нему и запиши решение в notes"
      : "Пользователь ответил своими словами — действуй по ответу и запиши решение в notes",
  };
}

// ---------------------------------------------------------------------------
// Пакеты графика
// ---------------------------------------------------------------------------

async function listPackages(args: Record<string, unknown>) {
  const status = typeof args.status === "string" ? args.status : "ready";
  const packages = extractPackages(
    await graphicApiGet("/api/promohub-planner/packages", { status }),
  );
  return {
    packages: packages.slice(0, 50).map((pkg) =>
      compactValue({
        id: pkg.id,
        name: pkg.name,
        status: pkg.status,
        tasks: pkg.task_count,
        about: packageSubtitle(pkg),
      }),
    ),
  };
}

// ---------------------------------------------------------------------------
// Задачи с бэка на канву
// ---------------------------------------------------------------------------

const FIND_TASKS_PAGE = 50;
// Каждая задача грузится из админки отдельным запросом — выборка за раз не безгранична.
const ADD_TASKS_LIMIT = 300;

/**
 * Задачи каталога (его грузит кнопка «Загрузить задачи») по условию, в порядке каталога:
 * слова — в названии, ID для фронта или id; state и type — точное совпадение.
 */
function matchCatalogTasks(args: Record<string, unknown>): string[] {
  const query = String(args.query ?? "").trim();
  const wantState = String(args.state ?? "")
    .trim()
    .toLowerCase();
  const wantType = String(args.type ?? "").trim();
  if (!query && !wantState && !wantType) {
    throw new ToolError("Нужно условие: query (слова), state или type");
  }
  const state = useChainsStore.getState();
  if (!state.catalogOrder.length) {
    throw new ToolError(
      "Каталог задач не загружен — попроси пользователя нажать «Загрузить задачи»",
    );
  }
  const tasks = state.catalogOrder
    .map((id) => state.catalog[id])
    .filter((t) => t != null)
    .filter((t) => (!wantState || t.state === wantState) && (!wantType || t.type === wantType));
  if (!query) return tasks.map((t) => t.id);
  return searchOptions(
    tasks.map((t) => ({ id: t.id, name: `${t.name} ${t.frontend_identifier}` })),
    query,
  ).map(({ id }) => String(id));
}

/** Поиск по каталогу страницами по 50: total — сколько всего, next_offset — где следующая страница. */
function findBackendTasks(args: Record<string, unknown>) {
  const matched = matchCatalogTasks(args);
  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  const state = useChainsStore.getState();
  const page = matched.slice(offset, offset + FIND_TASKS_PAGE);
  const next = offset + page.length;
  return {
    found: page.map((id) => {
      const task = state.catalog[id]!;
      return compactValue({
        id: task.id,
        name: task.name,
        frontend_identifier: task.frontend_identifier,
        state: task.state,
        type: task.type,
        on_canvas: Boolean(state.canvas[task.id]) || undefined,
      });
    }),
    total: matched.length,
    offset,
    ...(next < matched.length
      ? {
          next_offset: next,
          note: "Есть ещё — следующая страница с next_offset; чтобы добавить все на канву, вызови add_tasks_to_canvas с тем же условием",
        }
      : {}),
  };
}

/**
 * Задачи с бэка — на канву тем же путём, что каталог: загрузка, раскладка, связи.
 * По ids или сразу всё по условию (query / state / type) — без перечисления сотни id.
 */
async function addTasksToCanvas(ctx: AgentContext, args: Record<string, unknown>) {
  const byIds = Array.isArray(args.ids) && args.ids.length > 0;
  const all = byIds
    ? [...new Set((args.ids as unknown[]).map((id) => String(id).trim()))].filter(Boolean)
    : matchCatalogTasks(args);
  if (!all.length) {
    return { added: [], note: byIds ? "ids пустые" : "По условию ничего не найдено" };
  }
  const ids = all.slice(0, ADD_TASKS_LIMIT);
  const state = useChainsStore.getState();
  const already = ids.filter((id) => state.canvas[id]);
  const notInCatalog = ids.filter((id) => !state.canvas[id] && !state.catalog[id]);
  const toAdd = ids.filter((id) => !state.canvas[id] && state.catalog[id]);
  if (toAdd.length) await useChainsStore.getState().addToCanvas(toAdd);
  const canvas = useChainsStore.getState().canvas;
  const added = toAdd.filter((id) => canvas[id]);
  // Загруженные по просьбе пользователя — тоже в работе агента, как черновики открытого пакета.
  for (const id of [...added, ...already]) ctx.scope?.add(id);
  const notes = [
    notInCatalog.length
      ? "Части id нет в каталоге: проверь id через find_backend_tasks или попроси загрузить каталог"
      : "",
    all.length > ADD_TASKS_LIMIT
      ? `Найдено ${all.length}, добавлены первые ${ADD_TASKS_LIMIT} — уточни условие для остальных`
      : "",
  ].filter(Boolean);
  return compactValue({
    matched: all.length,
    added_count: added.length,
    added,
    already_on_canvas: already,
    failed: toAdd.filter((id) => !canvas[id]),
    not_in_catalog: notInCatalog,
    note: notes.join(". ") || undefined,
  });
}

// ---------------------------------------------------------------------------
// Только чтение: что на канве и полная настройка задач — для анализа, таблиц, проверок
// ---------------------------------------------------------------------------

const CANVAS_PAGE = 100;

/** Все карточки на канве: черновики и задачи с бэка, страницами по 100. */
function listCanvasTasks(args: Record<string, unknown>) {
  const state = useChainsStore.getState();
  const cards = Object.values(state.canvas);
  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  const page = cards.slice(offset, offset + CANVAS_PAGE);
  const next = offset + page.length;
  return {
    tasks: page.map((card) =>
      compactValue({
        id: card.id,
        name: card.name,
        frontend_identifier: card.frontend_identifier,
        local_draft: card.localOnly || undefined,
        state: card.localOnly ? undefined : canvasState(state, card.id) || undefined,
        type: card.full?.type,
      }),
    ),
    total: cards.length,
    offset,
    ...(next < cards.length ? { next_offset: next } : {}),
  };
}

const READ_MAX_PAGE = 100;
/** Ответ инструмента целиком уходит модели: страница режется по объёму, а не только по числу задач. */
const READ_PAGE_CHARS = 30_000;
const READ_CONCURRENCY = 6;

async function loadForReading(ctx: AgentContext, ids: string[]) {
  const cache = (ctx.readCache ??= new Map());
  const state = useChainsStore.getState();
  const failed: string[] = [];
  const queue = ids.filter((id) => !cache.has(id) && !state.canvas[id]?.full);
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      try {
        cache.set(id, await fetchTask(ctx.domain, id));
      } catch {
        failed.push(id);
      }
    }
  };
  await Promise.all(Array.from({ length: READ_CONCURRENCY }, worker));
  // Задача на канве уже загружена — читаем оттуда, без запроса в админку.
  const taskOf = (id: string): TaskLike | undefined => state.canvas[id]?.full ?? cache.get(id);
  return { taskOf, failed };
}

/**
 * Настройка задач целиком (любой статус) — только чтение. По ids или по условию каталога;
 * fields — только нужные поля, тогда на страницу помещается больше задач.
 */
async function readTasks(ctx: AgentContext, args: Record<string, unknown>) {
  const byIds = Array.isArray(args.ids) && args.ids.length > 0;
  const all = byIds
    ? [...new Set((args.ids as unknown[]).map((id) => String(id).trim()))].filter(Boolean)
    : matchCatalogTasks(args);
  const fields = Array.isArray(args.fields) ? args.fields.map(String).filter(Boolean) : [];
  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  const candidates = all.slice(offset, offset + READ_MAX_PAGE);
  const { taskOf, failed } = await loadForReading(ctx, candidates);

  const tasks: unknown[] = [];
  let size = 0;
  let taken = 0;
  for (const id of candidates) {
    const task = taskOf(id);
    taken += 1;
    if (!task) continue;
    const full: Record<string, unknown> = { id, state: task.state, ...fieldsForAgent(task) };
    full.id = id; // строкой, как в остальных инструментах, а не числом из задачи
    const view = fields.length
      ? Object.fromEntries(
          ["id", "name", ...fields].filter((key) => key in full).map((key) => [key, full[key]]),
        )
      : full;
    size += JSON.stringify(view).length;
    tasks.push(view);
    if (size > READ_PAGE_CHARS) break;
  }
  const next = offset + taken;
  return compactValue({
    tasks,
    total: all.length,
    offset,
    next_offset: next < all.length ? next : undefined,
    failed: failed.length ? failed : undefined,
    note:
      next < all.length
        ? "Это не все задачи — прочитай следующие страницы с next_offset, прежде чем делать выводы обо всех"
        : undefined,
  });
}

async function openPackage(ctx: AgentContext, args: Record<string, unknown>) {
  const packageId = Number(args.package_id);
  if (!Number.isInteger(packageId) || packageId <= 0) throw new ToolError("Нужен package_id");
  const result = await openPackageOnCanvas(
    { id: packageId },
    { ensureAuthenticated: ctx.ensureAuthenticated },
  );
  // Открытые по просьбе пользователя черновики — тоже в работе агента.
  for (const id of result.placedDrafts) ctx.scope?.add(id);
  return {
    package: result.packageName,
    new_drafts: result.placedDrafts.length,
    already_on_backend: result.placedBackend.length,
    links_from_graphic: result.linked,
    load_errors: result.loadErrors,
    unresolved_links: result.unresolved,
  };
}

// ---------------------------------------------------------------------------
// Шаблоны канвы
// ---------------------------------------------------------------------------

async function listTemplates(ctx: AgentContext) {
  const templates = await getDomainCanvasTemplates(ctx.domain);
  return {
    templates: templates.map((template) =>
      compactValue({
        id: template.id,
        name: template.name,
        tasks: countTemplateTasks(template),
        links: countTemplateEdges(template),
        local_drafts: countTemplateLocalDrafts(template),
        source_domain: template.sourceDomain,
        updated: template.updatedAt,
      }),
    ),
    note: templates.length
      ? undefined
      : "У этого проекта нет шаблонов. Шаблон с другого проекта пользователь копирует сам: открыть тот проект → скопировать шаблон в этот",
  };
}

/** Справочники для перевода id. Без настоящих списков обеих админок не переводим — гадать нельзя. */
async function translateTargets(
  ctx: AgentContext,
  sourceDomain: string,
  bodies: TaskLike[],
): Promise<TranslateTargets> {
  const { meta, conditionsSchema, countries } = ctx.refs;
  if (!meta || conditionsSchema?.source !== "api") {
    throw new ToolError(
      "Шаблон с другого проекта, а справочники этой админки не загружены — id не перевести. Проверь вход в админку и повтори",
    );
  }
  const ids = sourceGroupIds(bodies);
  const sourceGroups = new Map<string, string>();
  if (ids.length) {
    const data = await graphicApiGet("/api/promohub-planner/groups", {
      domain: sourceDomain,
      ids: ids.join(","),
      include_removed: true,
    });
    const items = isRecord(data) && Array.isArray(data.items) ? data.items : [];
    for (const item of items.filter(isRecord)) {
      sourceGroups.set(String(item.id), String(item.name ?? ""));
    }
  }
  const options = buildActionFieldOptionsFromConditionsSchema(conditionsSchema);
  const codes = (list: ReadonlyArray<{ id: string }> | undefined) =>
    list && new Set(list.map((option) => option.id));
  return {
    tags: meta.tags,
    bonuses: meta.bonuses,
    groups: options.groups ?? [],
    codes: {
      game_categories: codes(options.game_categories),
      payment_systems: codes(options.payment_systems),
      dsl_tags: new Set(meta.dsl_tags),
      countries_lists: countries?.source === "api" ? codes(countries.countriesLists) : undefined,
    },
    sourceGroups,
  };
}

/** Одинаковые непереведённые id — одной строкой со списком черновиков: спрашивать о них один раз. */
function groupForeignIds(bodies: Record<string, TaskLike>) {
  const groups = new Map<string, ForeignId & { drafts: string[] }>();
  for (const [draftId, body] of Object.entries(bodies)) {
    for (const entry of foreignIdsOf(body)) {
      const key = JSON.stringify([entry.field, entry.what, entry.id]);
      const group = groups.get(key);
      if (group) group.drafts.push(draftId);
      else groups.set(key, { ...entry, drafts: [draftId] });
    }
  }
  return [...groups.values()];
}

async function openTemplate(ctx: AgentContext, args: Record<string, unknown>) {
  const template = (await getDomainCanvasTemplates(ctx.domain)).find(
    (item) => item.id === String(args.template_id ?? ""),
  );
  if (!template) throw new ToolError("Нет такого шаблона — возьми id из list_templates");

  const { canvas } = useChainsStore.getState();
  const bodies = template.taskBodies ?? {};
  const foreign = Boolean(template.sourceDomain && template.sourceDomain !== ctx.domain);
  // Уже переведённые черновики (_foreignIds есть) повторно не переводим: id в них свои.
  const toTranslate = foreign
    ? Object.entries(bodies).filter(([id, body]) => !canvas[id] && !Array.isArray(body._foreignIds))
    : [];
  const translated: Record<string, TaskLike> = {};
  if (toTranslate.length) {
    const targets = await translateTargets(
      ctx,
      template.sourceDomain!,
      toTranslate.map(([, body]) => body),
    );
    for (const [id, body] of toTranslate) {
      const linksIn = template.edges.filter((edge) => String(edge.to) === id).length;
      translated[id] = translateTaskIds(body, targets, linksIn);
    }
  }

  const result = await addTemplateToCanvas(
    { ...template, taskBodies: { ...bodies, ...translated } },
    { ensureAuthenticated: ctx.ensureAuthenticated },
  );
  for (const id of [...result.drafts, ...result.fromBackend, ...result.alreadyOnCanvas]) {
    ctx.scope?.add(id);
  }
  const unresolved = groupForeignIds(translated);
  const untranslated = foreign
    ? result.alreadyOnCanvas.filter(
        (id) => canvas[id]?.localOnly && !Array.isArray(canvas[id]?.full?._foreignIds),
      )
    : [];
  const notes = [
    unresolved.length
      ? "unresolved: этих id в текущем проекте не нашлось, из черновиков они убраны. Спроси пользователя (ask_user), чем заменить, и задай поле через update_draft — до этого черновик не создать"
      : "",
    untranslated.length
      ? "already_untranslated открыты вручную, id в них с исходного проекта: сверь каждый с get_reference / find_options или попроси снять их с канвы и открой шаблон ещё раз"
      : "",
    toTranslate.length
      ? "Даты, названия бонусов текстом и игры в условиях остались от исходного проекта — проверь"
      : "",
  ].filter(Boolean);
  return compactValue({
    template: template.name,
    source_domain: template.sourceDomain,
    new_drafts: result.drafts,
    from_backend: result.fromBackend,
    already_on_canvas: result.alreadyOnCanvas,
    already_untranslated: untranslated,
    missing: result.missing,
    unresolved,
    note: notes.join(". "),
  });
}

// ---------------------------------------------------------------------------
// Примеры: задачи, созданные людьми
// ---------------------------------------------------------------------------

/** Действия примера — в том же плоском виде {action, fields}, в каком агент их правит. */
function exampleForAgent(raw: unknown): unknown {
  if (!isRecord(raw) || !isRecord(raw.task)) return raw;
  const task: Record<string, unknown> = { ...raw.task };
  for (const key of ACTION_KEYS) {
    if (key in task) task[key] = actionsForAgent(task[key]);
  }
  return { ...raw, task };
}

async function findExamples(ctx: AgentContext, args: Record<string, unknown>) {
  const action = String(args.action ?? "").trim();
  const query = String(args.query ?? "").trim();
  if (!action && !query) throw new ToolError("Нужен action или query");
  if (action && !ACTION_TYPES.includes(action)) {
    throw new ToolError(`Нет действия ${action} — смотрите get_reference("actions")`);
  }
  const data = await graphicApiGet("/api/promohub-planner/agent/examples", {
    action,
    query,
    domain: ctx.domain,
  });
  const examples = isRecord(data) && Array.isArray(data.examples) ? data.examples : [];
  if (!examples.length) {
    return {
      examples,
      note: "Похожих задач люди ещё не создавали — заполняй по брифу и справочникам",
    };
  }
  return {
    examples: examples.map(exampleForAgent),
    note:
      "brief — что было в графике, task — как человек настроил задачу. Бери устройство полей; " +
      "id бонусов, групп и тегов — из своей админки, даты и названия — из своего брифа.",
  };
}

// ---------------------------------------------------------------------------
// Справочник агента: смысл условий и действий, его пишут люди в графике
// ---------------------------------------------------------------------------

type DocKind = "condition" | "action";

function docKind(value: unknown): DocKind {
  if (value === "condition" || value === "action") return value;
  throw new ToolError("kind — condition или action");
}

async function searchDocs(args: Record<string, unknown>) {
  const kind = docKind(args.kind);
  const query = String(args.query ?? "").trim();
  if (!query) throw new ToolError("query — что нужно настроить, словами из брифа");
  const data = await graphicApiGet("/api/promohub-planner/agent-docs/search", { kind, q: query });
  const found = isRecord(data) && Array.isArray(data.found) ? data.found : [];
  if (found.length) {
    return { found, note: "Прочти описание подходящего через read_doc, прежде чем использовать" };
  }
  return {
    found,
    catalog: isRecord(data) && Array.isArray(data.catalog) ? data.catalog : [],
    note: "По словам ничего не нашлось — вот все коды; выбери подходящие по смыслу и прочти read_doc",
  };
}

/** Описание из справочника графика и формат из схемы админки — одним ответом. */
async function readDoc(ctx: AgentContext, args: Record<string, unknown>) {
  const kind = docKind(args.kind);
  const code = String(args.code ?? "").trim();
  if (!code) throw new ToolError("code — код условия или действия");
  let doc: Record<string, unknown> | null = null;
  try {
    const data = await graphicApiGet(
      `/api/promohub-planner/agent-docs/${kind}/${encodeURIComponent(code)}`,
    );
    doc = isRecord(data) ? data : null;
  } catch (err) {
    // Строки в справочнике нет — не ошибка: формат из схемы всё равно пригодится.
    if (!/HTTP 404/.test(errorMessage(err))) throw err;
  }
  let format: unknown;
  try {
    if (kind === "action") format = actionFormat(code, ctx.refs.conditionsSchema);
    else if (ctx.refs.conditionsSchema) format = conditionFormat(ctx.refs.conditionsSchema, code);
  } catch (err) {
    format = { error: errorMessage(err) };
  }
  return compactValue({
    code,
    title: doc?.title,
    description: doc?.description,
    keywords: doc?.keywords,
    note: doc?.description
      ? undefined
      : "Описания в справочнике нет — используй, только если смысл однозначно ясен из названия и брифа",
    format,
  });
}

// ---------------------------------------------------------------------------
// Справочники
// ---------------------------------------------------------------------------

function labeled<T extends string | number>(values: T[], label: (value: T) => string) {
  return values.map((value) => ({ id: value, label: label(value) }));
}

/** Длиннее — в справочнике только начало списка, остальное агент находит через find_options. */
export const OPTIONS_INLINE_LIMIT = 60;
const FIND_OPTIONS_LIMIT = 25;

interface SearchableOption {
  id: string | number;
  name: string;
}

/** Начало длинного списка и подсказка, как искать дальше, — вместо выгрузки сотен вариантов. */
function inlineOptions<T>(items: T[], findHint: string) {
  if (items.length <= OPTIONS_INLINE_LIMIT) return { options: items };
  return {
    options: items.slice(0, OPTIONS_INLINE_LIMIT),
    options_total: items.length,
    note: `Показаны первые ${OPTIONS_INLINE_LIMIT} из ${items.length}. Нужный вариант ищи: ${findHint}`,
  };
}

/** Все слова запроса — в названии или id (без регистра). */
export function searchOptions(items: SearchableOption[], query: string): SearchableOption[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return items.filter((item) => {
    const text = `${String(item.id)} ${item.name}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

function optionsSource(ctx: AgentContext, kind: string, name: string): SearchableOption[] {
  const { meta, conditionsSchema } = ctx.refs;
  if (kind === "tags") {
    if (!meta) throw new ToolError("Справочник тегов не загрузился");
    return meta.tags.map((tag) => ({ id: tag.id, name: tag.name }));
  }
  if (kind === "bonus_groups") {
    if (!meta) throw new ToolError("Справочник групп бонусов не загрузился");
    return meta.bonuses.map((bonus) => ({ id: bonus.id, name: bonus.title }));
  }
  if (kind === "conditions") {
    if (!conditionsSchema) throw new ToolError("Справочник условий не загрузился");
    const def = conditionsSchema.byName.get(name);
    if (!def) throw new ToolError(`Условия ${name} нет в справочнике`);
    if (!def.collection?.length) throw new ToolError(`У условия ${name} нет списка вариантов`);
    return def.collection;
  }
  if (kind === "action_field") {
    const options = actionFieldOptions(conditionsSchema)[name];
    if (!options?.length) {
      throw new ToolError(
        `У поля ${name} нет списка вариантов. Списки есть у: ${ACTION_FIELD_LISTS.join(", ")}`,
      );
    }
    return options.map((option) => ({ id: option.id, name: option.label }));
  }
  throw new ToolError("kind: conditions (с name) | action_field (с name) | tags | bonus_groups");
}

/** Поля действий со списком вариантов: games ищется в админке, остальные — из схемы условий. */
const REMOTE_GAMES_FIELD = "games";
const ACTION_FIELD_LISTS = [
  REMOTE_GAMES_FIELD,
  "game_categories",
  "payment_systems",
  "tournaments",
  "groups",
  "scratch_cards",
];

function actionFieldOptions(schema: ParsedConditionsSchema | null) {
  return buildActionFieldOptionsFromConditionsSchema(schema);
}

/**
 * Игры — тем же API админки, что поле формы. Админка ищет по началу названия целиком, поэтому
 * запрос укорачивается с конца («Sugar Rush Pragm» → «Sugar Rush» → «Sugar»), а из найденного
 * остаются игры, где есть все слова — в названии или в id «провайдер:игра».
 */
export async function searchGamesForAgent(
  domain: string,
  query: string,
): Promise<{ found: SearchableOption[]; partial: boolean }> {
  const words = query.split(/\s+/).filter(Boolean);
  const attempts = words.map((_, i) => words.slice(0, words.length - i).join(" "));
  for (const word of [...words].sort((a, b) => b.length - a.length)) {
    if (!attempts.includes(word)) attempts.push(word);
  }
  // «Sugar Rush» раньше «Sugar Rush 1000»: чем короче название, тем ближе к запросу.
  const byLength = (list: SearchableOption[]) => list.sort((a, b) => a.name.length - b.name.length);
  // Запасной ответ: игры по самому длинному сработавшему запросу, без проверки остальных слов —
  // например, провайдер записан в id не так, как в брифе.
  let fallback: SearchableOption[] = [];
  for (const attempt of attempts) {
    const games = (await searchGames(domain, attempt)).map((game) => ({
      id: game.id,
      name: game.label,
    }));
    const found = searchOptions(games, query);
    if (found.length) return { found: byLength(found), partial: false };
    if (!fallback.length) fallback = searchOptions(games, attempt);
  }
  return { found: byLength(fallback), partial: fallback.length > 0 };
}

async function findOptions(ctx: AgentContext, args: Record<string, unknown>) {
  const kind = String(args.kind ?? "");
  const name = String(args.name ?? "").trim();
  const query = String(args.query ?? "").trim();
  if (!query) throw new ToolError("query — часть названия или id");
  const { found, partial } =
    kind === "action_field" && name === REMOTE_GAMES_FIELD
      ? await searchGamesForAgent(ctx.domain, query)
      : { found: searchOptions(optionsSource(ctx, kind, name), query), partial: false };
  let note: string | undefined;
  if (!found.length) note = "Ничего не найдено — попробуй другое слово или часть id";
  else if (partial) {
    note =
      "Все слова запроса не совпали — это игры по названию. Провайдер виден в id (провайдер:игра): " +
      "выбери нужную по нему; не уверен — напиши в notes";
  } else if (found.length > FIND_OPTIONS_LIMIT) note = "Уточни запрос — найдено больше";
  return {
    found: found.slice(0, FIND_OPTIONS_LIMIT),
    total: found.length,
    ...(note ? { note } : {}),
  };
}

/** Формат значения условия из схемы админки: как его записать в conditions и какие есть варианты. */
function conditionFormat(schema: ParsedConditionsSchema, name: string) {
  const def = schema.byName.get(name);
  if (!def) throw new ToolError(`Условия ${name} нет в схеме админки`);
  return compactValue({
    name: def.name,
    label: def.label,
    type: def.type,
    default_value: def.value,
    ...inlineOptions(
      def.collection ?? [],
      `find_options({kind: "conditions", name: "${def.name}", query})`,
    ),
    types: def.availableTypes,
    extra_types: def.availableExtraTypes,
    format: `В conditions задачи — элемент {"${def.name}": <значение как default_value>}`,
  });
}

/**
 * Поля действия, как их ждёт update_draft: {action, fields}. У полей со списком — варианты
 * (длинные — началом) и как искать остальные; значение такого поля — список id.
 */
function actionFormat(name: string, schema: ParsedConditionsSchema | null) {
  const def = getActionDef(name);
  if (!def || !ACTION_TYPES.includes(name)) throw new ToolError(`Нет действия ${name}`);
  const lists = actionFieldOptions(schema);
  const fields = [...def.conditionFields, ...def.attributeFields].map((field) => {
    const listKey = field.optionsKey ?? field.key;
    const search = `find_options({kind: "action_field", name: "${listKey}", query})`;
    if (field.remoteOptions || listKey === REMOTE_GAMES_FIELD) {
      return compactValue({
        key: field.key,
        label: field.label,
        widget: field.widget,
        how_to_fill: `Список id; вариантов тысячи — ищи по названию: ${search}`,
      });
    }
    const options = lists[listKey]?.length ? lists[listKey] : field.options;
    return compactValue({
      key: field.key,
      label: field.label,
      widget: field.widget,
      hint: field.hint,
      ...(options?.length ? inlineOptions(options, search) : {}),
    });
  });
  return {
    type: def.type,
    label: def.label,
    fields,
    note: "Суммы в поинтах: 100 поинтов = 1 евро",
  };
}

function getReference(ctx: AgentContext, args: Record<string, unknown>) {
  const kind = String(args.kind ?? "");
  const name = String(args.name ?? "").trim();
  const { meta, conditionsSchema, countries } = ctx.refs;
  const need = <T>(value: T | null, what: string): T => {
    if (!value) throw new ToolError(`Справочник «${what}» не загрузился — поле не заполнять`);
    return value;
  };
  switch (kind) {
    case "tags": {
      const { options, ...rest } = inlineOptions(
        need(meta, "теги").tags,
        'find_options({kind: "tags", query})',
      );
      return { tags: options, ...rest };
    }
    case "bonus_groups": {
      const { options, ...rest } = inlineOptions(
        need(meta, "группы бонусов").bonuses,
        'find_options({kind: "bonus_groups", query: "50 pts"})',
      );
      return {
        bonus_groups: options,
        ...rest,
        about: "Число pts в конце названия группы — награда в поинтах (100 поинтов = 1 евро)",
      };
    }
    case "task_fields": {
      const m = need(meta, "поля задачи");
      return {
        types: labeled(m.types, typeLabel),
        categories: labeled(m.categories, categoryLabel),
        priorities: labeled(m.priorities, priorityLabel),
        events: labeled(m.events, eventLabel),
        notification_events: labeled(m.notification_events, notificationEventLabel),
      };
    }
    case "conditions": {
      const schema = need(conditionsSchema, "условия таргетинга");
      if (!name) {
        return {
          conditions: schema.conditions.map((def) => ({
            name: def.name,
            label: def.label,
            type: def.type,
          })),
          note: 'Подробности и формат значения — get_reference({kind: "conditions", name})',
        };
      }
      return conditionFormat(schema, name);
    }
    case "actions": {
      if (!name)
        return { actions: ACTION_TYPES.map((type) => ({ type, label: actionTypeLabel(type) })) };
      return actionFormat(name, conditionsSchema);
    }
    case "countries": {
      const data = need(countries, "страны");
      return {
        countries: data.countries.map((c) => ({ code: c.code, name: c.ru || c.en })),
        countries_lists: data.countriesLists,
      };
    }
    default:
      throw new ToolError(
        "kind: tags | bonus_groups | task_fields | conditions | actions | countries",
      );
  }
}

// ---------------------------------------------------------------------------
// Описания для модели и диспетчер
// ---------------------------------------------------------------------------

const ID_PARAM = { type: "string", description: "id черновика на канве (local_…)" };

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown> = {},
  required: string[] = [],
): AgentToolDef {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: { type: "object", properties, required, additionalProperties: false },
    },
  };
}

/** Условие выборки задач каталога — общее у поиска и добавления на канву. */
const CATALOG_FILTER = {
  query: {
    type: "string",
    description: "Слова из названия, ID для фронта или id; совпасть должны все",
  },
  state: { type: "string", description: "Статус задачи, например draft или active" },
  type: { type: "string", description: "Тип задачи: interactive, achievement, sequence" },
  offset: { type: "integer", description: "С какой задачи страница (next_offset прошлого ответа)" },
};

export const AGENT_TOOLS: AgentToolDef[] = [
  tool(
    "list_canvas_tasks",
    "Что сейчас на канве: черновики и задачи с бэка — id, название, ID для фронта, статус, тип. Страницы по 100.",
    { offset: CATALOG_FILTER.offset },
  ),
  tool(
    "read_tasks",
    "Только чтение: полная настройка задач в любом статусе (таргетинг, действия, награды, даты, тексты) — " +
      "для анализа, таблиц и проверок. По ids или по условию как в find_backend_tasks. fields — только нужные " +
      "поля (имена как в get_draft: conditions, serialized_main_actions, main_bonus_group_id, available_from…), " +
      "тогда задач на странице больше. Страница режется по объёму: next_offset — следующая.",
    {
      ids: { type: "array", items: { type: "string" }, description: "id задач" },
      ...CATALOG_FILTER,
      fields: { type: "array", items: { type: "string" }, description: "Какие поля вернуть" },
    },
  ),
  tool(
    "list_drafts",
    "Локальные черновики на канве (ещё не созданы на бэке): название, связи, ошибки схемы и чего не хватает по брифу.",
  ),
  tool(
    "get_draft",
    "Черновик целиком: fields — как поля уйдут на бэк (действия плоскими полями), brief — что написал автор пакета в графике, links — связи на канве, validation — ошибки и подсказки. " +
      "Работает и для задач на бэке в статусе draft (числовой id): их читает свежими из админки.",
    { id: ID_PARAM },
    ["id"],
  ),
  tool(
    "update_draft",
    "Поменять поля черновика на канве (на бэк ничего не уходит). Ключи — как в fields из get_draft. " +
      "serialized_main_actions / serialized_secondary_actions — список {action, fields} целиком; " +
      "conditions — список {<условие>: <значение>} целиком, связи gamification_tasks сохраняются сами; " +
      "locales — объект {код языка: название}, дополняет имеющиеся. Возвращает validation после правки. " +
      "Для задачи на бэке (draft) правки копятся в рабочей копии — отправь их save_draft_on_backend.",
    {
      id: ID_PARAM,
      fields: {
        type: "object",
        description: `Поля для замены. Можно: ${EDITABLE_FIELDS.join(", ")}`,
      },
    },
    ["id", "fields"],
  ),
  tool(
    "create_draft_on_backend",
    "Создать черновик в админке PromoHub в статусе «черновик» (игрокам не виден). Только при пустом validation.errors. " +
      "Предшественников создавай раньше последователей. После создания у задачи будет числовой id.",
    {
      id: ID_PARAM,
      notes: {
        type: "string",
        description:
          "Для проверяющего: что заполнено или исправлено и почему, в чём нет уверенности",
      },
    },
    ["id", "notes"],
  ),
  tool(
    "save_draft_on_backend",
    "Отправить правки задачи на бэке (статус draft) в админку. Берёт свежую версию задачи и меняет в ней " +
      "только поля, которые ты правил через update_draft; статус остаётся draft. Задачи в других статусах не трогает.",
    {
      id: { type: "string", description: "Числовой id задачи на бэке" },
      notes: {
        type: "string",
        description: "Для проверяющего: что поправлено и почему",
      },
    },
    ["id", "notes"],
  ),
  tool(
    "get_reference",
    "Справочники PromoHub: tags, bonus_groups, task_fields (типы, кампании, приоритеты, события, уведомления), " +
      "conditions (условия таргетинга; с name — формат значения и варианты), actions (типы действий; с name — поля), countries.",
    {
      kind: {
        type: "string",
        enum: ["tags", "bonus_groups", "task_fields", "conditions", "actions", "countries"],
      },
      name: { type: "string", description: "Для conditions и actions — код условия или действия" },
    },
    ["kind"],
  ),
  tool(
    "find_options",
    "Поиск варианта в длинном списке по части названия или id: группы игроков (conditions + name: groups), " +
      "другие условия с вариантами, поля действий (action_field + name: games — игры, game_categories, " +
      "payment_systems, tournaments, groups, scratch_cards), теги задачи, группы бонусов. " +
      "Используй, когда вариантов много или показана только часть, — не подбирай id наугад.",
    {
      kind: { type: "string", enum: ["conditions", "action_field", "tags", "bonus_groups"] },
      name: {
        type: "string",
        description: "Для conditions — код условия (groups), для action_field — ключ поля (games)",
      },
      query: { type: "string", description: "Слова из названия или id; совпасть должны все" },
    },
    ["kind", "query"],
  ),
  tool(
    "search_docs",
    "Справочник смыслов: какое условие таргетинга (kind: condition) или целевое действие (kind: action) " +
      "подходит под то, что написано в брифе. Ищет по названиям, синонимам и описаниям; отдаёт код, " +
      "название и начало описания. Ничего не нашлось — весь каталог кодов.",
    {
      kind: { type: "string", enum: ["condition", "action"] },
      query: { type: "string", description: "Что нужно настроить, словами из брифа" },
    },
    ["kind", "query"],
  ),
  tool(
    "read_doc",
    "Полное описание условия или действия из справочника (что значит и как работает) и формат значения " +
      "из схемы админки. Читай перед тем, как использовать условие или действие.",
    {
      kind: { type: "string", enum: ["condition", "action"] },
      code: { type: "string", description: "Код из search_docs" },
    },
    ["kind", "code"],
  ),
  tool(
    "find_examples",
    "До 3 похожих задач, которые создали люди: brief — что было в графике, task — итоговая настройка " +
      "(с последней правкой человека). Ищи по типу основного действия и/или словам из названия брифа.",
    {
      action: { type: "string", description: "Тип действия, например deposit или sport_bet" },
      query: { type: "string", description: "Слова из названия или описания; совпасть должны все" },
    },
  ),
  tool(
    "ask_user",
    "Спросить пользователя в чате и дождаться ответа. Только когда поле брифа и описание / условие для игрока " +
      "противоречат друг другу по смыслу (результат для игрока разный) и решить без человека нельзя. " +
      "Не спрашивай о мелочах и о том, что есть в брифе или справочниках.",
    {
      question: {
        type: "string",
        description:
          "Коротко: какая задача, что в поле брифа, что в тексте, чем это отличается для игрока",
      },
      options: {
        type: "array",
        description: "2–4 варианта решения; первый — оставить как в поле брифа",
        items: {
          type: "object",
          properties: { id: { type: "string" }, label: { type: "string" } },
          required: ["id", "label"],
          additionalProperties: false,
        },
      },
      task_id: { type: "string", description: "id задачи, о которой вопрос" },
    },
    ["question", "options"],
  ),
  tool(
    "find_backend_tasks",
    "Найти уже созданные задачи админки PromoHub в загруженном каталоге: по словам (название, ID для фронта, id), " +
      "статусу и/или типу. Страницы по 50: total — сколько всего, next_offset — следующая страница. " +
      "Отдаёт id, статус, тип и есть ли задача на канве.",
    CATALOG_FILTER,
  ),
  tool(
    "add_tasks_to_canvas",
    "Добавить уже созданные задачи админки на канву (со связями между ними) — чтобы посмотреть их или поправить " +
      "черновики (статус draft; другие статусы агент не меняет). Либо ids, либо условие как в find_backend_tasks — " +
      `тогда добавятся все найденные сразу, до ${ADD_TASKS_LIMIT}.`,
    {
      ids: {
        type: "array",
        items: { type: "string" },
        description: "id задач из find_backend_tasks",
      },
      query: CATALOG_FILTER.query,
      state: CATALOG_FILTER.state,
      type: CATALOG_FILTER.type,
    },
  ),
  tool("list_packages", "Пакеты задач в Promo Graphic.", {
    status: {
      type: "string",
      enum: ["ready", "draft", "archived", ""],
      description: "По умолчанию ready; пустая строка — все",
    },
  }),
  tool(
    "open_package",
    "Открыть пакет на канве: новые задачи станут локальными черновиками, уже созданные — подтянутся с бэка.",
    { package_id: { type: "integer" } },
    ["package_id"],
  ),
  tool(
    "list_templates",
    "Шаблоны канвы этого проекта: готовые наборы задач со связями, в том числе скопированные с других проектов (source_domain).",
  ),
  tool(
    "open_template",
    "Добавить шаблон на канву к тому, что там уже есть. У шаблона с другого проекта группы, теги и бонусы " +
      "переводятся на текущий по точному названию; что не нашлось — в unresolved.",
    { template_id: { type: "string", description: "id из list_templates" } },
    ["template_id"],
  ),
];

export async function runAgentTool(
  ctx: AgentContext,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case "list_drafts":
      return listDrafts(ctx);
    case "get_draft":
      return getDraft(ctx, args);
    case "update_draft":
      return updateDraft(ctx, args);
    case "create_draft_on_backend":
      return createDraftOnBackend(ctx, args);
    case "save_draft_on_backend":
      return saveDraftOnBackend(ctx, args);
    case "get_reference":
      return getReference(ctx, args);
    case "find_options":
      return findOptions(ctx, args);
    case "find_examples":
      return findExamples(ctx, args);
    case "ask_user":
      return askUserTool(ctx, args);
    case "search_docs":
      return searchDocs(args);
    case "read_doc":
      return readDoc(ctx, args);
    case "list_canvas_tasks":
      return listCanvasTasks(args);
    case "read_tasks":
      return readTasks(ctx, args);
    case "find_backend_tasks":
      return findBackendTasks(args);
    case "add_tasks_to_canvas":
      return addTasksToCanvas(ctx, args);
    case "list_packages":
      return listPackages(args);
    case "open_package":
      return openPackage(ctx, args);
    case "list_templates":
      return listTemplates(ctx);
    case "open_template":
      return openTemplate(ctx, args);
    default:
      throw new ToolError(`Нет инструмента ${name}`);
  }
}

/** Строка ленты для человека: что агент сейчас делает. */
export function describeToolCall(name: string, args: Record<string, unknown>): string {
  const state = useChainsStore.getState();
  const draft = () => {
    const id = String(args.id ?? "");
    const title = state.canvas[id]?.name;
    return title ? `«${title}»` : id;
  };
  switch (name) {
    case "list_drafts":
      return "Смотрю черновики на канве";
    case "get_draft":
      return `Изучаю ${draft()}`;
    case "update_draft":
      return `Правлю ${draft()}: ${Object.keys(isRecord(args.fields) ? args.fields : {}).join(", ")}`;
    case "create_draft_on_backend":
      return `Создаю на бэке ${draft()}`;
    case "save_draft_on_backend":
      return `Сохраняю правки на бэке ${draft()}`;
    case "get_reference":
      return `Справочник: ${String(args.kind ?? "")}${args.name ? ` · ${String(args.name)}` : ""}`;
    case "find_options":
      return `Ищу «${String(args.query ?? "")}» в ${String(args.name || args.kind || "")}`;
    case "search_docs":
      return `Ищу в справочнике ${args.kind === "action" ? "действий" : "условий"}: «${String(args.query ?? "")}»`;
    case "read_doc":
      return `Читаю описание ${String(args.code ?? "")}`;
    case "ask_user":
      return "Спрашиваю вас";
    case "find_examples":
      return `Смотрю, как люди настраивали ${[args.action, args.query].filter(Boolean).join(" · ")}`;
    case "list_canvas_tasks":
      return "Смотрю, что на канве";
    case "read_tasks":
      return Array.isArray(args.ids) && args.ids.length
        ? `Читаю задачи: ${args.ids.length}${args.offset ? ` · с ${String(args.offset)}` : ""}`
        : `Читаю задачи по условию: ${[args.query, args.state, args.type].filter(Boolean).join(" · ")}${args.offset ? ` · с ${String(args.offset)}` : ""}`;
    case "find_backend_tasks":
      return `Ищу задачи в админке: «${String(args.query ?? "")}»`;
    case "add_tasks_to_canvas":
      return Array.isArray(args.ids) && args.ids.length
        ? `Добавляю на канву: ${args.ids.length > 5 ? `${args.ids.length} задач` : args.ids.map((id) => `#${String(id)}`).join(", ")}`
        : `Добавляю на канву всё по условию: ${[args.query, args.state, args.type].filter(Boolean).join(" · ")}`;
    case "list_packages":
      return "Смотрю пакеты в графике";
    case "open_package":
      return `Открываю пакет #${String(args.package_id ?? "")}`;
    case "list_templates":
      return "Смотрю шаблоны проекта";
    case "open_template":
      return "Добавляю шаблон на канву";
    default:
      return name;
  }
}
