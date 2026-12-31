import type { User } from '@supabase/supabase-js';
import type { CoinPackage, CoinWallet, CoinTransaction, PaymentProviderType } from '../../types';
import { runRazorpayCheckout, hasPendingCheckout, clearConfirmedCheckout } from './razorpayClient';

export interface CheckoutResult {
  ok: boolean;
  cancelled?: boolean;
  alreadyProcessed?: boolean;
  orderId?: string;
  paymentId?: string;
  wallet?: CoinWallet;
  transaction?: CoinTransaction;
  error?: string;
}

// Production adapters must return a server-verified result. No browser-selected
// provider, simulated credit, or automatic fallback on uncertain settlement.
export interface CheckoutGateway {
  readonly id: Exclude<PaymentProviderType, 'mock' | 'razorpay_stub'>;
  checkout(user: User, pack: CoinPackage, prefill?: { name?: string; email?: string },
    recheckOnly?: boolean): Promise<CheckoutResult>;
  hasPending(uid: string, packageId: string): boolean;
  clear(uid: string, packageId: string, paymentId: string): void;
}
export const checkoutGateway: CheckoutGateway = {
  id: 'razorpay', checkout: runRazorpayCheckout,
  hasPending: hasPendingCheckout, clear: clearConfirmedCheckout,
};
export class CheckoutCancelled extends Error {}
