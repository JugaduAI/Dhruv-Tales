# Dhruv Tales — Supabase Migration Recovery & Bug-Fix Plan

Complete the Firebase-to-Supabase migration for Dhruv Tales by restoring the missing client-side Supabase data layer, aligning API authentication and single-device session handling, eliminating residual type and configuration mismatches, and verifying a bug-free build and runtime experience.

## User Review & Critical Decisions

> [!IMPORTANT]
> All product preferences below were confirmed during clarification and will govern this fix without changing the existing UI layout, routes, Razorpay payment flow, Google Drive browsing, or HMAC-signed media streaming architecture.

- **Unconfigured Preview Behavior (Confirmed)**: When Supabase environment variables are not configured in preview, the app loads immediately into a clean empty state without blocking skeletons, error banners, or failed network requests.
- **Authentication Methods (Confirmed)**: Keep Google OAuth and Email/Password authentication powered by Supabase Auth on the Profile page (no Phone OTP flow).
- **Single-Device Session Enforcement (Confirmed)**: Enforce one active device per signed-in account; when a newer device signs in, the older device is automatically signed out with a clear notification banner.

---

## 1. Overview & Core Concept

- **What It Does**: Restores full end-to-end stability for Dhruv Tales—a bilingual (English/Hindi) audio and video storytelling platform with a Star wallet, daily free unlocks, interactive story choices, Creator Studio, and Admin CMS—running entirely on Supabase (Postgres + Supabase Auth) and Vercel-compatible serverless APIs.
- **Target Audience / Persona**: Listeners discovering and streaming stories across mobile and desktop browsers, approved Creators publishing episodes from Google Drive or external URLs, and Admins managing pricing, catalog moderation, analytics, and branding.
- **Key Value**: Resolves the startup, compilation, and runtime failures caused by the incomplete migration snapshot so the development server boots reliably, every user flow connects cleanly to Supabase when configured, and preview environments render smoothly with zero console or network errors.

---

## 2. User Experience & Visual Design

- **Key User Flows**:
  - *Browsing & Streaming*: Users land on the home feed with instant catalog rendering (or a clean empty state if Supabase is not yet connected), filter by category or format, play free episodes immediately, and stream paid or Google Drive media through HMAC-signed temporary URLs.
  - *Account & Single-Device Protection*: Users sign in via Google OAuth or Email/Password on the Profile page. Signing in registers a fresh device session; if the same account signs in elsewhere, the previous device intercepts the session-replaced signal, clears local auth state, and displays a clear bilingual session-replaced notice.
  - *Star Wallet & Episode Unlocks*: Signed-in listeners purchase Star bundles through Razorpay, see their updated ledger immediately, and spend Stars or daily free unlocks to permanently unlock paid episodes.
  - *Creator Studio & Admin Console*: Role-gated views allow Creators to submit or edit stories and episodes, and Admins to moderate content, adjust episode pricing, review creator applications, update site banners/branding, inspect analytics, and run launch-cleanup resets.
- **Visual Identity & Theme**:
  - *Aesthetic Direction*: Preserves the existing warm nocturnal editorial media aesthetic—no redesign or route changes.
  - *Color Palette & Mood*: Deep obsidian canvas (`--background` `#0B0B0E`), elevated charcoal cards (`#141418` / `#1C1C22`), warm ivory primary copy (`#F5F3EE`), muted stone secondary copy (`#A39E93`), and signature burnished amber accents (`--primary` `#E5A93C` / `#F3C669`).
  - *Typography & Hierarchy*: Preserves the existing display and body font pairing, clear section hierarchy, and responsive spacing across mobile bottom navigation and desktop shell layouts.
  - *Component Styling & Layout*: Tailwind CSS dark-first surfaces with subtle hairline borders, accessible 44px touch targets, and bilingual English/Hindi copy.
- **Interactive Feedback & Motion**: Instant empty-state fallback when Supabase keys are absent (preventing multi-second loading hangs), skeleton placeholders only during genuine live fetches, optimistic or immediate refresh after bookmarks/progress/wallet updates, and clear toast/banner feedback for banned accounts, replaced sessions, and payment verification.

---

## 3. Key Product Decisions & Trade-Offs

- **Graceful Short-Circuit When Supabase Is Unconfigured**:
  - *Chosen Approach*: Every client-side Supabase service checks configuration status before issuing network calls and immediately returns clean empty/default values when keys are absent.
  - *Why*: Eliminates console floods and multi-second skeleton hangs in preview environments while keeping live Supabase behavior completely intact once credentials are provided.
  - *Alternatives Considered*: Letting the client hit a placeholder URL and catching timeouts—rejected because it produces noisy network errors and sluggish initial rendering.
- **Unified Authenticated API Client With Global Session Interceptors**:
  - *Chosen Approach*: Centralize all backend API calls through one typed client that automatically attaches the active Supabase access token and device session identifier, and triggers global sign-out callbacks on session-replaced or account-banned responses.
  - *Why*: Guarantees consistent authentication across payments, wallet mutations, Google Drive browsing, media authorization, and admin actions while making single-device enforcement reliable everywhere.
  - *Alternatives Considered*: Manually attaching tokens and handling error codes per feature—rejected due to drift and missed edge cases.
- **Strict Role Standardization (`listener`, `creator`, `admin`)**:
  - *Chosen Approach*: Standardize every route guard, test fixture, and analytics helper onto the canonical Postgres role enum (`listener` instead of legacy `user`) and ensure all edge runtime adapters forward Supabase server credentials rather than legacy Firebase variables.
  - *Why*: Prevents TypeScript compilation breaks and subtle permission mismatches (such as hiding the "Become a Creator" prompt from standard listeners).

