import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'widget-accounts-'));
try {
  execFileSync('./node_modules/.bin/tsc', [process.env.WIDGET_ACCOUNTS_SOURCE ?? 'src/components/widgetAccounts.ts', '--outDir', dir, '--target', 'es2022', '--module', 'es2022', '--skipLibCheck']);
  const { brokerOffLabel, selectWidgetAccounts, activeClaudeIds, selectSmartAccounts, freshBroker, brokerActiveIds, claudeUsagePriority, brokerSwapLine, istTime, istWhen, emailName, CLAUDE_SLOT_IDS, claudeSlotNumber, limitOut, usableLeft, claudeSlotUsage, byReturn, handoffEligibility } = await import(`data:text/javascript;base64,${readFileSync(join(dir, 'widgetAccounts.js')).toString('base64')}`);
  const accounts = ['default', 'secondary', 'tertiary'].map(id => ({ id }));
  const ids = rows => rows.map(a => a.id);
  const now = Date.parse('2026-11-09T21:00:00Z');
  test('broker-off label says why broker data is hidden',()=>{
  assert.equal(brokerOffLabel(null, now), 'Broker status unreadable');
  assert.equal(brokerOffLabel({ available:false, reason:'Broker status absent' }, now), 'Broker not running');
  assert.equal(brokerOffLabel({ available:false, reason:'Broker process is not running' }, now), 'Broker not running');
  assert.equal(brokerOffLabel({ available:false, reason:'Broker disconnected or awaiting shell snapshot' }, now), 'Broker waiting for T3');
  assert.equal(brokerOffLabel({ available:false, reason:'Broker status expired or in the future' }, now), 'Broker stalled (no update for 2.5 min)');
  assert.equal(brokerOffLabel({ available:true, connected:true, generatedAt:new Date(now-200_000).toISOString() }, now), 'Broker stalled (no update for 2.5 min)');
  assert.equal(brokerOffLabel({ available:false, reason:'Malformed broker status' }, now), 'Broker status unreadable');
  });
  test('existing widget selection and smart refresh scenarios',()=>{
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
  const usage = [{id:'default',left5:70,left7:60,reset7:(now+24*3600_000)/1000}, {id:'secondary',left5:80,left7:80,reset7:(now+72*3600_000)/1000}, {id:'tertiary',left5:0,left7:90,reset5:(now+3600_000)/1000}];
  assert.deepEqual(claudeUsagePriority(usage,now),['default','secondary','tertiary']);
  assert.deepEqual(claudeUsagePriority([{...usage[0],left7:9},usage[1]],now),['secondary','default']);
  const broker={available:true,connected:true,generatedAt:new Date(now).toISOString(),accounts:accounts.map((a,i)=>({switcherId:a.id,activeTurns:i===1?1:0,threads:i===1?2:0,rank:[2,1,null][i],limit:{state:i===2?'stopped':'available',until:i===2?new Date(now+3600_000).toISOString():null}})),recent:[],upcoming:[]};
  const input={accounts,count:2,now,activeIds:brokerActiveIds(broker),priorityIds:claudeUsagePriority(usage,now),usage,broker:freshBroker(broker,now)};
  const selected=selectSmartAccounts(input);
  assert.deepEqual(ids(selected.accounts),['secondary','default'],'active plus next Claude');
  assert.deepEqual(selected.limited.map(l=>l.account.id),['tertiary']);assert.equal(selected.limited[0].until,(now+3600_000)/1000);
  assert.equal(selectSmartAccounts({...input,count:1}).accounts.length,1,'one Codex plus two Claude is three slots');
  assert.equal(freshBroker(broker,now+150001),null);assert.equal(freshBroker(broker,now-1),null);
  const fallback=selectSmartAccounts({...input,activeIds:[],broker:freshBroker(broker,now+151000)});
  assert.deepEqual(ids(fallback.accounts),['default','secondary'],'stale broker uses usage ordering');
  const ordinary={accounts,count:2,now,activeIds:['default'],priorityIds:['secondary','tertiary']};
  const first=selectSmartAccounts(ordinary);
  const changed={...ordinary,priorityIds:['tertiary','secondary'],previous:first.state};
  const held=selectSmartAccounts(changed);assert.deepEqual(ids(held.accounts),['default','secondary']);
  const confirmed=selectSmartAccounts({...changed,previous:held.state});assert.deepEqual(ids(confirmed.accounts),['default','tertiary']);
  const reverted=selectSmartAccounts({...ordinary,previous:held.state});assert.deepEqual(ids(reverted.accounts),['default','secondary']);assert.equal(reverted.state.pending,null);
  const active=selectSmartAccounts({...changed,activeIds:['tertiary']});assert.deepEqual(ids(active.accounts),['tertiary','secondary'],'active change is immediate');
  const limited=selectSmartAccounts({...ordinary,previous:first.state,usage:[{id:'secondary',left5:0,reset5:(now+3600_000)/1000}]});assert.deepEqual(ids(limited.accounts),['default','tertiary'],'limit change is immediate');
  const activeLimited=selectSmartAccounts({...ordinary,usage:[{id:'default',left5:0}]});assert.deepEqual(ids(activeLimited.accounts),['secondary','tertiary'],'limited active yields its meter slot');
  assert.equal(istTime(now),'02:30');
  assert.match(brokerSwapLine({...broker,recent:[{at:new Date(now).toISOString(),kind:'moved',title:'Thread',from:'default',to:'tertiary'}]},now),/Moved 02:30 · Acct 1 → Acct 3 · Thread/);
  assert.equal(brokerSwapLine({...broker,upcoming:[{kind:'needs_click',title:'Thread',account:'default',at:null}]}),null,'needs-click is never shown');
  assert.equal(brokerSwapLine({...broker,upcoming:[{kind:'scheduled_resume',title:'Thread',account:'default',at:new Date(now+60_000).toISOString()}]},now),'Resume check 02:31');
  });
  const report = (extra={}) => ({available:true,connected:true,generatedAt:new Date(now).toISOString(),accounts:[],recent:[],upcoming:[],...extra});
  const move = (at=now,title='Implant planning and widget integration') => ({at:new Date(at).toISOString(),kind:'moved',title,from:'default',to:'tertiary'});
  test('needs-click never displaces a recent move or a scheduled resume',()=>{
    const click={kind:'needs_click',title:'Crew adapter · 1',account:'tertiary',at:null};
    assert.equal(brokerSwapLine(report({recent:[move(now)],upcoming:[click]}),now),'Moved 02:30 · Acct 1 → Acct 3 · Implant planning and widget integration');
    assert.equal(brokerSwapLine(report({recent:[move(now-3*86400_000)],upcoming:[click]}),now),null);
    assert.equal(brokerSwapLine(report({upcoming:[click,{kind:'scheduled_resume',title:'T',account:'default',at:new Date(now+60_000).toISOString()}]}),now),'Resume check 02:31');
  });
  test('a sixth Claude slot is listed, labelled and fits in the widget',()=>{
    assert.deepEqual([...CLAUDE_SLOT_IDS],['default','secondary','tertiary','quaternary','quinary','senary']);
    const four=CLAUDE_SLOT_IDS.map(id=>({id}));
    assert.deepEqual(ids(selectWidgetAccounts(four,'active',4,[],['quaternary'])),['quaternary','default','secondary','tertiary']);
    assert.equal(selectWidgetAccounts(four,'active',9,[],[]).length,6);
  });
  test('added Claude slots keep their own number and the widget holds them all',()=>{
    assert.deepEqual(['default','senary','account-7','account-12','account-07','account-6','account-100','x',null].map(claudeSlotNumber),[1,6,7,12,null,null,null,null,null]);
    const eight=[...CLAUDE_SLOT_IDS,'account-7','account-8'].map(id=>({id}));
    assert.deepEqual(ids(selectWidgetAccounts(eight,'active',8,[],['account-8'])).slice(0,2),['account-8','default']);
    assert.equal(selectWidgetAccounts(eight,'active',8,[],[]).length,8);
    assert.equal(brokerSwapLine(report({recent:[{...move(now,'T'),from:'senary',to:'account-7'}]}),now),'Moved 02:30 · Acct 6 → Acct 7 · T');
    assert.equal(brokerSwapLine(report({recent:[{...move(now,'T'),from:'tertiary',to:'quaternary'}]}),now),'Moved 02:30 · Acct 3 → Acct 4 · T');
  });
  test('moves use account names when known, and later-day times carry the day',()=>{
    assert.equal(brokerSwapLine(report({recent:[move(now,'T')]}),now,{default:'ic45485',tertiary:'lightlab'}),'Moved 02:30 · ic45485 → lightlab · T');
    assert.equal(istWhen(now,now),'02:30');
    assert.match(istWhen(now+2*86400_000,now),/^[A-Z][a-z]{2} 02:30$/);
    assert.match(istWhen(now+9*86400_000,now),/^\d{1,2} [A-Z][a-z]{2} 02:30$/);
    assert.equal(istWhen(null,now),'unknown');
    assert.equal(emailName('lab.user@example.com'),'lab.user');assert.equal(emailName(null),null);
  });
  test('r2 S4 old history yields to the soonest future wake and then expires',()=>{
    const status=report({recent:[move(now-3*86400_000)],upcoming:[{kind:'scheduled_resume',title:'Later',account:'default',at:new Date(now+7200_000).toISOString()},{kind:'scheduled_resume',title:'Soonest',account:'secondary',at:new Date(now+3600_000).toISOString()}]});
    assert.equal(brokerSwapLine(status,now),'Resume check 03:30');
    assert.equal(brokerSwapLine({...status,upcoming:[]},now),null);
  });
  test('r2 S4 ignores scheduled recent rows in favor of their wake time',()=>{
    assert.equal(brokerSwapLine(report({recent:[{at:new Date(now).toISOString(),kind:'scheduled',title:'Thread',from:null,to:null}],upcoming:[{kind:'scheduled_resume',title:'Thread',account:'default',at:new Date(now+3600_000).toISOString()}]}),now),'Resume check 03:30');
  });
  test('r2 S5 full recognizable title follows time and account route',()=>{
    const title='Implant planning and widget integration across all accounts';
    assert.equal(brokerSwapLine(report({recent:[move(now,title)]}),now),`Moved 02:30 · Acct 1 → Acct 3 · ${title}`);
  });
  test('r2 S6 expired quota readings immediately give their slots back',()=>{
    const opts={accounts,count:2,activeIds:['default'],priorityIds:['secondary','tertiary'],now};
    const blocked={id:'secondary',left5:0,left7:80,reset5:(now+1000)/1000};
    const before=selectSmartAccounts({...opts,usage:[blocked]});assert.deepEqual(ids(before.accounts),['default','tertiary']);
    const after=selectSmartAccounts({...opts,now:now+1000,usage:[blocked],previous:before.state});
    assert.deepEqual(ids(after.accounts),['default','secondary']);assert.equal(after.limited.length,0);
    const mixed=selectSmartAccounts({...opts,usage:[{id:'secondary',left5:0,reset5:(now-3600_000)/1000,left7:0,reset7:(now+3600_000)/1000}]});
    assert.equal(mixed.limited[0].until,(now+3600_000)/1000);
    assert.equal(selectSmartAccounts({...opts,usage:[{id:'secondary',left5:0}]}).limited.length,1,'unknown reset still blocks');
    const stopped=report({accounts:[{switcherId:'secondary',rank:null,limit:{state:'stopped',until:new Date(now-1000).toISOString()}}]});
    assert.equal(selectSmartAccounts({...opts,broker:stopped,usage:[{...blocked,reset5:(now-1000)/1000}]}).limited.length,1,'broker stops still require the broker fresh-after-reset policy');
  });
  test('r2 S7 usage priority fills absent and partial broker rankings',()=>{
    const opts={accounts,count:2,activeIds:[],priorityIds:['tertiary','secondary','default'],now};
    const unranked=accounts.map(a=>({switcherId:a.id,rank:null,limit:{state:'available',until:null}}));
    assert.deepEqual(ids(selectSmartAccounts({...opts,broker:report({accounts:unranked})}).accounts),['tertiary','secondary']);
    assert.deepEqual(ids(selectSmartAccounts({...opts,count:3,broker:report({accounts:unranked.map(a=>({...a,rank:a.switcherId==='secondary'?1:null}))})}).accounts),['secondary','tertiary','default']);
  });
  test('weekly limits: which limit is out, usable headroom and soonest-back order',()=>{
    const h=3600_000, s=t=>t/1000;
    assert.deepEqual(limitOut({left5:100,left7:0,reset7:s(now+90*h)},now),{kind:'7d',until:s(now+90*h)},'weekly out even with a full 5h window');
    assert.deepEqual(limitOut({left5:0,left7:40,reset5:s(now+h)},now),{kind:'5h',until:s(now+h)});
    assert.equal(limitOut({left5:0,left7:1,reset5:s(now+h),reset7:s(now+50*h)},now).kind,'7d','weekly outranks 5h; 1% weekly counts as spent');
    assert.equal(limitOut({left5:0,left7:1,reset5:s(now+h),reset7:s(now+50*h)},now).until,s(now+50*h),'back when the later limit resets');
    assert.equal(limitOut({left5:100,left7:0,reset7:s(now-h)},now),null,'a passed weekly reset is not out');
    assert.equal(usableLeft({left5:100,left7:0,reset7:s(now+90*h)},now),0,'out for the week adds nothing to the pool');
    assert.equal(usableLeft({left5:90,left7:20,reset7:s(now+90*h)},now),20,'5h headroom capped by weekly');
    assert.equal(usableLeft({left5:3,left7:0,reset5:s(now-h),reset7:s(now-h)},now),100,'both windows reset since the reading');
    const u=claudeSlotUsage('x',{windows:[{label:'Session · 5 hours',used_percent:10,resets_at:new Date(now+h).toISOString()},{label:'Weekly · all models',used_percent:100,resets_at:new Date(now+30*h).toISOString()},{label:'Weekly · Fable',used_percent:5}]});
    assert.deepEqual(u,{id:'x',left5:90,left7:0,reset5:s(now+h),reset7:s(now+30*h)});
    const accts=['a','b','c','d'].map(id=>({id}));
    const r=selectSmartAccounts({accounts:accts,count:4,activeIds:[],priorityIds:[],now,usage:[
      {id:'a',left5:100,left7:0,reset7:s(now+80*h)},{id:'b',left5:0,left7:50,reset5:s(now+2*h)},{id:'c',left5:100,left7:0},{id:'d',left5:80,left7:80}]});
    assert.deepEqual(r.limited.map(l=>[l.account.id,l.kind]),[['b','5h'],['a','7d'],['c','7d']],'soonest back first, unknown last');
    assert.deepEqual(ids(r.accounts),['d']);
    assert.deepEqual([{until:null},{until:5},{until:2}].sort(byReturn),[{until:2},{until:5},{until:null}]);
  });
  test('r2 N2 upcoming text skips past wakes and does not promise a destination',()=>{
    const status=report({upcoming:[{kind:'scheduled_resume',title:'Past',account:'default',at:new Date(now-1000).toISOString()},{kind:'scheduled_resume',title:'Future',account:'tertiary',at:new Date(now+60_000).toISOString()}]});
    assert.equal(brokerSwapLine(status,now),'Resume check 02:31');
    assert.equal(brokerSwapLine({...status,upcoming:status.upcoming.slice(0,1)},now),null);
  });
  test('handoff eligibility: weekly-exhausted, failed sign-in and 5h-spent accounts are never eligible (screenshot 21 Nov)',()=>{
    const h=3600, S=t=>Math.round(t/1000), nowS=S(now), win=(u5,u7,r5,r7)=>claudeSlotUsage('x',{windows:[{label:'Session (5h)',used_percent:u5,resets_at:r5},{label:'Weekly · all models',used_percent:u7,resets_at:r7}]});
    const iso=sec=>new Date(sec*1000).toISOString();
    const ok=handoffEligibility({hasUsage:true,usage:win(0,10,iso(nowS+3*h),iso(nowS+90*h))},now);
    assert.deepEqual([ok.eligible,ok.label,ok.tone],[true,'Eligible','ok']); assert.equal(ok.usable,90,'bar shows weekly-capped headroom');
    const wk=handoffEligibility({hasUsage:true,usage:win(0,100,iso(nowS+2*h),iso(nowS+90*h))},now);
    assert.equal(wk.eligible,false,'5h window 100% left but the weekly limit is spent'); assert.match(wk.label,/^Out for the week · back /); assert.equal(wk.tone,'bad'); assert.equal(wk.usable,0);
    const five=handoffEligibility({hasUsage:true,usage:win(100,10,iso(nowS+h),iso(nowS+90*h))},now);
    assert.equal(five.eligible,false); assert.match(five.label,/^5h limit · back /);
    const low=handoffEligibility({hasUsage:true,usage:win(95,10,iso(nowS+h),iso(nowS+90*h))},now);
    assert.deepEqual([low.eligible,low.label],[false,'Below threshold']);
    const bad=handoffEligibility({hasUsage:true,usage:win(0,10,iso(nowS+h),iso(nowS+90*h)),loginError:'Claude sign-in timed out after 10 minutes.'},now);
    assert.deepEqual([bad.eligible,bad.label,bad.tone],[false,'Sign-in failed','bad'],'a failed sign-in is not a candidate even with an old reading');
    assert.deepEqual(handoffEligibility({hasUsage:false,usage:undefined},now),{tone:'warn',label:'Sign in',usable:0,eligible:false});
    assert.equal(handoffEligibility({hasUsage:true,usage:win(0,10,iso(nowS+h),iso(nowS+90*h)),signingIn:true},now).eligible,false);
    const back=handoffEligibility({hasUsage:true,usage:win(0,100,iso(nowS-h),iso(nowS-h))},now);
    assert.equal(back.eligible,true,'a weekly reset that has passed makes the account eligible again');
  });
} finally { rmSync(dir, { recursive: true, force: true }); }
