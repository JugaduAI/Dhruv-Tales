# Dhruv Tales — Complete Technical Handover Report

**Prepared as:** Senior Software Architect & Technical Lead  
**Audience:** CEO & Independent Software Architect / Incoming Engineering Lead  
**Report Date:** December 28, 2026  
**Audit Scope:** Full read-only inspection of the existing source codebase, database schema, migrations, edge/node API handlers, storage/CDN layer, and frontend services.

---

## Executive Summary

**Dhruv Tales** is a bilingual (English + Hindi) audio/video interactive storytelling Progressive Web App (PWA). The platform supports five business role tiers (`Chief`, `Co-Chief`, `Incharge`, `Kalakaar`, `Chaska`), a Star-based microtransaction wallet powered by Razorpay, daily free unlocks, single-device enforcement, creator studios with interactive branching episodes, live social engagement (ratings, comments, emoji reactions, follows), and private Backblaze B2 object storage fronted by Gcore CDN signed URLs.

The codebase is built to run across **multiple deployment targets** from one repo: **Cloudflare Workers** (`worker.ts`), **Node.js** (`server.ts` / Docker), **Vercel** (`vercel.json`), and **Netlify** (`netlify.toml`). However, **several important production gaps exist today** — most notably route parity gaps on Cloudflare Workers (`/api/admin/analytics` and most CMS actions are missing on the edge handler), unverified client-side rewarded-ad credits, missing Razorpay webhooks, estimated (not API-synced) Gcore CDN bandwidth telemetry, and unbounded catalog/analytics reads.

---

## High-Level Architecture Diagram

```text
+-----------------------------------------------------------------------------+
|                        CLIENT (Browser / Installed PWA)                     |
|  React 19 + Vite 8 + Tailwind v4 + MemoryRouter + Workbox SW (vite-plugin)  |
|  Services: catalogService, apiClient, S3MediaProvider, DemoMediaProvider,   |
|            episodeEngagementService, socialMetricsService, translateService |
+--------+-----------------+-------------------------+------------------------+
         |                 |                         |
         | (1) REST / JSON | (2) Auth, Direct CRUD,  | (3) Direct Presigned
         | Authorization:  |     RPC, & WebSockets   |     PUT (Upload) /
         | Bearer <JWT> +  |     (supabase-js)       |     Signed GET (Play)
         | X-Session-Id    |                         |
         v                 v                         v
+--------------------+  +-----------------------+  +--------------------------+
| API RUNTIME LAYER  |  |       SUPABASE        |  |   MEDIA & CDN PLANE      |
| Multi-target:      |  | - Auth (Google OAuth  |  |                          |
| 1. Cloudflare      |  |   + JWT sessions)     |  |  +--------------------+  |
|    Worker          |  | - PostgreSQL (26 tbls |  |  |   Gcore CDN Edge   |  |
|    (worker.ts ->   |  |   + RLS + Triggers    |  |  | secure_link MD5    |  |
|    universalEdge   |  |   + Atomic RPCs)      |  |  | signed URLs        |  |
|    Handler.ts)     |  | - Realtime WS Pub     |  |  +---------+----------+  |
| 2. Node.js HTTP    |  |   (7 tables live)     |  |            | Origin pull|
|    (server.ts ->   |  | - Storage Bucket      |  |            v             |
|    /api/*)         |  |   `story-covers`      |  |  +--------------------+  |
| 3. Vercel/Netlify  |  |   (public, max 2 MB)  |  |  |    Backblaze B2    |  |
|                    |  +-----------+-----------+  |  | Private S3 Bucket  |  |
+---+-----------+----+              ^              |  | AWS SigV4 (Web     |  |
    |           |                   |              |  | Crypto)            |  |
    | Service   +-------------------+              |  +--------------------+  |
    | Role Key  | (4) Fallback HTTP 206 Range      |            ^             |
    | (bypasses |     Proxy `/api/storage/stream`  +------------+             |
    |  RLS)     |     when CDN_SIGNING_SECRET unset                           |
    |           +-------------------------------------------------------------+
    |
    +---> Razorpay REST API (`api.razorpay.com/v1/orders`) [Payments]
    +---> Google Translate GTX (unofficial) + MyMemory API [Auto-translation]
```

---

## 1. Complete Technology Stack & Rationale

