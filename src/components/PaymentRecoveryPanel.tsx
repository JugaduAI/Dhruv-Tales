import { useState } from 'react';
import { fetchApiJson } from '../services/api/apiClient';

type Payment = {id:string; amount:number; currency:string; status:string; recorded:boolean};
type Result = {items?:Payment[]; more?:boolean; status?:string; stars?:number; recorded?:boolean};

export function PaymentRecoveryPanel({hindi}:{hindi:boolean}) {
  const tr=(en:string,hi:string)=>hindi?hi:en;
  const [items,setItems]=useState<Payment[]>([]);
  const [page,setPage]=useState(0);
  const [more,setMore]=useState(false);
  const [id,setId]=useState('');
  const [checked,setChecked]=useState('');
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const btn="rounded-xl border border-white/20 px-3 py-2 min-h-11 text-sm disabled:opacity-40";
  const label=(s:string)=>({
    refund_review:tr('Refund · manual review','रिफंड · जाँच करें'),
    credited:tr('Credited','जमा हो गया'),already_processed:tr('Already credited','पहले से जमा'),
    missing:tr('Captured · missing credit','भुगतान मिला · स्टार्स बाकी'),
    review:tr('Manual review required','जाँच ज़रूरी'),failed:tr('Failed','असफल'),
    pending:tr('Pending','लंबित'),captured:tr('Captured','भुगतान मिला'),
    authorized:tr('Authorized','अधिकृत')
  } as Record<string,string>)[s] || tr('Check details','विवरण जाँचें');
  async function run(action:'recent'|'inspect'|'recover',paymentId=id.trim(),next=page) {
    if(busy || (action==='recover' && (!checked || checked!==paymentId)))return;
    setBusy(true);setChecked('');setMessage('');
    try {
      const res=await fetchApiJson<Result>('/api/admin/payment-recovery',{
        method:'POST',timeoutMs:30000,headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action,paymentId,page:next,confirm:action==='recover'})
      });
      if(!res.ok||!res.data) throw new Error();
      const data=res.data;
      if(action==='recent'){
        setItems(data.items||[]);setPage(next);setMore(!!data.more);
        if(!data.items?.length)setMessage(tr('No payments on this page.','इस पृष्ठ पर भुगतान नहीं हैं।'));
      } else {
        setId(paymentId);
        if(data.status==='missing')setChecked(paymentId);
        setMessage(label(data.status||'')+(data.stars?' · '+data.stars+' ★':''));
        setItems(prev=>prev.map(p=>p.id===paymentId?{...p,status:data.status||p.status,recorded:!!data.recorded}:p));
      }
    } catch {
      setMessage(tr('Check unavailable. Refresh before retrying.','अभी जाँच उपलब्ध नहीं है। फिर से जाँचें।'));
    } finally {setBusy(false);}
  }
  return <section className="rounded-2xl bg-[#141418] border border-white/10 p-5 space-y-4">
    <h2 className="text-xl font-semibold">{tr('Payment recovery · Test Mode','भुगतान जाँच · टेस्ट मोड')}</h2>
    <p className="text-sm text-[#A39E93]">{tr('Check a Razorpay payment against the Star ledger. Refunds require manual review.','स्टार खाते से भुगतान मिलाएँ। रिफंड अलग से जाँचें।')}</p>
    <div className="flex flex-wrap gap-2">
      <button className={btn} disabled={busy} onClick={()=>run('recent','',0)}>{tr('Latest payments','हाल के भुगतान')}</button>
      <input className="min-w-0 rounded-xl px-3 bg-black/30 flex-1" aria-label="Razorpay payment ID" placeholder="pay_…" value={id}
        maxLength={80} disabled={busy} onChange={e=>{setId(e.target.value);setChecked('');setMessage('');}}/>
      <button className={btn} disabled={busy||!id.trim()} onClick={()=>run('inspect')}>{tr('Check','जाँचें')}</button>
    </div>
    <p role="status" className="text-[#E5A93C]">{busy?tr('Checking…','जाँच जारी है…'):message}</p>
    {checked && <button className={btn} disabled={busy} onClick={()=>run('recover',checked)}>
      {tr('Confirm missing test credit','बाकी टेस्ट स्टार्स जमा करें')} · {checked}
    </button>}
    {items.map(p=><button key={p.id} disabled={busy} className="w-full flex flex-wrap gap-2 justify-between text-sm py-3 border-t border-white/10"
      onClick={()=>run('inspect',p.id)}>
      <span>{p.id}</span><span>{p.currency} {(p.amount/100).toFixed(2)}</span><span>{label(p.status)}</span>
      <span>{p.recorded?tr('In ledger','खाते में है'):tr('No entry','खाते में नहीं है')}</span>
    </button>)}
    {(page>0||more)&&<div className="flex gap-2">
      <button className={btn} disabled={busy||page===0} onClick={()=>run('recent','',page-1)}>← {tr('Previous','पिछला')}</button>
      <button className={btn} disabled={busy||!more} onClick={()=>run('recent','',page+1)}>{tr('Next','अगला')} →</button>
    </div>}
  </section>;
}
