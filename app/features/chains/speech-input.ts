/**
 * Голосовой ввод задания агенту: встроенное распознавание речи Chrome (Web Speech API).
 * Текст пишется в поле ввода на лету, отправляет его человек — после проверки: названия задач
 * и термины распознавание может услышать неточно. Звук распознаёт сервис Google, которым
 * пользуется Chrome; расширение звук никуда не отправляет.
 */
import { useCallback, useEffect, useRef, useState } from "react";

// Web Speech API в Chrome — с префиксом webkit; типов в lib.dom для него нет, описываем нужное.
interface SpeechAlternative {
  transcript: string;
}
interface SpeechResult {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: SpeechAlternative;
}
interface SpeechResultList {
  readonly length: number;
  [index: number]: SpeechResult;
}
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { results: SpeechResultList }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function recognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function isSpeechSupported(): boolean {
  return recognitionCtor() != null;
}

/** Распознанное целиком: окончательные фразы и текущая (ещё уточняется) — одной строкой. */
export function transcriptOf(results: SpeechResultList): string {
  const parts: string[] = [];
  for (let i = 0; i < results.length; i++) {
    const text = results[i]?.[0]?.transcript?.trim();
    if (text) parts.push(text);
  }
  return parts.join(" ");
}

/** Текст поля: то, что было до записи, и сказанное — через пробел. */
export function mergeSpoken(base: string, spoken: string): string {
  if (!spoken) return base;
  if (!base.trim()) return spoken;
  return /\s$/.test(base) ? `${base}${spoken}` : `${base} ${spoken}`;
}

const ERROR_TEXT: Record<string, string> = {
  "not-allowed":
    "Нет доступа к микрофону. Разрешите его для расширения: значок слева от адреса → Микрофон",
  "service-not-allowed": "Распознавание речи отключено в настройках Chrome",
  "audio-capture": "Микрофон не найден — проверьте, что он подключён",
  network: "Нет связи с сервисом распознавания речи",
  "no-speech": "Не расслышал — попробуйте ещё раз",
  "language-not-supported": "Русский язык распознавания недоступен в этом Chrome",
};

export function speechErrorText(code: string): string {
  return ERROR_TEXT[code] ?? `Голосовой ввод не сработал (${code})`;
}

export type SpeechState = "idle" | "starting" | "listening";

/**
 * Запись голоса в поле ввода. text — текущее значение поля, onText — записать новое.
 * Пока идёт запись, к тексту до неё дописывается всё сказанное (с уточнениями на лету).
 */
export function useSpeechInput({
  text,
  onText,
  lang = "ru-RU",
}: {
  text: string;
  onText: (next: string) => void;
  lang?: string;
}) {
  const [state, setState] = useState<SpeechState>("idle");
  const [error, setError] = useState("");
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const onTextRef = useRef(onText);
  useEffect(() => {
    onTextRef.current = onText;
  });

  const stop = useCallback(() => {
    recognitionRef.current?.stop();
  }, []);

  const start = useCallback(async () => {
    const Ctor = recognitionCtor();
    if (!Ctor || recognitionRef.current) return;
    setError("");
    setState("starting");
    try {
      // Страница расширения получает доступ к микрофону только по явному запросу — Chrome покажет его один раз.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
    } catch {
      setState("idle");
      setError(speechErrorText("not-allowed"));
      return;
    }
    const base = text;
    const recognition = new Ctor();
    recognition.lang = lang;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      onTextRef.current(mergeSpoken(base, transcriptOf(event.results)));
    };
    recognition.onerror = (event) => {
      // aborted — сами остановили запись, это не ошибка
      if (event.error !== "aborted") setError(speechErrorText(event.error));
    };
    recognition.onend = () => {
      recognitionRef.current = null;
      setState("idle");
    };
    recognitionRef.current = recognition;
    try {
      recognition.start();
      setState("listening");
    } catch (err) {
      recognitionRef.current = null;
      setState("idle");
      setError(speechErrorText(err instanceof Error ? err.message : "start"));
    }
  }, [lang, text]);

  // Панель закрыли или страница ушла — запись не должна продолжаться в фоне.
  useEffect(() => () => recognitionRef.current?.abort(), []);

  return {
    supported: isSpeechSupported(),
    state,
    listening: state !== "idle",
    error,
    clearError: () => setError(""),
    start,
    stop,
  };
}