| Layer | Technology / Version | Exact Files | Why It Is Used |
| :--- | :--- | :--- | :--- |
| **UI Framework** | React `19.0.1`, React DOM `19.0.1`, TypeScript `~5.9.3` | `/src/App.tsx`, `/package.json` | Component-based SPA with strong typing across frontend and `/api`. |
| **Routing** | React Router DOM `7.18.6` (`MemoryRouter`) | `/src/App.tsx` | Single-URL routing: restores route from `sessionStorage` and calls `history.replaceState` back to `/` so SPA deep links work across static hosts, iframes, and PWAs. |
| **Build & Bundling** | Vite `8.3.0` (`rolldownOptions`) | `/vite.config.ts` | Fast builds with manual vendor chunks (`supabase`, `motion`, `react-vendor`). |
| **Styling & Typography** | Tailwind CSS `4.3.3` (`@tailwindcss/vite`), `lucide-react` `0.546.0`, `motion` `12.23.24` | `/src/index.css` | Utility-first dark theme + animations. Fonts: `Newsreader` (display), `Plus Jakarta Sans` (body/UI), `Tiro Devanagari Hindi Script` (Devanagari `unicode-range` scoped `@font-face`), `JetBrains Mono` (monospace). |
| **PWA & Updates** | `vite-plugin-pwa` `2.0.0` (Workbox, `registerType: 'prompt'`) | `/vite.config.ts`, `/src/components/AppUpdatePrompt.tsx` | Installable app, `5 MB` precache cap (excludes `version.json`, `frames_like_*.png`, `assets/aistudio/*_layer_*.png`), `CacheFirst` runtime caches (`like3d-layers-cache` 30d, fonts 365d), custom `emit-app-version` plugin writing uncached `dist/version.json`. |
| **Database, Auth, Realtime** | `@supabase/supabase-js` `2.120.0` (PostgreSQL, Auth, Realtime, Storage) | `/src/lib/supabase.ts`, `/supabase/schema.sql` | Managed Postgres with Row Level Security (RLS), atomic SQL RPCs for money/Stars, Google OAuth, live WebSocket channels, and cover bucket. |
| **Edge / Server Runtimes** | Cloudflare Workers (`wrangler.jsonc`), Node.js `node:http` (`server.ts`), Vercel (`vercel.json`), Netlify (`netlify.toml`) | `/worker.ts`, `/server.ts`, `/api/_lib/universalEdgeHandler.ts` | Portable deployment across serverless/edge or container hosts (`Dockerfile`). `server.ts` mounts Vite middleware in dev, serves `dist/` with `--prod`, and supports `API_ONLY=true`. |
| **Object Storage & CDN** | Backblaze B2 (S3 API, pure Web Crypto SigV4) + Gcore CDN (`secure_link` MD5) | `/api/_lib/storage/*` | Low-cost private object storage for large audio/video files + CDN edge egress caching, with zero Node built-in dependencies so signing runs on Cloudflare Workers. |
| **Payments** | Razorpay REST API (Basic Auth + HMAC-SHA256) | `/api/_lib/razorpayCore.ts`, `/api/create-order.ts`, `/api/verify-payment.ts` | INR payments for Star packages with server-side signature verification. |

**Build & Quality Scripts (`/package.json`):**
- `dev`: `tsx server.ts`
- `build`: `vite build`
- `start`: `tsx server.ts --prod`
- `lint`: `tsc --noEmit && tsc -p api/tsconfig.json --noEmit`

---

## 2. Features & How They Work Internally

1. **Bilingual UI & Auto-Translation** (`src/services/translate/translateService.ts`, `api/_lib/translateCore.ts`):
   - Users toggle English / Hindi; typography automatically switches Devanagari glyphs to `Tiro Devanagari Hindi Script`.
   - Creator Studio supports auto-translating English titles/synopses to Hindi (and vice versa) via `/api/translate` with a `300ms` debounce (`100ms` if cached).
2. **Home Feed & Hero Carousel** (`src/pages/HomePage.tsx`):
   - Renders admin-configured `homepage_sections` (e.g., `auto_continue`, `auto_editors_pick`, `auto_recent`, popular by `total_plays`, or manual curated rows) plus a hero banner carousel auto-advancing every `5s`.
3. **Catalog Search & Filtering** (`src/pages/SearchPage.tsx`):
   - Substring search, language/category/sort filtering via `filterAndSortStories()` purely in browser memory over the loaded catalog (`RESULTS_PAGE_SIZE = 10` pagination with "Load More").
4. **Audio / Video Player & Interactive Branching** (`src/hooks/useAudioPlayer.tsx`):
   - Single lazy `HTMLAudioElement` (`preload='auto'`) plus attached `HTMLVideoElement` for seamless audio ↔ video format switching preserving `currentTime`, `playbackRate` (`0.75x–2x`), volume, and mute state.
   - Interactive `choicePoint` JSONB pauses playback at `triggerAtSec`, expands player, displays bilingual choice options, records selection in `story_choices`, and jumps to `nextEpisodeId`.
   - `replayFromChoice()` prunes downstream choices and rewinds to `triggerAtSec - 4s`.
   - Auto-play next episode countdown (`autoPlayTimerRef`, 1s tick), stored in `localStorage['dhruv_tales_autoplay_next_v1']`.
   - Transparent signed-URL prefetching (alternate format + next unlocked episode) and single automatic retry if a signed stream URL expires mid-playback.
5. **Wallet, Stars, Daily Free Unlock & Rewarded Ads** (`api/_handlers/coins-*.ts`, `api/_lib/coinEngine.ts`, `api/_lib/adRewardCore.ts`):
   - Users buy Star bundles (`coin_packages`) via Razorpay Checkout, permanently unlock episodes (`unlocks`), or claim daily free unlocks (`daily_unlocks` gated by `economy_settings`).
   - Rewarded ad button uses `rewardedAdService.ts` — **currently simulated (`preview_timer`)** with no live ad SDK.
6. **Live Social Engagement** (`src/services/engagement/episodeEngagementService.ts`, `src/services/engagement/socialMetricsService.ts`):
   - Episode comments, 1-per-user emoji reactions, 1–5 star story ratings, and creator follows synced via Supabase Realtime + `BroadcastChannel` + `localStorage` fallback.
