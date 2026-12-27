import React, { lazy, Suspense, useEffect, useMemo, type ComponentType } from 'react';
import { MemoryRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { AppUpdatePrompt } from './components/AppUpdatePrompt';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ProtectedRoute } from './components/ProtectedRoute';
import { SessionEnforcementOverlays } from './components/SessionEnforcementOverlays';
import { AudioPlayerProvider } from './hooks/useAudioPlayer';
import { AppDataProvider } from './hooks/useAuthAndActivity';
import { LanguageProvider } from './hooks/useLanguage';
import { HomePage } from './pages/HomePage';
import {
  ACTIVE_ROUTE_STORAGE_KEY,
  hasOAuthReturnParams,
  resolveInitialInternalRoute,
} from './utils/singleUrlRouting';

const CHUNK_RELOAD_STORAGE_KEY = 'dhruv_tales_chunk_reload_at';

function isDynamicImportFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    /failed to fetch dynamically imported module/i.test(msg) ||
    /importing a module script failed/i.test(msg) ||
    /chunkloaderror/i.test(msg) ||
    /loading chunk [\d]+ failed/i.test(msg)
  );
}

/**
 * Resilient React.lazy wrapper for secondary views:
 * - Retries once after a short delay on transient network hiccups
 * - Performs at most one automatic reload (guarded by sessionStorage) if a stale chunk
 *   was requested right after a deployment or dev server restart.
 */
function lazyWithRetry<T extends ComponentType<Record<string, never>>>(
  importer: () => Promise<{ default: T }>
): React.LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      return await importer();
    } catch (firstErr) {
      if (!isDynamicImportFailure(firstErr)) {
        throw firstErr;
      }

      await new Promise((resolve) => setTimeout(resolve, 350));

      try {
        return await importer();
      } catch (secondErr) {
        if (typeof window !== 'undefined' && isDynamicImportFailure(secondErr)) {
          try {
            const lastReload = Number(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY) || '0');
            if (!lastReload || Date.now() - lastReload > 15_000) {
              window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(Date.now()));
              window.location.reload();
              return new Promise<never>(() => {});
            }
          } catch {
            // Fall through to ErrorBoundary if sessionStorage is unavailable
          }
        }
        throw secondErr;
      }
    }
  });
}

// View-level code splitting for secondary workspaces with automatic stale-chunk recovery
const DemoReelsPage = lazyWithRetry(() =>
  import('./pages/DemoReelsPage').then((m) => ({ default: m.DemoReelsPage }))
);
const SearchPage = lazyWithRetry(() =>
  import('./pages/SearchPage').then((m) => ({ default: m.SearchPage }))
);
const StoryDetailsPage = lazyWithRetry(() =>
  import('./pages/StoryDetailsPage').then((m) => ({ default: m.StoryDetailsPage }))
);
const LibraryPage = lazyWithRetry(() =>
  import('./pages/LibraryPage').then((m) => ({ default: m.LibraryPage }))
);
const WalletPage = lazyWithRetry(() =>
  import('./pages/WalletPage').then((m) => ({ default: m.WalletPage }))
);
const ProfilePage = lazyWithRetry(() =>
  import('./pages/ProfilePage').then((m) => ({ default: m.ProfilePage }))
);
const CreatorStudioPage = lazyWithRetry(() =>
  import('./pages/CreatorStudioPage').then((m) => ({ default: m.CreatorStudioPage }))
);
const AdminDashboardPage = lazyWithRetry(() =>
  import('./pages/AdminDashboardPage').then((m) => ({ default: m.AdminDashboardPage }))
);
const LegalPage = lazyWithRetry(() =>
  import('./pages/LegalPage').then((m) => ({ default: m.LegalPage }))
);

const RouteLoadingFallback: React.FC = () => (
  <div
    role="status"
    aria-live="polite"
    aria-label="Loading page"
    className="min-h-[55vh] flex items-center justify-center px-4"
  >
    <div className="w-7 h-7 rounded-full border-2 border-[#E5A93C]/25 border-t-[#E5A93C] animate-spin" />
  </div>
);

