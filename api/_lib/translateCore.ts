/**
 * Edge-safe English <-> Hindi translation core (zero Node built-ins).
 * Uses hardcoded trusted translation endpoints with automatic fallback so
 * Cloudflare Workers, Vercel, and local Node work out-of-the-box without extra API keys.
 */

export type SupportedTranslateLang = 'en' | 'hi';

export interface TranslateRequestInput {
  text: string;
  from: SupportedTranslateLang;
  to: SupportedTranslateLang;
}

export interface TranslateResult {
  translatedText: string;
  provider: 'google' | 'mymemory';
}

export const MAX_TRANSLATE_CHARS = 2000;

export function isSupportedTranslateLang(value: unknown): value is SupportedTranslateLang {
  return value === 'en' || value === 'hi';
}

export function validateTranslateInput(raw: unknown):
  | { ok: true; value: TranslateRequestInput }
  | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Invalid translation request body.' };
  }
  const obj = raw as Record<string, unknown>;
  const from = obj.from;
  const to = obj.to;
  if (!isSupportedTranslateLang(from) || !isSupportedTranslateLang(to)) {
    return { ok: false, error: 'Only English ("en") and Hindi ("hi") translations are supported.' };
  }
  if (from === to) {
    return { ok: false, error: 'Source and target languages must be different.' };
  }
  const text = typeof obj.text === 'string' ? obj.text.trim() : '';
  if (!text) {
    return { ok: false, error: 'Text to translate is required.' };
  }
  if (text.length > MAX_TRANSLATE_CHARS) {
    return {
      ok: false,
      error: `Text must be ${MAX_TRANSLATE_CHARS} characters or fewer.`,
    };
  }
  return { ok: true, value: { text, from, to } };
}

/**
 * Parses Google Translate's `translate_a/single` JSON response into a single string.
 * Expected shape: `[[[translatedSegment, originalSegment, ...], ...], ...]`
 */
export function parseGoogleTranslatePayload(payload: unknown): string | null {
  if (!Array.isArray(payload) || !Array.isArray(payload[0])) return null;
  const segments: string[] = [];
  for (const item of payload[0]) {
    if (Array.isArray(item) && typeof item[0] === 'string') {
      segments.push(item[0]);
    }
  }
  const joined = segments.join('').trim();
  return joined || null;
}

const DEVANAGARI_RE = /[\u0900-\u097F]/;
const LATIN_RE = /[A-Za-z]/;

function isValidForTargetLang(text: string, to?: SupportedTranslateLang): boolean {
  const cleaned = text.trim();
  if (!cleaned || cleaned.toUpperCase().startsWith('MYMEMORY WARNING:')) {
    return false;
  }
  if (to === 'hi') {
    return DEVANAGARI_RE.test(cleaned);
  }
  if (to === 'en') {
    return LATIN_RE.test(cleaned);
  }
  return true;
}

/**
 * Parses MyMemory's `/get` JSON response.
 * Prefers the clean neural machine translation entry (`created-by === 'MT!'`) over
 * noisy crowdsourced translation-memory segments, and checks target script validity.
 */
export function parseMyMemoryPayload(
  payload: unknown,
  to?: SupportedTranslateLang
): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload as {
    responseStatus?: number;
    responseData?: { translatedText?: unknown };
    matches?: Array<{
      translation?: unknown;
      'created-by'?: unknown;
    }>;
  };
  if (typeof data.responseStatus === 'number' && data.responseStatus >= 400) {
    return null;
  }

  const matches = Array.isArray(data.matches) ? data.matches : [];
  for (const m of matches) {
    if (
      m &&
      m['created-by'] === 'MT!' &&
      typeof m.translation === 'string' &&
      isValidForTargetLang(m.translation, to)
    ) {
      return m.translation.trim();
    }
  }

  const main = data.responseData?.translatedText;
  if (typeof main === 'string' && isValidForTargetLang(main, to)) {
    return main.trim();
  }

  for (const m of matches) {
    if (m && typeof m.translation === 'string' && isValidForTargetLang(m.translation, to)) {
      return m.translation.trim();
    }
  }

  // Allow numeric / punctuation-only text when no script-specific candidate exists
  if (typeof main === 'string') {
    const cleaned = main.trim();
    if (cleaned && !cleaned.toUpperCase().startsWith('MYMEMORY WARNING:')) {
      return cleaned;
    }
  }

  return null;
}

/**
 * Parses Google Input Tools transliteration JSON for English -> Hindi proper-noun fallback.
 */
export function parseGoogleInputToolsPayload(payload: unknown): string | null {
  if (!Array.isArray(payload) || payload[0] !== 'SUCCESS' || !Array.isArray(payload[1])) {
    return null;
  }
  const parts: string[] = [];
  for (const entry of payload[1]) {
    if (Array.isArray(entry) && Array.isArray(entry[1]) && typeof entry[1][0] === 'string') {
      parts.push(entry[1][0]);
    }
  }
  const joined = parts.join(' ').trim();
  return joined || null;
}

/**
 * Translates text between English and Hindi using hardcoded upstream hosts.
 */
export async function translateEnHiText(
  input: TranslateRequestInput,
  fetchImpl: typeof fetch = fetch
): Promise<TranslateResult> {
  const { text, from, to } = input;

  // 1. Primary: Google Translate public endpoint
  try {
    const gUrl =
      `https://translate.googleapis.com/translate_a/single` +
      `?client=gtx&sl=${encodeURIComponent(from)}&tl=${encodeURIComponent(to)}&dt=t&q=${encodeURIComponent(text)}`;
    const gRes = await fetchImpl(gUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (gRes.ok) {
      const payload = (await gRes.json()) as unknown;
      const translated = parseGoogleTranslatePayload(payload);
      if (translated) {
        return { translatedText: translated, provider: 'google' };
      }
    }
  } catch {
    // Fall through to MyMemory fallback
  }

  // 2. Fallback: MyMemory Translation API (preferring clean MT! neural translations)
  try {
    const mUrl =
      `https://api.mymemory.translated.net/get` +
      `?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(`${from}|${to}`)}`;
    const mRes = await fetchImpl(mUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (mRes.ok) {
      const payload = (await mRes.json()) as unknown;
      const translated = parseMyMemoryPayload(payload, to);
      if (translated) {
        return { translatedText: translated, provider: 'mymemory' };
      }
    }
  } catch {
    // Fall through to transliteration fallback for en->hi
  }

  // 3. Final fallback for English -> Hindi proper nouns via Google Input Tools
  if (from === 'en' && to === 'hi') {
    const tUrl =
      `https://inputtools.google.com/request` +
      `?text=${encodeURIComponent(text)}&itc=hi-t-i0-und&num=1&cp=0&cs=1&ie=utf-8&oe=utf-8`;
    const tRes = await fetchImpl(tUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (tRes.ok) {
      const payload = (await tRes.json()) as unknown;
      const transliterated = parseGoogleInputToolsPayload(payload);
      if (transliterated) {
        return { translatedText: transliterated, provider: 'google' };
      }
    }
  }

  throw new Error('Translation service is temporarily unavailable. Please try again in a moment.');
}
