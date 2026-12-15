/**
 * Перевод id в черновике, скопированном с другого проекта: у каждой админки свои id групп, тегов,
 * бонусов и т.д. Чужой id либо заменяется на свой по точному названию, либо убирается из задачи
 * и попадает в `_foreignIds` — угаданный id хуже пустого поля. Чистая часть, без chrome.* и React.
 */
import type { MetaBonus, MetaRef } from "@/lib/meta";
import type { TaskLike } from "@/lib/types";

import { isLocalId } from "./graph";

type IdKind =
  | "groups"
  | "game_categories"
  | "payment_systems"
  | "dsl_tags"
  | "countries_lists"
  /** Числовой id чужой админки, название которого узнать негде. */
  | "opaque";

/** Виды, где id — сам код: годится, если такой же есть в текущем проекте. */
type CodeKind = Exclude<IdKind, "groups" | "opaque">;

export interface ForeignId {
  /** Поле задачи: запись снимается, когда его заново задали. */
  field: string;
  /** Где именно: условие, действие или само поле. */
  what: string;
  id: string;
  name?: string;
  reason: string;
}

export interface TranslateTargets {
  tags: MetaRef[];
  bonuses: MetaBonus[];
  groups: ReadonlyArray<{ id: string; label: string }>;
  /** Коды текущего проекта; undefined — список не загружен, проверить нельзя. */
  codes: Partial<Record<CodeKind, ReadonlySet<string>>>;
  /** Названия групп исходного проекта: id → название. */
  sourceGroups: ReadonlyMap<string, string>;
}

/** Где лежат id внутри условия или действия — по имени ключа. */
const KIND_BY_KEY: Record<string, IdKind> = {
  group_id: "groups",
  group_ids: "groups",
  game_category: "game_categories",
  game_categories: "game_categories",
  payment_systems: "payment_systems",
  paymentSystems: "payment_systems",
  dsl_tag: "dsl_tags",
  tournament_id: "opaque",
  tournament_ids: "opaque",
  scratch_cards: "opaque",
  scratch_card_ids: "opaque",
};

/** Условия, у которых id лежат в общем ключе `list`. */
const KIND_BY_LIST_CONDITION: Record<string, IdKind> = {
  groups: "groups",
  deposit_payment_systems: "payment_systems",
  cashout_payment_systems: "payment_systems",
  tags: "opaque",
  comp_points_boosters: "opaque",
  personal_manager: "opaque",
  affiliates_user: "opaque",
  partner_id: "opaque",
  stag: "opaque",
  user_id: "opaque",
  account_id: "opaque",
};

const ACTION_FIELDS = ["serialized_main_actions", "serialized_secondary_actions"] as const;

/** Новый id или null — убрать. */
type Visit = (kind: IdKind, id: string, field: string, what: string) => string | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const normalizeName = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");

function mapIds(value: unknown, visit: (id: string) => string | null): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => mapIds(item, visit)).filter((item) => item !== null);
  }
  if (isRecord(value)) {
    if (value.id == null) return value;
    const id = mapIds(value.id, visit);
    return id === null ? null : { ...value, id };
  }
  if (value === null || value === undefined || value === "") return value;
  const next = visit(String(value));
  return next !== null && typeof value === "number" ? Number(next) : next;
}

function mapBlock(
  block: unknown,
  kindOf: (key: string) => IdKind | undefined,
  visit: (kind: IdKind, id: string) => string | null,
): unknown {
  if (!isRecord(block)) return block;
  return Object.fromEntries(
    Object.entries(block).map(([key, value]) => {
      const kind = kindOf(key);
      return [key, kind ? mapIds(value, (id) => visit(kind, id)) : value];
    }),
  );
}

function conditionKind(name: string, value: unknown, key: string): IdKind | undefined {
  if (key === "list") {
    if (name === "profile_country") {
      return isRecord(value) && value.matchingType === "countries_lists"
        ? "countries_lists"
        : undefined;
    }
    return KIND_BY_LIST_CONDITION[name];
  }
  if (name === "issued_bonus_by_dsl_tag" && key === "title") return "dsl_tags";
  return KIND_BY_KEY[key];
}

/** Обходит id в условиях, действиях и уровнях стран; тег и бонусы — отдельно. */
function mapTaskIds(body: TaskLike, visit: Visit): TaskLike {
  const next: TaskLike = { ...body };
  if (Array.isArray(body.conditions)) {
    next.conditions = (body.conditions as unknown[]).map((item) =>
      isRecord(item)
        ? Object.fromEntries(
            Object.entries(item).map(([name, value]) => [
              name,
              mapBlock(
                value,
                (key) => conditionKind(name, value, key),
                (kind, id) => visit(kind, id, "conditions", name),
              ),
            ]),
          )
        : item,
    ) as TaskLike["conditions"];
  }
  for (const field of ACTION_FIELDS) {
    const list = body[field];
    if (!Array.isArray(list)) continue;
    next[field] = (list as unknown[]).map((item) => {
      if (!isRecord(item)) return item;
      const mapPart = (part: unknown) =>
        mapBlock(
          part,
          (key) => KIND_BY_KEY[key],
          (kind, id) => visit(kind, id, field, String(item.action ?? "")),
        );
      return {
        ...item,
        ...("requirements" in item ? { requirements: mapPart(item.requirements) } : {}),
        ...("conditions" in item ? { conditions: mapPart(item.conditions) } : {}),
      };
    });
  }
  next.countries_lists = mapIds(body.countries_lists, (id) =>
    visit("countries_lists", id, "countries_lists", "countries_lists"),
  );
  return next;
}

