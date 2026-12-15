/**
 * Шаблоны канвы — асинхронная часть: сохранение/перезапись в storage, загрузка шаблона на канву
 * (каталог подгружается, если задач шаблона в нём нет), копирование задачи или шаблона
 * на другой проект локальным черновиком. Главный store ведётся через useChainsStore.getState().
 */
import {
  type CanvasTemplate,
  type CanvasViewport,
  getDomainCanvasTemplates,
  upsertDomainCanvasTemplate,
} from "@/lib/storage";
import { fetchTask } from "@/lib/task-api";
import type { TaskLike } from "@/lib/types";

import { EMPTY_GRAPH, stripLocalTaskIds } from "./graph";
import { useLabelsStore } from "./labels-store";
import { fetchTasksForCanvas, useChainsStore } from "./store";
import {
  type FlowViewport,
  addTemplateDrafts,
  buildLocalDraftTemplateFromSourceTemplate,
  buildLocalDraftTemplateFromTask,
  buildTemplateSaveToastMessage,
  countTemplateTasks,
  flowViewportFromTemplate,
  planTemplateCanvas,
  restoreGraphFromTemplate,
  serializeCanvasTemplate,
  snapshotTaskBodyForDraft,
  templateCatalogIds,
} from "./templates";

const MAX_CATALOG_PAGES = 40;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type SaveTemplateInput =
  { mode: "new"; name: string } | { mode: "overwrite"; templateId: string };

export interface SaveTemplateResult {
  template: CanvasTemplate;
  isUpdate: boolean;
  message: string;
  /** Есть несохранённые изменения данных задач — в шаблон они не входят. */
  warning: boolean;
}

/** Сохраняет текущую канву как шаблон домена. Ошибки (лимит, пустое имя) — исключением. */
export async function saveCanvasTemplate(
  input: SaveTemplateInput,
  viewport: CanvasViewport,
): Promise<SaveTemplateResult> {
  const store = useChainsStore.getState();
  const domain = store.domain;
  if (!domain) throw new Error("Выберите домен");
  const templates = await getDomainCanvasTemplates(domain);

  let name: string;
  let existing: CanvasTemplate | undefined;
  if (input.mode === "overwrite") {
    existing = templates.find((t) => t.id === input.templateId);
    if (!existing) throw new Error("Шаблон не найден — обновите список");
    name = existing.name;
  } else {
    name = input.name.trim();
    if (!name) throw new Error("Введите название шаблона");
    existing = templates.find((t) => t.name === name);
  }

  const template = serializeCanvasTemplate(
    {
      domain,
      canvas: store.canvas,
      edges: store.edges,
      targetConfigs: store.targetConfigs,
      labels: useLabelsStore.getState().serialize(),
      viewport,
    },
    name,
    { existingId: existing?.id ?? null, createdAt: existing?.createdAt ?? null },
  );
  await upsertDomainCanvasTemplate(domain, template);
  const dirtyCount = store.dirtyTargets.length;
  return {
    template,
    isUpdate: !!existing,
    message: buildTemplateSaveToastMessage(
      name,
      !!existing,
      countTemplateTasks(template),
      dirtyCount,
    ),
    warning: dirtyCount > 0,
  };
}

export interface ApplyTemplateOptions {
  ensureAuthenticated: (domain: string) => Promise<boolean>;
}

export interface ApplyTemplateResult {
  placed: string[];
  missing: string[];
  draftCount: number;
  viewport: FlowViewport | null;
  message: string;
  warning: boolean;
}

/** Догружает каталог страницами, пока не найдутся все `ids` или страницы не кончатся. */
async function ensureCatalogHas(ids: string[]): Promise<void> {
  const store = useChainsStore.getState;
  const missing = () => ids.filter((id) => !store().catalog[id]);
  if (!missing().length) return;
  if (!store().catalogOrder.length) await store().loadCatalog(true);
  for (
    let page = 0;
    page < MAX_CATALOG_PAGES && missing().length && store().catalogHasMore;
    page++
  ) {
    await store().loadCatalog(false);
  }
}

/**
 * Загружает шаблон на канву: канва очищается, задачи ставятся из каталога по id,
 * черновики — из `taskBodies`, затем рёбра, настройки связей, подписи и viewport.
 */
