import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getOptionalAuth, sendAuthErrorResponse } from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import {
  getDefaultMimeTypeForFormat,
  isValidId,
  mapDailyUnlockRow,
  mapEconomySettingsRow,
  mapEpisodeRow,
  mapStoryRow,
  mapUnlockRow,
  resolveDriveRefForFormat,
  type DbRow,
} from '../_lib/dbMappers.js';
import {
  canAccessEpisode,
  resolveEffectiveEpisodePrice,
} from '../_lib/episodeAccess.js';
import {
  createMediaStreamToken,
  getMediaSigningSecret,
  type StreamFormat,
} from '../_lib/mediaToken.js';
import { getSupabaseAdmin } from '../_lib/supabaseAdmin.js';

interface AuthorizeRequestBody {
  episodeId?: unknown;
  format?: unknown;
}

function parseBody(req: VercelRequest): AuthorizeRequestBody {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body) as AuthorizeRequestBody;
    } catch {
      return {};
    }
  }
  return req.body as AuthorizeRequestBody;
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/media/authorize.' });
    return;
  }

  const signingSecret = getMediaSigningSecret();
  if (!signingSecret) {
    res.status(503).json({
      code: 'server_not_configured',
      error:
        'MEDIA_SIGNING_SECRET is not configured on the server. Set a 32+ character secret in Vercel environment variables.',
    });
    return;
  }

  const body = parseBody(req);
  const episodeId =
    typeof body.episodeId === 'string' && isValidId(body.episodeId.trim())
      ? body.episodeId.trim()
      : null;
  const format: StreamFormat | null =
    body.format === 'audio' || body.format === 'video' ? body.format : null;

  if (!episodeId || !format) {
    res.status(400).json({
      code: 'invalid_request',
      error: 'Request body must include valid episodeId and format ("audio" or "video").',
    });
    return;
  }

  try {
    // 1. Verify Supabase JWT + single-device session if Authorization header is provided
    const auth = await getOptionalAuth(req);
    const supabase = auth?.supabase ?? getSupabaseAdmin();

    // 2. Load episode and economy settings from Supabase
    const [episodeRes, economyRes] = await Promise.all([
      supabase.from('episodes').select('*').eq('id', episodeId).maybeSingle(),
      supabase.from('economy_settings').select('*').eq('id', 'economy').maybeSingle(),
    ]);

    if (!episodeRes.data || episodeRes.data.is_deleted === true) {
      res.status(404).json({
        code: 'episode_not_found',
        error: 'Episode not found.',
      });
      return;
    }

    const episode = mapEpisodeRow(episodeRes.data as DbRow);
    const economySettings = mapEconomySettingsRow((economyRes.data as DbRow | null) ?? null);

    // 3. Load parent story to respect any Admin story-level price override & soft-delete flag
    const storyRes = episode.storyId
      ? await supabase.from('stories').select('*').eq('id', episode.storyId).maybeSingle()
      : { data: null };

    if (storyRes.data && storyRes.data.is_deleted === true) {
      res.status(404).json({
        code: 'episode_not_found',
        error: 'Story has been archived or removed.',
      });
      return;
    }

    const story = storyRes.data ? mapStoryRow(storyRes.data as DbRow) : null;

    // 4. Verify the episode references a Google Drive asset for the requested format
    const { ref: driveRef, resolvedFormat } = resolveDriveRefForFormat(episode, format);
    if (!driveRef) {
      res.status(404).json({
        code: 'file_not_found',
        error: `This episode does not have a Google Drive ${format} file attached.`,
      });
      return;
    }

    const effectivePrice = resolveEffectiveEpisodePrice(episode, story);

    // 5. Load unlocks and daily_unlocks when authenticated
    let episodeUnlocks: ReturnType<typeof mapUnlockRow>[] = [];
    let dailyUnlocks: ReturnType<typeof mapDailyUnlockRow>[] = [];

    if (auth) {
      const [unlockRes, dailyRes] = await Promise.all([
        supabase
          .from('unlocks')
          .select('*')
          .eq('user_id', auth.uid)
          .eq('episode_id', episode.id)
          .maybeSingle(),
        supabase.from('daily_unlocks').select('*').eq('user_id', auth.uid),
      ]);

      if (unlockRes.data) {
        episodeUnlocks = [mapUnlockRow(unlockRes.data as DbRow)];
      }
      dailyUnlocks = ((dailyRes.data as DbRow[] | null) ?? []).map(mapDailyUnlockRow);
    } else if (effectivePrice > 0) {
      res.status(401).json({
        code: 'unauthenticated',
        priceCoins: effectivePrice,
        error: 'Sign in and unlock this episode with stars to play it.',
      });
      return;
    }

    // 6. Run the exact same pure access logic used on the client
    const access = canAccessEpisode(auth?.profile ?? null, episode, {
      story,
      episodeUnlocks,
      dailyUnlocks,
      economySettings,
    });

    if (!access.allowed) {
      const status = auth ? 403 : 401;
      res.status(status).json({
        code: 'no_access',
        reason: access.reason,
        priceCoins: access.effectivePriceCoins,
        error: `Unlock this episode for ${access.effectivePriceCoins} stars to watch or listen.`,
      });
      return;
    }

    // 7. Mint short-lived (5 min) HMAC-signed token for /api/media/stream (NEVER return Drive file ID)
    const { token, expiresAt } = createMediaStreamToken(
      {
        episodeId: episode.id,
        uid: auth?.uid ?? 'guest',
        format: resolvedFormat,
      },
      signingSecret
    );

    const streamUrl = `/api/media/stream?token=${encodeURIComponent(token)}`;
    res.status(200).json({
      ok: true,
      url: streamUrl,
      streamUrl,
      expiresAt,
      format: resolvedFormat,
      mimeType: getDefaultMimeTypeForFormat(resolvedFormat),
    });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    console.error('[api/media/authorize] Unexpected error:', err);
    res.status(500).json({
      code: 'internal_error',
      error: 'Unable to authorize media playback right now.',
    });
  }
}
