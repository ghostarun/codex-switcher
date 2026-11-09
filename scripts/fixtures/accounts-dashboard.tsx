// Synthetic data only. Run with Vite for visual review of the real components.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PrimingMonitor } from '../../src/components/PrimingMonitor';
import { AccountOverview } from '../../src/components/AccountOverview';
import { AccountList } from '../../src/components/AccountList';
import { TwoPcActivity } from '../../src/components/TwoPcActivity';
import { ClaudeUsage } from '../../src/components/ClaudeUsage';
import { QuotaOverlay } from '../../src/components/QuotaOverlay';
import { WidgetSettings, DEFAULT_WIDGET } from '../../src/components/WidgetSettings';
import '../../src/App.css';
import '../../src/components/AccountsDashboard.css';
import '../../src/components/Settings.css';
const reset = new Date(Date.now() + 3.5 * 3600_000).toISOString();
const week = new Date(Date.now() + 4.5 * 86400_000).toISOString();
const account = { id: 'demo', name: 'Example account', widget_number: 2, cached_quota: {five_hour_left: 68, weekly_left: 82, five_hour_reset_at: Date.parse(reset)/1000, weekly_reset_at: Date.parse(week)/1000} };
let options = { ...DEFAULT_WIDGET, show_claude: true };
let unavailable = false;
// @ts-expect-error Dev fixture replaces the native bridge with synthetic responses.
window.__TAURI_INTERNALS__ = { metadata: { currentWindow: {label:'main'}, currentWebview: {label:'main'} }, transformCallback: () => 1, unregisterCallback: () => {}, invoke: async (command: string) => {
  switch(command) {
    case 'get_priming_monitor': return {monitor:{last_check_at:new Date().toISOString(),owner:'this_pc',events:[{at:new Date().toISOString(),account:'example@company.com',status:'recovered',message:'Access token renewed automatically; quota checks resumed.'}]},claude:{account:'example@company.com',enabled:true,status:'watching',last_check_at:new Date().toISOString(),last_success_at:null,last_error:null,reset_at:reset},local_owner:true,mode:'off',accounts:[{id:'demo',name:'example@company.com',blocked:false,reset_at:Date.parse(reset)/1000,priming:{five_hour_enabled:true,last_success_at:new Date().toISOString(),last_error:null}}]};
    case 'get_next_account_options': return {candidates:[{id:'backup',name:'backup@example.com',override_allowed:true}],override_id:null};
    case 'get_claude_usage': if(unavailable) throw 'Claude usage is temporarily unreachable'; return {account:'example@company.com',plan:'team',rate_limit_tier:'default_raven',updated_at:new Date().toISOString(), windows:[{label:'Session · 5 hours',used_percent:8,resets_at:reset},{label:'Weekly · all models',used_percent:45,resets_at:week},{label:'Weekly · Fable',used_percent:0,resets_at:week,weekly_allowance_percent:50}]};
    case 'get_accounts': return [account];
    case 'get_current_account_id': return 'demo';
    case 'get_proxy_status': return {is_running:true};
    case 'get_token_history': return [];
    case 'get_sync_status': return {};
    case 'get_two_pc_status': return {enabled:true,local:{name:'Legion',ip:'100.95.7.78',proxy_running:true,live_accounts:[],selected:{name:'example@company.com'},switcher_version:'0.7.17'},peer_online:true,peer:{name:'ThinkStation',ip:'100.104.44.67',proxy_running:true,live_accounts:[],selected:{name:'backup@example.com'},switcher_version:'0.7.17'}};
    case 'get_settings': return {widget:options};
    default: return 1;
  }
}};
function Preview() {
 const sample:any = { ...account, name:'example@company.com', kind:'chatgpt_oauth', auth_json:{}, is_logged_out:false, keepalive:{}, window_priming:{}, cached_quota:{...account.cached_quota,plan_type:'plus',is_valid_for_cli:true} };
 return <div className="app" data-theme="dark" data-palette="obsidian"><header className="app-header"><h2>Codex Switcher</h2><nav className="header-nav"><button className="nav-item active">Accounts</button><button className="nav-item">Proxy</button><button className="nav-item">Statistics</button><button className="nav-item">Settings</button></nav><button className="btn btn-primary">+ Add Account</button></header><main className="app-main"><AccountOverview/><section className="provider-section codex-section"><header className="provider-heading"><div><h2>Codex</h2><p>Subscription accounts · remaining quota</p></div></header><AccountList accounts={[sample]} currentId="demo" settings={{} as any} onSwitch={()=>{}} onDelete={()=>{}} onUpdateAccount={async()=>{}} onUpdateSettings={()=>{}} /></section><ClaudeUsage/><TwoPcActivity/><PrimingMonitor/></main></div>;
}
createRoot(document.getElementById('root')!).render(<Preview />);
