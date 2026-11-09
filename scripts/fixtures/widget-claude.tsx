// Synthetic data only. Run with Vite for visual review of the real components.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PrimingMonitor } from '../../src/components/PrimingMonitor';
import { ClaudeUsage } from '../../src/components/ClaudeUsage';
import { QuotaOverlay } from '../../src/components/QuotaOverlay';
import { WidgetSettings, DEFAULT_WIDGET } from '../../src/components/WidgetSettings';
import '../../src/App.css';
import '../../src/components/Settings.css';
const reset = new Date(Date.now() + 3.5 * 3600_000).toISOString();
const week = new Date(Date.now() + 4.5 * 86400_000).toISOString();
const account = { id: 'demo', name: 'Example account', widget_number: 2, cached_quota: {five_hour_left: 68, weekly_left: 82, five_hour_reset_at: Date.parse(reset)/1000, weekly_reset_at: Date.parse(week)/1000} };
const accounts = [account, { ...account, id: 'demo2', name: 'Second Codex', widget_number: 3 }, { ...account, id: 'demo3', name: 'Third Codex', widget_number: 4 }];
let options = { ...DEFAULT_WIDGET, show_claude: true, show_fable: true };
let unavailable = false;
const fixture = { secondUnavailable: new URLSearchParams(location.search).has('missing'), failAll: false, calls: [] as {command:string;accountId?:string}[] };
(window as unknown as {claudeFixture: typeof fixture}).claudeFixture = fixture;
let nextCallback = 1;
const callbacks = new Map<number, (event: unknown) => void>();
const listeners = new Map<number, {event:string;handler:number}>();
function emit(event: string) {
 for (const [id, listener] of listeners) if (listener.event === event) callbacks.get(listener.handler)?.({event,id,payload:null});
}
// @ts-expect-error Synthetic bridge for previewing the production components.
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {unregisterListener: (_event: string, id: number) => listeners.delete(id)};
// @ts-expect-error Synthetic bridge for previewing the production components.
window.__TAURI_INTERNALS__ = {
 metadata: {currentWindow:{label:'main'},currentWebview:{label:'main'}},
 transformCallback: (callback: (event: unknown) => void) => {const id=nextCallback++;callbacks.set(id,callback);return id;},
 unregisterCallback: (id:number) => callbacks.delete(id),
 invoke: async (command: string, args?: {accountId?:string;event?:string;handler?:number;eventId?:number}) => {
  fixture.calls.push({command,accountId:args?.accountId});
  switch(command) {
    case 'plugin:event|listen': {const id=nextCallback++;listeners.set(id,{event:args!.event!,handler:args!.handler!});return id;}
    case 'plugin:event|unlisten': listeners.delete(args!.eventId!);return null;
    case 'plugin:event|emit': emit(args!.event!);return null;
    case 'get_claude_handoff_settings': return {enabled:true};
    case 'set_claude_handoff_enabled': return null;
    case 'get_claude_t3_status': return {connected:true,profiles:[{id:'default',selected_threads:0,active_threads:0},{id:'secondary',selected_threads:1,active_threads:1}]};
    case 'get_claude_accounts': return [{id:'default',label:'Account 1',config_dir:'/example/.claude'},{id:'secondary',label:'Account 2',config_dir:'/example/.codex-switcher/claude-accounts/secondary'},{id:'tertiary',label:'Account 3',config_dir:'/example/.codex-switcher/claude-accounts/tertiary'}];
    case 'start_claude_login': await new Promise(resolve=>setTimeout(resolve,100));fixture.secondUnavailable=false;emit('claude-accounts-updated');return null;
    case 'copy_to_clipboard': return null;
    case 'get_claude_usage':
      if(fixture.failAll||unavailable) throw 'Claude usage is temporarily unreachable';
      if(args?.accountId==='secondary'&&fixture.secondUnavailable) throw 'No local Claude Code login';
      return {account:args?.accountId==='secondary'?'second@example.com':'example@company.com',plan:'team',rate_limit_tier:'default_raven',updated_at:new Date().toISOString(),windows:[{label:'Session · 5 hours',used_percent:8,resets_at:reset},{label:'Weekly · all models',used_percent:45,resets_at:week},{label:'Weekly · Fable',used_percent:0,resets_at:week,weekly_allowance_percent:50}]};
    case 'get_priming_monitor': return {monitor:{last_check_at:new Date().toISOString(),owner:'primary_pc',events:[]},local_owner:false,claude_local_owner:true,mode:'off',accounts:[],claude_accounts:[{profile_id:'default',label:'Claude Account 1',account:'first@example.com',enabled:true,status:'watching',last_check_at:new Date().toISOString(),last_success_at:null,last_error:null,reset_at:reset},{profile_id:'secondary',label:'Claude Account 2',account:'second@example.com',enabled:true,status:'success',last_check_at:new Date().toISOString(),last_success_at:new Date().toISOString(),last_error:null,reset_at:reset}]};
    case 'get_accounts': return accounts;
    case 'get_current_account_id': return 'demo';
    case 'get_proxy_status': return {is_running:true};
    case 'get_token_history': return [];
    case 'get_sync_status': return {};
    case 'get_two_pc_status': return {local:{last_served:{key:'demo'},last_request_at:Date.now()/1000}};
    case 'get_settings': return {widget:options};
    default: return 1;
  }
 }
};
function Preview() {
 const [settings,setSettings] = useState(options);
 return <main style={{padding:24,maxWidth:1120,margin:'auto',color:'#eee'}}>
 <h2>Widget &amp; Claude limits · synthetic preview</h2>
 <ClaudeUsage />
 <div style={{display:'flex',gap:24,alignItems:'start',marginTop:24,flexWrap:'wrap'}}><div style={{width:260}}><h3>Floating widget content</h3><QuotaOverlay embedded /><p style={{fontSize:12,color:'#aaa'}}>Uses the same widget component and Claude meters.</p></div>
 <div style={{flex:1,minWidth:320}}><WidgetSettings accounts={accounts} value={settings} onChange={value=>{options=value;setSettings(value);emit('settings-updated');}} /></div></div>
 <PrimingMonitor />
 <button onClick={()=>{unavailable=!unavailable;}}>Toggle simulated network failure, then Refresh</button>
 </main>;
}
createRoot(document.getElementById('root')!).render(<Preview />);