export async function applyCanvasTemplate(
  template: CanvasTemplate,
  { ensureAuthenticated }: ApplyTemplateOptions,
): Promise<ApplyTemplateResult> {
  const store = useChainsStore.getState();
  const domain = store.domain;
  if (!domain) throw new Error("Выберите домен");
  const title = `Шаблон «${template.name}»`;
  const stage = (note: string) =>
    useChainsStore.setState({ addProgress: { title, note, done: 0, total: null } });

  let plan: ReturnType<typeof planTemplateCanvas>;
  let loaded: Map<string, TaskLike>;
  try {
    const catalogIds = templateCatalogIds(template);
    if (catalogIds.length) {
      stage("Проверяю вход в админку…");
      const authed = await ensureAuthenticated(domain);
      const absent = catalogIds.filter((id) => !store.catalog[id]);
      if (absent.length) {
        if (!authed) throw new Error("Вход не выполнен — задачи шаблона не загружены");
        stage("Ищу задачи шаблона в каталоге…");
        await ensureCatalogHas(absent);
      }
    }

    plan = planTemplateCanvas(template, useChainsStore.getState().catalog);
    // Сначала все задачи с бэка, потом канва — одним обновлением (без перерисовки на каждый ответ).
    ({ loaded } = await fetchTasksForCanvas(domain, plan.catalogIds, title));
  } finally {
    useChainsStore.setState({ addProgress: null });
  }

  const canvas = { ...plan.placed };
  for (const id of plan.catalogIds) {
    const task = canvas[id];
    if (!task) continue;
    const full = loaded.get(id);
    // Не загрузилась — карточка остаётся с данными каталога и без условий.
    canvas[id] = full
      ? {
          ...task,
          full,
          conditions: (full.conditions as typeof task.conditions) ?? [],
          name: String(full.name || task.name),
          frontend_identifier: String(full.frontend_identifier || task.frontend_identifier),
        }
      : { ...task, conditions: [] };
  }
  useChainsStore.setState({
    ...restoreGraphFromTemplate({ ...EMPTY_GRAPH, canvas }, template),
    detachedDeps: {},
    selectedTaskId: null,
    selectedIds: [],
    selectedEdge: null,
  });
  useLabelsStore.getState().clear();
  useLabelsStore.getState().load(template.labels);
  await useChainsStore.getState().persistPositions();

  const placed = Object.keys(useChainsStore.getState().canvas);
  const loadedCount = placed.length;
  useChainsStore.getState().setStatus(`Шаблон «${template.name}»: на канве ${loadedCount} задач`);

  const draftCount = plan.draftIds.length;
  let message: string;
  if (plan.missing.length) {
    message = `Шаблон загружен. ${plan.missing.length} задач не найдено в каталоге и пропущено`;
  } else if (draftCount) {
    message = `Шаблон «${template.name}» загружен (${loadedCount} задач, ${draftCount} только локально). Поправьте данные и сохраните на бэк.`;
  } else {
    message = `Шаблон «${template.name}» загружен (${loadedCount} задач)`;
  }
  return {
    placed,
    missing: plan.missing,
    draftCount,
    viewport: flowViewportFromTemplate(template.viewport),
    message,
    warning: plan.missing.length > 0,
  };
}

export interface AddTemplateResult {
  drafts: string[];
  fromBackend: string[];
  alreadyOnCanvas: string[];
  /** Нет в каталоге, не загрузились или черновик без тела. */
  missing: string[];
}

/** Добавляет шаблон к тому, что уже на канве (applyCanvasTemplate канву заменяет). */
export async function addTemplateToCanvas(
  template: CanvasTemplate,
  { ensureAuthenticated }: ApplyTemplateOptions,
): Promise<AddTemplateResult> {
  const domain = useChainsStore.getState().domain;
  if (!domain) throw new Error("Выберите домен");
  const before = useChainsStore.getState().canvas;
  const ids = Object.keys(template.canvas ?? {});
  const catalogIds = templateCatalogIds(template).filter((id) => !before[id]);
  if (catalogIds.length) {
    if (!(await ensureAuthenticated(domain))) {
      throw new Error("Вход не выполнен — задачи шаблона не загружены");
    }
    await ensureCatalogHas(catalogIds);
    try {
      await useChainsStore.getState().addToCanvas(catalogIds);
    } catch (err) {
      // Часть задач не загрузилась — остальные уже на канве, недостающие попадут в missing.
      if (!catalogIds.some((id) => useChainsStore.getState().canvas[id])) throw err;
    }
    if (useChainsStore.getState().domain !== domain) {
      throw new Error("Пока шаблон загружался, выбрали другой домен");
    }
  }
  useChainsStore.setState((s) => {
    const plan = planTemplateCanvas(template, s.catalog);
    return addTemplateDrafts(
      s,
      template,
      plan.draftIds.map((id) => plan.placed[id]!),
    );
  });
  await useChainsStore.getState().persistPositions();

  const after = useChainsStore.getState().canvas;
  const added = ids.filter((id) => !before[id] && after[id]);
  return {
    drafts: added.filter((id) => after[id]!.localOnly),
    fromBackend: added.filter((id) => !after[id]!.localOnly),
    alreadyOnCanvas: ids.filter((id) => before[id]),
    missing: ids.filter((id) => !after[id]),
  };
}

/** Полное тело задачи для копирования: с канвы (у черновика — без локальных id в связях) или с бэка. */
export async function loadFullTaskForCopy(taskId: string): Promise<TaskLike> {
  const state = useChainsStore.getState();
  const id = String(taskId);
  const task = state.canvas[id];
  if (task?.localOnly) {
    if (!task.full) throw new Error("У локального черновика нет данных задачи");
    const conditions = task.conditions ?? (task.full.conditions as TaskLike["conditions"]) ?? [];
    return {
      ...task.full,
      conditions: stripLocalTaskIds(state, Array.isArray(conditions) ? conditions : []),
    };
  }
  if (task?.full) return task.full;
  return fetchTask(state.domain, id);
}