---

## 4. Technical Architecture & Data Strategy *(Technical Reference)*

### Architecture & Component Diagram

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                          Dhruv Tales Web App                            │
│                                                                         │
│  ┌──────────────┐   ┌──────────────────┐   ┌─────────────────────────┐  │
│  │ Public Views │   │ Listener Account │   │ Role-Gated Workspaces   │  │
│  │ Home, Search │   │ Profile, Library │   │ Creator Studio & Admin  │  │
│  │ Story Player │   │ Star Wallet      │   │ CMS, Analytics, Cleanup │  │
│  └──────┬───────┘   └────────┬─────────┘   └────────────┬────────────┘  │
│         │                    │                          │               │
│         └────────────────────┼──────────────────────────┘               │
│                              ▼                                          │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │               Central App State & Auth Context                    │  │
│  │  • Supabase Auth Listener (Google + Email/Password)               │  │
│  │  • Session & Ban Interceptors (Single-Device Enforcement)         │  │
│  │  • Offline/Guest Local Activity + Unconfigured Fast-Path Guard    │  │
│  └──────────────────┬─────────────────────────────┬──────────────────┘  │
│                     │                             │                     │
│                     ▼                             ▼                     │
│  ┌────────────────────────────────┐  ┌───────────────────────────────┐  │
│  │   Client Supabase Data Layer   │  │  Authenticated API Client     │  │
│  │  • Catalog, Site Settings      │  │  • Auto Bearer JWT + X-Session│  │
│  │  • Activity, Bookmarks, Choices│  │  • Typed JSON Result Contract │  │
│  │  • Studio & Admin CMS Services │  │  • 401/403 Global Handlers    │  │
│  └────────────────┬───────────────┘  └───────────────┬───────────────┘  │
└───────────────────┼──────────────────────────────────┼──────────────────┘
                    │                                  │
                    ▼                                  ▼
┌────────────────────────────────────┐  ┌─────────────────────────────────┐
│       Supabase (Auth + RLS)        │  │   Serverless & Local Dev API    │
│  • Auth (Google, Email/Password)   │  │  • Wallet & Razorpay Orders     │
│  • Postgres Tables + Row Security  │  │  • Single-Device Sessions       │
│  • Realtime / Direct Reads         │  │  • Drive Browser & HMAC Stream  │
│                                    │  │  • Privileged Admin CMS Actions │
└────────────────────────────────────┘  └────────────────┬────────────────┘
                                                         │
                                                         ▼
                                        ┌─────────────────────────────────┐
                                        │  Supabase Service Role + Ext    │
                                        │  • Atomic Star Wallet & Unlocks │
                                        │  • Razorpay Payment Verification│
                                        │  • Google Drive Service Account │
                                        └─────────────────────────────────┘
```

### Data Model & State

- **Identity & Access**: `profiles` (linked to Supabase Auth users with `listener`, `creator`, or `admin` role and ban flag) and `sessions` (single active device record per user).
- **Catalog & Branding**: `categories`, `creators`, `stories`, `episodes` (including pricing and paid flags), and `site_settings` (hero banners, featured placements, branding).
- **Listener Activity**: `listening_history` (resume position & completion), `bookmarks` (saved stories, favorites, followed creators), `daily_unlocks`, and `story_choices` (interactive branching decisions). Guest users persist activity locally and seamlessly merge into Supabase upon sign-in.
- **Economy & Governance**: `wallets` (non-negative Star balance), `transactions` (idempotent Razorpay & Star spend ledger), `unlocks` (unique user-episode ownership), `coin_packages`, `creator_requests`, and `audit_logs`.

### Interactive Component & State Mapping

- **Auth & Profile Controls**: Email/Password sign-in, sign-up, verification resend, Google OAuth, profile display name/bio updates, and account deletion all route through the restored Supabase Auth service and sync immediately into central app state.
- **Playback, Bookmarks & Interactive Choices**: Episode progress saves, bookmark/favorite toggles, creator follows, and branching choice updates write cleanly to Supabase for signed-in users (with local fallback for guests) and update UI state without flicker.
- **Payments, Wallet & Media Streaming**: Order creation, Razorpay verification, episode Star unlocks, Google Drive folder inspection, and media stream authorization flow through the restored typed API client with automatic Bearer token and device session headers.
- **Creator Studio & Admin Console**: Story/episode creation, episode reordering, soft-delete/restore, pricing overrides, creator application reviews, site branding saves, analytics queries, and fresh-launch cleanup all connect to the restored Studio and Admin services and privileged server endpoints.
- **Single-Device Session Guard**: Any authenticated API call returning a replaced-session or banned-account status immediately triggers the registered interceptor, clears local session state, signs out the stale device, and surfaces the corresponding bilingual notice.

### Key Verification Strategy

- **Static & Contract Verification**: Confirm zero remaining legacy Firebase imports or environment references, and ensure zero TypeScript errors across both client and serverless API builds.
- **Automated Test Verification**: Run the complete unit test suite covering API authentication, wallet/episode access rules, analytics, fresh-launch logic, validation, and activity persistence.
- **Runtime & Smoke Verification**: Confirm the dev server starts cleanly on port 3000, the health endpoint responds, production build and lint succeed without errors, and core pages load cleanly in a real browser with zero console or failed-network errors.
