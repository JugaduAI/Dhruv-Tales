import { useCallback, useEffect, useRef, useState } from 'react';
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
 * Translates text between English and Hindi via `/api/translate` with in-memory caching.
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
export function useBilingualAutoTranslate(debounceMs = 550) {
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
        return;
      }

      // Check cache immediately for snappy UX, still using a short debounce so typing feels calm
      const delay = translationCache.has(getCacheKey(from, to, trimmed)) ? 180 : debounceMs;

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
