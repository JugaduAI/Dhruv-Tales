// Shared validation of the JSON returned by the existing wallet RPCs.
type Row = Record<string,unknown>;
function row(v:unknown): v is Row {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function validWallet(v:unknown, uid:string): v is Row {
  return row(v) && v.uid === uid && typeof v.balance === 'number' &&
    Number.isSafeInteger(v.balance) && v.balance >= 0;
}
export function confirmedCredit(r:unknown, uid:string, stars:number, paymentId:string) {
  if (!row(r) || !validWallet(r.wallet,uid) || !row(r.transaction)) return false;
  const tx = r.transaction;
  return (r.status === 'credited' || r.status === 'already_processed') &&
    tx.uid === uid && tx.type === 'purchase' && tx.amount === stars &&
    tx.id === 'rzp_' + paymentId && (r.status === 'already_processed' || tx.balanceAfter === r.wallet.balance);
}
export function validUnlockResult(r:unknown, uid:string, episode:string) {
  if (!row(r)) return false;
  if (r.status === 'episode_not_found' || r.status === 'invalid_request') return true;
  const price = r.effectivePrice;
  if (typeof price !== 'number' || !Number.isSafeInteger(price) || price < 0) return false;
  if (r.status === 'insufficient_balance') {
    const balance = r.currentBalance;
    return typeof balance === 'number' && Number.isSafeInteger(balance) &&
      balance >= 0 && balance < price && r.shortfall === price - balance;
  }
  if (!validWallet(r.wallet,uid)) return false;
  if (r.status === 'free_episode') return price === 0;
  const u = r.unlock;
  if (!row(u) || u.uid !== uid || u.episodeId !== episode || !u.id) return false;
  if (r.status === 'already_unlocked') return true;
  const tx = r.transaction;
  return r.status === 'unlocked' && price > 0 && u.pricePaidCoins === price &&
    row(tx) && tx.uid === uid && tx.type === 'spend' && tx.episodeId === episode &&
    typeof tx.id === 'string' && tx.id.length > 0 && tx.id === u.transactionId &&
    tx.amount === -price && tx.balanceAfter === r.wallet.balance;
}