7. **Creator Studio (`Kalakaar`, plus Owner `Chief` / Co-owner `Co-Chief`)**:
   - Creators apply via `creator_requests`. Once approved, they manage their own stories, episodes, covers, trailers, interactive choice branches, and analytics.
   - `Chief`/`Co-Chief` have oversight drill-down (`Creators → Stories → Episodes`).
   - Episode deletion uses `_dot` soft-delete (`creator_soft_delete_episode` RPC): hides episode, renumbers active episodes, writes to `audit_logs`, and **preserves the B2 media file**.
8. **Admin Dashboard** (`src/pages/AdminDashboardPage.tsx`):
   - Tabs: `Analytics`, `Stories & Episodes`, `Site & Home`, `Stars & Economy`, `Users`, `Creator Requests`, `Creators`, `Categories`, `Storage & CDN`, `Audit Logs`.
   - `Incharge` is restricted in UI/API to 7 operational tabs (no `Studio`, `Stars & Economy`, `Storage & CDN`, or `Audit Logs`).
   - Live device presence tracking, account ban/unban, warning resets, manual wallet adjustments, B2/Gcore storage telemetry, migration runner, and fresh-launch reset.
9. **Trailers & Demo/Intro Reels** (`src/services/media/trailerStore.ts`):
   - **Partially implemented:** Episode demo reels are stored **only in `localStorage`** (`dhruvtales_episode_demo_reels_v1`). Story trailers are stored in `localStorage` (`dhruvtales_story_trailers_v1`) with a best-effort DB mirror to `stories.trailer_media_ref` (**missing column in schema**).
10. **Instant PWA Update Prompt** (`src/components/AppUpdatePrompt.tsx`):
    - Checks `/version.json` and Service Worker registration; prompts "New Update Available" and caps SW activation (`250ms`) and cache cleanup (`180ms`) for near-instant reload.

---

## 3. Complete Database Structure (26 Public Tables)

Defined across `/supabase/schema.sql` and 5 migrations (`20261225_storage_b2_gcore.sql`, `20261226_live_ratings_and_follows.sql`, `20261226_realtime_engagement_and_avatars.sql`, `20261226_structured_folders_user_code.sql`, `20261227_fix_rating_default_and_self_follow.sql`).

### Identity, Config & Economy

| Table | Key Columns & Constraints | Purpose |
| :--- | :--- | :--- |
| `profiles` | `id` (PK → `auth.users.id`), `user_code` (11-digit unique CSPRNG `^[1-9][0-9]{10}$`), `role` (`'listener' \| 'creator' \| 'admin'`), `banned`, `is_disabled`, `warning_count`, `avatar_url` (≤ 300,000 chars) | User identity, DB role, ban/warning state, avatar (WebP data URL or HTTPS). |
| `wallets` | `user_id` (PK → `profiles.id`), Star balance | **Server-authoritative** Star balance; `anon`/`authenticated` revoked on write. |
| `transactions` | `id`, `user_id`, `type` (`'purchase' \| 'spend' \| 'admin_adjust' \| 'bonus' \| 'refund'`), `razorpay_payment_id` (UNIQUE idempotency) | Immutable Star ledger; client read-only. |
| `unlocks` | UNIQUE `(user_id, episode_id)` | Permanent episode unlocks; client read-only. |
| `daily_unlocks` | UNIQUE `(user_id, episode_id)` | Daily free unlock ledger. |
| `coin_packages` | Seeded: `pkg-starter-50`, `pkg-popular-150`, `pkg-binge-400`, `pkg-patron-1000` | Purchasable Star bundles and INR pricing. |
| `economy_settings` | Singleton row `id = 'economy'`, `daily_free_enabled`, `daily_free_limit` | Global free-unlock rules. |
| `site_settings` | Singleton row `id = 'main'`, JSONB: `branding` (incl. `roleDirectory` & `rewardedAdConfig`), `footer`, `hero_banners`, `homepage_sections`, `languages`, `legal_pages` | CMS & dynamic tier override configuration. |

### Catalog & Listener Activity

| Table | Key Columns & Constraints | Purpose |
| :--- | :--- | :--- |
| `categories` | Active genres/categories | Catalog taxonomy. |
| `creators` | Unique lowercase `name`/`handle`, immutable `folder_slug`, `followers_count` | Creator profiles & storage folder identity. |
| `creator_requests` | Partial unique indexes on active `pending`/`approved` `studio_name` & `handle` | Creator onboarding queue. |
| `stories` | Immutable 8-char hex unique `folder_id`, `price_override_coins`, `is_deleted`, `rating` (default `0`), `rating_count` | Story metadata & aggregate rating. |
| `episodes` | `price_stars`, generated `is_paid`, `media_ref`, `audio_ref`, `video_media_ref`, `choice_point` JSONB, `is_ending`, `is_deleted`, `soft_delete_tag` (`'_dot'`) | Episode media pointers, pricing, and interactive branching graph. |
| `listening_history` | UNIQUE `(user_id, episode_id)` | Playback resume timestamps & completion flags. |
| `bookmarks` | `target_type` (`'story_bookmark' \| 'story_favorite' \| 'creator_follow'`) | Saves, favorites, and creator follows. |
| `story_choices` | UNIQUE `(user_id, story_id, episode_id)` | Recorded interactive branch selections per user. |

