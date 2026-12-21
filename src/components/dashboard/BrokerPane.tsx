// T3 broker tab: what the T3 account broker is doing, from the status file it already publishes
// (get_t3_broker_status), plus its controls (broker_control.rs): start/stop/restart, pause or
// resume automatic moves, per-account reserve/skip, and the broker's recovery page.
import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ConfirmModal } from '../ConfirmModal';
import { brokerOffLabel, type BrokerStatus } from '../widgetAccounts';
import { ago, countdown, usePoll, useQuotaBalance, type BrokerAccount, type BrokerUpcoming, type ClaudeSlot, type T3Broker } from './dashboardData';

type Controls = { service_active: boolean; automatic: boolean; priority?: string[]; reserve: string[]; skip: string[]; action_page: boolean };
type Action = 'start' | 'stop' | 'restart' | 'pause' | 'resume';
type Pref = 'priority' | 'normal' | 'reserve' | 'skip';
const CONFIRM: Partial<Record<Action, { title: string; text: string; ok: string }>> = {
  stop: { title: 'Stop the T3 broker?', ok: 'Stop broker',
    text: "Limited threads won't be moved or resumed by the broker while it's stopped. After about 10 minutes its watchdog turns on T3's own resume-at-reset as a fallback and sends a phone alert." },
  pause: { title: 'Pause automatic moves?', ok: 'Pause',
    text: "The broker keeps watching but won't move or resume any thread until you resume. T3's own resume-at-reset stays off, so limited threads wait for you. The broker restarts to apply this (a few seconds)." },
  restart: { title: 'Restart the T3 broker?', ok: 'Restart', text: 'It reconnects to T3 within a few seconds. Nothing is moved during the restart.' },
};

type Props = { claude: ClaudeSlot[]; broker: T3Broker | null; now: number; onChanged?: () => void };

const TIER: Record<string, { text: string; title: string; tone: string }> = {
  priority: { text: 'priority', title: 'Pinned to deplete first', tone: 'cur' },
  'use-first': { text: 'use first', title: 'Weekly allowance expires soon, so the broker spends it first', tone: 'cur' },
  normal: { text: 'normal', title: 'Ranked by weekly drain urgency (% left / hours to reset)', tone: '' },
  protect: { text: 'protect', title: 'Reserved or low weekly allowance; used last', tone: 'warn' },
};
const UPCOMING: Record<string, string> = { scheduled_resume: 'Scheduled resume', needs_click: 'Needs a click', pending: 'Pending' };
const RECENT: Record<string, string> = { moved: 'Moved', resumed: 'Resumed', scheduled: 'Scheduled' };

const istTime = (iso: string | null | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return '—';
  return new Date(t).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
};

/** Tab-bar count: "live" or "off". Needs-click items are not flagged here (Tarun dropped that line from the widget). */
export function brokerTabCount(broker: T3Broker | null, now: number): { text: string; warn: boolean } {
  if (!broker) return { text: '…', warn: false };
  const age = broker.available ? now - Date.parse(broker.generatedAt) : NaN;
  return broker.available && broker.connected && age >= 0 && age <= 150_000 ? { text: 'live', warn: false } : { text: 'off', warn: true };
}

