export type SecretBindingValue =
  | string
  | { get: () => Promise<string> }
  | Record<string, unknown>
  | undefined;

export interface RazorpayEnv {
  RAZORPAY_KEY_ID?: SecretBindingValue;
  VITE_RAZORPAY_KEY_ID?: SecretBindingValue;
  RAZORPAY_KEY_SECRET?: SecretBindingValue;
}

export interface CreateRazorpayOrderInput {
  amount: unknown;
  currency?: unknown;
  receipt?: unknown;
  notes?: Record<string, string>;
}

export interface CreateRazorpayOrderResult {
  order_id: string;
  amount: number;
  currency: string;
  key_id: string;
  receipt: string;
}

export interface VerifyRazorpayPaymentInput {
  razorpay_order_id: unknown;
  razorpay_payment_id: unknown;
  razorpay_signature: unknown;
}

export interface VerifyRazorpayPaymentResult {
  verified: boolean;
  order_id: string;
  payment_id: string;
}

export class RazorpayApiError extends Error {
  readonly code:
    | 'razorpay_not_configured'
    | 'invalid_amount'
    | 'invalid_currency'
    | 'missing_fields'
    | 'invalid_signature'
    | 'razorpay_auth_failed'
    | 'razorpay_api_error';
  readonly status: number;

  constructor(code: RazorpayApiError['code'], status: number, message: string) {
    super(message);
    this.name = 'RazorpayApiError';
    this.code = code;
    this.status = status;
  }
}

const RAZORPAY_ORDERS_ENDPOINT = 'https://api.razorpay.com/v1/orders';
const MIN_AMOUNT_PAISE = 100;
const MAX_AMOUNT_PAISE = 50_000_000; // ₹5,00,000 safety ceiling per checkout
const TEXT_ENCODER = new TextEncoder();

async function resolveSecretString(val: SecretBindingValue): Promise<string> {
  if (typeof val === 'string') return val.trim();
  if (val && typeof val === 'object' && 'get' in val && typeof val.get === 'function') {
    try {
      const resolved = await val.get();
      return typeof resolved === 'string' ? resolved.trim() : '';
    } catch {
      return '';
    }
  }
  return '';
}

export async function resolveRazorpayCredentials(
  env: RazorpayEnv
): Promise<{ keyId: string; keySecret: string } | null> {
  const keyId =
    (await resolveSecretString(env.RAZORPAY_KEY_ID)) ||
    (await resolveSecretString(env.VITE_RAZORPAY_KEY_ID));
  const keySecret = await resolveSecretString(env.RAZORPAY_KEY_SECRET);
  if (!keyId || !keySecret) return null;
  return { keyId, keySecret };
}

export async function isRazorpayConfigured(env: RazorpayEnv): Promise<boolean> {
  return (await resolveRazorpayCredentials(env)) !== null;
}

export function validateOrderAmountPaise(rawAmount: unknown): number {
  const num =
    typeof rawAmount === 'number'
      ? rawAmount
      : typeof rawAmount === 'string' && rawAmount.trim() !== ''
        ? Number(rawAmount)
        : NaN;

  if (!Number.isFinite(num) || !Number.isInteger(num) || num < MIN_AMOUNT_PAISE) {
    throw new RazorpayApiError(
      'invalid_amount',
      400,
      `Amount must be a whole number of paise and at least ${MIN_AMOUNT_PAISE} paise (₹1.00).`
    );
  }
  if (num > MAX_AMOUNT_PAISE) {
    throw new RazorpayApiError(
      'invalid_amount',
      400,
      'Order amount exceeds the maximum single-checkout limit.'
    );
  }
  return num;
}

export function validateOrderCurrency(rawCurrency: unknown): string {
  if (rawCurrency === undefined || rawCurrency === null || rawCurrency === '') {
    return 'INR';
  }
  if (typeof rawCurrency !== 'string') {
    throw new RazorpayApiError('invalid_currency', 400, 'Currency must be a 3-letter ISO code.');
  }
  const normalized = rawCurrency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(normalized)) {
    throw new RazorpayApiError('invalid_currency', 400, 'Currency must be a valid 3-letter ISO code (e.g. INR).');
  }
  return normalized;
}

