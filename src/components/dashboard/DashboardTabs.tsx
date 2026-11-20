// Detail tabs under the account cards: Two-PC diagram, priming timeline, Claude handoff.
import { useState } from 'react';
import { BrokerPane, brokerTabCount } from './BrokerPane';
import { claudeSlotUsage, handoffEligibility } from '../widgetAccounts';
import { ago, countdown, eventTone, type ClaudeSlot, type PcNode, type PrimingData, type PrimingEvent, type T3Broker, type T3Status, type TwoPcStatus } from './dashboardData';

type Tab = 'pc' | 'prime' | 'handoff' | 'threads' | 'broker';
const DAY = 24 * 60 * 60_000;

type Props = {
  now: number;
  twoPc: TwoPcStatus | null; twoPcError: string | null;
  priming: PrimingData | null; primingError: string | null;
  claude: ClaudeSlot[]; t3: T3Status | null; broker: T3Broker | null;
  handoff: boolean | null; handoffError: string | null; onToggleHandoff: (enabled: boolean) => void | Promise<void>;
};

export function DashboardTabs(props: Props) {
  const [tab, setTab] = useState<Tab>(() => (localStorage.getItem('dashTab') as Tab) || 'pc');
  const choose = (t: Tab) => { setTab(t); localStorage.setItem('dashTab', t); };
  const rows = primingRows(props.priming, props.now);
  const issues = rows.filter(r => r.tone === 'bad').length;
  const running = props.broker?.available ? props.broker.accounts.reduce((n, a) => n + a.activeTurns, 0) : null;
  const live = props.twoPc?.enabled
    ? [props.twoPc.local, props.twoPc.peer].reduce((n, node) => n + (node?.live_accounts.reduce((s, a) => s + a.connections, 0) ?? 0), 0) : 0;

  return <section className="dash-tabs">
    <div className="dash-tabbar" role="tablist">
      <button role="tab" aria-selected={tab === 'pc'} className={tab === 'pc' ? 'on' : ''} onClick={() => choose('pc')}>⇄ Two-PC
        {props.twoPc?.enabled && <span className="cnt">{props.twoPc.peer_online ? `${live} live` : 'offline'}</span>}</button>
      <button role="tab" aria-selected={tab === 'prime'} className={tab === 'prime' ? 'on' : ''} onClick={() => choose('prime')}>⚡ Priming watchdog
        <span className={`cnt ${issues ? 'warn' : ''}`}>{issues ? `${issues} issue${issues > 1 ? 's' : ''}` : 'healthy'}</span></button>
      <button role="tab" aria-selected={tab === 'handoff'} className={tab === 'handoff' ? 'on' : ''} onClick={() => choose('handoff')}>✳ Claude handoff & T3 setup
        <span className="cnt">{props.handoff == null ? '…' : props.handoff ? 'on' : 'off'}</span></button>
      <button role="tab" aria-selected={tab === 'threads'} className={tab === 'threads' ? 'on' : ''} onClick={() => choose('threads')}>◎ T3 threads
        <span className="cnt">{running == null ? '…' : `${running} running`}</span></button>
      <button role="tab" aria-selected={tab === 'broker'} className={tab === 'broker' ? 'on' : ''} onClick={() => choose('broker')}>⇆ T3 broker
        {(() => { const c = brokerTabCount(props.broker, props.now); return <span className={`cnt ${c.warn ? 'warn' : ''}`}>{c.text}</span>; })()}</button>
    </div>
    <div className="dash-pane">
      {tab === 'pc' && <TwoPcPane status={props.twoPc} error={props.twoPcError} now={props.now} />}
      {tab === 'prime' && <PrimingPane data={props.priming} error={props.primingError} rows={rows} now={props.now} />}
      {tab === 'handoff' && <HandoffPane {...props} />}
      {tab === 'threads' && <ThreadsPane claude={props.claude} broker={props.broker} now={props.now} />}
      {tab === 'broker' && <BrokerPane claude={props.claude} broker={props.broker} now={props.now} />}
    </div>
  </section>;
}

// ---------------- T3 threads ----------------

