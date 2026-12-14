/** Ответ консультанта с разметкой: #id задач на канве — чипы «показать на канве». */
import { Check, Copy } from "lucide-react";
import { Fragment, useMemo, useState } from "react";

import { cn } from "@/lib/utils";

import {
  type Block,
  type Inline,
  type ListItem,
  parseChatMarkdown,
  tableToTsv,
} from "./chat-markdown";
import { useChainsStore } from "./store";

type FocusNode = (id: string) => void;

function TaskChip({ id, onFocusNode }: { id: string; onFocusNode: FocusNode }) {
  const name = useChainsStore((s) => s.canvas[id]?.name);
  if (name === undefined) {
    return <span className="font-mono text-muted-foreground">#{id}</span>;
  }
  return (
    <button
      type="button"
      onClick={() => onFocusNode(id)}
      title={`${name || "Без названия"} — показать на канве`}
      className="mx-px inline-flex cursor-pointer items-center rounded-chip bg-primary/12 px-1.5 font-mono text-caption leading-[18px] text-primary transition-colors hover:bg-primary/25"
    >
      #{id}
    </button>
  );
}

function InlineNodes({ nodes, onFocusNode }: { nodes: Inline[]; onFocusNode: FocusNode }) {
  return nodes.map((node, index) => {
    switch (node.kind) {
      case "text":
        return <Fragment key={index}>{node.text}</Fragment>;
      case "br":
        return <br key={index} />;
      case "code":
        return (
          <code
            key={index}
            className="rounded-[4px] bg-surface-2 px-1 py-px font-mono text-caption text-foreground"
          >
            {node.text}
          </code>
        );
      case "task":
        return <TaskChip key={index} id={node.id} onFocusNode={onFocusNode} />;
      case "bold":
        return (
          <strong key={index} className="font-semibold text-foreground">
            <InlineNodes nodes={node.children} onFocusNode={onFocusNode} />
          </strong>
        );
    }
  });
}

function List({
  ordered,
  items,
  onFocusNode,
  nested = false,
}: {
  ordered: boolean;
  items: ListItem[];
  onFocusNode: FocusNode;
  nested?: boolean;
}) {
  const Tag = ordered ? "ol" : "ul";
  return (
    <Tag
      className={cn(
        "flex flex-col gap-1 pl-4 marker:text-muted-foreground",
        ordered ? "list-decimal" : "list-disc",
        nested && "mt-1",
      )}
    >
      {items.map((item, index) => (
        <li key={index} className="pl-0.5">
          <InlineNodes nodes={item.inline} onFocusNode={onFocusNode} />
          {item.children.length ? (
            <List ordered={false} items={item.children} onFocusNode={onFocusNode} nested />
          ) : null}
        </li>
      ))}
    </Tag>
  );
}

function Table({
  block,
  onFocusNode,
}: {
  block: Extract<Block, { kind: "table" }>;
  onFocusNode: FocusNode;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-1">
      <div className="max-h-96 overflow-auto rounded-md ring-1 ring-border">
        <table className="w-max min-w-full border-collapse text-caption">
          <thead className="sticky top-0 bg-surface-2">
            <tr>
              {block.head.map((cell, index) => (
                <th key={index} className="px-2 py-1.5 text-left font-semibold whitespace-nowrap">
                  <InlineNodes nodes={cell} onFocusNode={onFocusNode} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, rowIndex) => (
              <tr key={rowIndex} className="border-t border-border/60 align-top">
                {row.map((cell, index) => (
                  <td key={index} className="max-w-64 px-2 py-1">
                    <InlineNodes nodes={cell} onFocusNode={onFocusNode} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard.writeText(tableToTsv(block.text)).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          });
        }}
        className="flex cursor-pointer items-center gap-1 self-start rounded-chip px-1.5 py-0.5 text-caption text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
        title="С табуляцией — вставится в Google Таблицы или Excel по ячейкам"
      >
        {copied ? <Check className="size-3 text-success" /> : <Copy className="size-3" />}
        {copied ? "Скопировано" : `Скопировать таблицу (${block.rows.length} строк)`}
      </button>
    </div>
  );
}

function BlockNode({ block, onFocusNode }: { block: Block; onFocusNode: FocusNode }) {
  switch (block.kind) {
    case "heading":
      return (
        <h3 className="pt-1 text-subhead font-semibold text-foreground">
          <InlineNodes nodes={block.inline} onFocusNode={onFocusNode} />
        </h3>
      );
    case "paragraph":
      return (
        <p>
          <InlineNodes nodes={block.inline} onFocusNode={onFocusNode} />
        </p>
      );
    case "list":
      return <List ordered={block.ordered} items={block.items} onFocusNode={onFocusNode} />;
    case "code":
      return (
        <pre className="overflow-x-auto rounded-md bg-surface-2 p-2 font-mono text-caption">
          {block.text}
        </pre>
      );
    case "table":
      return <Table block={block} onFocusNode={onFocusNode} />;
  }
}

export function ChatMarkdown({ text, onFocusNode }: { text: string; onFocusNode: FocusNode }) {
  // Разбор — по тексту: открытие отзыва или смена оценки ответ заново не разбирают.
  const blocks = useMemo(() => parseChatMarkdown(text), [text]);
  return (
    <div className="flex flex-col gap-2 text-subhead leading-[20px] break-words">
      {blocks.map((block, index) => (
        <BlockNode key={index} block={block} onFocusNode={onFocusNode} />
      ))}
    </div>
  );
}
