/**
 * Вкладка «Ревью»: задачи, которые создал агент. Слева очередь, справа задача по секциям формы:
 * по каждому полю — бриф из графика, что сделал агент и что поправил человек, с пометкой, совпадает
 * ли агент с брифом. Правка — тут же формой задачи, вердикт с причинами и уроком — внизу. J/K — по очереди.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  ChevronDown,
  CircleSlash,
  GraduationCap,
  LayoutGrid,
  Loader2,
  Diff,
  Pencil,
  RefreshCw,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox";
import { Segmented } from "@/components/ui/segmented";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/features/auth/AuthModal";
import type { BulkContext } from "@/features/chains/bulk-edit";
import { ChatMarkdown } from "@/features/chains/ChatMarkdown";
import { useChainsStore } from "@/features/chains/store";
import { useTaskMeta } from "@/features/task-form/hooks";
import { TaskForm } from "@/features/task-form/TaskForm";
import { errorMessage } from "@/lib/auth/errors";
import { fetchTask, updateTask } from "@/lib/task-api";
import { logTaskEvent } from "@/lib/task-events";
import type { TaskLike, TaskPayloadEnvelope } from "@/lib/types";
import { cn } from "@/lib/utils";

import { LessonsDialog } from "./LessonsDialog";
import {
  type AgentReviewItem,
  type ReviewDiffEntry,
  type ReviewFilter,
  createAgentLesson,
  listAgentReviews,
  saveAgentReview,
} from "./review-api";
import {
  type BriefMatch,
  type ReviewRow,
  type ReviewSection,
  type ReviewStats,
  REVIEW_REASONS,
  VERDICT_LABELS,
  agentTaskOf,
  briefOf,
  briefTaskOf,
  buildReviewRows,
  isEmptyRow,
  isTargetingRow,
  lessonDraft,
  reviewDiff,
  reviewSections,
  reviewStats,
  verdictStatus,
} from "./review";

const NO_ITEMS: AgentReviewItem[] = [];

/** Какие строки показывать: все или только то, на что стоит посмотреть. */
export type RowFilter = "all" | "attention";

export function reviewQueryKey(domain: string, filter?: ReviewFilter) {
  return filter ? ["agent-reviews", domain, filter] : ["agent-reviews", domain];
}

/** Сколько задач агента ждут проверки — для подписи вкладки. */
export function usePendingReviews(domain: string): number {
  const query = useQuery({
    queryKey: reviewQueryKey(domain, "pending"),
    queryFn: () => listAgentReviews(domain, "pending"),
    enabled: !!domain,
    staleTime: 30_000,
    retry: false,
  });
  return query.data?.counts.pending ?? 0;
}

function formatWhen(value: string | null): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(value ?? "");
  return m ? `${m[3]}.${m[2]} ${m[4]}:${m[5]}` : "";
}

function itemName(item: AgentReviewItem): string {
  return String(agentTaskOf(item)?.name ?? item.draft?.name ?? `#${item.ph_backend_id ?? "?"}`);
}

function StatusBadge({ item }: { item: AgentReviewItem }) {
  if (!item.review_status) return <Badge variant="accent-outline">ждёт</Badge>;
  const variant =
    item.review_status === "rejected"
      ? "destructive"
      : item.review_status === "fixed"
        ? "neutral"
        : "success";
  return <Badge variant={variant}>{VERDICT_LABELS[item.review_status]}</Badge>;
}

// ---------------------------------------------------------------------------
// Очередь
// ---------------------------------------------------------------------------

