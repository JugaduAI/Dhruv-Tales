# AGENTS.md — Dhruv Tales Project Conventions

This file defines mandatory engineering and documentation conventions for all AI coding agents and human developers working on Dhruv Tales.

## 1. Mandatory Automatic Modification History (`modification/`)

After **every** implementation or modification request — including bug fixes, optimizations, new features, refactors, security fixes, and configuration changes — create a new phase-matched Markdown report inside `/modification/`:

- **Phase-based versioning (permanent rule):**
  - **Major phases:** `modification/v1.md`, `modification/v2.md`, `modification/v3.md`, ...
  - **Minor improvements, bug fixes, and incomplete phase corrections:** `modification/v2.1.md`, `modification/v2.2.md`, `modification/v2.3.md`, ...
  - **Always match** the documentation filename with the requested phase number (e.g., Phase 2.1 creates `modification/v2.1.md`, reserving `modification/v3.md` for Phase 3).
- **Always inspect** existing files in `modification/` first before choosing a filename.
- **Never overwrite or delete** any previous version report.
- **Never expose** `modification/` through public website routes or bundle it into `dist/`. Keep it in the project root so it stays in all project exports and GitHub updates.
- **Never include secrets**, API keys, service-role keys, passwords, access tokens, or private URLs in any report.
- Reports must describe **actual implemented changes and executed test results** — never planned work or fabricated checks.
- **Database rollback scripts:** Always place SQL rollback scripts inside `supabase/rollback/` (never inside `supabase/migrations/`), and never execute SQL migrations automatically against live databases.

Every version report must include:
1. Version number, date, and modification title.
2. Objective and original problems.
3. Complete implementation summary.
4. New files added (exact paths and purposes).
5. Existing files modified (exact paths and explanation of changes).
6. Files and dependencies removed (with reasons).
7. API routes added, modified, or removed.
8. Database schema, migration, RPC, trigger, and RLS changes (if any).
9. Environment variable names and manual configuration requirements (if any).
10. Before/after behavior and measured performance differences (where available).
11. Tests executed, actual results, failures, and tests NOT executed / requiring live verification.
12. Security and compatibility considerations.
13. Known limitations and pending issues.
14. Deployment instructions.
15. Rollback instructions.

## 2. Runtime Parity (Cloudflare Workers & Node.js)

- Active production runtime: **Cloudflare Workers** (`worker.ts` → `api/_lib/universalEdgeHandler.ts`).
- Development / alternative runtime: **Node.js** (`server.ts` → `api/_handlers/*` and `api/*/[action].ts`).
- Any backend API route added, updated, or disabled must maintain **functional parity** across both runtimes.
- Share validation, authorization, and pure business logic in `api/_lib/*.ts` using **zero Node.js built-ins** (`node:crypto`, `node:fs`, `node:buffer`, etc.) so `worker.ts` bundles cleanly under Cloudflare Workers (Error 10021 guard in `api/_lib/universalEdgeHandler.test.ts`).
- Use Web Crypto (`crypto.getRandomValues`, `crypto.subtle`) inside request handlers — never in global module scope.

## 3. Role Hierarchy & Security Rules

Preserve all five business roles and their intended permissions:
- `chief` (Owner, DB role `admin`, rank 5): Full access, permanent deletes, launch cleanup, audit log clearing, device warning immunity.
- `co_chief` (Co-owner, DB role `admin`, rank 4): Economy/site/user management, device warning immunity. Cannot permanently hard-delete stories/episodes, clear audit logs, or run fresh launch reset.
- `incharge` (Admin, DB role `admin`, rank 3): Moderation and site settings. Subject to single-device limits; cannot manage economy, hard-delete, clear audit logs, or run fresh launch reset.
- `kalakaar` (Creator, DB role `creator`, rank 2): Creator Studio access only for owned stories/episodes. Subject to single-device limits.
- `chaska` (Listener, DB role `listener`, rank 1): Standard playback, wallet, unlocking, comments, ratings, reactions. Subject to single-device limits.

## 4. Data Integrity & Error Handling

- **Never** silently fall back to fake/demo catalog data (`src/services/supabase/demoCatalog.ts`) in live runtime paths.
- Empty databases must display proper empty states. Database or API failures must display proper error states with retry actions.
- Never leak raw SQL errors, PostgREST payloads, internal RPC names, secret values, or stack traces in client-facing API responses. Log diagnostic details server-side only.
- Keep intentionally disabled endpoints disabled (e.g., `/api/coins/purchase` must continue returning `410 demo_payments_disabled`).
