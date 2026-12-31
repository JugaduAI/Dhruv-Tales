import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import type { CoinTransaction, CoinWallet } from '../../src/types/index.js';
import {
  broadcastWalletInvalidation,
  isUncertainUnlockOutcome,
  isValidWalletInvalidationMessage,
  loadPendingPaymentRefs,
  reconcilePendingPayment,
  removePendingPaymentRef,
  savePendingPaymentRef,
  UnlockFlightGuard,
  WalletSyncCoordinator,
  type KeyValueStorageLike,
} from '../../src/services/coins/walletSync.js';
import { handleUniversalEdgeApiRequest } from './universalEdgeHandler.js';
import { confirmedCredit, validUnlockResult } from './starResults.js';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMemoryStorage(): KeyValueStorageLike & { dump: () => Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

function makeWallet(uid: string, balance: number, purchased = balance, spent = 0): CoinWallet {
  return {
    uid,
    balance,
    lifetimePurchased: purchased,
    lifetimeSpent: spent,
    updatedAt: Date.now(),
  };
}

test('Phase 10 A1: stale 150-Star response cannot overwrite newer 200-Star confirmed balance', async () => {
  const coordinator = new WalletSyncCoordinator();
  const uid = 'user-a';
  const oldFetch = createDeferred<{ wallet: CoinWallet; walletOk: boolean }>();
  let appliedBalance = 150;

  const pOld = coordinator.runFetch(uid, 'focus', () => oldFetch.promise, {
    force: true,
    onAccept: (data) => {
      appliedBalance = data.wallet.balance;
    },
  });

  // Webhook/checkout confirms 200 Stars while the old 150-Star fetch is still in flight
  assert.equal(coordinator.applyConfirmedMutation(uid, makeWallet(uid, 200, 200, 0)), true);
  appliedBalance = 200;

  // Now the delayed stale fetch resolves with 150 Stars
  oldFetch.resolve({ wallet: makeWallet(uid, 150, 150, 0), walletOk: true });
  const res = await pOld;

  assert.equal(res.accepted, false);
  assert.equal(appliedBalance, 200);
  assert.equal(coordinator.getConfirmedWallet(uid)?.balance, 200);
  assert.equal(coordinator.getMetrics().fetchRejectedStale, 1);
});

test('Phase 10 A2: legitimate purchase decrease (200 -> 185) is accepted and rejects stale 200 read', async () => {
  const coordinator = new WalletSyncCoordinator();
  const uid = 'user-a';
  const staleRead = createDeferred<{ wallet: CoinWallet; walletOk: boolean }>();
  let appliedBalance = 200;

  coordinator.applyConfirmedMutation(uid, makeWallet(uid, 200, 200, 0));

  const pStale = coordinator.runFetch(uid, 'visibility', () => staleRead.promise, {
    force: true,
    onAccept: (data) => {
      appliedBalance = data.wallet.balance;
    },
  });

  // Legitimate 15-Star episode purchase reduces balance from 200 -> 185
  assert.equal(coordinator.applyConfirmedMutation(uid, makeWallet(uid, 185, 200, 15)), true);
  appliedBalance = 185;

  // Older in-flight 200-Star read resolves afterward — must NOT overwrite 185
  staleRead.resolve({ wallet: makeWallet(uid, 200, 200, 0), walletOk: true });
  const res = await pStale;

  assert.equal(res.accepted, false);
  assert.equal(appliedBalance, 185);
  assert.equal(coordinator.getConfirmedWallet(uid)?.balance, 185);
});

test('Phase 10 A3: lifecycle refreshes coalesce in-flight calls and throttle fresh reads', async () => {
  let now = 1_000;
  const coordinator = new WalletSyncCoordinator({ now: () => now });
  const uid = 'user-a';
  let calls = 0;
  const gate = createDeferred<{ wallet: CoinWallet; walletOk: boolean }>();

  const fetcher = async () => {
    calls += 1;
    return gate.promise;
  };

  // Simultaneous focus + visibility + online trigger only ONE network call
  const p1 = coordinator.runFetch(uid, 'focus', fetcher, { staleAfterMs: 15_000 });
  const p2 = coordinator.runFetch(uid, 'visibility', fetcher, { staleAfterMs: 15_000 });
  const p3 = coordinator.runFetch(uid, 'online', fetcher, { staleAfterMs: 15_000 });

  assert.equal(calls, 1);
  gate.resolve({ wallet: makeWallet(uid, 200), walletOk: true });
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.accepted, true);
  assert.equal(r2.deduped, true);
  assert.equal(r3.deduped, true);

  // Within 15s freshness window, passive lifecycle refresh skips network I/O
  now += 5_000;
  const throttled = await coordinator.runFetch(uid, 'focus', fetcher, { staleAfterMs: 15_000 });
  assert.equal(throttled.skipped, true);
  assert.equal(calls, 1);

  // After freshness window expires, refresh runs again
  now += 15_001;
  const nextGate = createDeferred<{ wallet: CoinWallet; walletOk: boolean }>();
  const p4 = coordinator.runFetch(uid, 'focus', () => nextGate.promise, { staleAfterMs: 15_000 });
  nextGate.resolve({ wallet: makeWallet(uid, 250), walletOk: true });
  const r4 = await p4;
  assert.equal(r4.accepted, true);
  assert.equal(coordinator.getMetrics().fetchStarts, 2);
});

