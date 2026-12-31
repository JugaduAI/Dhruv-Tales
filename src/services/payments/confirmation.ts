import type {CoinTransaction} from '../../types/index.js';

export function matchingPurchase(tx: CoinTransaction, uid:string, paymentId:string, stars:number) {
  return /^[a-zA-Z0-9_-]+$/.test(paymentId) && tx.id === 'rzp_' + paymentId &&
    tx.uid === uid && tx.type === 'purchase' && tx.amount === stars;
}

// Only wrap the verification request. Never replay order creation or checkout.
export async function confirmWithRetry<T extends {status:number; unreachable:boolean}>(
  confirm:()=>Promise<T>,
  wait:(ms:number)=>Promise<void> = ms => new Promise(resolve => setTimeout(resolve,ms))
):Promise<T> {
  let result = await confirm();
  for (const delay of [1000,2500]) {
    if (!result.unreachable && ![408,502,503,504].includes(result.status)) break;
    await wait(delay);
    result = await confirm();
  }
  return result;
}

// Keep historical Razorpay identifiers scoped to this provider. Future
// gateways must use their own exact order and payment matchers.
export function validGatewayOrder(id: string) {
  return id.startsWith('order_');
}
export function matchingOrder(tx: CoinTransaction, uid: string, orderId: string, stars: number) {
  return validGatewayOrder(orderId) && tx.orderId === orderId && tx.uid === uid &&
    tx.type === 'purchase' && tx.amount === stars && /^rzp_pay_[A-Za-z0-9]+$/.test(tx.id);
}