// Which T3 thread is on which Claude account (T3's own picker only shows account names).
function ThreadsPane({ claude, broker, now }: { claude: ClaudeSlot[]; broker: T3Broker | null; now: number }) {
  if (!broker) return <p className="dash-sub">Loading…</p>;
  if (!broker.available) return <p className="dash-sub">T3 thread list unavailable: {broker.reason}. It needs the T3 account broker to be running.</p>;
  return <>
    <div className="dash-t3">
      {claude.map(slot => {
        const row = broker.accounts.find(a => a.switcherId === slot.account.id);
        const list = row?.threadList ?? [];
        const until = row?.limit.state === 'stopped' ? countdown(row.limit.until ? Date.parse(row.limit.until) : null, now) : null;
        return <div className={`dash-t3col ${row?.activeTurns ? 'run' : ''}`} key={slot.account.id}>
          <h4><span>{slot.account.label}</span>
            {row ? (row.activeTurns ? <span className="dash-b t3">{row.activeTurns} running</span> : <span className="dash-b">idle</span>) : <span className="dash-b warn">not in T3</span>}
            {until && <span className="dash-b bad">stopped · back in {until}</span>}
            <small>{slot.usage?.account ?? ''}</small></h4>
          {!row && <p className="dash-sub">Not added to T3 yet.</p>}
          {row && !list.length && <p className="dash-sub">No open threads.</p>}
          {list.map((t, i) => <div className="dash-th" key={`${i}-${t.title}`} title={t.title}>
            <span className={`dot ${t.active ? 'ok' : ''}`} />
            <span className="ti">{t.title}</span>
            <span className="meta">{t.active ? 'running' : ago(t.updatedAt, now)}{t.model ? ` · ${t.model.replace(/^claude-/, '')}` : ''}</span>
          </div>)}
          {row && row.threads > list.length && <p className="dash-sub">+{row.threads - list.length} more</p>}
        </div>;
      })}
    </div>
    <p className="dash-sub">Sub-agent threads are not listed. Updates about every 10 seconds; a thread stays on its account until it is moved.</p>
  </>;
}

// ---------------- Two-PC ----------------

function TwoPcPane({ status, error, now }: { status: TwoPcStatus | null; error: string | null; now: number }) {
  if (!status) return <p className="dash-sub">{error ?? 'Loading…'}</p>;
  if (!status.enabled) return <p className="dash-sub">Two-PC pairing is off. Configure it in Settings.</p>;
  return <>
    <div className="dash-pc">
      <PcCard node={status.local} local now={now} />
      <div className={`dash-link ${status.peer_online ? '' : 'down'}`}><span>{status.peer_online ? (status.sharing ? 'sharing an account' : 'separate accounts') : 'no contact'}</span></div>
      {status.peer ? <PcCard node={status.peer} now={now} /> : <div className="dash-node offline"><h4><span className="dot bad" />{status.peer_ip}</h4><div className="meta">{status.peer_online ? 'Activity unavailable' : 'Offline'}</div></div>}
    </div>
    {status.sharing && <p className="dash-sub warn">Both PCs share one account until another eligible account is available.</p>}
    {status.error && <p className="dash-sub bad" role="status">{status.error}</p>}
  </>;
}

function PcCard({ node, local, now }: { node: PcNode; local?: boolean; now: number }) {
  return <div className="dash-node">
    <h4><span className={`dot ${node.proxy_running ? 'ok' : 'bad'}`} />{node.name || (local ? 'This PC' : 'Other PC')}
      <span className="dash-b">{local ? 'This PC' : 'Peer'}</span>{node.primary && <span className="dash-b cur">Primary</span>}</h4>
    <div className="meta">{node.ip} · Switcher {node.switcher_version} · T3 {node.t3_version ?? 'not detected'}{node.proxy_running ? '' : ' · proxy stopped'}</div>
    <div className="dash-live">{node.live_accounts.length
      ? node.live_accounts.map(a => <span key={a.account.key} className="dash-livechip"><span className="dot ok" />{a.account.name.replace(/@.*/, '')} · {a.connections} live</span>)
      : <span className="dash-livechip idle">Idle · no live requests</span>}</div>
    <div className="dash-kv"><span>Selected <b>{node.selected?.name.replace(/@.*/, '') ?? 'none'}</b></span>
      <span>Last served <b>{node.last_request_at ? ago(new Date(node.last_request_at * 1000).toISOString(), now) : 'never'}</b></span></div>
  </div>;
}

// ---------------- Priming timeline ----------------

type Row = { key: string; name: string; tone: 'ok' | 'info' | 'bad' | 'warn' | 'dim'; state: string; title: string; next: string; events: PrimingEvent[]; window: [number, number] | null };

