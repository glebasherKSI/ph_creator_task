/**
 * Текст ленты агента для человека: длинные ошибки сворачиваются, а из ответа админки с JSON
 * (422 с полной схемой условия) достаются сами ошибки полей. Модель получает текст целиком —
 * это только отображение.
 */

/** Длиннее — в ленте свёрнуто до первых строк. */
export const LONG_TEXT_CHARS = 280;
export const LONG_TEXT_LINES = 4;

export function isLongText(text: string): boolean {
  return text.length > LONG_TEXT_CHARS || text.split("\n").length > LONG_TEXT_LINES;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** JSON внутри текста ошибки: «HTTP 422: {…}» → разобранный объект или null. */
function embeddedJson(text: string): unknown {
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  try {
    return JSON.parse(text.slice(start));
  } catch {
    return null;
  }
}

const SUMMARY_LIMIT = 5;

/**
 * Ошибки полей из ответа админки: каждый объект с непустым errors — «название: ошибки».
 * null — в тексте нет JSON или ошибок полей в нём нет.
 */
export function fieldErrorsSummary(text: string): string[] | null {
  const root = embeddedJson(text);
  if (root == null) return null;
  const found: string[] = [];
  const walk = (value: unknown, path: string) => {
    if (found.length >= SUMMARY_LIMIT) return;
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, path));
      return;
    }
    if (!isRecord(value)) return;
    const errors = Array.isArray(value.errors)
      ? value.errors.filter((item) => typeof item === "string" && item.trim())
      : [];
    if (errors.length) {
      const name = String(value.label ?? value.name ?? path ?? "").trim();
      found.push(name ? `${name}: ${errors.join("; ")}` : errors.join("; "));
    }
    for (const [key, item] of Object.entries(value)) {
      if (key !== "errors") walk(item, key);
    }
  };
  walk(root, "");
  return found.length ? found : null;
}
