import { useCallback, useEffect, useRef, useState } from 'react';
import {
  parseGoogleTranslatePayload,
  parseMyMemoryPayload,
  splitIntoTranslationChunks,
} from '../../../api/_lib/translateCore';
import { fetchApiJson } from '../api/apiClient';

export type BilingualLang = 'en' | 'hi';

const MAX_CACHE_ENTRIES = 120;
const translationCache = new Map<string, string>();

function getCacheKey(from: BilingualLang, to: BilingualLang, text: string): string {
  return `${from}:${to}:${text.trim()}`;
}

function setCacheEntry(key: string, value: string): void {
  if (translationCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = translationCache.keys().next().value;
    if (oldestKey !== undefined) {
      translationCache.delete(oldestKey);
    }
  }
  translationCache.set(key, value);
}

/**
 * Browser-side neural translation fallback used only when the server endpoint is
 * temporarily rate-limited on a shared datacenter IP (uses the user's own connection).
 */
async function translateDirectlyFromBrowser(
  text: string,
  from: BilingualLang,
  to: BilingualLang,
  signal?: AbortSignal
): Promise<string | null> {
  // 1. Google Translate neural endpoint (returns CORS Access-Control-Allow-Origin: * on 200)
  try {
    const gUrl =
      `https://translate.googleapis.com/translate_a/single` +
      `?client=gtx&sl=${encodeURIComponent(from)}&tl=${encodeURIComponent(to)}&dt=t&q=${encodeURIComponent(text)}`;
    const res = await fetch(gUrl, { method: 'GET', signal });
    if (res.ok) {
      const payload = (await res.json()) as unknown;
      const translated = parseGoogleTranslatePayload(payload);
      if (translated) return translated;
    }
  } catch {
    if (signal?.aborted) return null;
  }

  // 2. Sentence-chunked MyMemory neural translation fallback
  try {
    const paragraphs = text.split(/\n+/);
    const out: string[] = [];
    for (const para of paragraphs) {
      const clean = para.trim();
      if (!clean) continue;
      const chunks = splitIntoTranslationChunks(clean, 360);
      const parts = await Promise.all(
        chunks.map(async (chunk) => {
          const url =
            `https://api.mymemory.translated.net/get` +
            `?q=${encodeURIComponent(chunk)}` +
            `&langpair=${encodeURIComponent(`${from}|${to}`)}` +
            `&de=${encodeURIComponent('support@dhruvtales.com')}`;
          const res = await fetch(url, { method: 'GET', signal });
          if (!res.ok) return null;
          const payload = (await res.json()) as unknown;
          return parseMyMemoryPayload(payload, to);
        })
      );
      if (parts.some((p) => !p)) return null;
      out.push((parts as string[]).join(' '));
    }
    if (out.length > 0) return out.join('\n');
  } catch {
    // Non-blocking fallback
  }

  return null;
}

/**
 * Translates text between English and Hindi via `/api/translate` (with direct browser
 * neural translation fallback if a shared server IP is temporarily rate-limited).
 */
export async function translateEnHi(
  text: string,
  from: BilingualLang,
  to: BilingualLang,
  signal?: AbortSignal
): Promise<string | null> {
  const trimmed = text.trim();
  if (!trimmed || from === to) return null;

  const cacheKey = getCacheKey(from, to, trimmed);
  const cached = translationCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const res = await fetchApiJson<{
    ok?: boolean;
    translatedText?: string;
    error?: string;
  }>('/api/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: trimmed, from, to }),
    signal,
  });

  if (signal?.aborted) return null;

  if (res.ok && typeof res.data?.translatedText === 'string' && res.data.translatedText.trim()) {
    const translated = res.data.translatedText.trim();
    setCacheEntry(cacheKey, translated);
    return translated;
  }

  // Fallback directly from the browser if the edge/server IP hit an upstream rate limit
  const browserTranslated = await translateDirectlyFromBrowser(trimmed, from, to, signal);
  if (signal?.aborted) return null;
  if (browserTranslated) {
    setCacheEntry(cacheKey, browserTranslated);
    return browserTranslated;
  }

  return null;
}

