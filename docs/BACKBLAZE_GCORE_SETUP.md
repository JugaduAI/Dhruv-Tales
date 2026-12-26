# Dhruv Tales — Backblaze B2 & Gcore CDN Setup Guide

This guide connects **Backblaze B2** (private S3-compatible object storage) and **Gcore CDN** (edge delivery + Basic Origin Shielding) to Dhruv Tales without changing existing database records, authentication, Star currency, episode unlocks, or the custom media player.

---

## 1. Environment Variables (Server-Side Only)

Copy the placeholders from `.env.example` into your deployment environment (Vercel / Netlify / Cloudflare Workers / `.env.local`). **Never prefix any secret with `VITE_`.**

```env
# Origin Storage (Backblaze B2 S3-compatible API)
STORAGE_PROVIDER=backblaze
STORAGE_ENDPOINT=https://s3.us-west-004.backblazeb2.com
STORAGE_REGION=us-west-004
STORAGE_BUCKET=dhruv-tales-private-media
STORAGE_ACCESS_KEY=your_b2_application_key_id
STORAGE_SECRET_KEY=your_b2_application_key
STORAGE_FORCE_PATH_STYLE=true

# CDN Delivery (Gcore CDN)
CDN_PROVIDER=gcore
CDN_BASE_URL=https://cdn.example.com
CDN_SIGNING_SECRET=replace_with_gcore_secure_token_secret
CDN_ORIGIN_SHIELD_ENABLED=true
CDN_ORIGIN_SHIELD_LOCATION=closest-available-pop
CDN_SIGNED_URL_TTL_SEC=1800

# Free-Plan Guardrails (optional overrides)
STORAGE_LIMIT_BYTES=10737418240
DAILY_ORIGIN_BANDWIDTH_LIMIT_BYTES=1073741824
MONTHLY_CDN_BANDWIDTH_LIMIT_BYTES=1099511627776
DAILY_CLASS_B_LIMIT=2500
DAILY_CLASS_C_LIMIT=2500
MONTHLY_CDN_REQUESTS_LIMIT=1000000000
STORAGE_ENFORCE_HARD_LIMITS=true
STORAGE_HARD_STOP_PERCENT=95
```

> **Note:** `MEDIA_SIGNING_SECRET` (optional) is used for short-lived HMAC tokens if the app falls back to `/api/storage/stream`. When omitted, the backend derives a dedicated key from `CDN_SIGNING_SECRET` or `SUPABASE_SERVICE_ROLE_KEY`.

---

## 2. Database Migration (Additive & Safe)

Run the idempotent SQL migration in your Supabase SQL Editor:

```text
supabase/migrations/20261225_storage_b2_gcore.sql
```

This adds 4 new tables without modifying any existing tables (`stories`, `episodes`, `profiles`, `wallets`, `unlocks`, `daily_unlocks`, `history`):
- `storage_objects` — relative path registry, size, MIME, owner, verification status
- `storage_usage_daily` — measured origin egress, CDN bandwidth, Class B/C counters
- `storage_settings` — admin-configurable free-plan limits & hard-stop toggle
- `storage_migrations` — dry-run and live migration audit history

If you skip the SQL migration temporarily, uploads and playback still work, and the Admin Storage dashboard clearly shows `Unavailable` until the tables exist.

---

## 3. Backblaze B2 Setup (Private Bucket + Free Tier Safety)

1. **Create a Private Bucket**:
   - In Backblaze B2 → **Buckets** → **Create a Bucket**.
   - **Files in Bucket are**: `Private` (mandatory — never set Public).
   - Note the bucket **Endpoint** (e.g. `s3.us-west-004.backblazeb2.com`) and **Region** (e.g. `us-west-004`).
   - Disable automatic lifecycle deletions unless you intentionally want to clean up orphaned drafts.

