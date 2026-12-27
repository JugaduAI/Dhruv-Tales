import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, Sparkles } from 'lucide-react';
import { useRegisterSW } from 'virtual:pwa-register/react';
import { useLanguage } from '../hooks/useLanguage';
import {
  hasNewerBuildVersion,
  parseVersionManifest,
  shouldCheckForUpdateNow,
} from '../services/pwa/appUpdatePure';

const CURRENT_BUILD_ID =
  typeof __APP_BUILD_ID__ === 'string' ? __APP_BUILD_ID__ : 'dev';

const POLL_INTERVAL_MS = 60_000;
const VISIBILITY_THROTTLE_MS = 15_000;
const UPDATE_ATTEMPT_STORAGE_KEY = 'dhruv_tales_last_update_attempt';
const UPDATE_LOOP_COOLDOWN_MS = 90_000;

function wasRecentlyAttemptedForBuild(remoteBuildId: string): boolean {
  try {
    const raw = sessionStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { targetBuildId?: string; at?: number };
    return (
      parsed.targetBuildId === remoteBuildId &&
      typeof parsed.at === 'number' &&
      Date.now() - parsed.at < UPDATE_LOOP_COOLDOWN_MS
    );
  } catch {
    return false;
  }
}

function recordUpdateAttempt(remoteBuildId: string | null): void {
  try {
    sessionStorage.setItem(
      UPDATE_ATTEMPT_STORAGE_KEY,
      JSON.stringify({ targetBuildId: remoteBuildId ?? 'sw', at: Date.now() })
    );
  } catch {
    // Ignore restricted storage frames
  }
}

