import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
type ClaudeState = {profile_id?:string;label?:string;account:string;enabled:boolean;status:string;last_check_at:string|null;last_success_at:string|null;last_error:string|null;reset_at:string|null};
type Data = {
 monitor: { last_check_at: string | null; owner: string; events: {at:string;account:string;status:string;message:string}[] };
 claude?: ClaudeState; claude_accounts?: ClaudeState[]; claude_local_owner?:boolean;
 local_owner:boolean; mode:string;
 accounts:{id:string;name:string;blocked:boolean;reset_at:number|null;priming:{five_hour_enabled:boolean;weekly_enabled:boolean;last_attempt_at:string|null;last_success_at:string|null;last_error:string|null}}[];
};
const when=(s:string|null)=>s?new Date(s).toLocaleString():'Not yet recorded';
export function PrimingMonitor() {
 const [data,setData]=useState<Data|null>(null),[error,setError]=useState('');
 useEffect(()=>{let mounted=true;const refresh=async()=>{try{const next=await invoke<Data>('get_priming_monitor');if(mounted){setData(next);setError('');}}catch(e){if(mounted)setError(String(e));}};void refresh();const timer=setInterval(refresh,10000);return()=>{mounted=false;clearInterval(timer);};},[]);
 const active=data?.accounts.filter(a=>a.priming.five_hour_enabled||a.priming.weekly_enabled).length??0;
 const claudeProfiles=data?.claude_accounts??(data?.claude?[data.claude]:[]);
 const age=data?.monitor.last_check_at?Date.now()-Date.parse(data.monitor.last_check_at):Infinity;
 return <section className="priming-monitor" aria-label="Priming watchdog monitor"><header><div><h3>Quota priming watchdog</h3><p>Starts eligible quota windows automatically · duplicate-request protection enabled</p></div><span className={age>10*60000?'monitor-warning':'monitor-good'}>{!data?'Loading…':data.local_owner?(age>10*60000?'Heartbeat overdue':'Codex · Running on this PC'):data.mode==='client'||data.mode==='solo'?'Codex · Managed by server':'Codex · Standby on this PC'}</span></header>
 {error&&<p role="alert">{error}</p>}
 {data&&<><p className="monitor-meta">{active} Codex accounts enabled · Last local check: {when(data.monitor.last_check_at)} · Active priming checks every minute; standby checks follow sync cadence.</p>
 <div className="priming-accounts">{data.accounts.map(a=><div key={a.id}><strong>{a.name}</strong><span>{a.blocked?'Account needs attention':a.priming.five_hour_enabled?'5-hour auto-prime':a.priming.weekly_enabled?'Weekly auto-prime':'Disabled'}</span><small>Last success: {when(a.priming.last_success_at)}{a.reset_at?` · Window reset: ${new Date(a.reset_at*1000).toLocaleTimeString()}`:''}</small>{a.priming.last_error&&<small className="monitor-warning">{a.priming.last_error}</small>}</div>)}</div>
 {claudeProfiles.length>0&&<><p className="monitor-meta">Claude profiles · {data.claude_local_owner?'Managed locally on this PC, independently of Codex pairing':'Managed by the configured server'}</p><div className="priming-accounts">{claudeProfiles.map((profile,index)=><div key={profile.profile_id??index}><strong>{profile.label??'Claude'} · {profile.account || 'Awaiting login / first check'}</strong><span>{profile.enabled?'5-hour auto-prime':'Disabled'} · {profile.status || 'Awaiting first check'}</span><small>Last check: {when(profile.last_check_at)} · Last success: {when(profile.last_success_at)}{profile.reset_at?` · Window reset: ${when(profile.reset_at)}`:''}</small>{profile.last_error&&<small className="monitor-warning">{profile.last_error}</small>}</div>)}</div></>}
 <details open={data.monitor.events.some(e=>['failed','auth_required','storage_error'].includes(e.status))}><summary>Recent local activity · {data.monitor.events.length} events</summary><div className="priming-events">{data.monitor.events.length?[...data.monitor.events].reverse().slice(0,30).map((e,i)=><div className="priming-event" key={`${e.at}-${i}`}><time>{new Date(e.at).toLocaleTimeString()}</time><span className={['failed','auth_required','storage_error','quota_error'].includes(e.status)?'monitor-warning':'monitor-good'}>{e.status.replace(/_/g,' ')}</span><div><strong>{e.account}</strong><p>{e.message}</p></div></div>):<p>No local activity recorded yet. Primary-PC activity is recorded on that PC.</p>}</div></details>
 <small>Automatic recovery renews expired access tokens and rechecks quota after failures. Uncertain requests are verified before retrying after cooldown. Revoked logins need re-login; this monitor never fabricates a repair.</small></>}
 </section>;
}
