import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
type Preview = { candidates: {id: string; name: string; override_allowed: boolean}[]; override_id: string | null };
export function AccountOverview() {
 const [preview,setPreview] = useState<Preview | null>(null);
 const [error,setError] = useState('');
 const [busy,setBusy] = useState(false);
 const refresh = async () => { try {setPreview(await invoke<Preview>('get_next_account_options'));} catch(e) {setError(String(e));} };
 useEffect(()=>{void refresh();const timer=setInterval(refresh,10000);const event=listen('accounts-updated',refresh);return()=>{clearInterval(timer);void event.then(f=>f());};},[]);
 const choose = async (id:string) => {setBusy(true);try{await invoke('set_next_account_override',{id:id||null});setError('');await refresh();}catch(e){setError(String(e));}finally{setBusy(false);}};
 const next=preview?.candidates[0];
 return <section className="next-account" aria-label="Next automatic account switch"><div><span className="eyebrow">NEXT AUTOMATIC SWITCH</span><h2>{next?.name ?? (preview ? 'No eligible account available' : 'Checking accounts…')}</h2><p>{preview?.override_id && next?.id===preview.override_id ? 'Your override · rechecked before every switch' : 'Automatic · reset-aware priority and Two-PC separation'}</p></div><label>Next account<select aria-label="Next account preference" value={preview?.override_id && preview.candidates.some(c=>c.id===preview.override_id&&c.override_allowed)?preview.override_id:''} disabled={busy||!preview} onChange={e=>void choose(e.target.value)}><option value="">Automatic selection</option>{preview?.candidates.map(c=><option key={c.id} value={c.id} disabled={!c.override_allowed}>{c.name}{!c.override_allowed?' · unavailable for override':''}</option>)}</select><small>Depleted, invalid, unverified, and peer-reserved accounts cannot be chosen.</small></label>{error&&<p role="alert">{error}</p>}</section>;
}