### Social Engagement, Security & Storage Telemetry

| Table | Key Columns & Constraints | Purpose |
| :--- | :--- | :--- |
| `story_ratings` | PK `(story_id, user_id)`, `stars` (`1..5`) | Per-user ratings; trigger updates `stories.rating` / `rating_count`. |
| `episode_comments` | `episode_id`, `user_id`, text | Episode comments. |
| `episode_reactions` | PK `(episode_id, user_id)`, `emoji` | One emoji reaction per user per episode. |
| `sessions` | 1 row per `user_id`, `session_id`, `device_info` JSONB, `updated_at` | Active single-device lock & presence. |
| `session_logs` | `user_id`, `device_id`, `event_type`, `warning_count_after`, `banned_after` | History of device registrations, warnings, bans. |
| `audit_logs` | `admin_id`, action metadata | Admin mutations & creator `_dot` soft-deletes. |
| `storage_objects` | Relative object key, size, status (`active \| superseded \| deleted \| migrated`) | Registry of B2 objects & versions. |
| `storage_usage_daily` | UTC date PK, `origin_bytes`, `cdn_bytes`, `class_b_ops`, `class_c_ops`, `cdn_requests`, `cache_hits`, `cache_misses` | Daily estimated/measured storage & bandwidth counters. |
| `storage_settings` | Singleton row `id = 'main'` | Active storage config & soft/hard caps. |
| `storage_migrations` | Checkpoints, counts, `migrated_keys` | Resumable provider migration logs. |

### Key Database Triggers & RPC Functions

- **Triggers:**
  - `on_auth_user_created` → `handle_new_user()` (auto-creates `profiles` + `wallets`).
  - `trg_guard_profile_self_update` (blocks non-admins from changing `role`, `banned`, `is_disabled`, `warning_count`, `banned_at`, `ban_reason`, `email`, `user_code`).
  - `trg_guard_episode_price_lock` (locks `price_stars` after insert for non-admins).
  - `trg_guard_creator_identity_lock` (locks `name`, `handle`, `folder_slug`).
  - `trg_guard_story_folder_id_lock` (locks `folder_id`).
  - `trg_story_ratings_sync_aggregate` (recomputes `stories.rating` & `rating_count`).
  - `trg_bookmarks_sync_creator_followers` (updates `creators.followers_count`).
  - `trg_bookmarks_prevent_self_follow` (prevents creators from following themselves).
- **Atomic RPCs (`service_role` only, `SELECT ... FOR UPDATE`):**
  - `credit_stars`, `unlock_episode`, `admin_adjust_wallet`, `increment_storage_usage_daily`.
- **Authenticated / Public RPCs:**
  - `creator_soft_delete_episode` (sets `is_deleted=true, soft_delete_tag='_dot'`, renumbers active episodes, logs to `audit_logs`, retains B2 file).
  - `get_story_social_summary`, `is_admin()`, `is_creator()`, `is_not_banned()`.
- **Supabase Realtime Publication (`supabase_realtime`):**
  - `profiles`, `sessions`, `episode_comments`, `episode_reactions`, `story_ratings`, `creators`, `stories`.

---

## 4. External Services & Actual Code Connections