function Queue({
  items,
  selectedId,
  onSelect,
}: {
  items: AgentReviewItem[];
  selectedId: number | null;
  onSelect: (id: number) => void;
}) {
  return (
    <ul className="flex flex-col gap-1 p-2" role="listbox" aria-label="Задачи агента">
      {items.map((item) => {
        const active = item.id === selectedId;
        return (
          <li key={item.id}>
            <button
              type="button"
              role="option"
              aria-selected={active}
              onClick={() => onSelect(item.id)}
              className={cn(
                "flex w-full cursor-pointer flex-col gap-1 rounded-md px-3 py-2 text-left transition-colors",
                active ? "bg-primary/15 ring-1 ring-primary/40" : "hover:bg-surface-2",
              )}
            >
              <span className="flex items-start justify-between gap-2">
                <span className="line-clamp-2 text-subhead font-medium">{itemName(item)}</span>
                <StatusBadge item={item} />
              </span>
              <span className="text-caption text-muted-foreground tabular-nums">
                #{item.ph_backend_id} · {formatWhen(item.created_at)}
              </span>
              {item.notes ? (
                <span className="line-clamp-2 text-caption text-muted-foreground">
                  {item.notes}
                </span>
              ) : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// Задача по секциям
// ---------------------------------------------------------------------------

const MATCH_VIEW: Record<BriefMatch, { label: string; icon: typeof Check; className: string }> = {
  match: { label: "Как в брифе", icon: Check, className: "text-success" },
  differs: { label: "Не как в брифе", icon: Diff, className: "text-primary" },
  absent: { label: "В брифе нет", icon: CircleSlash, className: "text-muted-foreground/60" },
};

function MatchMark({ match }: { match: BriefMatch | null }) {
  if (!match) return <span className="size-3.5" />;
  const view = MATCH_VIEW[match];
  const Icon = view.icon;
  return (
    <span title={view.label} aria-label={view.label} className="flex">
      <Icon className={cn("mt-0.5 size-3.5 shrink-0", view.className)} aria-hidden />
    </span>
  );
}

/** Значение агента: если человек поправил — зачёркнуто, под ним — как сейчас в админке. */
function AgentValue({ row }: { row: ReviewRow }) {
  if (!row.changed) return <span>{row.current ?? row.agent}</span>;
  return (
    <span className="flex flex-col gap-0.5">
      <span className="text-muted-foreground line-through" title="Так сделал агент">
        {row.agent}
      </span>
      <span
        className="self-start rounded-chip bg-success/15 px-1.5 text-foreground"
        title="Сейчас в админке"
      >
        {row.current}
      </span>
    </span>
  );
}

function rowVisible(row: ReviewRow, filter: RowFilter, hideEmpty: boolean): boolean {
  if (filter === "attention" && !row.changed && row.match !== "differs") return false;
  if (hideEmpty && !isTargetingRow(row) && !row.changed && isEmptyRow(row)) return false;
  return true;
}

export function SectionCard({
  section,
  filter,
  hideEmpty,
  withBrief,
}: {
  section: ReviewSection;
  filter: RowFilter;
  hideEmpty: boolean;
  /** У задачи есть бриф из графика — показывать колонку брифа. */
  withBrief: boolean;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const rows = section.rows.filter((r) => rowVisible(r, filter, hideEmpty));
  const stats = reviewStats(section.rows);
  if (!rows.length && !(section.brief && filter === "all")) return null;
  const grid = withBrief
    ? "grid-cols-[1.75rem_minmax(8rem,11rem)_minmax(0,1fr)_minmax(0,1fr)]"
    : "grid-cols-[minmax(8rem,11rem)_minmax(0,1fr)]";
  return (
    <section className="overflow-hidden rounded-lg bg-surface ring-1 ring-border">
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        aria-expanded={!collapsed}
        className="flex w-full cursor-pointer items-center gap-2 px-4 py-2.5 text-left transition-colors hover:bg-surface-2/40"
      >
        <h3 className="text-subhead font-semibold">{section.title}</h3>
        {stats.differs ? (
          <span className="text-caption text-primary tabular-nums">
            не как в брифе: {stats.differs}
          </span>
        ) : null}
        {stats.changed ? (
          <span className="text-caption text-success tabular-nums">
            поправлено: {stats.changed}
          </span>
        ) : null}
        <ChevronDown
          className={cn(
            "ml-auto size-4 text-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </button>
      {collapsed ? null : (
        <div className="border-t border-border">
          {rows.length ? (
            <div className={cn("grid px-4 py-2 text-subhead [&>*>*]:pr-3", grid)}>
              <div className="contents text-caption text-muted-foreground">
                {withBrief ? <span /> : null}
                <span className="py-1">Поле</span>
                {withBrief ? <span className="py-1">Бриф из графика</span> : null}
                <span className="py-1">Агент</span>
              </div>
              {rows.map((row) => (
                <div
                  key={row.key}
                  className={cn(
                    "contents [&>*]:border-t [&>*]:border-border/60 [&>*]:py-1.5",
                    row.match === "differs" && "[&>*]:bg-primary/5",
                  )}
                >
                  {withBrief ? <MatchMark match={row.match} /> : null}
                  <span className="text-muted-foreground">{row.label}</span>
                  {withBrief ? (
                    <span
                      className={cn(
                        "min-w-0 break-words",
                        row.match === "absent" && "text-muted-foreground/60",
                      )}
                    >
                      {row.brief}
                    </span>
                  ) : null}
                  <span className="min-w-0 break-words">
                    <AgentValue row={row} />
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          {section.brief && filter === "all" ? (
            <div className="border-t border-border bg-surface-2/30 px-4 py-2.5">
              <span className="block text-caption font-semibold text-muted-foreground">
                Ещё в брифе — текстом, не разложено по полям
              </span>
              <p className="mt-0.5 text-caption whitespace-pre-wrap">{section.brief}</p>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

/** Сводка по задаче и фильтр строк: сколько как в брифе, иначе, без брифа, поправлено человеком. */
export function SummaryBar({
  stats,
  withBrief,
  filter,
  onFilter,
  hideEmpty,
  onHideEmpty,
  loading,
}: {
  stats: ReviewStats;
  withBrief: boolean;
  filter: RowFilter;
  onFilter: (filter: RowFilter) => void;
  hideEmpty: boolean;
  onHideEmpty: (value: boolean) => void;
  loading: boolean;
}) {
  const attention = stats.differs + stats.changed;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg bg-surface px-4 py-2.5 ring-1 ring-border">
      {withBrief ? (
        <div className="flex flex-wrap items-center gap-3 text-caption tabular-nums">
          <span className="flex items-center gap-1 text-success">
            <Check className="size-3.5" /> как в брифе: {stats.match}
          </span>
          <span
            className={cn(
              "flex items-center gap-1",
              stats.differs ? "text-primary" : "text-muted-foreground",
            )}
          >
            <Diff className="size-3.5" /> не как в брифе: {stats.differs}
          </span>
          <span className="flex items-center gap-1 text-muted-foreground">
            <CircleSlash className="size-3.5" /> в брифе нет: {stats.absent}
          </span>
        </div>
      ) : (
        <span className="text-caption text-muted-foreground">
          Задача не из графика — сравнить не с чем, видно только сделанное агентом
        </span>
      )}
      {stats.changed ? (
        <span className="text-caption text-success tabular-nums">
          поправлено вами: {stats.changed}
        </span>
      ) : null}
      {loading ? (
        <span className="flex items-center gap-1.5 text-caption text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" /> загружаю задачу из админки
        </span>
      ) : null}
      <div className="ml-auto flex items-center gap-3">
        <Segmented<RowFilter>
          size="sm"
          value={filter}
          onValueChange={onFilter}
          options={[
            { value: "all", label: "Все поля" },
            { value: "attention", label: `Требуют внимания (${attention})` },
          ]}
          aria-label="Какие поля показать"
        />
        <CheckboxField
          checked={hideEmpty}
          onCheckedChange={(v) => onHideEmpty(v === true)}
          label={<span className="text-caption">Скрыть пустые</span>}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Вердикт
// ---------------------------------------------------------------------------

function ReasonChip({
  label,
  active,
  onToggle,
}: {
  label: string;
  active: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onToggle}
      className={cn(
        "cursor-pointer rounded-chip px-2 py-1 text-caption ring-1 transition-colors",
        active
          ? "bg-primary/15 text-foreground ring-primary/50"
          : "text-muted-foreground ring-border hover:text-foreground",
      )}
    >
      {label}
    </button>
  );
}

function VerdictPanel({
  item,
  diff,
  ready,
  onDone,
}: {
  item: AgentReviewItem;
  diff: ReviewDiffEntry[];
  /** Текущая задача загружена — правки посчитаны. */
  ready: boolean;
  onDone: () => void;
}) {
  const [reasons, setReasons] = useState<string[]>(item.review_reasons ?? []);
  const [comment, setComment] = useState(item.review_comment ?? "");
  const [lessonEdited, setLessonEdited] = useState<string | null>(null);
  const [lessonChoice, setLessonChoice] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<"accept" | "reject" | null>(null);
  const [error, setError] = useState("");

  const lesson = lessonEdited ?? lessonDraft(diff, comment, reasons);
  const hasFeedback = diff.length > 0 || comment.trim() !== "" || reasons.length > 0;
  const lessonOn = lessonChoice ?? hasFeedback;

  async function submit(rejected: boolean) {
    if (busy) return;
    setBusy(rejected ? "reject" : "accept");
    setError("");
    try {
      await saveAgentReview(item.id, {
        status: verdictStatus(diff, rejected),
        reasons,
        comment: comment.trim(),
        diff,
      });
      if (lessonOn && lesson.trim()) await createAgentLesson(lesson.trim(), item.id);
      toast.success(
        `${VERDICT_LABELS[verdictStatus(diff, rejected)]}${lessonOn && lesson.trim() ? " · урок сохранён" : ""}`,
      );
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      className="flex flex-col gap-3 rounded-lg bg-surface p-4 ring-1 ring-border"
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          void submit(false);
        }
      }}
    >
      <div className="flex flex-col gap-1.5">
        <span className="text-caption font-semibold text-muted-foreground">
          Что агент сделал не так
        </span>
        <div className="flex flex-wrap gap-1.5">
          {REVIEW_REASONS.map((reason) => (
            <ReasonChip
              key={reason}
              label={reason}
              active={reasons.includes(reason)}
              onToggle={() =>
                setReasons((list) =>
                  list.includes(reason) ? list.filter((r) => r !== reason) : [...list, reason],
                )
              }
            />
          ))}
        </div>
      </div>
      <Textarea
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        placeholder="Комментарий: что и почему нужно было сделать иначе"
        aria-label="Комментарий к ревью"
        className="min-h-14 text-subhead"
      />
      <div className="flex flex-col gap-1.5 rounded-md bg-surface-2/50 p-3">
        <CheckboxField
          checked={lessonOn}
          onCheckedChange={(v) => setLessonChoice(v === true)}
          label={
            <span className="flex items-center gap-1.5 text-subhead">
              <GraduationCap className="size-4" /> Урок для агента — он учтёт его в следующих
              задачах
            </span>
          }
        />
        {lessonOn ? (
          <Textarea
            value={lesson}
            onChange={(e) => setLessonEdited(e.target.value)}
            placeholder="Правило своими словами: «Группу бонусов выбирай по награде из брифа…»"
            aria-label="Текст урока"
            className="min-h-14 text-subhead"
          />
        ) : null}
        {lessonOn && lessonEdited == null && diff.length ? (
          <span className="text-caption text-muted-foreground">
            Черновик собран из правок — допишите общее правило, чтобы агент понял «почему»
          </span>
        ) : null}
      </div>
      {error ? <p className="text-caption text-destructive">{error}</p> : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-caption text-muted-foreground">
          {!ready
            ? "Загружаю задачу из админки…"
            : diff.length
              ? `Вы поправили полей: ${diff.length} — они уйдут агенту как пример`
              : "Правок нет"}
          {" · Ctrl+Enter — принять"}
        </span>
        <Button
          variant="ghost"
          size="sm"
          disabled={!!busy || !ready}
          onClick={() => void submit(true)}
          className="text-destructive hover:text-destructive"
          title="Задача не годится. В админке она останется черновиком — удалите её там, если не нужна"
        >
          {busy === "reject" ? <Loader2 className="animate-spin" /> : <X />} Отклонить
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={!!busy || !ready}
          onClick={() => void submit(false)}
          className="transition-transform active:scale-95"
        >
          {busy === "accept" ? <Loader2 className="animate-spin" /> : <Check />}
          {diff.length ? `Принять с правками (${diff.length})` : "Всё верно"}
        </Button>
      </div>
    </div>
  );
}

function ReviewedSummary({ item, onEdit }: { item: AgentReviewItem; onEdit: () => void }) {
  return (
    <div className="flex flex-col gap-2 rounded-lg bg-surface p-4 ring-1 ring-border">
      <div className="flex items-center gap-2">
        <StatusBadge item={item} />
        <span className="text-caption text-muted-foreground">
          {item.reviewer ?? "—"} · {formatWhen(item.reviewed_at)}
        </span>
        <Button variant="ghost" size="sm" className="ml-auto" onClick={onEdit}>
          <Pencil /> Пересмотреть
        </Button>
      </div>
      {item.review_reasons.length ? (
        <p className="text-caption">Причины: {item.review_reasons.join(", ")}</p>
      ) : null}
      {item.review_comment ? (
        <p className="text-subhead whitespace-pre-wrap">{item.review_comment}</p>
      ) : null}
      {item.review_diff.length ? (
        <ul className="flex flex-col gap-0.5 text-caption">
          {item.review_diff.map((d) => (
            <li key={d.key}>
              <span className="text-muted-foreground">{d.label}:</span>{" "}
              <span className="line-through">{d.agent}</span>{" "}
              <ArrowRight className="inline size-3" /> {d.human}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Карточка задачи
// ---------------------------------------------------------------------------

function ReviewDetail({
  item,
  domain,
  onReviewed,
  onOpenOnCanvas,
}: {
  item: AgentReviewItem;
  domain: string;
  onReviewed: () => void;
  onOpenOnCanvas: (id: string) => void;
}) {
  const auth = useAuth();
  const queryClient = useQueryClient();
  const meta = useTaskMeta(domain);
  const [fixOpen, setFixOpen] = useState(false);
  const [reReview, setReReview] = useState(false);
  const [hideEmpty, setHideEmpty] = useState(true);
  const [rowFilter, setRowFilter] = useState<RowFilter>("all");
  const taskId = item.ph_backend_id;
  const currentKey = ["review-task", domain, taskId];

  const current = useQuery({
    queryKey: currentKey,
    queryFn: () => fetchTask(domain, taskId!),
    enabled: !!taskId,
    staleTime: 0,
    retry: false,
  });

  const ctx = useMemo<BulkContext>(() => {
    const bonuses = new Map((meta.data?.bonuses ?? []).map((b) => [b.id, b.title]));
    return { bonusTitle: (id) => bonuses.get(id) };
  }, [meta.data]);

  const agentTask = agentTaskOf(item);
  const currentTask = (current.data as TaskLike | undefined) ?? null;
  const briefTask = useMemo(() => briefTaskOf(item), [item]);
  const rows = agentTask ? buildReviewRows(agentTask, currentTask, ctx, briefTask) : [];
  const diff = reviewDiff(rows);
  const brief = briefOf(item);
  const sections = reviewSections(rows, brief);
  const stats = reviewStats(rows);
  const state = String(currentTask?.state ?? "").toLowerCase();

  async function saveFix(payload: TaskPayloadEnvelope): Promise<unknown> {
    if (!taskId) throw new Error("У задачи нет id");
    const { response, task } = await updateTask(domain, taskId, payload);
    void logTaskEvent({
      event: "updated",
      source: "edit",
      domain,
      ph_backend_id: taskId,
      planner_task_id: item.planner_task_id,
      draft: currentTask ?? undefined,
      payload,
      result: task,
    });
    if (task) {
      queryClient.setQueryData(currentKey, task);
      useChainsStore.getState().applyUpdatedTask(task);
    }
    toast.success(`Задача #${taskId} сохранена`);
    setFixOpen(false);
    return response;
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start gap-3 rounded-lg bg-surface px-4 py-3 ring-1 ring-border">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-title-2">{itemName(item)}</h2>
            <StatusBadge item={item} />
            {state ? (
              <Badge variant={state === "draft" ? "neutral" : "accent"}>в админке: {state}</Badge>
            ) : null}
          </div>
          <p className="text-caption text-muted-foreground tabular-nums">
            #{taskId} · создана агентом {formatWhen(item.created_at)}
            {item.planner_task_id != null ? ` · задание графика #${item.planner_task_id}` : ""}
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          disabled={!taskId}
          onClick={() => taskId && onOpenOnCanvas(taskId)}
          title="Добавить задачу на канву и показать связи"
        >
          <LayoutGrid /> На канве
        </Button>
        <Button
          variant={fixOpen ? "secondary" : "primary"}
          size="sm"
          disabled={!currentTask}
          onClick={() => setFixOpen((v) => !v)}
        >
          <Pencil /> {fixOpen ? "Скрыть форму" : "Поправить"}
        </Button>
      </div>

      {state && state !== "draft" ? (
        <p className="flex items-center gap-1.5 rounded-md bg-accent/15 px-3 py-2 text-caption">
          <AlertTriangle className="size-3.5 shrink-0" /> Задача уже не черновик ({state}) — её
          могли запустить до проверки.
        </p>
      ) : null}

      {item.notes ? (
        <div className="flex gap-2.5 rounded-lg bg-surface-2/50 px-4 py-3">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
            <Bot className="size-3.5" />
          </span>
          <div className="min-w-0">
            <span className="block text-caption font-semibold text-muted-foreground">
              Пояснение агента для проверяющего
            </span>
            <p className="text-subhead whitespace-pre-wrap">{item.notes}</p>
          </div>
        </div>
      ) : null}

      {current.isError ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-caption text-destructive">
          <AlertTriangle className="size-3.5 shrink-0" />
          Не удалось загрузить задачу из админки: {errorMessage(current.error)}. Видно только то,
          что сделал агент.
          <Button
            variant="secondary"
            size="sm"
            className="ml-auto"
            onClick={() =>
              void auth
                .ensureAuthenticated(domain, { message: `Для ревью нужен вход в ${domain}` })
                .then(() => current.refetch())
            }
          >
            Войти и повторить
          </Button>
        </div>
      ) : null}

      {brief.general ? (
        <details className="rounded-lg bg-surface px-4 py-2.5 ring-1 ring-border">
          <summary className="cursor-pointer text-caption font-semibold text-muted-foreground">
            Бриф из графика — общее, не разложено по полям
          </summary>
          <p className="mt-1.5 text-caption whitespace-pre-wrap">{brief.general}</p>
        </details>
      ) : null}

      {fixOpen && currentTask ? (
        <div className="rounded-lg bg-surface ring-1 ring-primary/40">
          <TaskForm
            mode="edit"
            domain={domain}
            sourceTask={currentTask}
            onSubmit={saveFix}
            showPreview={false}
            title={`Правка #${taskId}`}
            initialOpenSections={["basic", "actions", "rewards"]}
            sectionsStorageKey="ph.review.form.sections"
          />
        </div>
      ) : null}

      <SummaryBar
        stats={stats}
        withBrief={!!briefTask}
        filter={rowFilter}
        onFilter={setRowFilter}
        hideEmpty={hideEmpty}
        onHideEmpty={setHideEmpty}
        loading={current.isLoading}
      />
      {stats.changed ? (
        <p className="-mt-1 px-1 text-caption text-muted-foreground">
          Зачёркнуто — как сделал агент, зелёным — как сейчас в админке после вашей правки
        </p>
      ) : null}

      {sections.map((section) => (
        <SectionCard
          key={section.id}
          section={section}
          filter={rowFilter}
          hideEmpty={hideEmpty}
          withBrief={!!briefTask}
        />
      ))}
      {rowFilter === "attention" && !stats.differs && !stats.changed ? (
        <p className="rounded-lg bg-success/10 px-4 py-3 text-subhead text-success">
          Всё как в брифе, правок нет.
        </p>
      ) : null}

      {item.run_goal || item.run_summary ? (
        <details className="rounded-lg bg-surface px-4 py-3 ring-1 ring-border">
          <summary className="cursor-pointer text-caption font-semibold text-muted-foreground">
            Запуск агента{item.run_model ? ` · ${item.run_model}` : ""}
          </summary>
          {item.run_goal ? <p className="mt-2 text-subhead">Задание: {item.run_goal}</p> : null}
          {item.run_summary ? (
            <div className="mt-2">
              <ChatMarkdown text={item.run_summary} onFocusNode={() => {}} />
            </div>
          ) : null}
        </details>
      ) : null}

      <div className="sticky bottom-0 pb-1">
        {item.review_status && !reReview ? (
          <ReviewedSummary item={item} onEdit={() => setReReview(true)} />
        ) : (
          <VerdictPanel
            key={item.id}
            item={item}
            diff={diff}
            ready={!taskId || !current.isLoading}
            onDone={onReviewed}
          />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Страница
// ---------------------------------------------------------------------------

export function ReviewPage({ onOpenOnCanvas }: { onOpenOnCanvas: (id: string) => void }) {
  const domain = useChainsStore((s) => s.domain);
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<ReviewFilter>("pending");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [lessonsOpen, setLessonsOpen] = useState(false);

  const list = useQuery({
    queryKey: reviewQueryKey(domain, filter),
    queryFn: () => listAgentReviews(domain, filter),
    enabled: !!domain,
    retry: false,
  });
  const items = list.data?.items ?? NO_ITEMS;
  const counts = list.data?.counts ?? { pending: 0, reviewed: 0 };
  const selected = items.find((i) => i.id === selectedId) ?? items[0] ?? null;
  const index = selected ? items.indexOf(selected) : -1;

  // J/K и стрелки — по очереди, если фокус не в поле ввода и не открыт диалог.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable=true], [role=dialog]")) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const step =
        e.key === "j" || e.key === "ArrowDown" ? 1 : e.key === "k" || e.key === "ArrowUp" ? -1 : 0;
      if (!step || !items.length) return;
      e.preventDefault();
      const next = items[Math.min(Math.max(index + step, 0), items.length - 1)];
      if (next) setSelectedId(next.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, index]);

  function reviewed() {
    // Следующая по очереди: проверенная уйдёт из «Ждут проверки».
    const next = items[index + 1] ?? items[index - 1] ?? null;
    setSelectedId(next?.id ?? null);
    void queryClient.invalidateQueries({ queryKey: reviewQueryKey(domain) });
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-headline">Ревью задач агента</h2>
        <Segmented<ReviewFilter>
          size="sm"
          value={filter}
          onValueChange={(v) => {
            setFilter(v);
            setSelectedId(null);
          }}
          options={[
            { value: "pending", label: `Ждут проверки (${counts.pending})` },
            { value: "reviewed", label: `Проверены (${counts.reviewed})` },
            { value: "all", label: "Все" },
          ]}
          aria-label="Какие задачи показать"
        />
        <span className="text-caption text-muted-foreground">J / K — следующая / предыдущая</span>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => setLessonsOpen(true)}>
            <GraduationCap /> Уроки агента
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Обновить"
            title="Обновить"
            disabled={!domain || list.isFetching}
            onClick={() => void list.refetch()}
          >
            {list.isFetching ? <Loader2 className="animate-spin" /> : <RefreshCw />}
          </Button>
        </div>
      </div>

      {!domain ? (
        <p className="text-subhead text-muted-foreground">Выберите домен админки.</p>
      ) : list.isError ? (
        <p className="flex items-center gap-1.5 text-subhead text-destructive">
          <AlertTriangle className="size-4 shrink-0" /> {errorMessage(list.error)}
          {/HTTP 40[13]/.test(errorMessage(list.error))
            ? " — нужен вход в Promo Graphic в окне расширения."
            : ""}
        </p>
      ) : list.isLoading ? (
        <p className="flex items-center gap-1.5 text-subhead text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Загружаю задачи агента…
        </p>
      ) : !items.length ? (
        <div className="flex flex-col gap-1 text-subhead text-muted-foreground">
          <p>{filter === "pending" ? "Все задачи агента проверены." : "Задач агента пока нет."}</p>
          <p>Агент создаёт их на вкладке «Канва» → кнопка «Агент».</p>
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-[20rem_minmax(0,1fr)] gap-3">
          <div className="min-h-0 overflow-y-auto rounded-lg bg-surface ring-1 ring-border">
            <Queue items={items} selectedId={selected?.id ?? null} onSelect={setSelectedId} />
          </div>
          <div className="min-h-0 overflow-y-auto pr-1">
            {selected ? (
              <ReviewDetail
                key={selected.id}
                item={selected}
                domain={domain}
                onReviewed={reviewed}
                onOpenOnCanvas={onOpenOnCanvas}
              />
            ) : null}
          </div>
        </div>
      )}

      {lessonsOpen ? <LessonsDialog onClose={() => setLessonsOpen(false)} /> : null}
    </div>
  );
}