const OAuthCallbackRoute: React.FC = () => {
  useEffect(() => {
    const hash = window.location.hash || '';
    const search = window.location.search || '';
    const payload = {
      type: 'DHRUV_SUPABASE_OAUTH_CALLBACK',
      hash,
      search,
    };

    let delivered = false;
    if (window.opener && !window.opener.closed) {
      try {
        window.opener.postMessage(payload, window.location.origin);
        delivered = true;
      } catch {
        // Cross-origin fallback handled below
      }
    }
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        const bc = new BroadcastChannel('dhruv_supabase_oauth');
        bc.postMessage(payload);
        bc.close();
      }
    } catch {
      // Ignore storage partitioning errors
    }

    if (delivered) {
      window.close();
      return;
    }

    // Preserve OAuth search/hash when opened directly in a top-level tab and return to root `/`
    window.location.replace(`/${search}${hash}`);
  }, []);

  return (
    <div
      role="status"
      aria-live="polite"
      className="min-h-[60vh] flex flex-col items-center justify-center gap-3 px-4 text-center"
    >
      <div className="w-7 h-7 rounded-full border-2 border-[#E5A93C]/25 border-t-[#E5A93C] animate-spin" />
      <p className="text-xs text-[#A39E93]">Signing you in…</p>
    </div>
  );
};

/**
 * Remembers the active internal view in sessionStorage (so reload/PWA restart restores
 * the exact section) and scrolls back to top whenever the user switches sections.
 */
const InternalNavigationSync: React.FC = () => {
  const location = useLocation();

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const nextRoute = `${location.pathname}${location.search}`;
    if (!nextRoute.startsWith('/auth/callback')) {
      try {
        window.sessionStorage.setItem(ACTIVE_ROUTE_STORAGE_KEY, nextRoute);
      } catch {
        // Ignore storage restrictions
      }
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, [location.pathname, location.search]);

  return null;
};

export default function App() {
  const initialResolution = useMemo(() => {
    if (typeof window === 'undefined') {
      return { initialRoute: '/', shouldCleanBrowserUrl: false };
    }
    let storedRoute: string | null = null;
    try {
      storedRoute = window.sessionStorage.getItem(ACTIVE_ROUTE_STORAGE_KEY);
    } catch {
      storedRoute = null;
    }
    return resolveInitialInternalRoute({
      pathname: window.location.pathname,
      search: window.location.search,
      hash: window.location.hash,
      storedRoute,
    });
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (
      initialResolution.shouldCleanBrowserUrl &&
      !hasOAuthReturnParams(window.location.search, window.location.hash) &&
      window.location.pathname !== '/auth/callback'
    ) {
      try {
        window.history.replaceState({}, document.title, '/');
      } catch {
        // Ignore history restrictions
      }
    }
  }, [initialResolution.shouldCleanBrowserUrl]);

  return (
    <ErrorBoundary>
      <LanguageProvider>
        <AppDataProvider>
          <AudioPlayerProvider>
            <MemoryRouter initialEntries={[initialResolution.initialRoute]}>
              <InternalNavigationSync />
              <SessionEnforcementOverlays />
              <AppUpdatePrompt />
              <AppShell>
                <Suspense fallback={<RouteLoadingFallback />}>
                  <Routes>
                    <Route path="/" element={<HomePage />} />
                    <Route path="/reels" element={<DemoReelsPage />} />
                    <Route path="/search" element={<SearchPage />} />
                    <Route path="/story/:storyId" element={<StoryDetailsPage />} />
                    <Route path="/library" element={<LibraryPage />} />
                    <Route path="/wallet" element={<WalletPage />} />
                    <Route path="/profile" element={<ProfilePage />} />
                    <Route path="/auth/callback" element={<OAuthCallbackRoute />} />
                    <Route
                      path="/studio"
                      element={
                        <ProtectedRoute allowedRoles={['creator', 'admin']}>
                          <CreatorStudioPage />
                        </ProtectedRoute>
                      }
                    />
                    <Route
                      path="/admin"
                      element={
                        <ProtectedRoute allowedRoles={['admin']}>
                          <AdminDashboardPage />
                        </ProtectedRoute>
                      }
                    />
                    <Route path="/legal/:slug" element={<LegalPage />} />
                    <Route path="*" element={<Navigate to="/" replace />} />
                  </Routes>
                </Suspense>
              </AppShell>
            </MemoryRouter>
          </AudioPlayerProvider>
        </AppDataProvider>
      </LanguageProvider>
    </ErrorBoundary>
  );
}
