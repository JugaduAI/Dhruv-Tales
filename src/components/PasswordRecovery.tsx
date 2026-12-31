import React, { useRef, useState } from 'react';
import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { useLanguage } from '../hooks/useLanguage';

// The recovery prompt follows a Supabase auth event, never a URL flag.
export function PasswordRecovery({uid,onDone}:{uid:string;onDone:()=>void}) {
  const {lang} = useLanguage();
  const tr = (en:string,hi:string) => lang === 'hi' ? hi : en;
  const [busy,setBusy] = useState(false);
  const lock = useRef(false);
  const [error,setError] = useState('');
  async function submit(event:React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (lock.current || !isSupabaseConfigured) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const password = String(data.get('password') ?? '');
    if (password.length < 6 || password !== data.get('confirm')) {
      setError(tr('Enter the same password twice, at least six characters.','कम से कम छह अक्षरों का एक ही पासवर्ड दोनों बार लिखें।'));
      return;
    }
    lock.current = true;
    setBusy(true);
    try {
      const current = await supabase.auth.getUser();
      if (current.error || current.data.user?.id !== uid) throw Error();
      const result = await supabase.auth.updateUser({password});
      if (result.error || result.data.user?.id !== uid) throw Error();
      form.reset();
      onDone();
    } catch {
      setError(tr('Password not updated. Try a stronger password or request a fresh link.','पासवर्ड नहीं बदला। अधिक सुरक्षित पासवर्ड या नया लिंक आज़माएँ।'));
    } finally {
      setBusy(false);
      lock.current=false;
    }
  }
  return <form onSubmit={submit} className="rounded-2xl bg-[#141418] border border-white/10 p-5 space-y-3">
    <h2 className="font-semibold">{tr('Choose a new password','नया पासवर्ड चुनें')}</h2>
    {['password','confirm'].map((name,index)=><label key={name} className="block text-sm">
      {index ? tr('Confirm password','पासवर्ड दोहराएँ') : tr('New password','नया पासवर्ड')}
      <input type="password" autoComplete="new-password" name={name} required minLength={6}
        className="mt-1 block w-full rounded-xl bg-black/30 p-3" />
    </label>)}
    {error && <p role="alert" className="text-rose-300">{error}</p>}
    <button disabled={busy} className="min-h-11 rounded-xl bg-[#E5A93C] text-black px-4">{tr('Save password','पासवर्ड बदलें')}</button>
  </form>;
}
