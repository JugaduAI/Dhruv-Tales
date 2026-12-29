import adminAdjustHandler from '../_handlers/coins-admin-adjust.js';
import adRewardHandler from '../_handlers/coins-ad-reward.js';
import pricingHandler from '../_handlers/coins-pricing.js';
import purchaseHandler from '../_handlers/coins-purchase.js';
import unlockHandler from '../_handlers/coins-unlock.js';
import walletHandler from '../_handlers/coins-wallet.js';
import { createDomainDispatcher } from '../_lib/actionDispatch.js';

export default createDomainDispatcher('coins', {
  'admin-adjust': adminAdjustHandler,
  'ad-reward': adRewardHandler,
  pricing: pricingHandler,
  purchase: purchaseHandler,
  unlock: unlockHandler,
  wallet: walletHandler,
});
