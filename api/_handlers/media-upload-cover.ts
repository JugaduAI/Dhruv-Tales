import { sanitizePublicErrorMessage } from '../_lib/adminCmsCore.js';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireCreator, sendAuthErrorResponse } from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import {
  decodeBase64ImagePayload,
  uploadCoverToSupabaseStorage,
} from '../_lib/coverUploadCore.js';

interface UploadCoverBody {
  dataBase64?: unknown;
}

function parseBody(req: VercelRequest): UploadCoverBody {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body) as UploadCoverBody;
    } catch {
      return {};
    }
  }
  return req.body as UploadCoverBody;
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/media/upload-cover.' });
    return;
  }

  let auth;
  try {
    auth = await requireCreator(req);
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    res.status(401).json({ code: 'unauthorized', error: 'Creator or Admin sign-in required.' });
    return;
  }

  const supabaseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!supabaseUrl || !serviceRoleKey) {
    res.status(503).json({
      code: 'server_not_configured',
      error: 'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured to upload cover images.',
    });
    return;
  }

  const body = parseBody(req);
  const decoded = decodeBase64ImagePayload(typeof body.dataBase64 === 'string' ? body.dataBase64 : '');
  if (!decoded.ok) {
    res.status(400).json({ code: 'invalid_image', error: decoded.error });
    return;
  }

  try {
    const uploaded = await uploadCoverToSupabaseStorage({
      supabaseUrl,
      serviceRoleKey,
      uid: auth.uid,
      bytes: decoded.bytes,
      mimeType: decoded.mimeType,
      ext: decoded.ext,
    });
    res.status(200).json({
      ok: true,
      url: uploaded.publicUrl,
      objectPath: uploaded.objectPath,
      mimeType: decoded.mimeType,
    });
  } catch (err) {
    res.status(502).json({
      code: 'upload_failed',
      error: sanitizePublicErrorMessage(err, 'Could not upload cover image.'),
    });
  }
}
