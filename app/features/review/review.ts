/**
 * Ревью задачи агента (чистая логика): по каждому полю — что в брифе из графика, что сделал агент
 * и что стоит в задаче сейчас, по секциям формы. Бриф — задание графика, пропущенное через тот же
 * маппинг, что и черновик: так сравниваются и поля, перенесённые напрямую (название, переводы,
 * действия), а не только текст подсказок. Правки человека — уроки для агента.
 */
import { type BulkContext, LINKS_CONDITION, listConditionText } from "@/features/chains/bulk-edit";
import { buildCompareRows } from "@/features/chains/compare";
import {
  SECTION_IDS,
  SECTION_TITLES,
  type SectionId,
  groupPlannerHints,
} from "@/features/task-form/task-form";
import { mapPlannerTaskToDraft } from "@/lib/graphic-task-map";
import type { TaskLike } from "@/lib/types";

import type { AgentReviewItem, ReviewDiffEntry, ReviewStatus } from "./review-api";

const EMPTY = "—";
/** Значения «в брифе этого нет»: прочерк и отсутствующее условие. */
const ABSENT_VALUES: ReadonlySet<string> = new Set([EMPTY, "не задано"]);

/** Агент относительно брифа: так же, иначе, или в брифе этого нет. */
export type BriefMatch = "match" | "differs" | "absent";

export interface ReviewRow {
  key: string;
  section: SectionId;
  label: string;
  /** Что в брифе из графика; null — задача не из графика, брифа нет. */
  brief: string | null;
  /** Как сделал агент. */
  agent: string;
  /** Как сейчас в админке; null — задача не загружена. */
  current: string | null;
  /** Человек поправил после агента. */
  changed: boolean;
  match: BriefMatch | null;
}

/** Бриф как задача PromoHub: задание графика (снимок при создании) через маппинг черновика. */
export function briefTaskOf(item: AgentReviewItem): TaskLike | null {
  if (!item.planner_task) return null;
  try {
    return mapPlannerTaskToDraft(item.planner_task);
  } catch {
    return null;
  }
}

const REWARD_KEYS: Readonly<
  Record<string, "_plannerRewardPoints" | "_plannerSecondaryRewardPoints">
> = {
  main_bonus_group_id: "_plannerRewardPoints",
  secondary_bonus_group_id: "_plannerSecondaryRewardPoints",
};

/**
 * Значение брифа для строки. Награда и тег в брифе — не id из админки, а «50 pts» и название тега:
 * их агент сам подбирает по справочнику, поэтому и показываются они так, как в брифе.
 */
function briefValue(key: string, brief: TaskLike, mapped: string): string {
  const reward = REWARD_KEYS[key];
  if (reward) {
    const points = brief[reward];
    return points == null || points === "" ? EMPTY : `${String(points)} pts`;
  }
  if (key === "tag") return text(brief._plannerTag);
  return mapped;
}

