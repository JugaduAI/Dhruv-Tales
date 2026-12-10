import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireAuth, sendAuthErrorResponse } from './_lib/auth.js';
import { applyCorsHeaders } from './_lib/cors.js';
import { translateEnHiText, validateTranslateInput } from './_lib/translateCore.js';

function parseBody(req: VercelRequest): unknown {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return req.body;
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/translate.' });
    return;
  }

  try {
    await requireAuth(req);
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    res.status(401).json({ code: 'unauthorized', error: 'Sign in required.' });
    return;
  }

  const parsed = validateTranslateInput(parseBody(req));
  if (!parsed.ok) {
    res.status(400).json({ code: 'invalid_input', error: parsed.error });
    return;
  }

  try {
    const result = await translateEnHiText(parsed.value);
    res.status(200).json({
      ok: true,
      translatedText: result.translatedText,
      provider: result.provider,
    });
  } catch (err) {
    res.status(502).json({
      code: 'translation_failed',
      error: err instanceof Error ? err.message : 'Unable to translate text right now.',
    });
  }
}