| Service | Connection Files | Actual Usage in Code | Status / Caveat |
| :--- | :--- | :--- | :--- |
| **Cloudflare Workers** | `/wrangler.jsonc`, `/worker.ts`, `/api/_lib/universalEdgeHandler.ts` | Hosts SPA `ASSETS` (`./dist`), `run_worker_first: ["/api/*"]`, OAuth relay (`/auth/callback`, `/api/auth-callback` via `postMessage` + `BroadcastChannel('dhruv_supabase_oauth')`). Declares non-secret vars (`CDN_BASE_URL`, `STORAGE_BUCKET: dhruv-tales-media-2026`, `STORAGE_ENDPOINT: s3.us-east-005.backblazeb2.com`, `CDN_ORIGIN_SHIELD_LOCATION: dc3`, `CDN_SIGNED_URL_TTL_SEC: 1800`, 10 GB / 1 GB day / 2,500 Class B & C / 1 TB mo CDN / 95% hard stop). | Runtime secrets cannot be verified from repo. **Edge handler lacks `/api/admin/analytics`, `/api/coins/purchase`, and most CMS routes.** |
| **Supabase** | `/src/lib/supabase.ts`, `/api/_lib/auth.ts`, `/api/_lib/coverUploadCore.ts` | Auth (Google OAuth + JWT), PostgreSQL + RLS + RPCs, Realtime WebSockets, and public Storage bucket `story-covers` (auto-created by `coverUploadCore.ts`). | **Implemented.** |
| **Backblaze B2** | `/api/_lib/storage/s3SigV4.ts`, `storageService.ts`, `storageHandlers.ts` | Private S3-compatible bucket signed with pure Web Crypto AWS SigV4. Presigned `PUT` (15 min TTL) + `/api/storage/confirm-upload` 64-byte ranged `GET` (`bytes=0-63`) magic-byte verification (deletes spoofed/empty files). Old versions marked `'superseded'` (never auto-deleted). | **Implemented** (requires runtime credentials). |
| **Gcore CDN** | `/api/_lib/storage/cdnSigner.ts` | Pure JS RFC 1321 MD5 implementing Nginx/Gcore `secure_link`: `https://<cdn>/<path>?md5=<b64url(MD5("<expires><path> <secret>"))>&expires=<unix>`. Automatically falls back to `/api/storage/stream?token=<HMAC-SHA256>` (5 min TTL) if `CDN_SIGNING_SECRET` is unset or `<16` chars. | **Implemented** in code; live Gcore Origin Shield & secret config **unverified in repo**. CDN egress bytes are **never pulled from Gcore API**. |
| **Razorpay** | `/api/_lib/razorpayCore.ts`, `/api/create-order.ts`, `/api/verify-payment.ts` | Server creates order via `POST /v1/orders` (Basic Auth), verifies payment via HMAC-SHA256 constant-time compare + `GET /v1/orders/:id` cross-check, then calls `credit_stars`. Demo endpoint `/api/coins/purchase` permanently returns `410 demo_payments_disabled`. | **Implemented**, but **no webhook handler** (`payment.captured`). |
| **Translation APIs** | `/api/_lib/translateCore.ts`, `/src/services/translate/translateService.ts` | Calls **unofficial** `translate.googleapis.com/translate_a/single?client=gtx` first, then sentence-chunked MyMemory (`api.mymemory.translated.net/get`, 360-char chunks, hardcoded `de=support@dhruvtales.com`). Client also falls back directly from browser if `/api/translate` fails. | **Fragile** (unofficial endpoint, rate-limit risk). |
| **Google Cloud Storage / YouTube** | `/src/services/media/GcsProvider.ts`, `YouTubeProvider.ts` | Provider classes registered in media index. | **Unimplemented stubs** (`isImplemented = false`, throw on all methods). |
| **Rewarded Ad Network** | `/api/_lib/adRewardCore.ts`, `/src/services/ads/rewardedAdService.ts` | Defaults to `provider: 'preview_timer'`. | **Simulated** (no ad SDK, no S2S verification). |

---

## 5. End-to-End Data Flows

### A. App Boot & Catalog Load
1. Browser loads `index.html` → React boots (`MemoryRouter`) → `apiClient.ts` resolves `/api/*` (same-origin or `VITE_API_BASE_URL`).
2. `catalogService.ts` calls `fetchCatalog()` → executes **4 unbounded Supabase queries** (all active `categories`, all `creators`, all non-deleted `stories`, all non-deleted `episodes`).
   - *Silent Fallback:* If `stories.length === 0` or Supabase throws, it silently falls back to `DemoMediaProvider` demo catalog data.
3. Authenticated user triggers `useAuthAndActivity.tsx` → loads `profiles`, `wallets`, `unlocks`, `daily_unlocks`, `listening_history`, `bookmarks`, `story_choices`, `site_settings`, and calls `POST /api/session/register`.

### B. Episode Unlock & Star Purchase
1. **Purchase Stars:** Client calls `POST /api/create-order` → Razorpay `POST /v1/orders` → returns `orderId`. User pays in Razorpay Checkout modal → client calls `POST /api/verify-payment` (with `skipSessionCheck: true` so stale tab session IDs never drop a paid transaction) → server verifies HMAC signature + `GET /v1/orders/:id` → calls atomic `credit_stars` RPC (`transactions.razorpay_payment_id` enforces idempotency) → returns updated wallet balance.
2. **Unlock Episode:** Client calls `POST /api/coins/unlock` → server checks `episodeAccess.ts` → calls atomic `unlock_episode` RPC (`SELECT ... FOR UPDATE` on `wallets`, deducts Stars, inserts `unlocks` and `transactions` rows) → returns unlock record → client updates local state and starts playback.

### C. Authenticated Media Streaming
1. `useAudioPlayer.tsx` checks client-side `canAccessEpisode()` → delegates to `S3MediaProvider.getPlaybackUrl()`.
2. `S3MediaProvider` checks its 4-minute in-memory URL cache (`EXPIRY_SAFETY_BUFFER_MS = 45s`) and deduplicates concurrent requests (`inFlightPlaybackRequests`).
3. Calls `POST /api/storage/playback-url` (legacy `/api/media/authorize` also delegates here) with `Authorization: Bearer <JWT>` and `X-Session-Id`.
4. Server runs `episodeAccess.ts`: `free (0 Stars)` → `non-disabled admin or episode owner` → `unlocks` → `daily_unlocks` → else `403`.
5. If allowed, server returns either a **Gcore `secure_link` MD5 signed URL** (default 30 min TTL) or, if `CDN_SIGNING_SECRET` is missing/short, a **proxy stream URL** (`/api/storage/stream?token=<HMAC-SHA256>`, 5 min TTL, HTTP 206 Range streaming from B2).
6. Server increments `storage_usage_daily.cdn_requests` by 1 at signing time.

---

## 6. Authentication, Security, Roles, Payments & Audit Logging

### 5-Role Hierarchy (`src/utils/roleHierarchy.ts` + `api/_lib/sessionPresenceCore.ts`)

