import type { VercelRequest, VercelResponse } from '@vercel/node';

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
        } catch (e) {
          // Cross-origin fallback handled below
        }
      }

      try {
        if (typeof BroadcastChannel !== 'undefined') {
          var bc = new BroadcastChannel('dhruv_supabase_oauth');
          bc.postMessage(payload);
          bc.close();
        }
      } catch (e) {
        // Ignore storage partitioning errors
      }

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

      // Not opened as a popup (or opener cleared by COOP) — navigate directly to /profile preserving tokens/code
      window.location.replace('/profile' + search + hash);
    })();
  </script>
</body>
</html>`;

export function renderOAuthCallbackHtml(): string {
  return OAUTH_CALLBACK_HTML;
}

export default function handler(req: VercelRequest, res: VercelResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(405).json({ error: 'Method Not Allowed' });
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.status(200).send(OAUTH_CALLBACK_HTML);
}