test('Phase 10 A4: logout and account switch reject stale fetches and isolate balances', async () => {
  const coordinator = new WalletSyncCoordinator();
  const deferredA = createDeferred<{ wallet: CoinWallet; walletOk: boolean }>();
  let uiBalance = 100;
  let uiUid = 'user-a';

  const pA = coordinator.runFetch('user-a', 'init', () => deferredA.promise, {
    force: true,
    onAccept: (data) => {
      uiUid = data.wallet.uid;
      uiBalance = data.wallet.balance;
    },
  });

  // Switch account from user-a -> user-b
  coordinator.invalidateScope('user-a');
  uiUid = 'user-b';
  uiBalance = 0;

  // Late response for user-a resolves — must NOT touch user-b
  deferredA.resolve({ wallet: makeWallet('user-a', 500), walletOk: true });
  const resA = await pA;
  assert.equal(resA.accepted, false);
  assert.equal(uiUid, 'user-b');
  assert.equal(uiBalance, 0);
});

test('Phase 10 A5: temporary error or walletOk=false preserves last confirmed balance', async () => {
  const coordinator = new WalletSyncCoordinator();
  const uid = 'user-a';
  let uiBalance = 0;
  let errorCount = 0;

  await coordinator.runFetch(
    uid,
    'init',
    async () => ({ wallet: makeWallet(uid, 200), walletOk: true }),
    {
      force: true,
      onAccept: (data) => {
        uiBalance = data.wallet.balance;
      },
    }
  );
  assert.equal(uiBalance, 200);

  // Explicit walletOk: false
  const r1 = await coordinator.runFetch(
    uid,
    'online',
    async () => ({ wallet: makeWallet(uid, 0), walletOk: false }),
    {
      force: true,
      onAccept: (data) => {
        uiBalance = data.wallet.balance;
      },
      onError: () => {
        errorCount += 1;
      },
    }
  );
  assert.equal(r1.failed, true);
  assert.equal(uiBalance, 200);

  // Thrown network error
  const r2 = await coordinator.runFetch(
    uid,
    'focus',
    async (): Promise<{ wallet: CoinWallet; walletOk: boolean }> => {
      throw new Error('offline');
    },
    {
      force: true,
      onAccept: (data) => {
        uiBalance = data.wallet.balance;
      },
      onError: () => {
        errorCount += 1;
      },
    }
  );
  assert.equal(r2.failed, true);
  assert.equal(uiBalance, 200);
  assert.equal(errorCount, 2);
});