export const AppUpdatePrompt: React.FC = () => {
  const { lang } = useLanguage();
  const [remoteUpdateDetected, setRemoteUpdateDetected] = useState(false);
  const [remoteBuildId, setRemoteBuildId] = useState<string | null>(null);
  const [dismissedForSession, setDismissedForSession] = useState(false);
  const [restarting, setRestarting] = useState(false);

  const swRegistrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const lastCheckAtRef = useRef<number>(0);
  const reloadedRef = useRef(false);

  const {
    needRefresh: [needRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisteredSW(_swUrl, registration) {
      if (registration) {
        swRegistrationRef.current = registration;
      }
    },
    onRegisterError(error) {
      console.warn('[AppUpdatePrompt] SW registration warning:', error);
    },
  });

  const checkForUpdate = useCallback(async (force = false) => {
    const now = Date.now();
    if (!force && !shouldCheckForUpdateNow(lastCheckAtRef.current, now, VISIBILITY_THROTTLE_MS)) {
      return;
    }
    lastCheckAtRef.current = now;

    // 1. Ask the browser to check for an updated Service Worker script
    if (swRegistrationRef.current) {
      try {
        await swRegistrationRef.current.update();
      } catch {
        // Ignore transient offline errors
      }
    }

    // 2. Fetch uncached /version.json to catch deploys even before/without SW activation
    if (CURRENT_BUILD_ID === 'dev') return;
    try {
      const res = await fetch(`/version.json?t=${now}`, {
        method: 'GET',
        cache: 'no-store',
        headers: {
          'Cache-Control': 'no-cache',
          Pragma: 'no-cache',
        },
      });
      if (!res.ok) return;
      const contentType = res.headers.get('content-type') ?? '';
      if (!contentType.includes('application/json')) return;
      const data: unknown = await res.json();
      const manifest = parseVersionManifest(data);
      if (manifest && hasNewerBuildVersion(CURRENT_BUILD_ID, manifest.buildId)) {
        // Avoid prompting in an infinite loop if we just restarted for this exact build ID
        if (wasRecentlyAttemptedForBuild(manifest.buildId)) {
          return;
        }
        setRemoteBuildId(manifest.buildId);
        setDismissedForSession(false);
        setRemoteUpdateDetected(true);
      }
    } catch {
      // Ignore network/offline errors silently
    }
  }, []);

  useEffect(() => {
    const initialTimer = window.setTimeout(() => {
      void checkForUpdate(true);
    }, 3000);

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void checkForUpdate(false);
      }
    }, POLL_INTERVAL_MS);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void checkForUpdate(false);
      }
    };
    const onFocus = () => {
      void checkForUpdate(false);
    };
    const onOnline = () => {
      void checkForUpdate(true);
    };
    // Trigger update prompt immediately if a lazy-loaded JS chunk fails after a new deploy
    const onVitePreloadError = (event: Event) => {
      event.preventDefault();
      setDismissedForSession(false);
      setRemoteUpdateDetected(true);
    };
    // Explicit event hook for QA / automated verification
    const onManualTrigger = () => {
      setDismissedForSession(false);
      setRemoteUpdateDetected(true);
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    window.addEventListener('vite:preloadError', onVitePreloadError);
    window.addEventListener('dhruvtales:app-update-available', onManualTrigger);

    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('vite:preloadError', onVitePreloadError);
      window.removeEventListener('dhruvtales:app-update-available', onManualTrigger);
    };
  }, [checkForUpdate]);

  const updateAvailable = needRefresh || remoteUpdateDetected;

  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('__dt_v')) {
        url.searchParams.delete('__dt_v');
        window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
      }
    } catch {
      // Ignore URL errors in restricted frames
    }
  }, []);

  const triggerSingleReload = useCallback((cacheBust = false) => {
    if (reloadedRef.current) return;
    reloadedRef.current = true;
    if (cacheBust) {
      try {
        const url = new URL(window.location.href);
        url.searchParams.set('__dt_v', remoteBuildId || String(Date.now()));
        window.location.replace(url.toString());
        return;
      } catch {
        // Fallback to standard reload below
      }
    }
    window.location.reload();
  }, [remoteBuildId]);

  const handleRestartNow = () => {
    if (restarting) return;
    setRestarting(true);
    recordUpdateAttempt(remoteBuildId);

    const hasSW = typeof navigator !== 'undefined' && 'serviceWorker' in navigator;

    // Case 1: A new Workbox Service Worker is already waiting to activate.
    // Kick off skipWaiting non-blocking and reload as soon as controllerchange fires
    // (capped at 250ms so the user never hangs on "Restarting...").
    if (hasSW && (needRefresh || swRegistrationRef.current?.waiting)) {
      const onControllerChange = () => {
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
        triggerSingleReload(false);
      };
      navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);

      try {
        if (needRefresh) {
          void updateServiceWorker(false).catch(() => {});
        } else {
          swRegistrationRef.current?.waiting?.postMessage({ type: 'SKIP_WAITING' });
        }
      } catch {
        // Proceed to short fallback reload
      }

      window.setTimeout(() => {
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
        triggerSingleReload(false);
      }, 250);
      return;
    }

    // Case 2: Update detected via /version.json or manual check with no waiting SW.
    // Run unregister + non-font cache cleanup in parallel with a 180ms hard cap,
    // then reload immediately with a cache-busting parameter.
    const cleanupPromise = (async () => {
      if (hasSW) {
        try {
          const regs = await navigator.serviceWorker.getRegistrations();
          await Promise.all(regs.map((r) => r.unregister()));
        } catch {
          // Ignore unregister errors
        }
      }
      if ('caches' in window) {
        try {
          const cacheNames = await window.caches.keys();
          await Promise.all(
            cacheNames
              .filter((name) => !name.includes('google-fonts') && !name.includes('gstatic-fonts'))
              .map((name) => window.caches.delete(name))
          );
        } catch {
          // Ignore cache clear errors
        }
      }
    })();

    const timeoutPromise = new Promise<void>((resolve) => {
      window.setTimeout(resolve, 180);
    });

    void Promise.race([cleanupPromise, timeoutPromise]).finally(() => {
      triggerSingleReload(true);
    });
  };

  if (!updateAvailable || dismissedForSession) {
    return null;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="app-update-title"
      aria-describedby="app-update-desc"
      data-testid="app-update-modal"
      className="fixed inset-0 z-[100] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div className="w-full max-w-md rounded-2xl bg-[#141418] border border-[#E5A93C]/40 p-6 shadow-2xl space-y-5">
        <div className="flex items-start gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-[#E5A93C]/15 border border-[#E5A93C]/35 flex items-center justify-center shrink-0">
            <Sparkles className="w-5 h-5 text-[#E5A93C]" aria-hidden="true" />
          </div>
          <div className="space-y-1.5">
            <h2
              id="app-update-title"
              className="font-display text-xl font-semibold text-[#F5F3EE]"
            >
              {lang === 'hi' ? 'नया अपडेट उपलब्ध है' : 'New Update Available'}
            </h2>
            <p
              id="app-update-desc"
              className="text-sm text-[#A39E93] leading-relaxed"
            >
              {lang === 'hi'
                ? 'ध्रुव टेल्स का नया संस्करण प्रकाशित हो गया है। नवीनतम बदलाव और सुधार पाने के लिए ऐप को रीस्टार्ट करें।'
                : 'A newer version of Dhruv Tales has just been published. Restart now to load the latest features and fixes.'}
            </p>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row-reverse items-stretch sm:items-center gap-2.5 pt-1">
          <button
            type="button"
            data-testid="app-update-restart-btn"
            disabled={restarting}
            onClick={() => void handleRestartNow()}
            className="flex-1 min-h-[46px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-sm font-semibold hover:bg-[#F3C669] disabled:opacity-60 transition-colors inline-flex items-center justify-center gap-2"
          >
            <RefreshCw
              className={`w-4 h-4 ${restarting ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            {restarting
              ? lang === 'hi'
                ? 'रीस्टार्ट हो रहा है...'
                : 'Restarting...'
              : lang === 'hi'
                ? 'अभी रीस्टार्ट करें'
                : 'Restart Now'}
          </button>

          <button
            type="button"
            data-testid="app-update-later-btn"
            disabled={restarting}
            onClick={() => setDismissedForSession(true)}
            className="min-h-[46px] px-4 rounded-xl border border-white/15 text-sm font-medium text-[#D6D2C9] hover:text-[#F5F3EE] hover:border-white/30 disabled:opacity-50 transition-colors"
          >
            {lang === 'hi' ? 'बाद में' : 'Later'}
          </button>
        </div>
      </div>
    </div>
  );
};