2. **Create a Scoped Application Key**:
   - Go to **Application Keys** → **Add a New Application Key**.
   - **Allow access to Bucket(s)**: select only your Dhruv Tales bucket.
   - **Type of Access**: `Read and Write` (or limit to `listFiles`, `readFiles`, `shareFiles`, `writeFiles`, `deleteFiles`).
   - **Do NOT** use your master account key.
   - Copy `keyID` → `STORAGE_ACCESS_KEY` and `applicationKey` → `STORAGE_SECRET_KEY`.

3. **Configure Bucket CORS (Required for Direct Browser Uploads)**:
   In Backblaze B2 → Bucket → **CORS Rules** (S3 API JSON format), allow `PUT`, `GET`, `HEAD` from your exact app origins:

   ```json
   [
     {
       "corsRuleName": "dhruvTalesDirectUploads",
       "allowedOrigins": [
         "https://your-production-domain.com",
         "http://localhost:3000"
       ],
       "allowedOperations": ["s3_put", "s3_get", "s3_head"],
       "allowedHeaders": ["content-type", "cache-control", "range", "authorization"],
       "exposeHeaders": ["etag", "content-range", "content-length", "accept-ranges"],
       "maxAgeSeconds": 3600
     }
   ]
   ```

4. **Verify Bucket Privacy**:
   - Opening `https://s3.<region>.backblazeb2.com/<bucket>/` anonymously must return `403 AccessDenied` (no listing, no direct download).

---

## 4. Gcore CDN Setup (Origin Shielding + Secure Token)

1. **Create a CDN Resource**:
   - Point Origin to your Backblaze B2 S3 endpoint host (`s3.<region>.backblazeb2.com`) using **HTTPS only**.
   - Enable **Follow Origin Redirects** only if required by your custom origin; otherwise keep disabled.
   - Verify whether your Gcore plan allows **Origin Request Signing (AWS SigV4)** to authenticate pulls against your private B2 bucket.

2. **Enable Basic Origin Shielding**:
   - In the CDN Resource → **Origin Shielding** → enable **Basic Origin Shielding** (included on the observed free tier — double-check your billing page before saving).
   - Pick the PoP closest to your Backblaze B2 region (e.g., US-West/Ashburn for `us-west-004`, Frankfurt/Amsterdam for `eu-central-003`).

3. **Configure Caching & HTTP Range Optimization**:
   - **Browser Cache**: `1 year` for immutable versioned paths (`audio/*`, `video/*`, `trailers/*`, `demos/*`, `thumbnails/*`). Uploaded files automatically receive unique timestamped filenames so replacing media uses a new path.
   - **CDN Cache**: `1 year` (or `Respect Origin Cache-Control`). Uploads set `Cache-Control: public, max-age=31536000, immutable`.
   - **HTTP Range / Slice**: Keep byte-range forwarding enabled so audio/video seeking fetches only the requested range.
   - **Ignore Query String (when Secure Token is active)**: Ignore `md5` and `expires` in the cache key so different users' expiring tokens do **not** fragment the CDN cache.

4. **Enable Secure Token (or Use Built-In Proxy Fallback)**:
   - If your Gcore plan supports **Secure Token (MD5 + expires)**:
     - Set a strong random secret in Gcore → **Access → Secure Token**.
     - Copy that exact secret into `CDN_SIGNING_SECRET`.
     - Note: Dhruv Tales signs tokens at the **path level** (`/<objectPath>`), matching Gcore's MD5 formula (`base64url(md5(expires + path + " " + secret))`), so every user checks authorization on `/api/storage/playback-url` before receiving a short-lived signed URL.
   - **Free-Plan Limitation Fallback**:
     - If Gcore Secure Token or private S3 origin auth is **not** available on your free plan, leave `CDN_SIGNING_SECRET` (or `CDN_BASE_URL`) blank.
     - Dhruv Tales automatically serves media through `/api/storage/stream?token=...` with short-lived HMAC-SHA256 tokens, `Cache-Control: private, no-store`, and HTTP `206 Partial Content` Range forwarding. Your Backblaze B2 bucket stays **100% private**.

---

## 5. Free-Plan Limits & Monitoring

