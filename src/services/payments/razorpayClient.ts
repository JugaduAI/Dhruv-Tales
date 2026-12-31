import {confirmWithRetry} from './confirmation';
import type { User } from '@supabase/supabase-js';
import type { CoinPackage, CoinTransaction, CoinWallet } from '../../types';
import { fetchApiJson } from '../api/apiClient';
import type { CoinCheckoutReceipt } from './PaymentProvider';

const RAZORPAY_CHECKOUT_SRC = 'https://checkout.razorpay.com/v1/checkout.js';

export interface RazorpaySuccessPayload {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
}

export interface RazorpayFailedEvent {
  error?: {
    code?: string;
    description?: string;
    source?: string;
    step?: string;
    reason?: string;
  };
}

interface RazorpayCheckoutOptions {
  key: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  order_id: string;
  prefill?: {
    name?: string;
    email?: string;
  };
  notes?: Record<string, string>;
  theme?: {
    color?: string;
  };
  handler: (response: RazorpaySuccessPayload) => void;
  modal?: {
    ondismiss?: () => void;
    escape?: boolean;
    backdropclose?: boolean;
  };
}

interface RazorpayInstance {
  open: () => void;
  on: (event: 'payment.failed', cb: (response: RazorpayFailedEvent) => void) => void;
}

type RazorpayConstructor = new (options: RazorpayCheckoutOptions) => RazorpayInstance;

declare global {
  interface Window {
    Razorpay?: RazorpayConstructor;
  }
}

export class RazorpayCheckoutCancelledError extends Error {
  readonly cancelled = true;
  constructor(message = 'Payment cancelled before completion.') {
    super(message);
    this.name = 'RazorpayCheckoutCancelledError';
  }
}

export interface VerifiedRazorpayCheckoutResult {
  verified: true;
  order_id: string;
  payment_id: string;
  wallet?: CoinWallet;
  transactions?: CoinTransaction[];
  receipt?: CoinCheckoutReceipt;
  mode?: 'server' | 'local-demo';
}

export interface RunRazorpayCheckoutResult {
  ok: boolean;
  cancelled?: boolean;
  alreadyProcessed?: boolean;
  orderId?: string;
  paymentId?: string;
  wallet?: CoinWallet;
  transaction?: CoinTransaction;
  receipt?: CoinCheckoutReceipt;
  error?: string;
}

let scriptLoadPromise: Promise<RazorpayConstructor> | null = null;

export function loadRazorpayCheckoutScript(): Promise<RazorpayConstructor> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Razorpay Checkout requires a browser environment.'));
  }

  if (typeof window.Razorpay === 'function') {
    return Promise.resolve(window.Razorpay);
  }

  if (scriptLoadPromise) {
    return scriptLoadPromise;
  }

  scriptLoadPromise = new Promise<RazorpayConstructor>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${RAZORPAY_CHECKOUT_SRC}"]`
    );

    const onReady = () => {
      if (typeof window.Razorpay === 'function') {
        resolve(window.Razorpay);
      } else {
        scriptLoadPromise = null;
        reject(new Error('Razorpay Checkout SDK loaded unexpectedly. Please refresh and try again.'));
      }
    };

    const onError = () => {
      scriptLoadPromise = null;
      reject(new Error('Unable to load Razorpay Checkout. Check your internet connection and retry.'));
    };

    if (existing) {
      existing.addEventListener('load', onReady, { once: true });
      existing.addEventListener('error', onError, { once: true });
      setTimeout(() => {
        if (typeof window.Razorpay === 'function') {
          resolve(window.Razorpay);
        }
      }, 250);
      return;
    }

    const script = document.createElement('script');
    script.src = RAZORPAY_CHECKOUT_SRC;
    script.async = true;
    script.addEventListener('load', onReady, { once: true });
    script.addEventListener('error', onError, { once: true });
    document.head.appendChild(script);
  });

  return scriptLoadPromise;
}