function primingRows(data: PrimingData | null, now: number): Row[] {
  if (!data) return [];
  const start = now - DAY;
  const recent = data.monitor.events.filter(e => Date.parse(e.at) >= start);
  const byName = (name: string) => recent.filter(e => e.account === name);
  const clip = (from: number, to: number): [number, number] | null => {
    const a = Math.max(from, start), b = Math.min(to, now);
    return b > a ? [a, b] : null;
  };
  const rowFor = (key: string, name: string, enabled: boolean, blocked: boolean, resetMs: number | null, lastError: string | null): Row => {
    const events = byName(name);
    const latest = events.slice(-1)[0];
    const latestTone = latest ? eventTone(latest.status) : null;
    // A stored last_error is often a deliberate skip (e.g. weekly quota at 0%), so it is a warning, not an issue.
    const tone = blocked || latestTone === 'bad' ? 'bad' : !enabled ? 'dim' : lastError && !latest ? 'warn' : 'ok';
    const state = blocked ? 'Needs attention' : latestTone === 'bad' ? latest!.status.replace(/_/g, ' ') : !enabled ? 'Disabled'
      : latest ? latest.status.replace(/_/g, ' ') : lastError ? (/skipping/i.test(lastError) ? 'Skipped' : 'Last attempt failed') : 'Enabled';
    const title = blocked ? 'Login is banned, logged out or invalid' : latest ? latest.message : lastError ?? '';
    const reset = resetMs && resetMs > now ? countdown(resetMs, now) : null;
    return { key, name, tone, state, title, events, next: reset ? `reset in ${reset}` : '', window: resetMs ? clip(resetMs - 5 * 3_600_000, resetMs) : null };
  };
  const rows: Row[] = data.accounts.map(a => rowFor(a.id, a.name, !!(a.priming?.five_hour_enabled || a.priming?.weekly_enabled || !a.priming), a.blocked,
    a.reset_at ? a.reset_at * 1000 : null, a.priming?.last_error ?? null));
  (data.claude_accounts ?? (data.claude ? [data.claude] : [])).forEach((p, i) => {
    const name = p.label ?? `Claude Account ${i + 1}`;
    rows.push(rowFor(p.profile_id ?? name, name, p.enabled, false, p.reset_at ? Date.parse(p.reset_at) : null, p.last_error));
  });
  // Events from sources that are not a listed account (for example the watchdog itself).
  const known = new Set(rows.map(r => r.name));
  [...new Set(recent.map(e => e.account))].filter(n => !known.has(n)).forEach(n => rows.push(rowFor(n, n, true, false, null, null)));
  return rows;
}

