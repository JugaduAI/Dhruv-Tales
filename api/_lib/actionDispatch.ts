import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applyCorsHeaders } from './cors.js';

export type VercelApiHandler = (
  req: VercelRequest,
  res: VercelResponse
) => Promise<void> | void;

/**
 * Resolves the route action slug for a domain dynamic function (`api/<domain>/[action].ts`).
 * Supports both Vercel dynamic route query injection (`req.query.action`) and
 * direct Node/Express URL path parsing (`/api/<domain>/<action>`).
 */
export function resolveDomainAction(
  domain: string,
  queryAction: string | string[] | undefined,
  rawUrl?: string
): string {
  const fromQuery = Array.isArray(queryAction) ? queryAction[0] : queryAction;
  if (typeof fromQuery === 'string' && fromQuery.trim()) {
    return fromQuery.trim().toLowerCase();
  }

  if (typeof rawUrl === 'string' && rawUrl.trim()) {
    try {
      const parsed = new URL(rawUrl, 'http://localhost');
      const prefix = `/api/${domain}/`;
      const normalizedPath = parsed.pathname.replace(/\/+$/, '');
      if (normalizedPath.startsWith(prefix)) {
        const rest = normalizedPath.slice(prefix.length);
        if (rest && !rest.includes('/')) {
          return decodeURIComponent(rest).trim().toLowerCase();
        }
      }
    } catch {
      return '';
    }
  }

  return '';
}

/**
 * Safely dispatches a merged domain Vercel function (`api/<domain>/[action].ts`)
 * using a strict own-property allowlist map so prototype keys can never match.
 */
export function createDomainDispatcher(
  domain: string,
  routes: Readonly<Record<string, VercelApiHandler>>
): VercelApiHandler {
  const routeMap = new Map<string, VercelApiHandler>(
    Object.entries(routes).map(([key, handler]) => [key.toLowerCase(), handler])
  );

  return async function domainActionHandler(
    req: VercelRequest,
    res: VercelResponse
  ): Promise<void> {
    const action = resolveDomainAction(
      domain,
      req.query?.action as string | string[] | undefined,
      req.url
    );
    const targetHandler = action ? routeMap.get(action) : undefined;

    if (!targetHandler) {
      if (applyCorsHeaders(req, res)) return;
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(404).json({
        code: 'not_found',
        error: `API route "/api/${domain}/${action || ''}" not found.`,
      });
      return;
    }

    await targetHandler(req, res);
  };
}
