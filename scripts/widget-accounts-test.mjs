import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'widget-accounts-'));
try {
  execFileSync('./node_modules/.bin/tsc', ['src/components/widgetAccounts.ts', '--outDir', dir, '--target', 'es2022', '--module', 'es2022', '--skipLibCheck']);
  const { selectWidgetAccounts, activeClaudeIds, selectSmartAccounts, freshBroker, brokerActiveIds, claudeUsagePriority, brokerSwapLine, istTime } = await import(`data:text/javascript;base64,${readFileSync(join(dir, 'widgetAccounts.js')).toString('base64')}`);
  const accounts = ['default', 'secondary', 'tertiary'].map(id => ({ id }));
  const ids = rows => rows.map(a => a.id);
  assert.deepEqual(ids(selectWidgetAccounts(accounts, 'active', 1, [], ['tertiary'])), ['tertiary']);
  assert.deepEqual(ids(selectWidgetAccounts(accounts, 'active', 1, [], ['secondary'])), ['secondary']);
  assert.deepEqual(ids(selectWidgetAccounts(accounts, 'selected', 3, ['tertiary', 'default', 'secondary'], ['secondary'])), ['tertiary', 'default', 'secondary']);
  assert.deepEqual(ids(selectWidgetAccounts(accounts, 'active', 3, [], ['tertiary', 'tertiary'])), ['tertiary', 'default', 'secondary']);
  assert.deepEqual(ids(selectWidgetAccounts(accounts, 'selected', 2, ['deleted', 'secondary', 'default'], [])), ['secondary', 'default']);
  assert.deepEqual(activeClaudeIds({ connected: true, profiles: [
    { id: 'default', active_threads: 0, selected_threads: 4 },
    { id: 'secondary', active_threads: 1, selected_threads: 1 },
    { id: 'tertiary', active_threads: 2, selected_threads: 2 },
  ] }), ['tertiary', 'secondary', 'default']);
  assert.deepEqual(activeClaudeIds({ connected: false, profiles: [{ id: 'tertiary', active_threads: 1, selected_threads: 1 }] }), []);
  assert.deepEqual(ids(selectWidgetAccounts(accounts, 'active', 1, [], [])), ['default']);
  assert.equal(selectWidgetAccounts(accounts, 'active', 3, [], []).length + selectWidgetAccounts(accounts, 'active', 3, [], []).length, 6);
  const now = Date.parse('2026-11-09T21:00:00Z');
  const usage = [{id:'default',left5:70,left7:60,reset7:(now+24*3600_000)/1000}, {id:'secondary',left5:80,left7:80,reset7:(now+72*3600_000)/1000}, {id:'tertiary',left5:0,left7:90,reset5:(now+3600_000)/1000}];
  assert.deepEqual(claudeUsagePriority(usage,now),['default','secondary','tertiary']);
  assert.deepEqual(claudeUsagePriority([{...usage[0],left7:9},usage[1]],now),['secondary','default']);
  const broker={available:true,connected:true,generatedAt:new Date(now).toISOString(),accounts:accounts.map((a,i)=>({switcherId:a.id,activeTurns:i===1?1:0,threads:i===1?2:0,rank:[2,1,null][i],limit:{state:i===2?'stopped':'available',until:i===2?new Date(now+3600_000).toISOString():null}})),recent:[],upcoming:[]};
  const input={accounts,count:2,activeIds:brokerActiveIds(broker),priorityIds:claudeUsagePriority(usage,now),usage,broker:freshBroker(broker,now)};
  const selected=selectSmartAccounts(input);
  assert.deepEqual(ids(selected.accounts),['secondary','default'],'active plus next Claude');
  assert.deepEqual(selected.limited.map(l=>l.account.id),['tertiary']);assert.equal(selected.limited[0].until,(now+3600_000)/1000);
  assert.equal(selectSmartAccounts({...input,count:1}).accounts.length,1,'one Codex plus two Claude is three slots');
  assert.equal(freshBroker(broker,now+150001),null);assert.equal(freshBroker(broker,now-1),null);
  const fallback=selectSmartAccounts({...input,activeIds:[],broker:freshBroker(broker,now+151000)});
  assert.deepEqual(ids(fallback.accounts),['default','secondary'],'stale broker uses usage ordering');
  const ordinary={accounts,count:2,activeIds:['default'],priorityIds:['secondary','tertiary']};
  const first=selectSmartAccounts(ordinary);
  const changed={...ordinary,priorityIds:['tertiary','secondary'],previous:first.state};
  const held=selectSmartAccounts(changed);assert.deepEqual(ids(held.accounts),['default','secondary']);
  const confirmed=selectSmartAccounts({...changed,previous:held.state});assert.deepEqual(ids(confirmed.accounts),['default','tertiary']);
  const reverted=selectSmartAccounts({...ordinary,previous:held.state});assert.deepEqual(ids(reverted.accounts),['default','secondary']);assert.equal(reverted.state.pending,null);
  const active=selectSmartAccounts({...changed,activeIds:['tertiary']});assert.deepEqual(ids(active.accounts),['tertiary','secondary'],'active change is immediate');
  const limited=selectSmartAccounts({...ordinary,previous:first.state,usage:[{id:'secondary',left5:0,reset5:1}]});assert.deepEqual(ids(limited.accounts),['default','tertiary'],'limit change is immediate');
  const activeLimited=selectSmartAccounts({...ordinary,usage:[{id:'default',left5:0}]});assert.deepEqual(ids(activeLimited.accounts),['secondary','tertiary'],'limited active yields its meter slot');
  assert.equal(istTime(now),'02:30');
  assert.match(brokerSwapLine({...broker,recent:[{at:new Date(now).toISOString(),kind:'moved',title:'Thread',from:'default',to:'tertiary'}]}),/Moved Thread: Acct 1 → Acct 3, 02:30/);
  assert.equal(brokerSwapLine({...broker,upcoming:[{kind:'needs_click',title:'Thread',account:'default',at:null}]}),'Needs your click: Thread');
  assert.equal(brokerSwapLine({...broker,upcoming:[{kind:'scheduled_resume',title:'Thread',account:'default',at:new Date(now).toISOString()}]}),'Resumes at 02:30 on Acct 1');
  console.log('Widget selection: legacy selection plus smart active/next, limits/chips, stale fallback, two-refresh confirmation, activity/limit exceptions, IST and swap-line assertions passed.');
} finally { rmSync(dir, { recursive: true, force: true }); }