| Display Role | Tier Rank | DB `profiles.role` | Access Summary | Device Warning Immunity |
| :--- | :---: | :--- | :--- | :---: |
| **Chief** (Owner) | 5 | `'admin'` | Full platform, Studio (`Creators → Stories → Episodes`), all Admin tabs, Audit Logs, destructive ops | **Immune** |
| **Co-Chief** (Co-owner) | 4 | `'admin'` | Full operational + Studio access; restricted from Owner-only destructive ops in UI/API | **Immune** |
| **Incharge** (Admin) | 3 | `'admin'` | 7 operational Admin tabs only (no Studio, Economy, Storage, Audit Logs) | Enforced (3-strike ban) |
| **Kalakaar** (Creator) | 2 | `'creator'` | Creator Studio for own stories; watches own episodes free; must unlock others with Stars | Enforced (3-strike ban) |
| **Chaska** (Listener) | 1 | `'listener'` | Browse, unlock with Stars/daily free, social engagement, wallet | Enforced (3-strike ban) |

> **Important Security Boundary:** Tier differentiation among `Chief`, `Co-Chief`, and `Incharge` comes from `site_settings.branding.roleDirectory` (JSONB) and is enforced in **UI + API code — NOT in PostgreSQL RLS**. Inside Postgres, `is_admin()` returns `true` for all three tiers (`profiles.role = 'admin'`).

### Single-Device Session Enforcement (`/api/_handlers/session-register.ts`)
- Every API request via `apiClient.ts` injects `Authorization: Bearer <token>` and `X-Session-Id` (`localStorage['dhruv_tales_active_session_id_v1']`).
- `apiClient.ts` globally intercepts `401 SESSION_REPLACED` and `403 account_banned`.
- Timing constants (`sessionPresenceCore.ts`): heartbeat `25s`, idle timeout `60s`, stale threshold `90s`, session lock TTL `24h`, `MAX_MULTI_DEVICE_WARNINGS = 3`.
- On login from a second device:
  - `Chief` / `Co-Chief`: returns `{ status: 'active', immune: true }`, leaves existing valid session row untouched so neither device conflicts.
  - Others: Strike 1–2 returns `409 DEVICE_ALREADY_ACTIVE` and increments `profiles.warning_count` + logs `session_logs`; Strike 3 sets `banned = true, is_disabled = true`, replaces `sessions.session_id` with `revoked_ban_<uuid>`, returns `403 account_banned`.

### Payments, Proxy Tokens & Audit Logs
- **Proxy Token Secret Fallback (`storageHandlers.ts`):** `mintProxyStreamToken()` uses `MEDIA_SIGNING_SECRET || CDN_SIGNING_SECRET || SUPABASE_SERVICE_ROLE_KEY || STORAGE_SECRET_KEY` hashed with SHA-256.
- **External Proxy SSRF Protection (`/api/media/proxy`):** Checks `isSafePublicMediaUrl()` and rejects direct-download attempts via `sec-fetch-dest` / `Referer` checks (used by `DemoMediaProvider` for external HTTPS URLs).
- **Rewarded Ad Vulnerability (`coins-ad-reward.ts`):** Trusts `{ completed: true }` from the client with **zero** S2S receipt/signature verification. Any authenticated user can mint `rewardStars * dailyLimit` (default `5 * 5 = 25` Stars/day) via direct POST.
- **Audit Logging (`audit_logs`):** Records admin mutations and creator `_dot` soft-deletes. Client `authenticated` role has `INSERT` granted under RLS `is_admin() and admin_id = auth.uid()`. Note that `audit_logs_clear` and `fresh_launch_reset` in `handleAdminCmsEdge` delete rows directly.

---

## 7. Audio / Video Uploading, Streaming, Caching & Bandwidth

### Structured Backblaze B2 Path Hierarchy
```text
Dhruv-Tales/
  <creatorSlug>_<11digitUserCode>/
    <storySlug>_<8charStoryFolderId>/
      cover/cover-v<N>.<ext>
      <folderId>_trailer/trailer-v<N>.<ext>
      ep-<N>/
        audio/ep-<N>-v<N>.<ext>
        video/ep-<N>-v<N>.<ext>
        demo/ep-<N>-demo-v<N>.<ext>
```

- **Direct-to-B2 Upload Flow:** Client requests `POST /api/storage/upload-url` → receives 15-min presigned `PUT` URL → browser uploads directly to B2 (bypasses server body limits) → calls `POST /api/storage/confirm-upload` → server runs 64-byte ranged `GET` (`bytes=0-63`) with `readBoundedPrefixBytes()` to verify byte length and binary magic bytes (immediately deletes spoofed/empty objects) → old versions marked `'superseded'` in `storage_objects`.
- **Two Separate Cover Upload Paths:**
  1. **Supabase Storage (`story-covers` public bucket):** `/api/media/upload-cover`, max `2 MB` base64 JSON payload, allows GIF.
  2. **Backblaze B2 (`cover/cover-vN.<ext>`):** `/api/storage/upload-url`, max `10 MB` direct PUT, WebP/JPG/PNG.