test('Phase 10 A6: pending payment refs store no secrets/signatures, isolate accounts, and expire', () => {
  const storage = createMemoryStorage();
  const now = 10_000;

  savePendingPaymentRef(
    {
      uid: 'user-a',
      packageId: 'pkg-starter-50',
      orderId: 'order_123',
      paymentId: 'pay_456',
      expectedStars: 50,
    },
    { storage, now }
  );

  // Verify raw serialized payload contains zero signature/secret fields
  const raw = JSON.stringify(storage.dump());
  assert.equal(/signature|secret|token|card/i.test(raw), false);

  assert.equal(loadPendingPaymentRefs('user-a', { storage, now: now + 1000 }).length, 1);
  assert.equal(loadPendingPaymentRefs('user-b', { storage, now: now + 1000 }).length, 0);

  // Expired entries are skipped
  assert.equal(loadPendingPaymentRefs('user-a', { storage, now: now + 31 * 60 * 1000 }).length, 0);

  removePendingPaymentRef('user-a', { paymentId: 'pay_456' }, { storage, now: now + 1000 });
  assert.equal(loadPendingPaymentRefs('user-a', { storage, now: now + 1000 }).length, 0);
});

test('Phase 10 A7: bounded reconciliation requires exact ledger match and stops after retry limit', async () => {
  const ref = {
    uid: 'user-a',
    packageId: 'pkg-starter-50',
    orderId: 'order_1',
    paymentId: 'pay_exact',
    expectedStars: 50,
    createdAt: 1,
    expiresAt: 999_999,
  };

  // Case 1: unrelated balance increase (e.g., bonus Stars) does NOT confirm pay_exact
  let checks = 0;
  const exhausted = await reconcilePendingPayment({
    ref,
    delaysMs: [0, 1, 1],
    wait: async () => undefined,
    isActive: () => true,
    fetchWallet: async () => {
      checks += 1;
      return {
        wallet: makeWallet('user-a', 200),
        walletOk: true,
        transactions: [
          {
            id: 'tx_bonus_unrelated',
            uid: 'user-a',
            type: 'bonus',
            amount: 50,
            balanceAfter: 200,
            episodeId: null,
            storyId: null,
            creatorId: null,
            createdAt: 1,
            note: 'Bonus',
          } satisfies CoinTransaction,
        ],
      };
    },
  });
  assert.equal(exhausted.status, 'exhausted');
  assert.equal(checks, 3);

  // Case 2: webhook lands on attempt 2 with exact payment ID -> confirms and stops immediately
  let attempt = 0;
  const confirmed = await reconcilePendingPayment({
    ref,
    delaysMs: [0, 1, 1, 1],
    wait: async () => undefined,
    isActive: () => true,
    fetchWallet: async () => {
      attempt += 1;
      return {
        wallet: makeWallet('user-a', attempt >= 2 ? 200 : 150),
        walletOk: true,
        transactions:
          attempt >= 2
            ? [
                {
                  id: 'rzp_pay_exact',
                  uid: 'user-a',
                  type: 'purchase',
                  amount: 50,
                  balanceAfter: 200,
                  episodeId: null,
                  storyId: null,
                  creatorId: null,
                  createdAt: 2,
                  note: 'Razorpay payment pay_exact',
                },
              ]
            : [],
      };
    },
  });
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.attempts, 2);
  assert.equal(confirmed.wallet?.balance, 200);

  // Case 3: logout/account switch cancels reconciliation immediately
  const cancelled = await reconcilePendingPayment({
    ref,
    delaysMs: [0, 1, 1],
    wait: async () => undefined,
    isActive: () => false,
    fetchWallet: async () => {
      throw new Error('Should not fetch when inactive');
    },
  });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.attempts, 0);
});

test('Phase 10 A8: cross-tab invalidation accepts only same-user hints from other tabs', () => {
  assert.equal(
    isValidWalletInvalidationMessage(
      { type: 'wallet_changed', uid: 'user-a', reason: 'post_checkout', at: 1, tabId: 'tab-2' },
      'user-a',
      'tab-1'
    ),
    true
  );
  // Rejects self-echo
  assert.equal(
    isValidWalletInvalidationMessage(
      { type: 'wallet_changed', uid: 'user-a', reason: 'post_checkout', at: 1, tabId: 'tab-1' },
      'user-a',
      'tab-1'
    ),
    false
  );
  // Rejects other user's hint
  assert.equal(
    isValidWalletInvalidationMessage(
      { type: 'wallet_changed', uid: 'user-b', reason: 'post_checkout', at: 1, tabId: 'tab-2' },
      'user-a',
      'tab-1'
    ),
    false
  );
  // Function is safe in Node/non-browser environments
  broadcastWalletInvalidation('user-a', 'post_unlock', 'tab-1');
});

