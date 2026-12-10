import {
  handleUniversalEdgeApiRequest,
  type UniversalEdgeEnv,
} from './api/_lib/universalEdgeHandler';

interface CloudflareWorkerEnv extends UniversalEdgeEnv {
  ASSETS?: {
    fetch(request: Request): Promise<Response>;
  };
}

const OAUTH_CALLBACK_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Completing Sign-In — Dhruv Tales</title>
</head>
<body style="background:#0B0B0E;color:#F5F3EE;font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center;">
  <div style="max-width:360px;">
    <p id="status" style="font-size:14px;color:#A39E93;line-height:1.5;">Completing Google sign-in…</p>
  </div>
  <script>
    (function () {
      var hash = window.location.hash || '';
      var search = window.location.search || '';
      var payload = {
        type: 'DHRUV_SUPABASE_OAUTH_CALLBACK',
        hash: hash,
        search: search
      };

      var delivered = false;
      if (window.opener && !window.opener.closed) {
        try {
          window.opener.postMessage(payload, window.location.origin);
          delivered = true;
        } catch (e) {}
      }

      try {
        if (typeof BroadcastChannel !== 'undefined') {
          var bc = new BroadcastChannel('dhruv_supabase_oauth');
          bc.postMessage(payload);
          bc.close();
        }
      } catch (e) {}

      if (delivered) {
        window.close();
        setTimeout(function () {
          var el = document.getElementById('status');
          if (el) {
            el.textContent = 'Sign-in complete! You can close this window and return to Dhruv Tales.';
          }
        }, 600);
        return;
      }

      window.location.replace('/profile' + search + hash);
    })();
  </script>
</body>
</html>`;

export default {
  async fetch(request: Request, env: CloudflareWorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (
      (pathname === '/auth/callback' || pathname === '/api/auth-callback') &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      return new Response(request.method === 'HEAD' ? null : OAUTH_CALLBACK_HTML, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
      });
    }

    const apiResponse = await handleUniversalEdgeApiRequest(
      request,
      env,
      'dhruv-tales-cloudflare-worker'
    );
    if (apiResponse) {
      return apiResponse;
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  },
};
