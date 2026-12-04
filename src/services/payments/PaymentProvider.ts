import type { CoinPackage, PaymentProviderType } from '../../types/index.js';
import {
  DEFAULT_COIN_PACKAGES,
  type CoinCheckoutReceipt,
} from '../../../api/_lib/defaultCoinPackages';

export { DEFAULT_COIN_PACKAGES, type CoinCheckoutReceipt };

export function formatInr(amount: number): string {
  const safe = Number.isFinite(amount) ? Math.max(0, Math.round(amount)) : 0;
  return `₹${safe.toLocaleString('en-IN')}`;
}

/**
 * PaymentProvider abstraction for purchasing Dhruv Tales coin packages.
 * Keeps payment verification isolated so a real gateway (e.g. Razorpay) can
 * plug in cleanly behind this interface later without changing wallet or UI logic.
 */
export interface PaymentProvider {
  readonly id: PaymentProviderType;
  readonly providerId: PaymentProviderType;
  readonly displayName: string;
  readonly isSimulated: boolean;
  completeCoinPackagePurchase(
    coinPackage: CoinPackage,
    userId: string,
    nowMs?: number
  ): Promise<CoinCheckoutReceipt>;
}

export class MockPaymentProvider implements PaymentProvider {
  readonly id: PaymentProviderType = 'mock';
  readonly providerId: PaymentProviderType = 'mock';
  readonly displayName = 'Demo Payments Only (Mock)';
  readonly isSimulated = true;

  async completeCoinPackagePurchase(
    coinPackage: CoinPackage,
    userId: string,
    nowMs: number = Date.now()
  ): Promise<CoinCheckoutReceipt> {
    if (!userId || !userId.trim()) {
      throw new Error('A valid user ID is required for checkout.');
    }
    if (!coinPackage.active) {
      throw new Error('This star package is not currently active.');
    }
    const baseCoins = Math.max(0, Math.floor(coinPackage.coins));
    const bonusCoins = Math.max(0, Math.floor(coinPackage.bonusCoins));
    const totalCoins = baseCoins + bonusCoins;
    if (totalCoins <= 0) {
      throw new Error('Star package must grant at least 1 star.');
    }

    const suffix = String(nowMs).slice(-6);
    const shortId = coinPackage.id.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 12);
    return {
      provider: 'mock',
      receiptId: `mock_coin_${shortId}_${suffix}`,
      packageId: coinPackage.id,
      packageName: coinPackage.name,
      baseCoins,
      bonusCoins,
      coinsCredited: totalCoins,
      totalCoins,
      priceInr: Math.max(0, coinPackage.priceInr),
      isSimulated: true,
      completedAt: nowMs,
      message: `Demo payment completed — added ${totalCoins} stars (no real money charged).`,
    };
  }
}

/**
 * Placeholder stub for future Razorpay integration.
 * Intentionally rejects until server-side Razorpay order & webhook verification are added.
 */
export class RazorpayStubPaymentProvider implements PaymentProvider {
  readonly id: PaymentProviderType = 'razorpay_stub';
  readonly providerId: PaymentProviderType = 'razorpay_stub';
  readonly displayName = 'Razorpay Gateway (Coming Soon)';
  readonly isSimulated = false;

  async completeCoinPackagePurchase(
    _coinPackage: CoinPackage,
    _userId: string
  ): Promise<CoinCheckoutReceipt> {
    throw new Error(
      'Razorpay gateway is not yet configured. Use Demo payments (MockPaymentProvider) during testing.'
    );
  }
}

export const mockPaymentProvider = new MockPaymentProvider();
export const razorpayStubPaymentProvider = new RazorpayStubPaymentProvider();

export function getPaymentProvider(type: PaymentProviderType = 'mock'): PaymentProvider {
  if (type === 'razorpay_stub') return razorpayStubPaymentProvider;
  return mockPaymentProvider;
}
