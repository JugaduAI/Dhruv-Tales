import adminAdjustHandler from '../_handlers/coins-admin-adjust.js';
import pricingHandler from '../_handlers/coins-pricing.js';
import unlockHandler from '../_handlers/coins-unlock.js';
import walletHandler from '../_handlers/coins-wallet.js';
import { createDomainDispatcher } from '../_lib/actionDispatch.js';

export default createDomainDispatcher('coins', {
  'admin-adjust': adminAdjustHandler,
  pricing: pricingHandler,
  unlock: unlockHandler,
  wallet: walletHandler,
});
