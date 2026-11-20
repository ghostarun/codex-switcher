// T3 broker tab: what the T3 account broker is doing, from the status file it already publishes
// (get_t3_broker_status). Read-only; nothing here sends anything to the broker.
import { brokerOffLabel, type BrokerStatus } from '../widgetAccounts';
import { ago, countdown, type BrokerAccount, type BrokerUpcoming, type ClaudeSlot, type T3Broker } from './dashboardData';

type Props = { claude: ClaudeSlot[]; broker: T3Broker | null; now: number };

const TIER: Record<string, { text: string; title: string; tone: string }> = {
  'use-first': { text: 'use first', title: 'Weekly allowance expires soon, so the broker spends it first', tone: 'cur' },
  normal: { text: 'normal', title: 'Has headroom; used in order of rank', tone: '' },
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

export function BrokerPane({ claude, broker, now }: Props) {
  if (!broker) return <p className="dash-sub">Loading…</p>;
  const age = broker.available ? now - Date.parse(broker.generatedAt) : NaN;
  const live = broker.available && broker.connected && age >= 0 && age <= 150_000;
  if (!live) {
    return <div className="dash-bk-off">
      <h4><span className="dot bad" />{brokerOffLabel(broker as unknown as BrokerStatus, now)}</h4>
      <p className="dash-sub">{broker.available ? `Last update ${ago(broker.generatedAt, now)}.` : broker.reason + '.'} The broker runs as the
        {' '}<code>t3-account-broker</code> user service; it reports itself disconnected while T3 is closed or restarting.</p>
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
      <span className="dot ok" /><b>{(broker.state ?? 'running').replace(/^./, c => c.toUpperCase())}</b>
      <span>connected to T3</span>
      <span>· {running} running</span>
      <span>· updated {ago(broker.generatedAt, now)}</span>
      {broker.versionVerified === false && <span className="dash-b warn" title="The broker could not verify T3's version">T3 version unverified</span>}
    </div>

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
            {a.activeTurns > 0 && <span className="dash-b t3">{a.activeTurns} running</span>}
            {tier && <span className={`dash-b ${tier.tone}`} title={tier.title}>{tier.text}</span>}
            {a.limit.state === 'stopped' && <span className="dash-b bad" title={istTime(a.limit.until) + ' IST'}>out · back {until ? `in ${until}` : 'unknown'}</span>}
            {a.limit.state === 'unknown' && <span className="dash-b warn" title="No fresh usage reading">limit unknown</span>}
          </span>
          <span className="th">{a.threads} thread{a.threads === 1 ? '' : 's'}</span>
        </div>;
      })}
    </div>

    <div className="dash-bk-cols">
      <div>
        <h5 className="dash-bk-h">Upcoming</h5>
        {!upcoming.length && <p className="dash-sub">Nothing scheduled.</p>}
        {upcoming.map((u, i) => <UpcomingRow key={`${i}-${u.title}`} u={u} name={name} now={now} />)}
        {clicks.length > 0 && <details className="dash-bk-clicks">
          <summary>{clicks.length} thread{clicks.length > 1 ? 's' : ''} the broker can't move on its own (needs a click in T3)</summary>
          {clicks.map((u, i) => <UpcomingRow key={`c${i}-${u.title}`} u={u} name={name} now={now} />)}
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