function normalize(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Совпадает ли сделанное агентом с брифом. Награду сверяем по числу pts в названии группы. */
export function briefMatch(key: string, brief: string, agent: string): BriefMatch {
  if (ABSENT_VALUES.has(brief)) return "absent";
  if (REWARD_KEYS[key]) {
    const points = /\d+/.exec(brief)?.[0];
    return points && new RegExp(`(^|\\D)${points}(\\D|$)`).test(agent) ? "match" : "differs";
  }
  return normalize(brief) === normalize(agent) ? "match" : "differs";
}

/**
 * Задача, как её сохранил агент. Берём ответ админки после создания, а не payload: текущая задача
 * тоже читается из админки, и одинаковая нормализация не даст ложных расхождений.
 */
export function agentTaskOf(item: AgentReviewItem): TaskLike | null {
  return item.result ?? item.payload?.gamification_task ?? null;
}

function text(value: unknown): string {
  const s = String(value ?? "").trim();
  return s || EMPTY;
}

function localeCodes(tasks: ReadonlyArray<TaskLike>): string[] {
  const codes = new Set<string>();
  for (const task of tasks) {
    const locales = task.locales;
    if (locales && typeof locales === "object" && !Array.isArray(locales)) {
      for (const [code, title] of Object.entries(locales))
        if (String(title ?? "").trim()) codes.add(code);
    }
  }
  return [...codes].sort();
}

function localeOf(task: TaskLike, code: string): string {
  const locales = task.locales as Record<string, unknown> | undefined;
  return text(locales?.[code]);
}

/** Связи задачи (gamification_tasks) текстом: «Включая: #1450, #1451 · любое · только выполненные». */
function linksOf(task: TaskLike): string | null {
  const conditions = Array.isArray(task.conditions) ? task.conditions : [];
  for (const entry of conditions) {
    const value = (entry as Record<string, unknown> | null)?.[LINKS_CONDITION] as
      { list?: unknown[] } | undefined;
    if (!value) continue;
    const list = Array.isArray(value.list) ? value.list.map((id) => `#${String(id)}`) : [];
    return listConditionText({ ...value, list });
  }
  return null;
}

/** Строки таргетинга фильтр «Скрыть пустые» не прячет: «нет» и «не задано» там — тоже настройка. */
export function isTargetingRow(row: ReviewRow): boolean {
  return row.section === "targeting";
}

export function buildReviewRows(
  agentTask: TaskLike,
  current: TaskLike | null,
  ctx: BulkContext = {},
  brief: TaskLike | null = null,
): ReviewRow[] {
  // Порядок в tasks: агент, сейчас (если загружена), бриф (если есть).
  const tasks = [agentTask, ...(current ? [current] : []), ...(brief ? [brief] : [])];
  const briefAt = brief ? tasks.length - 1 : -1;
  const row = (key: string, section: SectionId, label: string, values: string[]): ReviewRow => {
    const agent = values[0] ?? EMPTY;
    const briefText = brief ? briefValue(key, brief, values[briefAt] ?? EMPTY) : null;
    return {
      key,
      section,
      label,
      brief: briefText,
      agent,
      current: current ? (values[1] ?? EMPTY) : null,
      changed: current != null && agent !== values[1],
      match: briefText == null ? null : briefMatch(key, briefText, agent),
    };
  };

  const rows: ReviewRow[] = [
    row(
      "name",
      "basic",
      "Название",
      tasks.map((t) => text(t.name)),
    ),
    row(
      "frontend_identifier",
      "basic",
      "ID для фронта",
      tasks.map((t) => text(t.frontend_identifier)),
    ),
    ...localeCodes(tasks).map((code) =>
      row(
        `locale:${code}`,
        "basic",
        `Название на фронте (${code})`,
        tasks.map((t) => localeOf(t, code)),
      ),
    ),
  ];
  for (const compare of buildCompareRows(tasks, ctx)) {
    if (compare.key === "locales") continue;
    rows.push(
      row(
        compare.key,
        compare.section,
        compare.label,
        compare.cells.map((c) => c.text),
      ),
    );
  }
  // Связи сравнение не показывает (их правят стрелками), а в ревью они нужны для полной картины.
  if (tasks.some((t) => linksOf(t))) {
    rows.push(
      row(
        LINKS_CONDITION,
        "targeting",
        "Связи: полученные задания",
        tasks.map((t) => linksOf(t) ?? "не задано"),
      ),
    );
  }
  const order = (r: ReviewRow) => SECTION_IDS.indexOf(r.section);
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => order(a.r) - order(b.r) || a.i - b.i)
    .map(({ r }) => r);
}

export interface ReviewStats {
  match: number;
  differs: number;
  absent: number;
  changed: number;
}

/** Сводка по строкам: сколько как в брифе, иначе, без брифа и поправлено человеком. */
export function reviewStats(rows: ReadonlyArray<ReviewRow>): ReviewStats {
  const stats: ReviewStats = { match: 0, differs: 0, absent: 0, changed: 0 };
  for (const row of rows) {
    if (row.match) stats[row.match] += 1;
    if (row.changed) stats.changed += 1;
  }
  return stats;
}

