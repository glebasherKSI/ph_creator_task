/**
 * Панель агента: задание словами → агент смотрит черновики, правит их на канве и создаёт на бэке
 * в статусе «черновик». Лента — чат: задания, ход работы свёрнутыми блоками, ответы агента;
 * история чатов — из журнала графика.
 */
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  Copy,
  FolderOpen,
  History,
  ListChecks,
  Loader2,
  MessageCircleQuestion,
  MessageSquarePlus,
  Mic,
  ScanSearch,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { useAuth } from "@/features/auth/AuthModal";
import { cn } from "@/lib/utils";

import { type AgentSessionItem, listAgentSessions } from "./agent-api";
import {
  type AgentEntry,
  answerQuestion,
  openHistorySession,
  openSession,
  runAgent,
  useAgentPanel,
} from "./agent-run";
import { ChatMarkdown } from "./ChatMarkdown";
import { actionsWord, groupFeed, workStats } from "./feed-groups";
import { fieldErrorsSummary, isLongText } from "./feed-text";
import { useSpeechInput } from "./speech-input";
import { useChainsStore } from "./store";

export { useAgentPanel } from "./agent-run";

type FocusNode = (id: string) => void;

const DEFAULT_GOAL =
  "Проверь локальные черновики на канве, доведи их по брифу из графика и создай на бэке в статусе черновик.";

// ---------------------------------------------------------------------------
// Строки ленты
// ---------------------------------------------------------------------------

/**
 * Длинная ошибка (ответ админки с JSON на сотни строк): свёрнута до трёх строк, а если в ней
 * есть ошибки полей — сверху они. Полный текст — по кнопке; модель всегда получает его целиком.
 */
function ErrorText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  if (!isLongText(text)) return <span className="whitespace-pre-wrap">{text}</span>;
  const summary = fieldErrorsSummary(text);
  return (
    <span className="flex min-w-0 flex-col gap-1">
      {summary && !expanded ? (
        <span className="flex flex-col">
          {summary.map((line) => (
            <span key={line}>{line}</span>
          ))}
        </span>
      ) : (
        <span
          className={cn(
            "break-words whitespace-pre-wrap",
            !expanded && "line-clamp-3",
            expanded && "max-h-80 overflow-y-auto font-mono text-[11px] leading-snug",
          )}
        >
          {text}
        </span>
      )}
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        className="cursor-pointer self-start text-caption text-muted-foreground underline-offset-2 hover:underline"
        aria-expanded={expanded}
      >
        {expanded ? "Свернуть" : `Показать полностью (${text.length} симв.)`}
      </button>
    </span>
  );
}

/** Копирование ответа агента: иконка на секунду сменяется галочкой. */
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
      className="flex cursor-pointer items-center gap-1 rounded-chip px-1.5 py-0.5 text-caption text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
      aria-label="Скопировать ответ"
    >
      {copied ? <Check className="size-3 text-success" /> : <Copy className="size-3" />}
      {copied ? "Скопировано" : "Скопировать"}
    </button>
  );
}

const Entry = memo(function Entry({
  entry,
  onFocusNode,
}: {
  entry: AgentEntry;
  onFocusNode: FocusNode;
}) {
  switch (entry.kind) {
    case "goal":
      return (
        <p className="ml-auto max-w-[85%] animate-message-in rounded-2xl rounded-br-md bg-primary/15 px-3.5 py-2 text-body whitespace-pre-wrap text-foreground">
          {entry.text}
        </p>
      );
    case "thought":
      return (
        <p className="animate-message-in text-caption whitespace-pre-wrap text-muted-foreground">
          {entry.text}
        </p>
      );
    case "answer":
      return (
        <div className="group/answer flex animate-message-in gap-2.5">
          <span
            className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary"
            aria-hidden
          >
            <Bot className="size-3.5" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <ChatMarkdown text={entry.text} onFocusNode={onFocusNode} />
            <div className="-ml-1.5 opacity-0 transition-opacity group-focus-within/answer:opacity-100 group-hover/answer:opacity-100">
              <CopyButton text={entry.text} />
            </div>
          </div>
        </div>
      );
    case "error":
      return (
        <div className="flex animate-message-in items-start gap-1.5 rounded-lg bg-destructive/10 px-3 py-2 text-subhead text-destructive">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <ErrorText text={entry.text} />
        </div>
      );
    case "note":
      return <p className="animate-message-in text-caption text-muted-foreground">{entry.text}</p>;
    case "question":
      return <QuestionCard entry={entry} onFocusNode={onFocusNode} />;
    case "tool":
      return (
        <div className="flex animate-message-in items-start gap-2 text-caption">
          {entry.status === "running" ? (
            <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-muted-foreground" />
          ) : entry.status === "ok" ? (
            <Check className="mt-0.5 size-3.5 shrink-0 text-success" />
          ) : (
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-destructive" />
          )}
          <span className="min-w-0 flex-1">
            {entry.taskId ? (
              <button
                type="button"
                onClick={() => onFocusNode(entry.taskId!)}
                className="cursor-pointer text-left text-foreground/90 hover:underline"
                title="Показать на канве"
              >
                {entry.text}
              </button>
            ) : (
              <span className="text-foreground/90">{entry.text}</span>
            )}
            {entry.detail ? (
              <span
                className={cn(
                  "block",
                  entry.status === "error" ? "text-destructive" : "text-muted-foreground",
                )}
              >
                {entry.status === "error" ? <ErrorText text={entry.detail} /> : entry.detail}
              </span>
            ) : null}
          </span>
        </div>
      );
  }
});