Observed free-tier baselines pre-configured in Dhruv Tales (verify live limits in your B2 and Gcore dashboards):
- **Backblaze B2**: 10 GB storage, 1 GB/day egress, 2,500 Class B/day, 2,500 Class C/day
- **Gcore CDN**: 1 TB/month traffic, 1 billion requests/month, Basic Origin Shielding

Open **Admin Dashboard → Storage & CDN** (Sovereign tier only) to:
- View `Measured` vs `Estimated` vs `Unavailable` metrics (never fabricated).
- Receive warning banners at **70%**, **85%**, and **95%**.
- Adjust limits and toggle hard-limit blocking (`uploadsBlocked`, `originEgressBlocked`) to prevent surprise charges.

---

## 6. Future Provider Migration (e.g., Backblaze B2 → Cloudflare R2 or AWS S3)

Because Dhruv Tales stores only relative object paths (`audio/<storyId>/<file>.mp3`, `video/<storyId>/<file>.mp4`, `trailers/...`, `demos/...`, `thumbnails/...`) with `provider: 's3'`, migrating later requires zero changes to episode IDs, user accounts, watch history, progress, unlocks, or Star balances.

1. Create the new private S3-compatible bucket (e.g., Cloudflare R2 or AWS S3) with the same CORS rules.
2. Open **Admin Dashboard → Storage & CDN → Provider-Independent Migration**.
3. Enter the destination endpoint, region, bucket, and scoped credentials (kept in memory only; never saved to `localStorage`).
4. Click **Run Dry Run** first to inspect what will be copied.
5. Click **Copy & Verify Batch (Keep Source)** — objects are copied preserving exact relative paths, verified via size/ETag, and checkpointed for resume. **Original source files are never deleted automatically.**
6. Once verified (`Ready to switch env vars: Yes`), update `STORAGE_PROVIDER`, `STORAGE_ENDPOINT`, `STORAGE_REGION`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, and `CDN_*` in your deployment environment and redeploy.
7. **Rollback**: Since source files remain untouched, revert the `STORAGE_*` environment variables at any time to roll back immediately.

---

## 7. Security Verification Checklist

- [ ] Backblaze B2 bucket is **Private**; anonymous listing returns `403`.
- [ ] Unauthenticated `POST /api/storage/upload-url` returns `401`.
- [ ] Listener account calling `POST /api/storage/upload-url` returns `403`.
- [ ] Creator uploading to another creator's story returns `403`.
- [ ] Renamed non-media file (e.g. `.exe` renamed to `.mp3`) is rejected and deleted by `/api/storage/confirm-upload` magic-byte inspection.
- [ ] Locked premium episode returns `403` from `/api/storage/playback-url` before Star unlock, and plays smoothly after unlock.
- [ ] Expired playback URL automatically refreshes inside `useAudioPlayer` during long episodes.

---

## 8. Cloudflare Workers Build vs Runtime Variables

- **Build Variables** (`Settings → Build → Variables and secrets`): `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, optional `VITE_API_BASE_URL`
- **Runtime Variables / Secrets** (`Settings → Runtime → Variables and secrets`, use **Type: Secret** for sensitive keys): `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `MEDIA_SIGNING_SECRET`, `ALLOWED_ORIGINS` (optional), `STORAGE_PROVIDER`, `STORAGE_ENDPOINT`, `STORAGE_REGION`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, `STORAGE_FORCE_PATH_STYLE`, `CDN_PROVIDER`, `CDN_BASE_URL`, `CDN_SIGNING_SECRET`, `CDN_ORIGIN_SHIELD_ENABLED`, `CDN_ORIGIN_SHIELD_LOCATION`, `CDN_SIGNED_URL_TTL_SEC`, plus optional free-plan limit overrides.

Any legacy external media references are shown cleanly as **Media unavailable** without making requests or deleting database records. Creators and Admins can manually replace them using **Replace Media / Re-upload** in Creator Studio or the Admin Dashboard; episode IDs, purchases, unlocks, and user progress are preserved.

