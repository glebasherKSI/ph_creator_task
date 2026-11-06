import { describe, expect, it } from "vitest";

import { mergeSpoken, speechErrorText, transcriptOf } from "@/features/chains/speech-input";

/** Результаты распознавания, как их отдаёт Chrome: фраза → варианты, первый — лучший. */
function results(...phrases: Array<[string, boolean]>) {
  const list = phrases.map(([text, isFinal]) => Object.assign([{ transcript: text }], { isFinal }));
  return Object.assign(list, { length: list.length });
}

describe("голосовой ввод", () => {
  it("окончательные фразы и текущая — одной строкой", () => {
    expect(transcriptOf(results([" создай черновики", true], ["из пакета хэллоуин ", false]))).toBe(
      "создай черновики из пакета хэллоуин",
    );
    expect(transcriptOf(results())).toBe("");
  });

  it("сказанное дописывается к тексту поля через пробел", () => {
    expect(mergeSpoken("", "создай черновики")).toBe("создай черновики");
    expect(mergeSpoken("Открой пакет", "хэллоуин")).toBe("Открой пакет хэллоуин");
    expect(mergeSpoken("Открой пакет ", "хэллоуин")).toBe("Открой пакет хэллоуин");
    expect(mergeSpoken("Текст", "")).toBe("Текст");
  });

  it("ошибки — понятным текстом", () => {
    expect(speechErrorText("not-allowed")).toMatch(/Нет доступа к микрофону/);
    expect(speechErrorText("no-speech")).toMatch(/Не расслышал/);
    expect(speechErrorText("bad-grammar")).toBe("Голосовой ввод не сработал (bad-grammar)");
  });
});