test('Phase 10 B1: UnlockFlightGuard deduplicates concurrent taps and isolates episodes', async () => {
  const guard = new UnlockFlightGuard();
  const gate = createDeferred<string>();
  let ep1Calls = 0;
  let ep2Calls = 0;

  const p1 = guard.run('user-a', 'ep-1', () => {
    ep1Calls += 1;
    return gate.promise;
  });
  const p2 = guard.run('user-a', 'ep-1', () => {
    ep1Calls += 1;
    return gate.promise;
  });
  const p3 = guard.run('user-a', 'ep-2', async () => {
    ep2Calls += 1;
    return 'ep-2-ok';
  });

  assert.equal(ep1Calls, 1);
  assert.equal(ep2Calls, 1);
  assert.equal(await p3, 'ep-2-ok');

  gate.resolve('ep-1-ok');
  assert.deepEqual(await Promise.all([p1, p2]), ['ep-1-ok', 'ep-1-ok']);

  // After completion, safe retry runs fresh
  let retries = 0;
  await assert.rejects(
    guard.run('user-a', 'ep-fail', async () => {
      retries += 1;
      throw new Error('boom');
    })
  );
  const okAfterError = await guard.run('user-a', 'ep-fail', async () => {
    retries += 1;
    return 'recovered';
  });
  assert.equal(okAfterError, 'recovered');
  assert.equal(retries, 2);
});

test('Phase 10 C1: uncertain unlock outcome classifier separates network drops from definitive rejections', () => {
  assert.equal(isUncertainUnlockOutcome({ unreachable: true, status: 0 }), true);
  assert.equal(isUncertainUnlockOutcome({ status: 408 }), true);
  assert.equal(isUncertainUnlockOutcome({ status: 502 }), true);
  assert.equal(isUncertainUnlockOutcome({ status: 503 }), true);
  assert.equal(isUncertainUnlockOutcome({ status: 504 }), true);

  assert.equal(isUncertainUnlockOutcome({ status: 400 }), false);
  assert.equal(isUncertainUnlockOutcome({ status: 401 }), false);
  assert.equal(isUncertainUnlockOutcome({ status: 402 }), false);
  assert.equal(isUncertainUnlockOutcome({ status: 403 }), false);
  assert.equal(isUncertainUnlockOutcome({ status: 404 }), false);
  assert.equal(isUncertainUnlockOutcome({ status: 409 }), false);
});

