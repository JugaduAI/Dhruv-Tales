/**
 * Targeted Gcore CDN cache purge helper.
 * Zero Node.js built-ins — safe for Cloudflare Workers, Vercel, Netlify, Node.
 *
 * Security & Honesty Rules:
 * - Only purges explicit, validated relative object paths (NEVER purges an entire resource).
 * - Requires optional server-side GCORE_API_TOKEN & GCORE_CDN_RESOURCE_ID env vars.
 * - Never exposes tokens, secrets, or signed URLs in return payloads or logs.
 * - If not configured, returns an honest 'not_configured' status so callers never
 *   falsely claim immediate revocation of already-issued signed URLs.
 */

import type { StorageEnv } from './storageConfig.js';
import { isValidRelativeObjectPath } from './mediaValidation.js';

export interface GcorePurgeResult {
  status: 'purged' | 'not_configured' | 'failed' | 'skipped';
  purgedPaths: string[];
  httpStatus?: number;
  message: string;
}

function readEnvString(env: StorageEnv, key: string): string {
  const raw = env[key];
  return typeof raw === 'string' ? raw.trim() : '';
}

export async function purgeGcoreCdnPaths(
  objectPaths: string[],
  env: StorageEnv = process.env,
  fetchFn: typeof fetch = fetch
): Promise<GcorePurgeResult> {
  const safePaths = Array.from(
    new Set(
      objectPaths
        .map((p) => (typeof p === 'string' ? p.trim() : ''))
        .filter((p) => isValidRelativeObjectPath(p))
        .map((p) => `/${p.replace(/^\/+/, '')}`)
    )
  ).slice(0, 50);

  if (safePaths.length === 0) {
    return {
      status: 'skipped',
      purgedPaths: [],
      message: 'No valid relative paths supplied for CDN purge.',
    };
  }

  const apiToken = readEnvString(env, 'GCORE_API_TOKEN');
  const resourceId = readEnvString(env, 'GCORE_CDN_RESOURCE_ID');

  if (!apiToken || !resourceId || !/^[0-9]+$/.test(resourceId)) {
    return {
      status: 'not_configured',
      purgedPaths: [],
      message:
        'Targeted CDN purge is not configured on this server (missing GCORE_API_TOKEN or numeric GCORE_CDN_RESOURCE_ID). Previously issued signed URLs may remain usable until their short expiry.',
    };
  }

  try {
    const res = await fetchFn(
      `https://api.gcore.com/cdn/resources/${encodeURIComponent(resourceId)}/purge`,
      {
        method: 'POST',
        headers: {
          Authorization: `APIKey ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ paths: safePaths }),
      }
    );

    if (!res.ok) {
      return {
        status: 'failed',
        purgedPaths: [],
        httpStatus: res.status,
        message: `Gcore CDN targeted purge returned HTTP ${res.status}. Previously issued signed URLs may remain cached until TTL expires.`,
      };
    }

    return {
      status: 'purged',
      purgedPaths: safePaths,
      httpStatus: res.status,
      message: `Requested targeted Gcore CDN purge for ${safePaths.length} path(s).`,
    };
  } catch {
    return {
      status: 'failed',
      purgedPaths: [],
      message:
        'Network error calling Gcore CDN purge endpoint. Previously issued signed URLs may remain cached until TTL expires.',
    };
  }
}