/** Строка без значений ни в брифе, ни у агента, ни сейчас — её можно скрыть. */
export function isEmptyRow(row: ReviewRow): boolean {
  const values = [row.agent, row.current, row.brief].filter((v): v is string => v != null);
  return values.every((v) => ABSENT_VALUES.has(v) || v === "нет" || v === "Нет");
}

/** Поля, которые человек поправил после агента. */
export function reviewDiff(rows: ReadonlyArray<ReviewRow>): ReviewDiffEntry[] {
  return rows
    .filter((r) => r.changed)
    .map((r) => ({
      key: r.key,
      label: r.label,
      section: SECTION_TITLES[r.section],
      agent: r.agent,
      human: r.current ?? EMPTY,
    }));
}

export interface BriefView {
  general: string | null;
  sections: Partial<Record<SectionId, string>>;
}

/**
 * Текст брифа, не разложенный по полям, — по секциям формы. Считается из того же свежего маппинга
 * задания графика, что и колонка брифа: подсказки, сохранённые при создании, могли устареть
 * («не распознано» для значения, которое маппинг теперь переносит в поле).
 */
export function briefOf(item: AgentReviewItem): BriefView {
  const hints = groupPlannerHints(briefTaskOf(item) ?? item.draft);
  const sections: Partial<Record<SectionId, string>> = {};
  for (const id of SECTION_IDS) {
    const box = hints.sections[id];
    if (box?.text) sections[id] = box.text;
  }
  return { general: hints.top?.text ?? null, sections };
}

export interface ReviewSection {
  id: SectionId;
  title: string;
  brief: string | null;
  rows: ReviewRow[];
}

/** Секции в порядке формы: те, где есть поля или бриф. */
export function reviewSections(rows: ReadonlyArray<ReviewRow>, brief: BriefView): ReviewSection[] {
  return SECTION_IDS.map((id) => ({
    id,
    title: SECTION_TITLES[id],
    brief: brief.sections[id] ?? null,
    rows: rows.filter((r) => r.section === id),
  })).filter((s) => s.rows.length || s.brief);
}

/** Причины, по которым агент ошибся, — по ним разбираются ревью и пишутся уроки. */
export const REVIEW_REASONS = [
  "Не по брифу",
  "Выдумал значение",
  "Пропустил поле",
  "Не тот бонус",
  "Не те даты",
  "Не тот таргетинг",
  "Неверные действия",
  "Неверные названия",
] as const;

/** Итог ревью: отклонено, принято как есть или принято с правками человека. */
export function verdictStatus(
  diff: ReadonlyArray<ReviewDiffEntry>,
  rejected: boolean,
): ReviewStatus {
  if (rejected) return "rejected";
  return diff.length ? "fixed" : "approved";
}

export const VERDICT_LABELS: Record<ReviewStatus, string> = {
  approved: "Принято",
  fixed: "Принято с правками",
  rejected: "Отклонено",
};

const LESSON_VALUE_LIMIT = 80;

function clip(value: string): string {
  return value.length > LESSON_VALUE_LIMIT ? `${value.slice(0, LESSON_VALUE_LIMIT - 1)}…` : value;
}

/**
 * Черновик урока для агента из правок и комментария. Человек дописывает общее правило —
 * «почему», а не только «что»: пример с конкретными значениями агент получит и так.
 */
export function lessonDraft(
  diff: ReadonlyArray<ReviewDiffEntry>,
  comment: string,
  reasons: ReadonlyArray<string>,
): string {
  const parts: string[] = [];
  if (comment.trim()) parts.push(comment.trim());
  else if (reasons.length) parts.push(`${reasons.join(", ")}.`);
  const changes = diff
    .slice(0, 5)
    .map((d) => `${d.label}: не «${clip(d.agent)}», а «${clip(d.human)}»`);
  if (changes.length) parts.push(`${changes.join("; ")}.`);
  return parts.join(" ");
}