/**
 * Вопрос агента: поле брифа и текст для игрока расходятся, решает человек. Пока ждёт — варианты
 * кнопками и подсказка ответить своими словами в поле ввода; после ответа — что выбрано.
 */
function QuestionCard({
  entry,
  onFocusNode,
}: {
  entry: Extract<AgentEntry, { kind: "question" }>;
  onFocusNode: FocusNode;
}) {
  const waiting = entry.status === "waiting";
  return (
    <div
      className={cn(
        "flex animate-message-in flex-col gap-2.5 rounded-lg px-3.5 py-3 ring-1",
        waiting ? "bg-primary/10 ring-primary/50" : "bg-surface-2/40 ring-border",
      )}
      role={waiting ? "alert" : undefined}
    >
      <span className="flex items-center gap-1.5 text-caption font-semibold text-primary">
        <MessageCircleQuestion className="size-3.5" />
        {waiting ? "Агенту нужно ваше решение" : "Вопрос агента"}
      </span>
      <ChatMarkdown text={entry.text} onFocusNode={onFocusNode} />
      {waiting ? (
        <>
          <div className="flex flex-col gap-1.5">
            {entry.options.map((option) => (
              <button
                key={option.id}
                type="button"
                onClick={() => answerQuestion(option.label, option.id)}
                className="cursor-pointer rounded-md bg-surface px-3 py-2 text-left text-subhead ring-1 ring-border transition-colors hover:bg-surface-2 hover:ring-primary/60"
              >
                {option.label}
              </button>
            ))}
          </div>
          <span className="text-caption text-muted-foreground">
            Или ответьте своими словами в поле ниже
          </span>
        </>
      ) : (
        <span
          className={cn(
            "text-subhead",
            entry.status === "cancelled" ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {entry.status === "answered" ? (
            <>
              <span className="text-muted-foreground">Ваш ответ: </span>
              {entry.answer}
            </>
          ) : (
            entry.answer
          )}
        </span>
      )}
    </div>
  );
}

/**
 * Ход работы агента одним блоком: свёрнут до текущего шага, по клику — все шаги.
 * live — блок последний в идущем запуске: в заголовке «Работаю», шаг обновляется на месте.
 */
function WorkGroup({
  entries,
  live,
  onFocusNode,
}: {
  entries: AgentEntry[];
  live: boolean;
  onFocusNode: FocusNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const stats = workStats(entries);
  const current = entries[entries.length - 1]!;
  const title = live
    ? stats.actions
      ? `Работаю · шаг ${stats.actions}`
      : "Работаю"
    : stats.actions
      ? `Ход работы · ${actionsWord(stats.actions)}`
      : "Ход работы";
  return (
    <div className="flex animate-message-in flex-col rounded-lg ring-1 ring-border">
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        title={expanded ? "Свернуть до текущего шага" : "Показать все шаги"}
        className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-caption text-muted-foreground transition-colors hover:bg-surface-2/50 hover:text-foreground"
      >
        {live ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
        ) : (
          <ListChecks className="size-3.5 shrink-0" />
        )}
        <span className="flex-1 text-left font-medium tabular-nums">
          {title}
          {stats.failed ? (
            <span className="font-normal text-destructive"> · {stats.failed} с ошибкой</span>
          ) : null}
        </span>
        <ChevronDown
          className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-180")}
        />
      </button>
      <div
        className={cn(
          "flex flex-col gap-2 px-3 pb-2.5",
          expanded && "ml-4 border-l border-border pl-3",
        )}
      >
        {(expanded ? entries : [current]).map((entry) => (
          <Entry key={entry.id} entry={entry} onFocusNode={onFocusNode} />
        ))}
      </div>
    </div>
  );
}

function CreatedSummary({ onFocusNode }: { onFocusNode: FocusNode }) {
  const created = useAgentPanel((s) => s.created);
  const running = useAgentPanel((s) => s.running);
  if (running || !created.length) return null;
  return (
    <div className="flex animate-message-in flex-col gap-1.5 rounded-lg bg-success/10 px-3 py-2.5 ring-1 ring-success/30">
      <span className="text-caption font-semibold text-success">
        Создано на бэке в статусе «черновик»: {created.length}
      </span>
      <ul className="flex flex-col gap-0.5">
        {created.map((item) => (
          <li key={item.id}>
            <button
              type="button"
              onClick={() => onFocusNode(item.id)}
              className="cursor-pointer text-left text-subhead hover:underline"
            >
              <span className="text-muted-foreground tabular-nums">#{item.id}</span> {item.name}
            </button>
          </li>
        ))}
      </ul>
      <span className="text-caption text-muted-foreground">
        Перед запуском их нужно проверить: агент мог ошибиться.
      </span>
    </div>
  );
}

function Thinking() {
  const running = useAgentPanel((s) => s.running);
  const compacting = useAgentPanel((s) => s.compacting);
  const busyTool = useAgentPanel((s) =>
    s.entries.some((e) => e.kind === "tool" && e.status === "running"),
  );
  if (!running || busyTool) return null;
  return (
    <div
      className="flex animate-message-in items-center gap-2 px-1 text-caption text-muted-foreground"
      role="status"
    >
      <span className="flex gap-1" aria-hidden>
        {[0, 160, 320].map((delay) => (
          <span
            key={delay}
            className="size-1.5 animate-typing-dot rounded-full bg-muted-foreground"
            style={{ animationDelay: `${delay}ms` }}
          />
        ))}
      </span>
      {compacting ? "Сжимаю историю в сводку" : "Думаю"}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Пустой чат: что умеет агент и готовые задания
// ---------------------------------------------------------------------------

function Suggestion({
  icon: Icon,
  title,
  hint,
  disabled,
  onClick,
}: {
  icon: typeof Sparkles;
  title: string;
  hint: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex cursor-pointer items-start gap-2.5 rounded-lg bg-surface-2/50 px-3 py-2.5 text-left transition-colors hover:bg-surface-2 disabled:cursor-default disabled:opacity-50 disabled:hover:bg-surface-2/50"
    >
      <Icon className="mt-0.5 size-4 shrink-0 text-primary" />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-subhead text-foreground">{title}</span>
        <span className="text-caption text-muted-foreground">{hint}</span>
      </span>
    </button>
  );
}

function EmptyChat() {
  const drafts = useChainsStore(
    (s) => Object.values(s.canvas).filter((card) => card.localOnly).length,
  );
  const selected = useChainsStore((s) => s.selectedIds.length);
  const setDraft = useAgentPanel((s) => s.setDraft);
  // Подставить задание и поставить курсор: в «» — туда, где дописать название, иначе в конец.
  const fill = (text: string) => {
    setDraft(text);
    const caret = text.includes("«»") ? text.indexOf("«»") + 1 : text.length;
    requestAnimationFrame(() => {
      const field = document.getElementById("agent-composer") as HTMLTextAreaElement | null;
      field?.focus();
      field?.setSelectionRange(caret, caret);
    });
  };
  return (
    <div className="flex animate-fade-in flex-col gap-4 py-2">
      <div className="flex flex-col items-center gap-2 text-center">
        <span className="flex size-10 items-center justify-center rounded-full bg-primary/15 text-primary">
          <Sparkles className="size-5" />
        </span>
        <h3 className="text-headline">Чем помочь?</h3>
        <p className="max-w-[18rem] text-subhead text-muted-foreground">
          Агент открывает пакеты из графика, доводит черновики по брифу и создаёт задачи в статусе
          «черновик» — игрокам они не видны.
        </p>
      </div>
      <div className="flex flex-col gap-2">
        <Suggestion
          icon={Sparkles}
          title={drafts ? `Создать черновики на канве (${drafts})` : "Создать черновики на канве"}
          hint={drafts ? "Довести по брифу и создать на бэке" : "На канве нет локальных черновиков"}
          disabled={!drafts}
          onClick={() => fill(DEFAULT_GOAL)}
        />
        <Suggestion
          icon={FolderOpen}
          title="Открыть пакет из графика"
          hint="Допишите название пакета"
          onClick={() => fill("Открой пакет «» и создай черновики")}
        />
        <Suggestion
          icon={ScanSearch}
          title={selected ? `Проверить выделенные (${selected})` : "Проверить выделенные задачи"}
          hint={selected ? "Сверить с брифом и исправить" : "Выделите задачи на канве"}
          disabled={!selected}
          onClick={() => fill("Проверь выделенные задачи по брифу и исправь, что не так")}
        />
      </div>
      <p className="text-center text-caption text-muted-foreground">
        Задачи на бэке агент правит, только если они в статусе «черновик» и вы об этом просите.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Лента: не прыгает вниз, пока вы читаете выше
// ---------------------------------------------------------------------------

const NEAR_BOTTOM_PX = 80;

function Feed({ onFocusNode }: { onFocusNode: FocusNode }) {
  const entries = useAgentPanel((s) => s.entries);
  const running = useAgentPanel((s) => s.running);
  const items = useMemo(() => groupFeed(entries), [entries]);
  const endRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  const scrollToEnd = useCallback((smooth: boolean) => {
    endRef.current?.scrollIntoView({ block: "end", behavior: smooth ? "smooth" : "auto" });
  }, []);

  useEffect(() => {
    if (atBottomRef.current) scrollToEnd(true);
  }, [entries, running, scrollToEnd]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        role="log"
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4"
        onScroll={(e) => {
          const el = e.currentTarget;
          const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
          atBottomRef.current = near;
          setAtBottom(near);
        }}
      >
        {!entries.length ? <EmptyChat /> : null}
        {items.map((item, index) =>
          item.type === "work" ? (
            <WorkGroup
              key={`work-${item.id}`}
              entries={item.entries}
              live={running && index === items.length - 1}
              onFocusNode={onFocusNode}
            />
          ) : (
            <Entry key={item.entry.id} entry={item.entry} onFocusNode={onFocusNode} />
          ),
        )}
        <Thinking />
        <CreatedSummary onFocusNode={onFocusNode} />
        <div ref={endRef} />
      </div>
      {!atBottom && entries.length ? (
        <button
          type="button"
          onClick={() => scrollToEnd(true)}
          className="absolute bottom-3 left-1/2 flex -translate-x-1/2 cursor-pointer animate-fade-in items-center gap-1 rounded-full bg-surface-2 px-3 py-1 text-caption text-foreground shadow-md ring-1 ring-border transition-colors hover:bg-surface-2/80"
        >
          <ArrowDown className="size-3" /> К последнему
        </button>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Поле ввода
// ---------------------------------------------------------------------------

function Composer() {
  const running = useAgentPanel((s) => s.running);
  const waiting = useAgentPanel((s) => s.waitingQuestion != null);
  const stopRequested = useAgentPanel((s) => s.stopRequested);
  const goal = useAgentPanel((s) => s.draft);
  const setGoal = useAgentPanel((s) => s.setDraft);
  const context = useAgentPanel((s) => s.context);
  const drafts = useChainsStore(
    (s) => Object.values(s.canvas).filter((card) => card.localOnly).length,
  );
  const selected = useChainsStore((s) => s.selectedIds.length);
  const auth = useAuth();
  const speech = useSpeechInput({ text: goal, onText: setGoal });
  const inputLocked = running && !waiting;

  function start(text: string) {
    // Отправка во время записи: запись останавливаем, уходит то, что уже в поле.
    if (speech.listening) speech.stop();
    // Агент ждёт ответа на вопрос — текст из поля и есть ответ своими словами.
    if (waiting && text.trim()) {
      setGoal("");
      answerQuestion(text);
      return;
    }
    if (!text.trim() || running) return;
    setGoal("");
    void runAgent({
      goal: text,
      ensureAuthenticated: (domain) =>
        auth.ensureAuthenticated(domain, {
          message: `Агенту нужен вход в ${domain}`,
        }),
    });
  }

  const percent = context ? Math.min(100, Math.round((context.used / context.limit) * 100)) : 0;
  const counters = [
    `черновиков на канве: ${drafts}`,
    selected ? `выделено ${selected}` : "",
    context ? `контекст ${percent}%` : "",
  ].filter(Boolean);

  return (
    <div className="flex flex-col gap-1.5 border-t border-border px-4 pt-3 pb-3">
      <div
        className={cn(
          "flex flex-col gap-1 rounded-xl bg-input px-3 pt-2 pb-2 ring-1 ring-transparent transition-shadow focus-within:ring-primary/60",
          speech.listening && "ring-destructive/60 focus-within:ring-destructive/60",
        )}
      >
        <textarea
          id="agent-composer"
          value={goal}
          disabled={inputLocked}
          onChange={(e) => setGoal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              start(goal);
            }
          }}
          rows={1}
          placeholder={
            speech.listening
              ? "Говорите — текст появится здесь"
              : waiting
                ? "Ваш ответ на вопрос агента"
                : running
                  ? "Агент работает…"
                  : "Задание агенту — напишите или скажите"
          }
          aria-label="Задание агенту"
          className="max-h-40 min-h-9 w-full resize-none bg-transparent py-1 text-body text-foreground outline-none [field-sizing:content] placeholder:text-muted-foreground disabled:cursor-not-allowed"
        />
        <div className="flex items-center justify-between gap-2">
          {speech.listening ? (
            <span
              className="flex items-center gap-1.5 truncate text-caption text-destructive"
              role="status"
            >
              <span className="flex h-3 items-end gap-0.5" aria-hidden>
                {[0, 120, 240, 360].map((delay) => (
                  <span
                    key={delay}
                    className="w-0.5 animate-voice-bar rounded-full bg-destructive"
                    style={{ animationDelay: `${delay}ms` }}
                  />
                ))}
              </span>
              {speech.state === "starting"
                ? "Включаю микрофон…"
                : "Слушаю — нажмите микрофон, чтобы закончить"}
            </span>
          ) : speech.error ? (
            <span className="truncate text-caption text-destructive" title={speech.error}>
              {speech.error}
            </span>
          ) : (
            <span className="truncate text-caption text-muted-foreground tabular-nums">
              {counters.join(" · ")}
            </span>
          )}
          <div className="flex shrink-0 items-center gap-1.5">
            {speech.supported && !inputLocked ? (
              <button
                type="button"
                onClick={() => (speech.listening ? speech.stop() : void speech.start())}
                aria-label={speech.listening ? "Закончить запись" : "Сказать голосом"}
                aria-pressed={speech.listening}
                title={speech.listening ? "Закончить запись" : "Сказать голосом"}
                className={cn(
                  "relative flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors active:scale-95",
                  speech.listening
                    ? "bg-destructive text-destructive-foreground"
                    : "text-muted-foreground hover:bg-surface-2 hover:text-foreground",
                )}
              >
                {speech.listening ? (
                  <span
                    className="absolute inset-0 animate-ping rounded-full bg-destructive/40"
                    aria-hidden
                  />
                ) : null}
                <Mic className="relative size-4" />
              </button>
            ) : null}
            {running && !waiting ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={stopRequested}
                onClick={() => useAgentPanel.getState().requestStop()}
                title="Агент остановится после текущего шага"
                className="h-7 rounded-full px-2.5"
              >
                <Square className="size-3 fill-current" />
                {stopRequested ? "Останавливаю…" : "Стоп"}
              </Button>
            ) : (
              <button
                type="button"
                disabled={!goal.trim()}
                onClick={() => start(goal)}
                aria-label={waiting ? "Отправить ответ" : "Отправить задание"}
                title="Отправить (Enter)"
                className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-[transform,opacity] active:scale-95 disabled:cursor-default disabled:opacity-40"
              >
                <ArrowUp className="size-4" />
              </button>
            )}
          </div>
        </div>
      </div>
      <span className="px-1 text-caption text-muted-foreground/70">
        Enter — отправить · Shift+Enter — новая строка
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// История чатов
// ---------------------------------------------------------------------------

/** «2026-11-03 14:20:00» → «03.11 14:20». */
function shortDate(value: string | null): string {
  const match = /^\d{4}-(\d{2})-(\d{2})[ T](\d{2}:\d{2})/.exec(value ?? "");
  return match ? `${match[2]}.${match[1]} ${match[3]}` : "";
}

function tasksWord(count: number, one: string, few: string, many: string): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} ${one}`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} ${few}`;
  return `${count} ${many}`;
}

type HistoryState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "ready"; items: AgentSessionItem[] };

/**
 * История чатов домена из журнала графика: открыть — лента и память агента из итогов заданий,
 * дальше чат продолжается. Текущий чат — с пометкой, его лента не перезагружается.
 */
function HistoryView({ domain, onOpened }: { domain: string; onOpened: () => void }) {
  const currentId = useAgentPanel((s) => s.sessionId);
  const running = useAgentPanel((s) => s.running);
  const [state, setState] = useState<HistoryState>({ phase: "loading" });
  const [opening, setOpening] = useState<string | null>(null);
  const [openError, setOpenError] = useState("");

  useEffect(() => {
    let cancelled = false;
    listAgentSessions(domain).then(
      (items) => !cancelled && setState({ phase: "ready", items }),
      (err: unknown) =>
        !cancelled &&
        setState({ phase: "error", message: err instanceof Error ? err.message : String(err) }),
    );
    return () => {
      cancelled = true;
    };
  }, [domain]);

  async function open(item: AgentSessionItem) {
    if (item.session_id === currentId) {
      onOpened();
      return;
    }
    setOpening(item.session_id);
    setOpenError("");
    try {
      await openHistorySession(item.session_id);
      onOpened();
    } catch (err) {
      setOpenError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpening(null);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 animate-fade-in flex-col gap-2 overflow-y-auto px-4 py-3">
      <p className="text-caption text-muted-foreground">
        Ваши чаты с агентом в этой админке. Открытый чат можно продолжить: агент помнит его задания.
      </p>
      {state.phase === "loading" ? (
        <p className="flex items-center gap-2 text-subhead text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" /> Загружаю историю
        </p>
      ) : null}
      {state.phase === "error" ? (
        <p className="flex items-start gap-1.5 rounded-lg bg-destructive/10 px-3 py-2 text-subhead text-destructive">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          {state.message}
        </p>
      ) : null}
      {state.phase === "ready" && !state.items.length ? (
        <p className="text-subhead text-muted-foreground">Чатов пока нет.</p>
      ) : null}
      {openError ? (
        <p className="rounded-lg bg-destructive/10 px-3 py-2 text-subhead text-destructive">
          {openError}
        </p>
      ) : null}
      {state.phase === "ready"
        ? state.items.map((item) => {
            const current = item.session_id === currentId;
            return (
              <button
                key={item.session_id}
                type="button"
                disabled={running || opening !== null}
                onClick={() => void open(item)}
                className={cn(
                  "flex cursor-pointer flex-col gap-1 rounded-lg px-3 py-2.5 text-left ring-1 ring-border transition-colors hover:bg-surface-2/60 disabled:cursor-default disabled:opacity-60",
                  current && "bg-primary/10 ring-primary/40",
                )}
              >
                <span className="line-clamp-2 text-subhead text-foreground">
                  {item.title || "Без задания"}
                </span>
                <span className="flex items-center gap-1.5 text-caption text-muted-foreground tabular-nums">
                  {opening === item.session_id ? <Loader2 className="size-3 animate-spin" /> : null}
                  {[
                    shortDate(item.updated_at),
                    tasksWord(item.runs, "задание", "задания", "заданий"),
                    item.created ? `создано ${item.created}` : "",
                    current ? "текущий" : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  {item.last_status !== "done" ? (
                    <span className="text-destructive">· не завершён</span>
                  ) : null}
                </span>
              </button>
            );
          })
        : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Шапка и панель
// ---------------------------------------------------------------------------

const formatTokens = (value: number) =>
  value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);

/** Тонкая полоска заполнения контекста по нижнему краю шапки; цифры — в подсказке. */
function ContextBar() {
  const context = useAgentPanel((s) => s.context);
  if (!context) return null;
  const percent = Math.min(100, Math.round((context.used / context.limit) * 100));
  const tone = percent >= 70 ? "bg-destructive" : percent >= 50 ? "bg-primary" : "bg-success";
  return (
    <div
      className="absolute inset-x-0 bottom-0 h-0.5 bg-transparent"
      role="progressbar"
      aria-label="Заполнение контекста модели"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      title={`Контекст: ${formatTokens(context.used)} из ${formatTokens(context.limit)} (${percent}%)${
        context.compactions ? `, сжат ${context.compactions}×` : ""
      }. При 70% агент сжимает историю в сводку — сделанное не теряется.`}
    >
      <div
        className={cn("h-full transition-[width] duration-500", tone)}
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}

function AgentStatus() {
  const running = useAgentPanel((s) => s.running);
  const compacting = useAgentPanel((s) => s.compacting);
  const waiting = useAgentPanel((s) => s.waitingQuestion != null);
  if (!running) return null;
  return (
    <span className="flex items-center gap-1.5 rounded-full bg-primary/15 px-2 py-0.5 text-caption text-primary">
      <span className="size-1.5 animate-pulse rounded-full bg-primary" aria-hidden />
      {waiting ? "ждёт вашего ответа" : compacting ? "сжимает историю" : "работает"}
    </span>
  );
}

export function AgentPanel({ onFocusNode }: { onFocusNode: FocusNode }) {
  const open = useAgentPanel((s) => s.open);
  const shown = useAgentPanel((s) => s.shown);
  const running = useAgentPanel((s) => s.running);
  const hasEntries = useAgentPanel((s) => s.entries.length > 0);
  const chatTitle = useAgentPanel(
    (s) => s.turns[0]?.goal ?? s.entries.find((e) => e.kind === "goal")?.text ?? "",
  );
  const domain = useChainsStore((s) => s.domain);
  const [view, setView] = useState<"chat" | "history">("chat");

  // onFocusNode со страницы меняется при каждом её рендере — ленте отдаём стабильную обёртку.
  const focusRef = useRef(onFocusNode);
  useEffect(() => {
    focusRef.current = onFocusNode;
  });
  const focusNode = useCallback((id: string) => focusRef.current(id), []);

  // Чат свой у каждого домена: при смене — загружается чат нового (идущий запуск не трогаем).
  useEffect(() => {
    void openSession(domain);
  }, [domain]);

  if (!shown) return null;

  return (
    <aside
      className={cn(
        "h-full min-h-0 w-(--panel-width) overflow-hidden rounded-lg bg-surface [--panel-width:24rem]",
        open ? "animate-panel-in" : "animate-panel-out",
      )}
      aria-label="Агент"
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget && !open) useAgentPanel.getState().exited();
      }}
    >
      <div
        className={cn(
          "flex h-full w-(--panel-width) flex-col",
          open ? "animate-panel-content-in" : "animate-panel-content-out",
        )}
      >
        <div className="relative flex items-center gap-2.5 border-b border-border px-4 py-3">
          <span
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary"
            aria-hidden
          >
            <Bot className="size-4" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex items-center gap-2">
              <h2 className="text-headline">{view === "history" ? "История чатов" : "Агент"}</h2>
              <AgentStatus />
            </div>
            <p className="truncate text-caption text-muted-foreground" title={chatTitle}>
              {view === "history" ? domain : chatTitle || "Новый чат"}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              variant={view === "history" ? "secondary" : "ghost"}
              size="icon-sm"
              aria-label="История чатов"
              aria-pressed={view === "history"}
              title={view === "history" ? "Вернуться к чату" : "История чатов"}
              disabled={!domain}
              onClick={() => setView((v) => (v === "history" ? "chat" : "history"))}
            >
              <History />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Новый чат"
              title="Новый чат — агент забудет прошлые задания этой ленты; старый останется в истории"
              disabled={!hasEntries || running}
              onClick={() => {
                useAgentPanel.getState().newChat();
                setView("chat");
              }}
            >
              <MessageSquarePlus />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Закрыть панель"
              title={running ? "Агент продолжит работу в фоне" : "Закрыть панель"}
              onClick={() => useAgentPanel.getState().close()}
            >
              <X />
            </Button>
          </div>
          {view === "chat" ? <ContextBar /> : null}
        </div>

        {view === "history" ? (
          <HistoryView key={domain} domain={domain} onOpened={() => setView("chat")} />
        ) : (
          <>
            <Feed onFocusNode={focusNode} />
            <Composer />
          </>
        )}
      </div>
    </aside>
  );
}