test('Phase 10 D1: real Star RPCs enforce scenarios A-E, price-change & media-replacement persistence (single-connection PGlite)', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create table wallets(
        user_id uuid primary key,
        stars int not null check (stars >= 0),
        lifetime_purchased int not null default 0,
        lifetime_spent int not null default 0,
        updated_at timestamptz default now()
      );
      create table transactions(
        id text primary key,
        user_id uuid not null,
        type text not null,
        stars int not null,
        balance_after int not null check (balance_after >= 0),
        amount_inr numeric,
        razorpay_order_id text,
        razorpay_payment_id text unique,
        note text,
        episode_id text,
        story_id text,
        creator_id text,
        created_at timestamptz default now()
      );
      create table stories(id text primary key, price_override_coins int, creator_id text);
      create table episodes(
        id text primary key,
        story_id text not null,
        is_deleted boolean default false,
        price_stars int not null,
        creator_owner_uid uuid,
        episode_number int not null,
        title text not null,
        media_url text
      );
      create table unlocks(
        id text primary key,
        user_id uuid not null,
        episode_id text not null,
        story_id text not null,
        creator_id text not null default '',
        price_paid_stars int not null,
        transaction_id text,
        unlocked_at timestamptz default now(),
        unique(user_id, episode_id)
      );
      insert into stories values ('s1', null, 'creator-1'), ('s_override', 12, 'creator-1');
      insert into episodes(id, story_id, price_stars, episode_number, title, media_url) values
        ('ep15a', 's1', 15, 1, 'Ep 15 A', 'stories/s1/ep15a/v1.mp3'),
        ('ep15b', 's1', 15, 2, 'Ep 15 B', 'stories/s1/ep15b/v1.mp3'),
        ('ep20', 's1', 20, 3, 'Ep 20', 'stories/s1/ep20/v1.mp3'),
        ('ep_ovr', 's_override', 30, 1, 'Override Ep', 'stories/s_ovr/ep1/v1.mp3');
    `);

    const sql = readFileSync('supabase/schema.sql', 'utf8');
    for (const name of ['credit_stars', 'unlock_episode']) {
      const start = sql.indexOf('create or replace function public.' + name + '(');
      assert.ok(start >= 0);
      await db.exec(sql.slice(start, sql.indexOf('$$;', start) + 3));
    }

    const uA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const uB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const uC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    const credit = async (uid: string, stars: number, pid: string) =>
      (await db.query<{ r: Record<string, unknown> }>(
        'select public.credit_stars($1,$2,49,$3,$4,null) r',
        [uid, stars, 'ord_' + pid, pid]
      )).rows[0].r;
    const unlock = async (uid: string, ep: string) =>
      (await db.query<{ r: Record<string, unknown> }>(
        'select public.unlock_episode($1,$2) r',
        [uid, ep]
      )).rows[0].r;

    // Scenario A: 100 Stars, 5 duplicate attempts for 15-Star episode
    const cA = await credit(uA, 100, 'pay_sc_a');
    assert.ok(confirmedCredit(cA, uA, 100, 'pay_sc_a'));
    const dupResults: Record<string, unknown>[] = [];
    for (let i = 0; i < 5; i += 1) dupResults.push(await unlock(uA, 'ep15a'));
    assert.equal(dupResults[0].status, 'unlocked');
    assert.ok(validUnlockResult(dupResults[0], uA, 'ep15a'));
    for (let i = 1; i < 5; i += 1) {
      assert.equal(dupResults[i].status, 'already_unlocked');
      assert.ok(validUnlockResult(dupResults[i], uA, 'ep15a'));
    }

    // Price change + media replacement after purchase must NOT revoke or recharge entitlement
    await db.exec(`
      update episodes set price_stars = 40, media_url = 'stories/s1/ep15a/v2_replaced.mp3' where id = 'ep15a';
    `);
    const replayAfterChange = await unlock(uA, 'ep15a');
    assert.equal(replayAfterChange.status, 'already_unlocked');

    // Admin story override price check (30 episode price overridden to 12)
    const ovr = await unlock(uA, 'ep_ovr');
    assert.equal(ovr.status, 'unlocked');
    assert.equal(ovr.effectivePrice, 12);

    // Scenario C: 100 - 15 - 12 - 20 = 53
    const u20 = await unlock(uA, 'ep20');
    assert.equal(u20.status, 'unlocked');
    const walletA = (await db.query('select stars, lifetime_purchased, lifetime_spent from wallets where user_id=$1', [uA])).rows[0];
    assert.deepEqual(walletA, { stars: 53, lifetime_purchased: 100, lifetime_spent: 47 });

    // Scenario B: 20 Stars, two 15-Star episodes -> only one succeeds, balance = 5
    await credit(uB, 20, 'pay_sc_b');
    const b1 = await unlock(uB, 'ep15a'); // now costs 40
    assert.equal(b1.status, 'insufficient_balance');
    assert.equal(b1.shortfall, 20);
    const b2 = await unlock(uB, 'ep15b'); // costs 15
    assert.equal(b2.status, 'unlocked');
    const bWallet = (await db.query('select stars, lifetime_spent from wallets where user_id=$1', [uB])).rows[0];
    assert.deepEqual(bWallet, { stars: 5, lifetime_spent: 15 });

    // Scenario D: Exact balance + webhook replay preserves ledger & balance_after
    await credit(uC, 15, 'pay_sc_d');
    const cUnlock = await unlock(uC, 'ep15b');
    assert.equal(cUnlock.status, 'unlocked');
    const cCreditReplay = await credit(uC, 15, 'pay_sc_d');
    assert.equal(cCreditReplay.status, 'already_processed');
    const cWallet = (await db.query('select stars, lifetime_purchased, lifetime_spent from wallets where user_id=$1', [uC])).rows[0];
    assert.deepEqual(cWallet, { stars: 0, lifetime_purchased: 15, lifetime_spent: 15 });

    // Verify every spending ledger row matches unique entitlement count
    const txCounts = (await db.query(`
      select
        (select count(*)::int from transactions where user_id = $1 and type = 'spend') as spends,
        (select count(*)::int from unlocks where user_id = $1) as entitlements
    `, [uA])).rows[0];
    assert.deepEqual(txCounts, { spends: 3, entitlements: 3 });
  } finally {
    await db.close();
  }
});

test('Phase 10 E1: Worker /api/coins/wallet fails with 500 instead of zeroing Stars on DB error', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const uid = '11111111-1111-4111-8111-111111111111';
    globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/auth/v1/user')) {
        return Response.json({ id: uid, email: 'qa@example.com' });
      }
      if (url.includes('/rest/v1/profiles')) {
        return Response.json([{ id: uid, role: 'listener', banned: false, is_disabled: false }]);
      }
      if (url.includes('/rest/v1/wallets')) {
        return Response.json({ message: 'temporary db outage' }, { status: 503 });
      }
      return Response.json([]);
    };

    const res = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/coins/wallet', {
        method: 'GET',
        headers: { Authorization: 'Bearer test-jwt' },
      }),
      {
        SUPABASE_URL: 'https://proj.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'srv-key',
      }
    );

    assert.ok(res);
    assert.equal(res.status, 500);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.code, 'wallet_read_failed');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Phase 10 E2: Worker /api/coins/unlock rejects unexpected price increase (409) without charging RPC', async () => {
  const originalFetch = globalThis.fetch;
  let rpcCalled = false;
  try {
    const uid = '11111111-1111-4111-8111-111111111111';
    globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/auth/v1/user')) {
        return Response.json({ id: uid, email: 'qa@example.com' });
      }
      if (url.includes('/rest/v1/profiles')) {
        return Response.json([{ id: uid, role: 'listener', banned: false, is_disabled: false }]);
      }
      if (url.includes('/rest/v1/episodes')) {
        return Response.json([{ id: 'ep-1', story_id: 's-1', price_stars: 25, is_deleted: false }]);
      }
      if (url.includes('/rest/v1/unlocks')) {
        return Response.json([]);
      }
      if (url.includes('/rest/v1/stories')) {
        return Response.json([{ price_override_coins: null }]);
      }
      if (url.includes('/rest/v1/rpc/unlock_episode')) {
        rpcCalled = true;
        return Response.json({ status: 'unlocked' });
      }
      return Response.json([]);
    };

    const res = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/coins/unlock', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-jwt',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ episodeId: 'ep-1', expectedPrice: 15 }),
      }),
      {
        SUPABASE_URL: 'https://proj.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'srv-key',
      }
    );

    assert.ok(res);
    assert.equal(res.status, 409);
    assert.equal(rpcCalled, false);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.code, 'price_changed');
    assert.equal(body.effectivePrice, 25);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Phase 10 F1: shared walletSync module uses zero Node.js built-ins and razorpayClient never persists signatures', () => {
  const walletSyncSrc = readFileSync('src/services/coins/walletSync.ts', 'utf8');
  assert.equal(/from ['"]node:|require\(['"]node:/.test(walletSyncSrc), false);

  const razorpaySrc = readFileSync('src/services/payments/razorpayClient.ts', 'utf8');
  const saveRefMatch = razorpaySrc.match(/savePendingPaymentRef\(\{[\s\S]*?\}\)/);
  assert.ok(saveRefMatch, 'razorpayClient must call savePendingPaymentRef');
  assert.equal(/signature/i.test(saveRefMatch[0]), false, 'savePendingPaymentRef must never store razorpay_signature');
});
