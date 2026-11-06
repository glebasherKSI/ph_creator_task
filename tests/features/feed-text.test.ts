import { describe, expect, it } from "vitest";

import { fieldErrorsSummary, isLongText } from "@/features/chains/feed-text";

// Сокращённый ответ админки из ленты: 422 со всей схемой условий, ошибка — у одного поля.
const RESPONSE_422 = `HTTP 422: ${JSON.stringify({
  errors: [],
  conditions: [
    {
      label: "Страна в профиле",
      name: "profile_country",
      type: "countries_with_lists",
      collection: Array.from({ length: 200 }, (_, i) => ({ id: `C${i}`, name: `Страна ${i}` })),
      errors: ["Список не может быть пустым"],
    },
    { label: "Фрод", name: "fraud", type: "boolean", value: false, errors: [] },
  ],
})}`;

describe("текст ленты агента", () => {
  it("длинное — по символам или строкам", () => {
    expect(isLongText("HTTP 500")).toBe(false);
    expect(isLongText("x".repeat(281))).toBe(true);
    expect(isLongText("1\n2\n3\n4\n5")).toBe(true);
  });

  it("из 422 с JSON достаются ошибки полей с названиями", () => {
    expect(fieldErrorsSummary(RESPONSE_422)).toEqual([
      "Страна в профиле: Список не может быть пустым",
    ]);
  });

  it("без JSON или без ошибок полей — null", () => {
    expect(fieldErrorsSummary("Сессия истекла — войдите снова")).toBeNull();
    expect(fieldErrorsSummary('HTTP 422: {"errors": [], "items": [{"errors": []}]}')).toBeNull();
    expect(fieldErrorsSummary("HTTP 422: {битый json")).toBeNull();
  });

  it("ошибка без названия поля — только текст; не больше пяти строк", () => {
    expect(fieldErrorsSummary('HTTP 422: {"errors": ["Нет имени"]}')).toEqual(["Нет имени"]);
    const many = JSON.stringify(
      Array.from({ length: 9 }, (_, i) => ({ name: `f${i}`, errors: ["плохо"] })),
    );
    expect(fieldErrorsSummary(many)).toHaveLength(5);
  });
});