interface PendingFieldJob {
  timerId: number | null;
  controller: AbortController | null;
  seq: number;
}

/**
 * Reusable debounced bidirectional English <-> Hindi auto-translation hook.
 * Call `scheduleTranslation(fieldKey, sourceText, fromLang, applyTargetValue)` inside `onChange`
 * whenever the user edits either the English or Hindi field. Programmatic updates applied by
 * `applyTargetValue` never trigger a reverse translation loop.
 */
export function useBilingualAutoTranslate(debounceMs = 300) {
  const jobsRef = useRef<Map<string, PendingFieldJob>>(new Map());
  const [translatingTarget, setTranslatingTarget] = useState<Record<string, BilingualLang | null>>(
    {}
  );

  const cancelField = useCallback((fieldKey: string) => {
    const existing = jobsRef.current.get(fieldKey);
    if (existing) {
      if (existing.timerId !== null) {
        window.clearTimeout(existing.timerId);
        existing.timerId = null;
      }
      if (existing.controller) {
        existing.controller.abort();
        existing.controller = null;
      }
      existing.seq += 1;
    }
    setTranslatingTarget((prev) => {
      if (!prev[fieldKey]) return prev;
      return { ...prev, [fieldKey]: null };
    });
  }, []);

  const cancelAll = useCallback(() => {
    for (const [, job] of jobsRef.current.entries()) {
      if (job.timerId !== null) {
        window.clearTimeout(job.timerId);
      }
      if (job.controller) {
        job.controller.abort();
      }
      job.seq += 1;
    }
    jobsRef.current.clear();
    setTranslatingTarget({});
  }, []);

  useEffect(() => {
    return () => {
      for (const [, job] of jobsRef.current.entries()) {
        if (job.timerId !== null) {
          window.clearTimeout(job.timerId);
        }
        if (job.controller) {
          job.controller.abort();
        }
      }
      jobsRef.current.clear();
    };
  }, []);

  const scheduleTranslation = useCallback(
    (
      fieldKey: string,
      sourceText: string,
      from: BilingualLang,
      applyTarget: (translated: string) => void
    ) => {
      const to: BilingualLang = from === 'en' ? 'hi' : 'en';
      let job = jobsRef.current.get(fieldKey);
      if (!job) {
        job = { timerId: null, controller: null, seq: 0 };
        jobsRef.current.set(fieldKey, job);
      }

      if (job.timerId !== null) {
        window.clearTimeout(job.timerId);
        job.timerId = null;
      }
      if (job.controller) {
        job.controller.abort();
        job.controller = null;
      }

      const seq = ++job.seq;
      const trimmed = sourceText.trim();
      if (!trimmed) {
        setTranslatingTarget((prev) => (prev[fieldKey] ? { ...prev, [fieldKey]: null } : prev));
        applyTarget('');
        return;
      }

      const delay = translationCache.has(getCacheKey(from, to, trimmed)) ? 100 : debounceMs;

      job.timerId = window.setTimeout(() => {
        if (!job || job.seq !== seq) return;
        job.timerId = null;
        const controller = new AbortController();
        job.controller = controller;
        setTranslatingTarget((prev) => ({ ...prev, [fieldKey]: to }));

        void translateEnHi(trimmed, from, to, controller.signal)
          .then((translated) => {
            if (!job || job.seq !== seq || controller.signal.aborted) return;
            if (translated) {
              applyTarget(translated);
            }
          })
          .catch(() => {
            // Non-blocking: user can always type or edit manually
          })
          .finally(() => {
            if (job && job.seq === seq) {
              job.controller = null;
              setTranslatingTarget((prev) =>
                prev[fieldKey] ? { ...prev, [fieldKey]: null } : prev
              );
            }
          });
      }, delay);
    },
    [debounceMs]
  );

  return {
    translatingTarget,
    scheduleTranslation,
    cancelField,
    cancelAll,
  };
}