- **Client Playback Caching (`S3MediaProvider.ts`):** In-memory signed URL cache (`DEFAULT_PLAYBACK_CACHE_TTL_MS = 4 min`, `EXPIRY_SAFETY_BUFFER_MS = 45s`, plus in-flight request deduplication).
- **Bandwidth Telemetry Caveat (`usageTracker.ts`):** `monthly_cdn_bandwidth` and `monthly_cdn_requests` are explicitly labeled `'estimated'`. `incrementDailyStorageUsage({ cdnRequests: 1 })` fires when signing a URL — **actual Gcore edge egress bytes (`cdn_bytes`) are never fetched from Gcore's API.** When proxying via `/api/storage/stream`, `originBytes` logs the upstream `content-length` header on `GET` requests, which overcounts if a client aborts playback mid-stream.

---

## 8. Background Processes, Polling & Database Frequencies

| Component / File | Mechanism | Frequency / Trigger | DB / Network Impact |
| :--- | :--- | :--- | :--- |
| `AppUpdatePrompt.tsx` | `fetch('/version.json')` + `swRegistration.update()` | Initial `3s`, then every **`60s`** while tab visible (`15s` focus/visibility throttle) | Static HTTP only (no DB) |
| `useAuthAndActivity.tsx` | `POST /api/session/heartbeat` | Every **`25s`** while visible & active; idle after **`60s`**; plus `visibilitychange` & `pagehide` (`keepalive: true`) | 1 write to `sessions` (+ profile `last_seen`) per active user |
| `useAuthAndActivity.tsx` | Realtime `user-guard-${uid}` | Continuous WebSocket (`profiles` UPDATE, `sessions` `*`) | Realtime subscription |
| `useAuthAndActivity.tsx` | Unban watcher (banned users only) | Realtime `unban-watch-${uid}` + initial `1.2s` + poll **`3s`** while visible + `BroadcastChannel` + `storage` event | 1 read per `3s` per open banned tab |
| `useAudioPlayer.tsx` | `saveProgress()` → `listening_history` upsert | Every **`~10s`** of playback delta (`Math.abs(t - lastSavedSecRef.current) >= 10`), plus load/pause/seek/choice/end/close (`1.2s` dedupe) | Up to 6 DB writes/min per listening user |
| `useAudioPlayer.tsx` | Auto-play countdown (`autoPlayTimerRef`) | Every **`1s`** (only after episode ends) | Local state only |
| `AdminDashboardPage.tsx` | Realtime `admin-live-presence` | Continuous WebSocket (`sessions` `*`, `profiles` UPDATE), `450ms` debounce | Triggers bundle refresh |
| `AdminDashboardPage.tsx` | Polling fallback `loadBundle({ silent: true })` | Every **`8s`** while admin tab is visible | **High read load** per open admin tab |
| `AdminDashboardPage.tsx` | Presence staleness clock tick | Every **`10s`** | Local state only |
| `HomePage.tsx` | Hero banner slider | Every **`5s`** | Local state only |
| `SearchPage.tsx` | Input debounce | **`200ms`** | Local filter (zero DB calls) |
| `useBilingualAutoTranslate` | Translation debounce | **`300ms`** (`100ms` if cached) | `/api/translate` (or direct fallback) |
| `episodeEngagementService.ts` | Realtime `ep-engage:${episodeId}` | Continuous WS (`episode_comments` INSERT/DELETE, `episode_reactions` `*`) + `BroadcastChannel` | Realtime subscription |
| `socialMetricsService.ts` | Realtime `story-social:${storyId}:${creatorId}` | Continuous WS (`story_ratings`, `stories`, `creators`) + `BroadcastChannel` | Realtime subscription |

*No cron jobs, scheduled workers, or server-side background queues exist in the repository.*

---

## 9. Search, Recommendations, Analytics & User Tracking