/** id групп исходного проекта, названия которых нужны для перевода. */
export function sourceGroupIds(bodies: Iterable<TaskLike>): string[] {
  const ids = new Set<string>();
  for (const body of bodies) {
    mapTaskIds(body, (kind, id) => {
      if (kind === "groups") ids.add(id);
      return id;
    });
  }
  return [...ids];
}

/** Единственный вариант с тем же названием; иначе причина, почему его нет. */
function matchByName<T>(
  name: string,
  options: ReadonlyArray<T>,
  nameOf: (option: T) => string,
): { match: T } | { reason: string } {
  const wanted = normalizeName(name);
  const found = wanted ? options.filter((o) => normalizeName(nameOf(o)) === wanted) : [];
  if (found.length === 1) return { match: found[0]! };
  return {
    reason: found.length
      ? "в текущем проекте несколько вариантов с таким названием"
      : "в текущем проекте нет варианта с таким названием",
  };
}

/** Название из id бонуса «тип:НАЗВАНИЕ:НАЗВАНИЕ». */
const bonusName = (id: string) => id.split(":")[1] ?? "";

/**
 * Тело черновика с id текущего проекта. `linksIn` — сколько связей с предшественниками перенёс сам
 * шаблон: id задач исходного проекта из условия «Полученные задания» здесь не годятся.
 */
export function translateTaskIds(
  body: TaskLike,
  targets: TranslateTargets,
  linksIn: number,
): TaskLike {
  const foreign: ForeignId[] = [];
  const report = (entry: ForeignId) => {
    const same = (e: ForeignId) =>
      e.field === entry.field && e.what === entry.what && e.id === entry.id;
    if (!foreign.some(same)) foreign.push(entry);
    return null;
  };

  const next = mapTaskIds(body, (kind, id, field, what) => {
    if (kind === "opaque") {
      return report({ field, what, id, reason: "id исходного проекта, название неизвестно" });
    }
    if (kind === "groups") {
      const name = targets.sourceGroups.get(id);
      if (!name) {
        const reason = "группы исходного проекта не синхронизированы в график, название неизвестно";
        return report({ field, what, id, reason });
      }
      const result = matchByName(name, targets.groups, (g) => g.label);
      return "match" in result
        ? String(result.match.id)
        : report({ field, what, id, name, reason: result.reason });
    }
    const codes = targets.codes[kind];
    if (codes?.has(id)) return id;
    const reason = codes ? "в текущем проекте нет такого кода" : "список проекта не загружен";
    return report({ field, what, id, reason });
  });

  if (Array.isArray(next.conditions)) {
    let lost = -linksIn;
    next.conditions = next.conditions.flatMap((item) => {
      if (!isRecord(item) || !("gamification_tasks" in item)) return [item];
      const { gamification_tasks: gt, ...rest } = item as Record<string, unknown>;
      const list = isRecord(gt) && Array.isArray(gt.list) ? gt.list : [];
      lost += list.filter((id) => !isLocalId(String(id))).length;
      return Object.keys(rest).length ? [rest] : [];
    }) as TaskLike["conditions"];
    if (lost > 0) {
      report({
        field: "conditions",
        what: "gamification_tasks",
        id: String(lost),
        reason: "столько предшественников не попало в шаблон, связь с ними потеряна",
      });
    }
  }

  const tag = isRecord(body.tag) ? body.tag : null;
  const tagId = body.tag_id ?? tag?.id;
  delete next.tag;
  next.tag_id = null;
  if (tagId != null && tagId !== "") {
    const name = String(tag?.name ?? "");
    const result = name
      ? matchByName(name, targets.tags, (t) => t.name)
      : { reason: "название тега неизвестно" };
    if ("match" in result) next.tag_id = result.match.id;
    else {
      report({
        field: "tag_id",
        what: "tag_id",
        id: String(tagId),
        ...(name ? { name } : {}),
        reason: result.reason,
      });
    }
  }

  for (const field of ["main_bonus_group_id", "secondary_bonus_group_id"] as const) {
    const id = String(body[field] ?? "");
    if (!id || targets.bonuses.some((b) => b.id === id)) continue;
    const result = matchByName(bonusName(id), targets.bonuses, (b) => bonusName(b.id));
    next[field] = "match" in result ? result.match.id : null;
    if ("reason" in result) report({ field, what: field, id, reason: result.reason });
  }

  if (body.filter_id != null && body.filter_id !== "") {
    next.filter_id = null;
    const reason = "фильтр игроков исходного проекта, название неизвестно";
    report({ field: "conditions", what: "filter_id", id: String(body.filter_id), reason });
  }

  // Пустой список тоже пишем: по нему видно, что id черновика уже переведены.
  next._foreignIds = foreign;
  return next;
}

export function foreignIdsOf(task: TaskLike): ForeignId[] {
  return Array.isArray(task._foreignIds) ? (task._foreignIds as ForeignId[]) : [];
}

export function foreignIdText(entry: ForeignId): string {
  const place = entry.what === entry.field ? entry.field : `${entry.field} · ${entry.what}`;
  return `Не перенеслось с исходного проекта: ${place}: ${entry.name ? `«${entry.name}» (id ${entry.id})` : entry.id} — ${entry.reason}`;
}