export function BrokerPane({ claude, broker, now, onChanged }: Props) {
  const controls = usePoll<Controls>('get_t3_broker_controls', 10_000);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Action | null>(null);
  const c = controls.data;
  const run = async (what: string, call: () => Promise<unknown>) => {
    setBusy(what); setError(null);
    try { await call(); } catch (e) { setError(String(e)); }
    finally { setBusy(null); void controls.refresh(); onChanged?.(); }
  };
  const act = (a: Action) => run(a, () => invoke('t3_broker_action', { action: a }));
  const ask = (a: Action) => (CONFIRM[a] ? setConfirm(a) : void act(a));
  const setPref = (instanceId: string, pref: Pref) => run(`pref:${instanceId}`, () => invoke('set_t3_broker_account_pref', { instanceId, pref }));
  const prefOf = (id?: string): Pref => (!id || !c ? 'normal' : c.skip.includes(id) ? 'skip' : (c.priority ?? []).includes(id) ? 'priority' : c.reserve.includes(id) ? 'reserve' : 'normal');
  const dialog = confirm && CONFIRM[confirm] ? <ConfirmModal isOpen title={CONFIRM[confirm]!.title} message={CONFIRM[confirm]!.text}
    confirmText={CONFIRM[confirm]!.ok} onCancel={() => setConfirm(null)} onConfirm={() => { const a = confirm; setConfirm(null); void act(a); }} /> : null;
  const bar = <div className="dash-bk-ctl">
    {c && !c.service_active && <button className="dash-act" disabled={!!busy} onClick={() => ask('start')}>{busy === 'start' ? 'Starting…' : 'Start broker'}</button>}
    {c?.service_active && (c.automatic
      ? <button className="dash-act" disabled={!!busy} onClick={() => ask('pause')}>{busy === 'pause' ? 'Pausing…' : 'Pause automatic moves'}</button>
      : <button className="dash-act primary" disabled={!!busy} onClick={() => ask('resume')}>{busy === 'resume' ? 'Resuming…' : 'Resume automatic moves'}</button>)}
    {c?.service_active && <button className="dash-act" disabled={!!busy} onClick={() => ask('restart')}>{busy === 'restart' ? 'Restarting…' : 'Restart'}</button>}
    {c?.service_active && <button className="dash-act danger" disabled={!!busy} onClick={() => ask('stop')}>{busy === 'stop' ? 'Stopping…' : 'Stop'}</button>}
    {controls.error && <span className="dash-sub bad">Controls unavailable: {controls.error}</span>}
    {error && <span className="dash-sub bad" role="status">{error}</span>}
  </div>;

  if (!broker) return <p className="dash-sub">Loading…</p>;
  const age = broker.available ? now - Date.parse(broker.generatedAt) : NaN;
  const live = broker.available && broker.connected && age >= 0 && age <= 150_000;
  if (!live) {
    return <div className="dash-bk-off">
      <h4><span className="dot bad" />{c && !c.service_active ? 'Broker stopped' : brokerOffLabel(broker as unknown as BrokerStatus, now)}</h4>
      <p className="dash-sub">{broker.available ? `Last update ${ago(broker.generatedAt, now)}.` : broker.reason + '.'} The broker runs as the
        {' '}<code>t3-account-broker</code> user service; it reports itself disconnected while T3 is closed or restarting.</p>
      {bar}{dialog}
      <BalanceSection claude={claude} now={now} />
    </div>;
  }
  const slot = (id: string | null | undefined) => claude.find(s => s.account.id === id);
  const name = (id: string | null | undefined) => slot(id)?.account.label ?? id ?? 'unknown account';
  const avatar = (id: string | null | undefined) => {
    const a = slot(id)?.account;
    return <span className={`dash-av${a?.tag ? ' tagged' : ''}`} style={a?.tag && a.color ? { background: a.color } : undefined}
      title={a ? `${a.tag ? a.tag + ' · ' : ''}${a.label}` : id ?? ''}>{a?.tag ?? '?'}</span>;
  };
  // Ranked accounts first (the order the broker will use), then the stopped ones by when they come back.
  const back = (a: BrokerAccount) => (a.limit.until ? Date.parse(a.limit.until) : Infinity);
  const accounts = [...broker.accounts].sort((a, b) =>
    (a.rank ?? Infinity) - (b.rank ?? Infinity) || back(a) - back(b) || a.switcherId.localeCompare(b.switcherId));
  const recent = broker.recent ?? [];
  const upcoming = (broker.upcoming ?? []).filter(u => u.kind !== 'needs_click');
  const clicks = (broker.upcoming ?? []).filter(u => u.kind === 'needs_click');
  const running = broker.accounts.reduce((n, a) => n + a.activeTurns, 0);

  return <>
    <div className="dash-bk-head">
      <span className={`dot ${c && !c.automatic ? 'warn' : 'ok'}`} />
      <b>{c && !c.automatic ? 'Paused · not moving threads' : (broker.state ?? 'running').replace(/^./, ch => ch.toUpperCase())}</b>
      <span>connected to T3</span>
      <span>· {running} running</span>
      <span>· updated {ago(broker.generatedAt, now)}</span>
      {broker.versionVerified === false && <span className="dash-b warn" title="The broker could not verify T3's version">T3 version unverified</span>}
    </div>
    {bar}{dialog}

    <h5 className="dash-bk-h">Rotation</h5>
    <div className="dash-bk-rows">
      {accounts.map(a => {
        const tier = a.tier ? TIER[a.tier] ?? { text: a.tier, title: a.tier, tone: '' } : null;
        const until = a.limit.state === 'stopped' ? countdown(back(a), now) : null;
        return <div className={`dash-bk-row ${a.activeTurns ? 'run' : ''} ${a.limit.state === 'stopped' ? 'out' : ''}`} key={a.switcherId}>
          <span className="rk">{a.rank ? `#${a.rank}` : '—'}</span>
          {avatar(a.switcherId)}
          <span className="nm" title={a.instanceId}>{name(a.switcherId)}</span>
          <span className="bs">
            {a.isNext && <span className="dash-b cur" title="The broker moves the next limited thread here">next</span>}
            {prefOf(a.instanceId) === 'skip' && <span className="dash-b bad" title="Set here: the broker never moves a thread to this account">skipped</span>}
            {a.activeTurns > 0 && <span className="dash-b t3">{a.activeTurns} running</span>}
            {tier && <span className={`dash-b ${tier.tone}`} title={tier.title}>{tier.text}</span>}
            {a.limit.state === 'stopped' && <span className="dash-b bad" title={istTime(a.limit.until) + ' IST'}>out · back {until ? `in ${until}` : 'unknown'}</span>}
            {a.limit.state === 'unknown' && <span className="dash-b warn" title="No fresh usage reading">limit unknown</span>}
          </span>
          <span className="th">{a.threads} thread{a.threads === 1 ? '' : 's'}</span>
          {a.instanceId && c && <select className="dash-bk-pref" value={prefOf(a.instanceId)} disabled={!!busy}
            title="Priority: deplete first. Normal: ranked by weekly drain urgency (% left / hours to reset). Use last: only when nothing else is free. Skip: never move a thread here (threads already on it can still resume)."
            aria-label={`Broker preference for ${name(a.switcherId)}`}
            onChange={e => void setPref(a.instanceId!, e.target.value as Pref)}>
            <option value="priority">Priority</option><option value="normal">Normal</option><option value="reserve">Use last</option><option value="skip">Skip</option>
          </select>}
        </div>;
      })}
    </div>

    <BalanceSection claude={claude} now={now} />

    <div className="dash-bk-cols">
      <div>
        <h5 className="dash-bk-h">Upcoming</h5>
        {!upcoming.length && <p className="dash-sub">Nothing scheduled.</p>}
        {upcoming.map((u, i) => <UpcomingRow key={`${i}-${u.title}`} u={u} name={name} now={now} />)}
        {clicks.length > 0 && <details className="dash-bk-clicks">
          <summary>{clicks.length} thread{clicks.length > 1 ? 's' : ''} the broker can't move on its own (needs a click in T3)</summary>
          {clicks.map((u, i) => <UpcomingRow key={`c${i}-${u.title}`} u={u} name={name} now={now} />)}
          {c?.action_page && <button className="dash-act" disabled={!!busy} onClick={() => void run('page', () => invoke('open_t3_broker_action_page'))}
            title="The broker's own page lists these threads and can move each one after you confirm">Open the broker's recovery page</button>}
        </details>}
      </div>
      <div>
        <h5 className="dash-bk-h">Recent</h5>
        {!recent.length && <p className="dash-sub">No moves yet.</p>}
        {recent.map((r, i) => <div className="dash-bk-ev" key={`${i}-${r.at}`}>
          <span className="dash-b">{RECENT[r.kind] ?? r.kind}</span>
          <span className="ti" title={r.title}>{r.title}</span>
          <span className="meta">{r.from || r.to ? `${r.from ? name(r.from) : '?'} → ${r.to ? name(r.to) : '?'} · ` : ''}{istTime(r.at)} · {ago(r.at, now)}</span>
        </div>)}
      </div>
    </div>
    <p className="dash-sub">From the broker's status file, about every 10 seconds. Times are IST.</p>
  </>;
}

function UpcomingRow({ u, name, now }: { u: BrokerUpcoming; name: (id: string | null | undefined) => string; now: number }) {
  return <div className="dash-bk-ev">
    <span className={`dash-b ${u.kind === 'needs_click' ? 'warn' : 'info'}`}>{UPCOMING[u.kind] ?? u.kind}</span>
    <span className="ti" title={u.title}>{u.title}</span>
    <span className="meta">{u.account ? name(u.account) + ' · ' : ''}{u.at ? `${istTime(u.at)} · in ${countdown(Date.parse(u.at), now)}` : 'when you click'}</span>
  </div>;
}

const A7_STATE: Record<string, { text: string; tone: string; title: string }> = {
  'over-pace': { text: 'over pace', tone: 'bad', title: 'At its average burn A7 runs dry before its weekly reset: new unpinned work goes to Claude' },
  'under-pace': { text: 'under pace', tone: 'cur', title: 'A7 would expire quota unused: new work goes to A7' },
  'on-pace': { text: 'on pace', tone: '', title: 'A7 should finish close to its weekly reset' },
  'session-tight': { text: '5h tight', tone: 'warn', title: "A7's 5h window is low: new work goes to Claude for now" },
  exhausted: { text: 'out', tone: 'bad', title: 'A7 is empty' },
  unknown: { text: 'unknown', tone: 'warn', title: 'No fresh A7 reading' },
};
const DECISION: Record<string, string> = { work: 'New work', review: 'Review', critic: '$critic', gemini: 'Gemini-only' };

/** Earliest-reset-first balance across A7 and the Claude accounts (t3-broker balance). Advice only: shown, never acted on here. */
function BalanceSection({ claude, now }: { claude: ClaudeSlot[]; now: number }) {
  const { data, error } = useQuotaBalance();
  if (!data && !error) return null;
  if (!data || data.status !== 'available') return <>
    <h5 className="dash-bk-h">Quota balance</h5>
    <p className="dash-sub">{data?.status === 'unavailable' ? data.reason : error}.</p>
  </>;
  const { plan } = data, a7 = plan.antigravity, c = plan.claude;
  const st = A7_STATE[a7.state] ?? { text: a7.state, tone: '', title: a7.state };
  const slot = (id: string) => claude.find(s => s.account.id === id)?.account;
  const reset = (iso: string | null) => (iso ? `resets ${istTime(iso)} · in ${countdown(Date.parse(iso), now)}` : 'reset unknown');
  const order = (r: { tag: string }) => { const i = c.edf.indexOf(r.tag); return i < 0 ? Infinity : i; };
  const rows = [...c.rows].sort((x, y) => order(x) - order(y) || (Date.parse(x.weeklyResetAt ?? '') || Infinity) - (Date.parse(y.weeklyResetAt ?? '') || Infinity));
  const next = plan.decisions.work;
  return <>
    <h5 className="dash-bk-h">Quota balance · earliest reset first</h5>
    <div className="dash-bk-head">
      <span className="dash-av tagged" title={a7.instanceId}>A7</span>
      <span className={`dash-b ${st.tone}`} title={st.title}>{st.text}</span>
      <span>weekly {a7.weeklyLeft ?? '?'}% · 5h {a7.sessionLeft ?? '?'}% · {reset(a7.weeklyResetAt)}</span>
      {a7.paceRatio != null && <span title={`${a7.avgBurnPerH}%/h used on average vs ${a7.needRatePerH}%/h to last until reset`}>· burning {a7.paceRatio}× the even pace</span>}
    </div>
    {a7.reasons[0] && <p className="dash-sub">{a7.reasons[0]}.</p>}
    <div className="dash-bk-rows">
      {rows.map(r => {
        const a = slot(r.switcherId), pos = order(r);
        return <div className={`dash-bk-row ${next?.tag === r.tag ? 'run' : ''} ${r.eligible ? '' : 'out'}`} key={r.switcherId}>
          <span className="rk">{Number.isFinite(pos) ? `#${pos + 1}` : '—'}</span>
          <span className={`dash-av${a?.tag ? ' tagged' : ''}`} style={a?.color ? { background: a.color } : undefined} title={r.instanceId ?? ''}>{r.tag}</span>
          <span className="nm" title={r.reasons.join('; ') || undefined}>{r.weeklyLeft ?? '?'}% weekly · {reset(r.weeklyResetAt)}</span>
          <span className="bs">
            {next?.tag === r.tag && <span className="dash-b cur" title={next.reason ?? ''}>next</span>}
            {r.reserved && <span className="dash-b info" title="Farthest reset: held for $critic and high-risk reviews">reserve</span>}
            {!r.eligible && r.reasons[0] && <span className="dash-b warn" title={r.reasons.join('; ')}>{r.reasons[0]}</span>}
          </span>
          <span className="th" title="Active turns / slot cap from the 5h window">{r.activeTurns ?? '?'}/{r.cap} · 5h {r.sessionLeft ?? '?'}%</span>
        </div>;
      })}
    </div>
    <div className="dash-bk-rows">
      {Object.entries(plan.decisions).map(([k, d]) => <div className="dash-bk-ev" key={k}>
        <span className={`dash-b ${d.warning ? 'warn' : 'info'}`}>{DECISION[k] ?? k}</span>
        <span className="ti" title={d.reason ?? ''}>{d.family === 'none' ? `defer until ${istTime(d.deferUntil)} IST` : `${d.tag ?? 'A7'} · ${d.model ?? ''}`}</span>
        <span className="meta">{d.warning ?? d.reason ?? ''}</span>
      </div>)}
    </div>
    <p className="dash-sub">Claude {c.totalLeftPercent ?? '?'}% weekly left in scope, about {c.wasteAtRiskPercent ?? '?'}% would expire unused at today's pace.
      {' '}Pinned on A7: {plan.pins.map(p => p.title).join(', ') || 'none'}. Never routed: AR, Codex. Updated {ago(plan.generatedAt, now)}; advice for new work, nothing is moved.</p>
  </>;
}