export function sanitizeOrderReceipt(rawReceipt: unknown): string {
  if (typeof rawReceipt === 'string' && rawReceipt.trim().length > 0) {
    const cleaned = rawReceipt.trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40);
    if (cleaned.length > 0) return cleaned;
  }
  return `rcpt_${Date.now()}`.slice(0, 40);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = TEXT_ENCODER.encode(a);
  const bBytes = TEXT_ENCODER.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i += 1) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

/**
 * Generates Razorpay Standard Checkout verification signature:
 * HMAC-SHA256(order_id + "|" + payment_id, RAZORPAY_KEY_SECRET)
 */
export async function computeRazorpaySignature(
  orderId: string,
  paymentId: string,
  keySecret: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    TEXT_ENCODER.encode(keySecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const payload = `${orderId}|${paymentId}`;
  const sigBuf = await crypto.subtle.sign('HMAC', key, TEXT_ENCODER.encode(payload));
  return bytesToHex(new Uint8Array(sigBuf));
}

export async function createRazorpayOrder(
  input: CreateRazorpayOrderInput,
  env: RazorpayEnv,
  fetchImpl: typeof fetch = fetch
): Promise<CreateRazorpayOrderResult> {
  const amount = validateOrderAmountPaise(input.amount);
  const currency = validateOrderCurrency(input.currency);
  const receipt = sanitizeOrderReceipt(input.receipt);

  const creds = await resolveRazorpayCredentials(env);
  if (!creds) {
    throw new RazorpayApiError(
      'razorpay_not_configured',
      503,
      'Razorpay is not configured on this server. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in your server environment variables and redeploy.'
    );
  }

  const basicAuth = btoa(`${creds.keyId}:${creds.keySecret}`);
  let response: Response;
  try {
    response = await fetchImpl(RAZORPAY_ORDERS_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        amount,
        currency,
        receipt,
        ...(input.notes && Object.keys(input.notes).length > 0 ? { notes: input.notes } : {}),
      }),
    });
  } catch {
    throw new RazorpayApiError(
      'razorpay_api_error',
      500,
      'Unable to reach Razorpay Orders API right now.'
    );
  }

  let data: Record<string, unknown> = {};
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    data = {};
  }

  if (response.status === 401 || response.status === 403) {
    throw new RazorpayApiError(
      'razorpay_auth_failed',
      401,
      'Razorpay authentication failed. Verify RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.'
    );
  }

  if (!response.ok) {
    const nestedErr = data.error as Record<string, unknown> | undefined;
    const desc =
      typeof nestedErr?.description === 'string'
        ? nestedErr.description
        : 'Razorpay could not create the payment order.';
    throw new RazorpayApiError('razorpay_api_error', 500, desc);
  }

  const orderId = typeof data.id === 'string' ? data.id.trim() : '';
  const createdAmount = typeof data.amount === 'number' ? data.amount : amount;
  const createdCurrency = typeof data.currency === 'string' ? data.currency : currency;

  if (!orderId) {
    throw new RazorpayApiError(
      'razorpay_api_error',
      500,
      'Razorpay returned an unexpected order response.'
    );
  }

  return {
    order_id: orderId,
    amount: createdAmount,
    currency: createdCurrency,
    key_id: creds.keyId,
    receipt,
  };
}

