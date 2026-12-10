export const ACTIVE_ROUTE_STORAGE_KEY = 'dhruv_tales_active_route';

export interface InitialRouteResolution {
  initialRoute: string;
  shouldCleanBrowserUrl: boolean;
}

export function hasOAuthReturnParams(search: string, hash: string): boolean {
  const cleanSearch = search.startsWith('?') ? search.slice(1) : search;
  const cleanHash = hash.startsWith('#') ? hash.slice(1) : hash;
  const queryParams = new URLSearchParams(cleanSearch);
  const hashParams = new URLSearchParams(cleanHash);

  const hasCode = Boolean(queryParams.get('code') || hashParams.get('code'));
  const hasTokens = Boolean(
    (hashParams.get('access_token') || queryParams.get('access_token')) &&
      (hashParams.get('refresh_token') || queryParams.get('refresh_token'))
  );
  const hasError = Boolean(
    queryParams.get('error') ||
      queryParams.get('error_description') ||
      hashParams.get('error') ||
      hashParams.get('error_description')
  );

  return hasCode || hasTokens || hasError;
}

export function isValidStoredInternalRoute(route: string | null | undefined): route is string {
  if (!route || typeof route !== 'string') return false;
  const trimmed = route.trim();
  if (!trimmed.startsWith('/')) return false;
  if (trimmed.startsWith('//')) return false;
  if (trimmed.startsWith('/auth/callback')) return false;
  return trimmed.length <= 300;
}

/**
 * Resolves the starting internal MemoryRouter route while keeping the visible
 * browser URL strictly on `/` for all normal app sections.
 */
export function resolveInitialInternalRoute(input: {
  pathname: string;
  search: string;
  hash: string;
  storedRoute?: string | null;
}): InitialRouteResolution {
  const pathname = (input.pathname || '/').replace(/\/+$/, '') || '/';
  const search = input.search || '';
  const hash = input.hash || '';

  if (pathname === '/auth/callback') {
    return { initialRoute: '/auth/callback', shouldCleanBrowserUrl: false };
  }

  // After Google OAuth or email-confirm redirect back to `/`, land inside Profile
  // while leaving query/hash intact until Supabase auth finishes exchanging tokens.
  if (hasOAuthReturnParams(search, hash)) {
    return { initialRoute: '/profile', shouldCleanBrowserUrl: false };
  }

  // If user opened a legacy direct link (e.g. /story/123 or /wallet), open that
  // section internally and immediately clean the address bar back to `/`.
  if (pathname !== '/') {
    return {
      initialRoute: `${pathname}${search}`,
      shouldCleanBrowserUrl: true,
    };
  }

  // On normal reload or PWA restart at `/`, restore the active section for this tab.
  if (isValidStoredInternalRoute(input.storedRoute)) {
    return {
      initialRoute: input.storedRoute.trim(),
      shouldCleanBrowserUrl: Boolean(search),
    };
  }

  return {
    initialRoute: '/',
    shouldCleanBrowserUrl: false,
  };
}