/**
 * Full Razorpay Standard Web Checkout flow (Supabase Bearer auth + X-Session-Id via fetchApiJson):
 * 1. POST /api/create-order (server creates Razorpay order & validates amount >= 100 paise)
 * 2. Open Razorpay Checkout modal with order_id and public KEY_ID only
 * 3. Handle modal dismiss and payment.failed events
 * 4. POST /api/verify-payment (server verifies HMAC-SHA256 & invokes atomic credit_stars RPC)
 */
export async function runRazorpayCheckout(
  user: User | null,
  coinPackage: CoinPackage,
  prefill?: { name?: string; email?: string }
): Promise<RunRazorpayCheckoutResult> {
  const amountPaise = Math.round(coinPackage.priceInr * 100);
  if (!Number.isInteger(amountPaise) || amountPaise < 100) {
    return { ok: false, error: 'Star package price must be at least ₹1.00 (100 paise).' };
  }

  const orderRes = await fetchApiJson<{
    order_id?: string;
    amount?: number;
    currency?: string;
    key_id?: string;
    error?: string;
  }>('/api/create-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amount: amountPaise,
      currency: 'INR',
      receipt: `star_${coinPackage.id}_${String(Date.now()).slice(-6)}`,
      packageId: coinPackage.id,
    }),
  });

  if (orderRes.unreachable) {
    return {
      ok: false,
      error:
        orderRes.error ||
        'Payment backend (/api/create-order) is unreachable. Please check your connection and try again.',
    };
  }

  if (!orderRes.ok || !orderRes.data) {
    return {
      ok: false,
      error: orderRes.error || 'Could not initialize payment order. Please try again.',
    };
  }

  const orderId = typeof orderRes.data.order_id === 'string' ? orderRes.data.order_id : '';
  const orderAmount =
    typeof orderRes.data.amount === 'number' ? orderRes.data.amount : amountPaise;
  const orderCurrency =
    typeof orderRes.data.currency === 'string' ? orderRes.data.currency : 'INR';
  const viteEnv = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;
  const publicKeyId =
    (typeof orderRes.data.key_id === 'string' && orderRes.data.key_id.trim()) ||
    (viteEnv?.VITE_RAZORPAY_KEY_ID ?? '').trim();

  if (orderRes.data.amount !== amountPaise || orderRes.data.currency !== 'INR') {
    return { ok:false, error:'Star package details changed. Refresh the wallet before checkout.' };
  }
  if (!orderId || !publicKeyId) {
    return { ok: false, error: 'Server returned an incomplete payment order response.' };
  }

  let RazorpayCtor: RazorpayConstructor;
  try {
    RazorpayCtor = await loadRazorpayCheckoutScript();
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to load payment checkout.',
    };
  }

  const totalCoins = coinPackage.coins + coinPackage.bonusCoins;
  const metaName =
    typeof user?.user_metadata?.full_name === 'string'
      ? user.user_metadata.full_name
      : typeof user?.user_metadata?.name === 'string'
        ? user.user_metadata.name
        : undefined;

  let paymentPayload: RazorpaySuccessPayload;
  try {
    paymentPayload = await new Promise<RazorpaySuccessPayload>((resolve, reject) => {
      let settled = false;

      const rzp = new RazorpayCtor({
        key: publicKeyId,
        amount: orderAmount,
        currency: orderCurrency,
        name: 'Dhruv Tales',
        description: `${coinPackage.name} (${totalCoins} Stars)`,
        order_id: orderId,
        prefill: {
          name: prefill?.name || metaName || undefined,
          email: prefill?.email || user?.email || undefined,
        },
        notes: {
          packageId: coinPackage.id,
        },
        theme: {
          color: '#E5A93C',
        },
        handler: (response: RazorpaySuccessPayload) => {
          if (settled) return;
          settled = true;
          resolve(response);
        },
        modal: {
          ondismiss: () => {
            if (settled) return;
            settled = true;
            reject(new RazorpayCheckoutCancelledError());
          },
          escape: true,
          backdropclose: false,
        },
      });

      rzp.on('payment.failed', (failedEvent: RazorpayFailedEvent) => {
        if (settled) return;
        settled = true;
        const reason =
          failedEvent?.error?.description ||
          failedEvent?.error?.reason ||
          'Payment failed. Please try another payment method.';
        reject(new Error(reason));
      });

      rzp.open();
    });
  } catch (err) {
    if (err instanceof RazorpayCheckoutCancelledError) {
      return { ok: false, cancelled: true, orderId };
    }
    return {
      ok: false,
      orderId,
      error: err instanceof Error ? err.message : 'Payment checkout failed.',
    };
  }

  const confirm = () => fetchApiJson<{
    verified?: boolean;
    credited?: boolean;
    alreadyProcessed?: boolean;
    order_id?: string;
    payment_id?: string;
    wallet?: CoinWallet;
    transaction?: CoinTransaction;
    transactions?: CoinTransaction[];
    receipt?: CoinCheckoutReceipt;
    error?: string;
  }>('/api/verify-payment', {
    timeoutMs: 22000,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      razorpay_order_id: paymentPayload.razorpay_order_id,
      razorpay_payment_id: paymentPayload.razorpay_payment_id,
      razorpay_signature: paymentPayload.razorpay_signature,
      packageId: coinPackage.id,
    }),
  });

  const verifyRes = await confirmWithRetry(confirm);
  if (verifyRes.unreachable) {
    return {
      ok: false,
      orderId: paymentPayload.razorpay_order_id,
      paymentId: paymentPayload.razorpay_payment_id,
      error:
         `Confirmation pending. Do not pay again. Contact support with payment ID ${paymentPayload.razorpay_payment_id}.`,
    };
  }

  if (
    !verifyRes.ok ||
    !verifyRes.data ||
    verifyRes.data.verified !== true ||
    verifyRes.data.credited !== true ||
    !user || verifyRes.data.wallet?.uid !== user.id ||
    verifyRes.data.payment_id !== paymentPayload.razorpay_payment_id ||
    verifyRes.data.order_id !== paymentPayload.razorpay_order_id
  ) {
    return {
      ok: false,
      orderId: paymentPayload.razorpay_order_id,
      paymentId: paymentPayload.razorpay_payment_id,
      error:
        verifyRes.status === 408 || verifyRes.status >= 500
          ? `Confirmation pending. Check your wallet before paying again. Support ID: ${paymentPayload.razorpay_payment_id}.`
          : (verifyRes.data?.verified === true
          ? `Payment ${paymentPayload.razorpay_payment_id} was verified, but the server did not credit Stars to your wallet. Please contact support with payment ID ${paymentPayload.razorpay_payment_id}.`
          : `Payment verification failed. If money was deducted, contact support with payment ID ${paymentPayload.razorpay_payment_id}.`),
    };
  }

  const tx =
    verifyRes.data.transaction ??
    (Array.isArray(verifyRes.data.transactions) ? verifyRes.data.transactions[0] : undefined);

  return {
    ok: true,
    alreadyProcessed: Boolean(verifyRes.data.alreadyProcessed),
    orderId: String(verifyRes.data.order_id ?? paymentPayload.razorpay_order_id),
    paymentId: String(verifyRes.data.payment_id ?? paymentPayload.razorpay_payment_id),
    wallet: verifyRes.data.wallet,
    transaction: tx,
    receipt: verifyRes.data.receipt,
  };
}

export async function startRazorpayCoinCheckout(params: {
  coinPackage: CoinPackage;
  user: User | null;
  customerName?: string;
  customerEmail?: string;
}): Promise<VerifiedRazorpayCheckoutResult> {
  const res = await runRazorpayCheckout(params.user, params.coinPackage, {
    name: params.customerName,
    email: params.customerEmail,
  });
  if (res.cancelled) {
    throw new RazorpayCheckoutCancelledError();
  }
  if (!res.ok || !res.orderId || !res.paymentId) {
    throw new Error(res.error || 'Payment failed.');
  }
  return {
    verified: true,
    order_id: res.orderId,
    payment_id: res.paymentId,
    wallet: res.wallet,
    transactions: res.transaction ? [res.transaction] : undefined,
    receipt: res.receipt,
    mode: 'server',
  };
}