export async function verifyRazorpayPaymentSignature(
  input: VerifyRazorpayPaymentInput,
  env: RazorpayEnv
): Promise<VerifyRazorpayPaymentResult> {
  const orderId = typeof input.razorpay_order_id === 'string' ? input.razorpay_order_id.trim() : '';
  const paymentId =
    typeof input.razorpay_payment_id === 'string' ? input.razorpay_payment_id.trim() : '';
  const signature =
    typeof input.razorpay_signature === 'string' ? input.razorpay_signature.trim().toLowerCase() : '';

  if (!orderId || !paymentId || !signature) {
    throw new RazorpayApiError(
      'missing_fields',
      400,
      'Missing required verification fields: razorpay_order_id, razorpay_payment_id, and razorpay_signature.'
    );
  }

  if (!/^[a-f0-9]{64}$/.test(signature)) {
    throw new RazorpayApiError('invalid_signature', 400, 'Payment signature verification failed.');
  }

  const creds = await resolveRazorpayCredentials(env);
  if (!creds) {
    throw new RazorpayApiError(
      'razorpay_not_configured',
      503,
      'Razorpay is not configured on this server. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in your server environment variables and redeploy.'
    );
  }

  const expectedSignature = await computeRazorpaySignature(orderId, paymentId, creds.keySecret);
  if (!constantTimeEqual(expectedSignature, signature)) {
    throw new RazorpayApiError('invalid_signature', 400, 'Payment signature verification failed.');
  }

  return {
    verified: true,
    order_id: orderId,
    payment_id: paymentId,
  };
}

// A signed checkout callback alone does not confirm capture or identify the wallet.
export async function verifyRazorpayOrderMatchesPackage(
  params: {
    orderId:string; paymentId:string; expectedAmountPaise:number;
    expectedPackageId:string; expectedUid:string; expectedStars:number;
  },
  env:RazorpayEnv,
  fetchImpl:typeof fetch = fetch
):Promise<void> {
  const {orderId,paymentId,expectedAmountPaise:amount} = params;
  const pending = (stage:string, reason:string, httpStatus?:number) => {
    // No provider payloads, IDs, credentials or error strings in telemetry.
    console.warn('payment_confirmation_pending', {stage, reason, httpStatus});
    return new RazorpayApiError('razorpay_api_error',503,
      'Payment confirmation pending. Check your wallet before paying again.');
  };
  const mismatch = () => new RazorpayApiError('invalid_signature',400,
    'Payment details do not match this account or Star package.');
  if (![orderId,paymentId].every(id => /^[a-zA-Z0-9_-]{6,80}$/.test(id)) ||
      !Number.isSafeInteger(amount) || amount <= 0 || !params.expectedUid ||
      !Number.isSafeInteger(params.expectedStars) || params.expectedStars <= 0) throw mismatch();
  const creds = await resolveRazorpayCredentials(env);
  if (!creds) throw pending("config","missing_credentials");
  async function lookup(path:string) {
    const stage = path.startsWith('orders/') ? 'order' : 'payment';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let readingBody = false;
    try {
      // The deployed Worker predates fetch_redirect_error. Do not follow a 3xx.
      const response = await fetchImpl('https://api.razorpay.com/v1/' + path, {
        method:'GET', redirect:'manual', signal:controller.signal,
        headers:{Authorization:'Basic ' + btoa(creds!.keyId + ':' + creds!.keySecret), Accept:'application/json'},
      });
      if (!response.ok) {
        throw pending(stage, response.status >= 300 && response.status < 400 ? 'redirect' : 'http', response.status);
      }
      readingBody = true;
      const result = await response.json();
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw pending(stage,'invalid_shape');
      return result as Record<string,unknown>;
    } catch (error) {
      if (error instanceof RazorpayApiError) throw error;
      throw pending(stage, controller.signal.aborted ? 'timeout' : readingBody ? 'invalid_body' : 'network');
    } finally {
      clearTimeout(timer);
    }
  }
  const order = await lookup('orders/' + orderId);
  const notes = order.notes as Record<string,unknown> | undefined;
  if (order.id !== orderId || order.currency !== 'INR' || order.amount !== amount ||
      notes?.packageId !== params.expectedPackageId || notes?.buyerUid !== params.expectedUid ||
      notes?.stars !== String(params.expectedStars)) throw mismatch();
  if (order.status !== 'paid' || order.amount_paid !== amount) throw pending('order','not_fully_paid');
  const payment = await lookup('payments/' + paymentId);
  if (payment.id !== paymentId || payment.order_id !== orderId || payment.currency !== 'INR' ||
      payment.amount !== amount || payment.amount_refunded !== 0 || payment.refund_status !== null) throw mismatch();
  if (payment.status !== 'captured' || payment.captured !== true) throw pending('payment','not_captured');
}
