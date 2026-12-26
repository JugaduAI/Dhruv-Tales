import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applyCorsHeaders, parseAllowedOrigins } from './_lib/cors.js';
import { getMediaSigningSecret } from './_lib/mediaToken.js';
import { isRazorpayConfigured } from './_lib/razorpayCore.js';
import { getStorageConfigSummary } from './_lib/storage/storageConfig.js';
import { isSupabaseAdminConfigured } from './_lib/supabaseAdmin.js';

/**
 * Non-sensitive health & configuration status endpoint.
 * Works identically on Vercel serverless and the portable Node server (`server.ts`).
 * Never exposes secret values—only booleans showing whether required env vars are present.
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD, OPTIONS');
    res.status(405).json({ code: 'method_not_allowed', error: 'Use GET /api/health.' });
    return;
  }

  const supabaseAdminConfigured = isSupabaseAdminConfigured(process.env);
  const razorpayConfigured = await isRazorpayConfigured(process.env);
  const storageSummary = getStorageConfigSummary(process.env);
  const mediaSigningConfigured = Boolean(getMediaSigningSecret(process.env));
  const corsAllowedOriginsCount = parseAllowedOrigins(process.env.ALLOWED_ORIGINS).length;

  if (req.method === 'HEAD') {
    res.status(200).end();
    return;
  }

  res.status(200).json({
    ok: true,
    service: 'dhruv-tales-api',
    runtime: process.env.VERCEL ? 'vercel-serverless' : 'node-server',
    checks: {
      supabaseAdminConfigured,
      storageProvider: storageSummary.storageProvider,
      storageConfigured: storageSummary.storageConfigured,
      cdnProvider: storageSummary.cdnProvider,
      cdnConfigured: storageSummary.cdnConfigured,
      cdnSigningConfigured: storageSummary.cdnSigningConfigured,
      deliveryMode: storageSummary.deliveryMode,
      razorpayConfigured,
      mediaSigningConfigured,
      corsAllowedOriginsCount,
    },
  });
}