export interface CopyTaskResult {
  template: CanvasTemplate;
  message: string;
}

/** Задача → локальный черновик в шаблонах целевого домена (без создания на бэке). */
export async function copyTaskToProject(
  taskId: string,
  targetDomain: string,
): Promise<CopyTaskResult> {
  const store = useChainsStore.getState();
  store.setStatus(`Готовлю локальный черновик для ${targetDomain}…`);
  try {
    const full = await loadFullTaskForCopy(taskId);
    const fallbackName = store.canvas[taskId]?.name ?? store.catalog[taskId]?.name ?? "";
    const template = buildLocalDraftTemplateFromTask(taskId, full, fallbackName, {
      targetDomain,
      sourceDomain: store.domain,
    });
    await upsertDomainCanvasTemplate(targetDomain, template);
    useChainsStore.getState().setStatus(`Локальный черновик сохранён в шаблонах ${targetDomain}`);
    return {
      template,
      message: `Черновик задачи сохранён на ${targetDomain}. Откройте проект → «Загрузить шаблон», затем поправьте данные перед сохранением на бэк.`,
    };
  } catch (err) {
    useChainsStore.getState().setStatus(`Ошибка копирования черновика: ${errorText(err)}`, true);
    throw new Error(`Не удалось сохранить черновик: ${errorText(err)}`, { cause: err });
  }
}

/** Тела задач шаблона: из taskBodies, с канвы или с бэка текущего домена. */
export async function gatherTaskBodiesForTemplateCopy(
  template: CanvasTemplate,
): Promise<{ bodies: Record<string, TaskLike>; failed: string[] }> {
  const canvas = template.canvas ?? {};
  const existingBodies = template.taskBodies ?? {};
  const ids = Object.keys(canvas);
  const bodies: Record<string, TaskLike> = {};
  const failed: string[] = [];

  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i]!;
    useChainsStore
      .getState()
      .setStatus(`Собираю данные задач шаблона: ${i + 1}/${ids.length} (#${id})…`);
    const stored = existingBodies[id];
    if (stored) {
      bodies[id] = snapshotTaskBodyForDraft(stored);
      continue;
    }
    const onCanvas = useChainsStore.getState().canvas[id];
    if (onCanvas?.full) {
      bodies[id] = snapshotTaskBodyForDraft(onCanvas.full);
      continue;
    }
    if (canvas[id]?.localOnly === true) {
      failed.push(id);
      continue;
    }
    try {
      bodies[id] = snapshotTaskBodyForDraft(await loadFullTaskForCopy(id));
    } catch {
      failed.push(id);
    }
  }
  return { bodies, failed };
}

export interface CopyTemplateResult {
  template: CanvasTemplate;
  copiedCount: number;
  failed: string[];
  message: string;
  warning: boolean;
}

/** Шаблон текущего домена → шаблон-черновик на целевом домене (все задачи локальные). */
export async function copyTemplateToProject(
  templateId: string,
  targetDomain: string,
): Promise<CopyTemplateResult> {
  const store = useChainsStore.getState();
  const domain = store.domain;
  const templates = domain ? await getDomainCanvasTemplates(domain) : [];
  const source = templates.find((t) => t.id === templateId);
  if (!source) throw new Error("Шаблон не найден на текущем домене");
  if (!countTemplateTasks(source)) throw new Error("В выбранном шаблоне нет задач");

  store.setStatus(`Готовлю черновик шаблона для ${targetDomain}…`);
  try {
    const { bodies, failed } = await gatherTaskBodiesForTemplateCopy(source);
    const copiedCount = Object.keys(bodies).length;
    if (!copiedCount) {
      useChainsStore.getState().setStatus("Копирование шаблона отменено: нет данных задач", true);
      throw new Error("Не удалось загрузить данные ни одной задачи шаблона. Черновик не сохранён.");
    }
    const template = buildLocalDraftTemplateFromSourceTemplate(source, bodies, {
      targetDomain,
      sourceDomain: domain,
    });
    await upsertDomainCanvasTemplate(targetDomain, template);

    let message = `Шаблон «${template.name}» сохранён на ${targetDomain} (${copiedCount} задач`;
    if (template.edges.length) message += `, ${template.edges.length} связей`;
    message += "). Откройте проект → «Загрузить шаблон».";
    if (failed.length) {
      message += ` Не удалось загрузить ${failed.length} задач: ${failed.slice(0, 8).join(", ")}${failed.length > 8 ? "…" : ""}.`;
    }
    useChainsStore
      .getState()
      .setStatus(
        failed.length
          ? `Черновик шаблона сохранён на ${targetDomain} (пропущено ${failed.length})`
          : `Черновик шаблона сохранён в шаблонах ${targetDomain}`,
      );
    return { template, copiedCount, failed, message, warning: failed.length > 0 };
  } catch (err) {
    useChainsStore.getState().setStatus(`Ошибка копирования шаблона: ${errorText(err)}`, true);
    throw err;
  }
}