function PrimingPane({ data, error, rows, now }: { data: PrimingData | null; error: string | null; rows: Row[]; now: number }) {
  if (!data) return <p className="dash-sub">{error ?? 'Loading…'}</p>;
  const pos = (ms: number) => `${Math.max(0, Math.min(100, ((ms - (now - DAY)) / DAY) * 100))}%`;
  const owner = data.local_owner ? 'Running on this PC' : data.mode === 'client' || data.mode === 'solo' ? 'Managed by server' : 'Standby on this PC';
  // Collapse consecutive identical entries (files written before event merging was added).
  const all = data.monitor.events.reduce<PrimingEvent[]>((out, e) => {
    const last = out[out.length - 1];
    if (last && last.account === e.account && last.status === e.status) {
      out[out.length - 1] = { ...e, first_at: last.first_at ?? last.at, count: (last.count ?? 1) + (e.count ?? 1) };
    } else out.push(e);
    return out;
  }, []).reverse();
  return <>
    <div className="dash-prime-head"><span>{owner} · last check {ago(data.monitor.last_check_at, now)}</span>{error && <span className="bad">{error}</span>}</div>
    <div className="dash-axis"><span /><span /><div className="ticks"><span>−24h</span><span>−18h</span><span>−12h</span><span>−6h</span><span>now</span></div><span /></div>
    {rows.length === 0 && <p className="dash-sub">No accounts with priming.</p>}
    {rows.map(r => <div className="dash-prow" key={r.key}>
      <span className="who" title={r.name}><span className={`dot ${r.tone}`} /><span>{r.name}</span></span>
      <span className={`state ${r.tone}`} title={r.title}>{r.state}</span>
      <div className="dash-tl">
        {r.window && <span className="win" style={{ left: pos(r.window[0]), width: `calc(${pos(r.window[1])} - ${pos(r.window[0])})` }} title="Current 5-hour window" />}
        {r.events.map((e, i) => {
          const end = Date.parse(e.at);
          const begin = e.first_at ? Date.parse(e.first_at) : end;
          const tone = eventTone(e.status);
          const title = `${new Date(end).toLocaleString()} · ${e.status.replace(/_/g, ' ')}${e.count && e.count > 1 ? ` ×${e.count} since ${new Date(begin).toLocaleTimeString()}` : ''}\n${e.message}`;
          return begin < end
            ? <span key={i} className={`run ${tone}`} style={{ left: pos(begin), width: `max(10px, calc(${pos(end)} - ${pos(begin)}))` }} title={title} />
            : <span key={i} className={`ev ${tone}`} style={{ left: pos(end) }} title={title} />;
        })}
        <span className="now" />
      </div>
      <span className="next">{r.next}</span>
    </div>)}
    <div className="dash-legend">
      <span><span className="dot ok" />primed / recovered</span><span><span className="dot info" />sending / waiting</span>
      <span><span className="dot bad" />failed</span><span><span className="swatch" />current 5h window</span><span>bars = repeated events</span>
    </div>
    <details className="dash-log">
      <summary>Event log · {all.length} entries (last 48 h)</summary>
      {all.length === 0 ? <p className="dash-sub">No local activity yet. Primary-PC activity is recorded on that PC.</p>
        : all.slice(0, 60).map((e, i) => <div className="dash-logrow" key={`${e.at}-${i}`}>
            <time title={e.at}>{new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
            <span className={eventTone(e.status)}>{eventTone(e.status) === 'bad' ? '✕' : eventTone(e.status) === 'ok' ? '✓' : '•'}</span>
            <span className="acct">{e.account}</span>
            <span className="msg" title={e.message}>{e.status.replace(/_/g, ' ')}{e.count && e.count > 1 ? ` ×${e.count}` : ''} · {e.message}</span>
          </div>)}
    </details>
  </>;
}

// ---------------- Claude handoff ----------------

function HandoffPane({ claude, t3, handoff, handoffError, onToggleHandoff, now }: Props) {
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const toggle = async () => { if (handoff == null) return; setSaving(true); try { await onToggleHandoff(!handoff); } finally { setSaving(false); } };
  const copy = async (id: string, path: string) => { try { await navigator.clipboard.writeText(path); setCopied(id); setTimeout(() => setCopied(null), 1500); } catch { /* clipboard unavailable */ } };
  return <div className="dash-ho">
    <div>
      <button className={`dash-toggle ${handoff ? 'on' : ''}`} disabled={saving || handoff == null} onClick={() => void toggle()} aria-pressed={!!handoff}>
        <span className="sw" /><span><b>Auto handoff at 10%</b><small>{handoff == null ? 'Loading…' : handoff ? 'On' : 'Off'} · after the current turn, keeps thread & model</small></span>
      </button>
      <div className="dash-flow">
        <div className="step"><b>≤ 10%</b>5h left</div><span className="dash-arrow">→</span>
        <div className="step"><b>Turn ends</b>no cut-off</div><span className="dash-arrow">→</span>
        <div className="step"><b>Next account</b>signed in here</div>
      </div>
      {handoffError && <p className="dash-sub bad" role="alert">{handoffError}</p>}
    </div>
    <div>
      {claude.map(slot => {
        const elig = handoffEligibility({ hasUsage: !!slot.usage, usage: claudeSlotUsage(slot.account.id, slot.usage), loginError: slot.loginError, signingIn: slot.signingIn }, now);
        const profile = t3?.connected ? t3.profiles.find(p => p.id === slot.account.id) : undefined;
        // An account that cannot take work shows why, even when T3 has a thread on it; the T3 marker only labels eligible ones.
        const status = !elig.eligible ? [elig.tone, elig.label]
          : profile?.active_threads ? ['t3', 'Active in T3'] : profile?.selected_threads ? ['t3', 'Current in T3'] : [elig.tone, elig.label];
        const left = elig.usable;
        return <div className="dash-hrow" key={slot.account.id}>
          <b>{slot.account.label}</b>
          <div className="t"><span className="zone" title="Handoff threshold" /><i style={{ width: `${left}%` }} /></div>
          <span className="pct">{slot.usage ? `${Math.round(left)}%` : '—'}</span>
          <span className={`status ${status[0]}`}><span className="dot" />{status[1]}</span>
          <button className="dash-act path" onClick={() => void copy(slot.account.id, slot.account.config_dir)} title={`T3 Settings → Providers → Claude → Home path:\n${slot.account.config_dir}`}>
            {copied === slot.account.id ? 'Copied' : 'Copy home path'}</button>
        </div>;
      })}
      <p className="dash-sub">To use an account in T3: Settings → Providers → add Claude → paste its home path. A running thread stays on its account.</p>
    </div>
  </div>;
}
