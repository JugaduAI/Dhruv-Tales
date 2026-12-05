import React, { lazy, Suspense, type ComponentType } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { AppUpdatePrompt } from './components/AppUpdatePrompt';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ProtectedRoute } from './components/ProtectedRoute';
import { SessionEnforcementOverlays } from './components/SessionEnforcementOverlays';
import { AudioPlayerProvider } from './hooks/useAudioPlayer';
import { AppDataProvider } from './hooks/useAuthAndActivity';
import { LanguageProvider } from './hooks/useLanguage';
import { HomePage } from './pages/HomePage';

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
 * Resilient React.lazy wrapper for secondary routes:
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

// Route-level code splitting for secondary workspaces with automatic stale-chunk recovery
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
    className="max-w-7xl mx-auto px-4 sm:px-6 py-10 space-y-6 animate-pulse"
  >
    <div className="h-8 w-56 rounded-lg bg-[#141418]" />
    <div className="h-56 rounded-2xl bg-[#141418] border border-white/5" />
    <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
      {Array.from({ length: 4 }).map((_, idx) => (
        <div key={idx} className="aspect-[3/4] rounded-xl bg-[#141418]" />
      ))}
    </div>
  </div>
);

const OAuthCallbackRoute: React.FC = () => {
  React.useEffect(() => {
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

    // Preserve OAuth search/hash when opened directly in a top-level tab
    window.location.replace(`/profile${search}${hash}`);
  }, []);

  return <RouteLoadingFallback />;
};

export default function App() {
  return (
    <ErrorBoundary>
      <LanguageProvider>
        <AppDataProvider>
          <AudioPlayerProvider>
            <BrowserRouter>
              <SessionEnforcementOverlays />
              <AppUpdatePrompt />
              <AppShell>
                <Suspense fallback={<RouteLoadingFallback />}>
                  <Routes>
                    <Route path="/" element={<HomePage />} />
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
            </BrowserRouter>
          </AudioPlayerProvider>
        </AppDataProvider>
      </LanguageProvider>
    </ErrorBoundary>
  );
}
