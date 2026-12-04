import type { CoinPackage, PaymentProviderType } from '../../src/types/index.js';

export const DEFAULT_COIN_PACKAGES: CoinPackage[] = [
  {
    id: 'pkg-starter-50',
    name: 'Starter Pouch',
    nameHi: 'स्टार्टर पैक',
    coins: 50,
    bonusCoins: 0,
    priceInr: 49,
    active: true,
    sortOrder: 1,
  },
  {
    id: 'pkg-storyteller-150',
    name: 'Storyteller Pack',
    nameHi: 'कथाकार पैक',
    coins: 150,
    bonusCoins: 25,
    priceInr: 129,
    active: true,
    sortOrder: 2,
  },
  {
    id: 'pkg-constellation-400',
    name: 'Constellation Chest',
    nameHi: 'नक्षत्र पैक',
    coins: 400,
    bonusCoins: 100,
    priceInr: 299,
    active: true,
    sortOrder: 3,
  },
  {
    id: 'pkg-patron-1000',
    name: 'Patron Vault',
    nameHi: 'संरक्षक वॉल्ट',
    coins: 1000,
    bonusCoins: 300,
    priceInr: 699,
    active: true,
    sortOrder: 4,
  },
];

export interface CoinCheckoutReceipt {
  provider: PaymentProviderType;
  receiptId: string;
  packageId: string;
  packageName: string;
  baseCoins: number;
  bonusCoins: number;
  coinsCredited: number;
  totalCoins: number;
  priceInr: number;
  isSimulated: boolean;
  completedAt: number;
  message: string;
}
