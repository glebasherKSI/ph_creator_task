import * as React from "react";

import { cn } from "@/lib/utils";

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  disabled?: boolean;
}

export interface SegmentedProps<T extends string> {
  value: T;
  onValueChange: (value: T) => void;
  options: ReadonlyArray<SegmentedOption<T>>;
  size?: "sm" | "md";
  className?: string;
  "aria-label"?: string;
}

/**
 * Сегментный переключатель: вкладки, «Включая / Исключая», «И / Или».
 * Активный сегмент — оранжевая плашка; при переключении она переезжает к новому сегменту.
 */
function Segmented<T extends string>({
  value,
  onValueChange,
  options,
  size = "md",
  className,
  ...rest
}: SegmentedProps<T>) {
  const rootRef = React.useRef<HTMLDivElement>(null);
  const thumbRef = React.useRef<HTMLSpanElement>(null);

  // Плашка ставится под активный сегмент прямо в DOM: размеры известны только после раскладки,
  // а через state каждое переключение стоило бы лишнего рендера.
  React.useLayoutEffect(() => {
    const root = rootRef.current;
    const thumb = thumbRef.current;
    if (!root || !thumb) return undefined;
    const place = () => {
      const active = root.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]');
      if (!active) {
        thumb.style.opacity = "0";
        return;
      }
      thumb.style.opacity = "1";
      thumb.style.width = `${active.offsetWidth}px`;
      thumb.style.height = `${active.offsetHeight}px`;
      thumb.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
    };
    place();
    // Первый показ — сразу на месте; дальше переезды анимируются.
    const frame = requestAnimationFrame(() => {
      thumb.dataset.ready = "true";
    });
    // Ширина сегмента меняется вместе с подписью («Ревью (4)» → «Ревью (12)») и после загрузки шрифта.
    const observer = new ResizeObserver(place);
    observer.observe(root);
    for (const button of root.querySelectorAll('[role="radio"]')) observer.observe(button);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [value, options]);

  return (
    <div
      ref={rootRef}
      role="radiogroup"
      aria-label={rest["aria-label"]}
      className={cn(
        "relative inline-flex items-center gap-0.5 rounded-md bg-surface p-0.5",
        size === "sm" && "rounded-chip",
        className,
      )}
    >
      <span
        ref={thumbRef}
        aria-hidden
        className={cn(
          "pointer-events-none absolute top-0 left-0 rounded-chip bg-primary opacity-0 shadow-sm shadow-primary/30",
          "data-[ready=true]:transition-[transform,width,height,opacity] data-[ready=true]:duration-300",
          "data-[ready=true]:ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none!",
        )}
      />
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={opt.disabled}
            onClick={() => onValueChange(opt.value)}
            className={cn(
              "relative cursor-pointer rounded-chip font-medium whitespace-nowrap outline-none",
              "transition-[color,background-color,transform] duration-200 active:scale-[0.97] motion-reduce:active:scale-100",
              "focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-default disabled:opacity-50",
              size === "sm" ? "h-6 px-2 text-caption" : "h-8 px-3 text-subhead",
              active
                ? "text-primary-foreground"
                : "text-muted-foreground hover:bg-surface-2/70 hover:text-foreground",
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export { Segmented };