- **Search:** **100% client-side.** `filterAndSortStories()` matches substrings across `title`, `titleHi`, `synopsis`, `synopsisHi`, and `creatorName` over the in-memory catalog from `fetchCatalog()`. No Postgres full-text search, trigram/fuzzy matching, or server pagination.
- **Recommendations:** **None (no ML / collaborative filtering).** Homepage rows are driven by admin-configured `homepage_sections` (continue listening from `listening_history`, editor's picks, recent, popular by `total_plays`, or manual lists).
- **Analytics (`api/_handlers/admin-analytics.ts`, `api/_lib/analyticsEngine.ts`):**
  - Computes KPIs, UTC time-series (daily/weekly/monthly), story/episode/genre/creator/language breakdowns, top spenders, conversion by story, per-user drill-down, and formula-injection-safe RFC-4180 CSV export.
  - **Hard scan limit `MAX_SCAN_ROWS = 10,000`** on `transactions` and `listening_history`. Loads all rows of `wallets`, `profiles`, `sessions`, `stories`, `episodes`, `creators`, and `categories` into memory on every request.
- **User Tracking:** First-party only (`listening_history`, `story_choices`, `session_logs`, `transactions`, `bookmarks`, `story_ratings`, `episode_reactions`). No third-party analytics SDKs (GA4/Mixpanel/Sentry) are present.

---

## 10. Limitations, Incomplete Features, Bottlenecks & Scalability Concerns

### Critical / High Priority
1. **Cloudflare Edge vs Node/Vercel Route Parity Gap:** `universalEdgeHandler.ts` does **not** register `/api/admin/analytics` or `/api/coins/purchase`. Deploying on Cloudflare Workers returns `404` for `/api/admin/analytics`. Furthermore, `handleAdminCmsEdge` only handles `audit_logs_clear`, `fresh_launch_reset`, and `site_settings_save` — all other CMS actions (`stories`, `episodes`, `creators`, `user_update`) return `501 route_not_supported` and rely on direct browser-to-Supabase RLS.
2. **Rewarded Ad Exploitation Risk:** `/api/coins/ad-reward` trusts client-supplied `{ completed: true }` with no server-to-server ad-network verification (allows minting default 25 Stars/day per account via direct API calls).
3. **Missing Razorpay Webhook:** No `payment.captured` webhook endpoint exists. If a user closes the tab after paying before `/api/verify-payment` finishes, no automated reconciliation credits their wallet.
4. **Tier RBAC Gap in Postgres RLS:** `is_admin()` treats `Chief`, `Co-Chief`, and `Incharge` identically (`role = 'admin'`). Restriction of `Incharge` and `Co-Chief` relies on client/API code and `site_settings.branding.roleDirectory`, not database-enforced row policies.

### Incomplete / Simulated / Broken Edges
5. **Missing Schema Column for Story Trailers:** `trailerStore.ts` tries to update `stories.trailer_media_ref`, which does not exist in `schema.sql` or any migration. Episode demo reels exist **only in `localStorage`**.
6. **Silent Demo Fallback:** `catalogService.ts` silently falls back to `DemoMediaProvider` when `stories.length === 0` or Supabase fetch errors — can mask production outages as "demo content."
7. **Unimplemented Providers:** `GcsProvider` and `YouTubeProvider` are stubs (`isImplemented = false`).
8. **Dual Cover Upload Paths:** Both Supabase Storage (`story-covers`) and Backblaze B2 (`cover/cover-vN.*`) are live in parallel.
9. **Estimated CDN Metrics:** `cdn_bytes` and `cdn_requests` are never synced from Gcore's analytics API.
10. **Minor Bug in `server.ts` (Line 118):** `PayloadTooLargeError` message states `"1 MB limit"` even though `MAX_BODY_BYTES` is `4 * 1024 * 1024` (4 MB).
11. **Unofficial Translation Dependency:** Relies on undocumented Google Translate `gtx` endpoint + MyMemory (`500`-byte cap, hardcoded `support@dhruvtales.com`).

### Performance & Scalability Bottlenecks
12. **Unbounded Catalog Boot Fetch:** `fetchCatalog()` downloads every non-deleted story, episode, creator, and category on initial load.
13. **Admin Dashboard Polling Load:** Every open admin tab refreshes the entire bundle every `8s` while visible.
14. **Analytics Full-Table Memory Scans:** `admin-analytics.ts` pulls entire tables into memory and silently truncates `transactions` and `listening_history` at `10,000` rows.
15. **Storage Accounting & Migration Memory:** `loadMeasuredStorageUsage()` fetches every `active`/`superseded` row of `storage_objects` to sum bytes in JS. `migrateMedia()` buffers full files via `arrayBuffer()`, risking Worker memory exhaustion on large videos.
16. **No API Rate Limiting:** Examined handlers (`story_ratings`, `episode_reactions`, `episode_comments`, `/api/translate`, etc.) do not enforce server-side rate limits.
17. **Stale Comments / Copy Drift:** `coinEngine.ts` references `firestore.rules`; `razorpayCore.ts` errors mention Vercel even on Cloudflare Workers; `episodeAccess.ts` references `/api/media/authorize` (now delegated to `/api/storage/playback-url`).

---

## Implementation Honesty Matrix

| Area | Status | Notes |
| :--- | :--- | :--- |
| Auth, Google OAuth, Single-device lock, 3-strike ban, Chief/Co-Chief immunity | **Implemented** | Verified in `session-register.ts`, `sessionPresenceCore.ts`, `useAuthAndActivity.tsx`. |
| Star wallet, atomic unlocks, daily free unlock, Razorpay Checkout | **Implemented** | Missing Razorpay webhook for crash/tab-close recovery. |
| Rewarded ads (`Watch Ad & Earn Stars`) | **Simulated** | `preview_timer` only; no ad SDK or S2S receipt validation. |
| Backblaze B2 upload + magic-byte verification + soft-delete (`_dot`) | **Implemented** | Live bucket credentials unverified from repo. |
| Gcore CDN `secure_link` MD5 signing | **Implemented (with fallback)** | Auto-falls back to `/api/storage/stream` proxy if secret unset; live Gcore dashboard unverified. |
| Gcore CDN bandwidth/cache telemetry | **Partial / Estimated** | Signed URL count only; no Gcore API pull for real egress bytes. |
| Cloudflare Worker `/api/*` parity with Node/Vercel | **Partial** | Missing `/api/admin/analytics`, `/api/coins/purchase`, and most CMS routes. |
| Story trailers & episode demo reels | **Partial / Local-only** | `stories.trailer_media_ref` missing in DB; episode reels `localStorage`-only. |
| GCS & YouTube media providers | **Stub** | `isImplemented = false`, throw errors. |
| Auto-translation (EN ↔ HI) | **Partial / Fragile** | Uses unofficial Google `gtx` endpoint + MyMemory fallback. |
| Live production secrets, Supabase dashboard settings, B2/Gcore/Razorpay accounts | **Unverified** | Cannot be confirmed from source code alone. |
