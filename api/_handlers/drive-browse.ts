import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireCreator, sendAuthErrorResponse } from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import { browseDriveFolder, DriveServiceAccountError } from '../_lib/driveServiceAccount.js';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ code: 'method_not_allowed', error: 'Use GET /api/drive/browse.' });
    return;
  }

  try {
    await requireCreator(req);

    const rawPath =
      typeof req.query.path === 'string'
        ? req.query.path
        : Array.isArray(req.query.path)
          ? req.query.path[0]
          : '';

    const result = await browseDriveFolder(rawPath, process.env);
    res.status(200).json(result);
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    if (err instanceof DriveServiceAccountError) {
      res.status(err.status).json({ code: err.code, error: err.message });
      return;
    }
    res.status(502).json({
      code: 'drive_api_error',
      error: 'Unable to list files from your Google Drive folder right now.',
    });
  }
}
