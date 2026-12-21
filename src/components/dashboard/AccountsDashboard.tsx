// Accounts page card view: glance strip, one card per Codex and Claude account,
// and detail tabs. The classic table stays available behind "Table view".
import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { RefreshCw, MoreHorizontal, Search } from 'lucide-react';
import { effectiveKind, type Account, type AppSettings } from '../../hooks/useAccounts';
import { claudePlan, type ClaudeUsageData } from '../ClaudeUsage';
import {
  ago, claudeSession, codexWindows, countdown, eventTone, isUnusable, toneFor,
  useClaudeSlots, duplicateLogins, useNextPreview, usePriming, useT3Antigravity, useT3Broker, useT3Status, useTwoPc,
  type AntigravityAccount, type AntigravityWindow, type ClaudeSlot, type PrimingData, type T3Status, type Tone, type TwoPcStatus,
} from './dashboardData';
import { DashboardTabs } from './DashboardTabs';
import { ResetCreditsModal, type ResetOutcome } from '../ResetCreditsModal';
import { ConfirmModal } from '../ConfirmModal';
import { AntigravityTagEditor, ClaudeTagEditor } from '../AccountEditors';
import type { AddAccountProvider } from '../AddAccountModal';
import type { AntigravityModelQuota } from '../AntigravityQuota';
import { relayCurrentState } from '../../utils/relayCurrent';
import {
  ExpiryEditor, MimoCookieEditor, PrimingEditor, WidgetIdentityEditor,
  accountExpiryInfo, isMimoRelay, primingWindowKind, relayLink,
} from '../AccountEditors';
import { limitOut, usableLeft, claudeSlotUsage, istWhen, claudeSlotNumber, type SlotUsage } from '../widgetAccounts';
import { AntigravityIcon, antigravityIdentity } from '../antigravityBadge';
import './AccountsDashboard.css';

type Props = {
  accounts: Account[];
  currentId: string | null;
  settings: AppSettings;
  onSwitch: (id: string) => void | Promise<void>;
  onRefreshComplete: () => void | Promise<void>;
  onRelogin: (account: Account) => void;
  onAddProvider: (provider: AddAccountProvider) => void;
  onReloginAntigravity: (account: { instanceId: string; label: string }) => void;
  onDelete: (id: string) => void | Promise<void>;
  onUpdateAccount: (id: string, name?: string, notes?: string, accountExpiresAt?: string) => Promise<void>;
};

type KindFilter = 'all' | 'sub' | 'relay' | 'google' | 'api';
const KIND_FILTERS: { key: KindFilter; label: string; match: (k: ReturnType<typeof effectiveKind>) => boolean }[] = [
  { key: 'all', label: 'All', match: () => true },
  { key: 'sub', label: 'Sub', match: k => k === 'chatgpt_oauth' },
  { key: 'relay', label: 'Relay', match: k => k === 'relay' },
  { key: 'google', label: 'Google proxy', match: k => k === 'antigravity_oauth' },
  { key: 'api', label: 'API', match: k => k === 'openai_key' },
];

/** Refresh one Codex-side account's quota with the command its kind uses. */
function refreshCommand(account: Account, settings: AppSettings): string {
  const kind = effectiveKind(account);
  if (kind === 'relay') return 'refresh_relay_usage';
  if (kind === 'antigravity_oauth') return 'refresh_antigravity_quota';
  return settings.remote_mode === 'client' ? 'remote_refresh_account_quota' : 'get_quota_by_id';
}

function useNow(intervalMs = 30_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), intervalMs); return () => clearInterval(t); }, [intervalMs]);
  return now;
}

export function AccountsDashboard({ accounts, currentId, settings, onSwitch, onRefreshComplete, onRelogin, onAddProvider, onReloginAntigravity, onDelete, onUpdateAccount }: Props) {
  const now = useNow();
  const next = useNextPreview();
  const twoPc = useTwoPc();
  const priming = usePriming();
  const t3 = useT3Status();
  const broker = useT3Broker();
  const antigravity = useT3Antigravity();
  const antigravityExpired = antigravity.data?.status === 'available' &&
    now - Date.parse(antigravity.data.generatedAt) > 150_000;
  const antigravityStatus = antigravity.error || antigravityExpired ? null : antigravity.data;
  const claude = useClaudeSlots();
  const duplicates = useMemo(() => duplicateLogins(claude.slots), [claude.slots]);
  const [claudeNotice, setClaudeNotice] = useState<ClaudeNotice | null>(null);
  const [refreshingAg, setRefreshingAg] = useState(false);
  const refreshAntigravityAll = async () => {
    setRefreshingAg(true);
    try {
      await invoke('get_t3_antigravity_status', { force: true });
      await antigravity.refresh();
    } finally {
      setRefreshingAg(false);
    }
  };
  const removeClaude = async (id: string, label: string) => {
    try { const parked = await claude.removeSlot(id); setClaudeNotice({ kind: 'removed', label, path: parked }); }
    catch (e) { setClaudeNotice({ kind: 'error', label: `Remove ${label}`, path: String(e) }); }
  };
  const [handoff, setHandoff] = useState<boolean | null>(null);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  useEffect(() => {
    invoke<{ enabled: boolean }>('get_claude_handoff_settings').then(s => setHandoff(s.enabled)).catch(e => setHandoffError(String(e)));
  }, []);
  const toggleHandoff = async (enabled: boolean) => {
    try { await invoke('set_claude_handoff_enabled', { enabled }); setHandoff(enabled); setHandoffError(null); }
    catch (e) { setHandoffError(String(e)); }
  };

  const [refreshingAll, setRefreshingAll] = useState(false);
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const codexAccounts = accounts;
  const kindsPresent = KIND_FILTERS.filter(f => f.key !== 'all' && codexAccounts.some(a => f.match(effectiveKind(a))));
  const activeFilter = KIND_FILTERS.find(f => f.key === kindFilter) ?? KIND_FILTERS[0];
  const shown = codexAccounts.filter(a => activeFilter.match(effectiveKind(a)) && a.name.toLowerCase().includes(query.trim().toLowerCase()));
  // Refresh what is listed, six at a time, so one slow account does not hold up the rest.
  const refreshCodexAll = async () => {
    setRefreshingAll(true);
    const queue = shown.filter(a => effectiveKind(a) !== 'openai_key');
    const worker = async () => { for (let a = queue.shift(); a; a = queue.shift()) await invoke(refreshCommand(a, settings), { id: a.id }).catch(() => undefined); };
    await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
    await onRefreshComplete();
    setRefreshingAll(false);
  };

  return <div className="dash">
    <GlanceStrip accounts={codexAccounts} now={now} next={next} twoPc={twoPc.data} priming={priming.data} claude={claude.slots} handoff={handoff} />

    <div className="dash-prov">
      <h2>Codex</h2><span className="dash-rule" />
      <button className="dash-tool" onClick={() => onAddProvider('codex')} title="Add a Codex account">+ Add Codex</button>
      <button className="dash-tool" onClick={() => void refreshCodexAll()} disabled={refreshingAll}><RefreshCw size={12} className={refreshingAll ? 'spinning' : ''} /> Refresh all</button>
    </div>
    {codexAccounts.length > 3 && <div className="dash-filter">
      <label className="dash-search"><Search size={12} /><input type="search" placeholder="Search accounts" aria-label="Search accounts" value={query} onChange={e => setQuery(e.target.value)} /></label>
      {kindsPresent.length > 1 && <div className="dash-seg" role="group" aria-label="Account type">
        {[KIND_FILTERS[0], ...kindsPresent].map(f => <button key={f.key} className={kindFilter === f.key ? 'on' : ''} aria-pressed={kindFilter === f.key} onClick={() => setKindFilter(f.key)}>
          {f.label} <span>{f.key === 'all' ? codexAccounts.length : codexAccounts.filter(a => f.match(effectiveKind(a))).length}</span></button>)}
      </div>}
    </div>}
    {codexAccounts.length === 0
      ? <p className="dash-empty">No Codex accounts yet. Use “+ Add Account”.</p>
      : shown.length === 0 ? <p className="dash-empty">No account matches this search.</p>
      : <section className="dash-grid">{shown.map(a => <CodexCard key={a.id} account={a} now={now} current={a.id === currentId}
          settings={settings} twoPc={twoPc.data} priming={priming.data} onSwitch={onSwitch} onRefreshComplete={onRefreshComplete}
          onRelogin={() => onRelogin(a)} onDelete={onDelete} onUpdateAccount={onUpdateAccount} />)}</section>}

    {claude.slots.length > 0 && <>
      <div className="dash-prov claude">
        <h2>Claude</h2><span className="dash-rule" />
        <button className="dash-tool" onClick={() => onAddProvider('claude')} title="Create a Claude slot and sign in">+ Add Claude</button>
        <button className="dash-tool" onClick={claude.refreshAll}><RefreshCw size={12} /> Refresh all</button>
      </div>
      {claudeNotice && <ClaudeSetupNotice notice={claudeNotice} onClose={() => setClaudeNotice(null)} />}
      <section className="dash-grid">{claude.slots.map((slot, index) => <ClaudeCard key={slot.account.id} slot={slot} index={index} now={now}
        t3={t3.data} priming={priming.data} duplicateOf={duplicates[slot.account.id]} onRefresh={() => void claude.refreshOne(slot.account.id, true)} onSignIn={() => void claude.signIn(slot.account.id)}
        onTagSaved={claude.reload}
        onRemove={claudeSlotNumber(slot.account.id) != null && claudeSlotNumber(slot.account.id)! > 6 ? () => void removeClaude(slot.account.id, slot.account.label) : undefined} />)}</section>
    </>}
    {claude.listError && <p className="dash-alert" role="alert">Claude accounts: {claude.listError}</p>}

    <div className="dash-prov antigravity">
      <h2><AntigravityIcon size={13} /> Antigravity</h2><span className="dash-rule" />
      <button className="dash-tool" onClick={() => onAddProvider('antigravity')} title="Connect a Google Antigravity account">+ Add Antigravity</button>
      <button className="dash-tool" onClick={() => void refreshAntigravityAll()} disabled={refreshingAg}><RefreshCw size={12} className={refreshingAg ? 'spinning' : ''} /> Refresh all</button>
    </div>
    {antigravityStatus?.status === 'available'
      ? antigravityStatus.accounts.length > 0
        ? <section className="dash-grid">{antigravityStatus.accounts.map(account =>
          <AntigravityCard
            key={account.instanceId}
            account={account}
            now={now}
            onRelogin={() => onReloginAntigravity({ instanceId: account.instanceId, label: account.label })}
            onChanged={antigravity.refresh}
          />)}</section>
        : <p className="dash-empty">No Antigravity accounts yet. Use “+ Add Antigravity” or set one up under T3 → Settings → Providers.</p>
      : <p className="dash-empty" role="status">{antigravityStatus?.reason ??
        (antigravity.error || antigravityExpired ? 'Antigravity status unavailable.' : 'Checking Antigravity status…')}</p>}

    <DashboardTabs now={now} twoPc={twoPc.data} twoPcError={twoPc.error} priming={priming.data} primingError={priming.error}
      claude={claude.slots} t3={t3.data} broker={broker.data} handoff={handoff} handoffError={handoffError} onToggleHandoff={toggleHandoff} />
  </div>;
}

// ---------------- Glance strip ----------------

function GlanceStrip({ accounts, now, next, twoPc, priming, claude, handoff }: {
  accounts: Account[]; now: number; next: ReturnType<typeof useNextPreview>; twoPc: TwoPcStatus | null;
  priming: PrimingData | null; claude: ClaudeSlot[]; handoff: boolean | null;
}) {
  const [busy, setBusy] = useState(false);
  const [overrideError, setOverrideError] = useState<string | null>(null);
  const preview = next.data;
  const choose = async (id: string) => {
    setBusy(true);
    try { await invoke('set_next_account_override', { id: id || null }); setOverrideError(null); await next.refresh(); }
    catch (e) { setOverrideError(String(e)); }
    finally { setBusy(false); }
  };
  const overrideValue = preview?.override_id && preview.candidates.some(c => c.id === preview.override_id && c.override_allowed) ? preview.override_id : '';

  // Pools count only usable headroom: an account out for the week adds nothing, whatever its 5h window shows.
  const codex = accounts.filter(a => effectiveKind(a) === 'chatgpt_oauth').map(a => ({ a, w: codexWindows(a.cached_quota, now) })).filter(x => x.w)
    .map(x => { const u = codexSlotUsage(x.w!); return { ...x, usable: usableLeft(u, now), out: limitOut(u, now) }; });
  const fiveSum = codex.reduce((s, x) => s + x.usable, 0);
  const codexWeekOut = codex.filter(x => x.out?.kind === '7d').length;
  const weekly = codex.filter(x => x.w!.week != null);
  const weekSum = weekly.reduce((s, x) => s + x.w!.week!, 0);
  const lowCount = codex.filter(x => x.w!.five <= 10).length;

  const signedIn = claude.map(s => ({ s, w: claudeSession(s.usage) })).filter(x => x.w)
    .map(x => { const u = claudeSlotUsage(x.s.account.id, x.s.usage); return { ...x, usable: usableLeft(u, now), out: limitOut(u, now) }; });
  const claudeSum = signedIn.reduce((s, x) => s + x.usable, 0);
  const claudeWeekOut = signedIn.filter(x => x.out?.kind === '7d');
  const nextBack = (list: { out: ReturnType<typeof limitOut> }[]) => list.map(x => x.out?.until).filter((n): n is number => n != null).sort((a, b) => a - b)[0];

  const heartbeatAge = priming?.monitor.last_check_at ? now - Date.parse(priming.monitor.last_check_at) : Infinity;
  const watchdog = !priming ? 'Checking…'
    : !priming.local_owner ? (priming.mode === 'client' || priming.mode === 'solo' ? 'Watchdog managed by server' : 'Watchdog on standby here')
    : heartbeatAge > 10 * 60_000 ? 'Watchdog heartbeat overdue' : `Watchdog healthy · ${ago(priming.monitor.last_check_at, now)}`;

  return <section className="dash-glance">
    <div className="dash-g wide">
      <div className="dash-k"><span>Next auto-switch</span>
        <select aria-label="Next account preference" value={overrideValue} disabled={busy || !preview} onChange={e => void choose(e.target.value)}>
          <option value="">Automatic</option>
          {preview?.candidates.map(c => <option key={c.id} value={c.id} disabled={!c.override_allowed}>{c.name}{c.override_allowed ? '' : ' · unavailable'}</option>)}
        </select>
      </div>
      <div className="dash-queue">
        {!preview ? <span className="dash-sub">Checking accounts…</span>
          : preview.candidates.length === 0 ? <span className="dash-sub">No eligible account available</span>
          : preview.candidates.slice(0, 4).map((c, i) => <span key={c.id} className="dash-q">
              {i > 0 && <span className="dash-arrow">→</span>}
              <span className={`dash-chip ${i === 0 ? 'first' : ''} ${c.override_allowed ? '' : 'off'}`} title={c.override_allowed ? c.name : `${c.name} · depleted, invalid, unverified or reserved by the other PC`}>{i + 1} · {short(c.name)}</span>
            </span>)}
      </div>
      <div className="dash-sub">{preview?.override_id ? 'Your override · rechecked before every switch' : 'Reset-aware priority · Two-PC separation'}</div>
      {overrideError && <div className="dash-sub bad" role="alert">{overrideError}</div>}
    </div>

    <div className="dash-g">
      <div className="dash-k"><span title="5h headroom that weekly limits allow">Codex pool · usable</span><span>{Math.round(fiveSum)} / {codex.length * 100}%</span></div>
      <Pool parts={codex.map(x => ({ key: x.a.id, value: x.usable, tone: toneFor(x.usable), title: `${x.a.name}: ${Math.round(x.usable)}% usable${x.out ? ` · ${x.out.kind === '7d' ? 'out for the week' : '5h limit'}` : ''}` }))} total={codex.length * 100} />
      <div className="dash-sub">{weekly.length ? `Weekly ${Math.round(weekSum)} / ${weekly.length * 100}%` : 'No weekly data'}{codexWeekOut ? <span className="bad"> · {codexWeekOut} out for the week</span> : lowCount ? ` · ${lowCount} low` : ''}</div>
    </div>

    <div className="dash-g">
      <div className="dash-k"><span title="5h headroom that weekly limits allow">Claude pool · usable</span><span>{signedIn.length ? `${Math.round(claudeSum)} / ${claude.length * 100}%` : '—'}</span></div>
      <Pool claude parts={signedIn.map(x => ({ key: x.s.account.id, value: x.usable, tone: toneFor(x.usable), title: `${x.s.account.label}: ${Math.round(x.usable)}% usable${x.out ? ` · ${x.out.kind === '7d' ? 'out for the week' : '5h limit'}` : ''}` }))} total={Math.max(1, claude.length) * 100} />
      <div className="dash-sub">{signedIn.length}/{claude.length} signed in{claudeWeekOut.length
        ? <span className="bad"> · {claudeWeekOut.length} out for the week{nextBack(claudeWeekOut) ? `, first back ${istWhen(nextBack(claudeWeekOut)! * 1000, now)}` : ''}</span>
        : ` · handoff ${handoff == null ? '…' : handoff ? 'on at 10%' : 'off'}`}</div>
    </div>

    <div className="dash-g">
      <div className="dash-k"><span>Two-PC</span>
        {twoPc?.enabled && <span className={twoPc.peer_online ? 'ok' : 'bad'}>● {twoPc.peer_online ? 'linked' : 'peer offline'}</span>}
      </div>
      <div className="dash-v">{!twoPc ? '…' : !twoPc.enabled ? 'Off' : `${twoPc.local.name || 'This PC'} ⇄ ${twoPc.peer?.name || twoPc.peer_ip}`}</div>
      <div className={`dash-sub ${watchdog.includes('overdue') ? 'bad' : ''}`}>{watchdog}</div>
    </div>
  </section>;
}

function Pool({ parts, total, claude }: { parts: { key: string; value: number; tone: Tone; title: string }[]; total: number; claude?: boolean }) {
  return <div className={`dash-pool ${claude ? 'claude' : ''}`}>
    {parts.map((p, i) => <i key={p.key} className={`${p.tone} ${i % 2 ? 'alt' : ''}`} style={{ width: `${(Math.max(0, p.value) / total) * 100}%` }} title={p.title} />)}
  </div>;
}

const short = (name: string) => name.replace(/@.*$/, '');

const codexSlotUsage = (w: NonNullable<ReturnType<typeof codexWindows>>): Omit<SlotUsage, 'id'> =>
  ({ left5: w.five, left7: w.week ?? undefined, reset5: w.fiveReset ? w.fiveReset / 1000 : null, reset7: w.weekReset ? w.weekReset / 1000 : null });

/** Card banner for an account at a limit: which limit, and when it is back (IST, highlighted). */
function OutBanner({ out, now }: { out: ReturnType<typeof limitOut>; now: number }) {
  if (!out) return null;
  const at = out.until != null ? out.until * 1000 : null;
  return <div className={`dash-out ${out.kind === '7d' ? 'week' : 'five'}`} role="status">
    <b>{out.kind === '7d' ? 'Out for the week' : '5h limit reached'}</b>
    <span className="eta" title={at ? new Date(at).toLocaleString() : 'Reset time unknown'}>back {at ? istWhen(at, now) : 'time unknown'}{at ? <small> · in {countdown(at, now)}</small> : null}</span>
  </div>;
}

// ---------------- Meter ----------------

function Meter({ label, left, reset, tone, threshold, title }: { label: string; left: number; reset: string | null; tone: Tone | 'claude' | 'claude-alt'; threshold?: boolean; title?: string }) {
  const pct = Math.max(0, Math.min(100, left));
  return <div className="dash-m" title={title}>
    <span className="l">{label}</span>
    <span className="t" role="progressbar" aria-label={`${label} remaining`} aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <i className={tone} style={{ width: `${pct}%` }} />{threshold && <span className="th" title="Handoff threshold · 10%" />}
    </span>
    <span className={`p ${tone}`}>{Math.round(pct)}%</span>
    <span className="r">{reset ? `↻ ${reset}` : ''}</span>
  </div>;
}

// ---------------- Codex card ----------------

type CardDialog = 'reset' | 'expiry' | 'widget' | 'priming' | 'cookie' | 'delete';

function CodexCard({ account, now, current, settings, twoPc, priming, onSwitch, onRefreshComplete, onRelogin, onDelete, onUpdateAccount }: {
  account: Account; now: number; current: boolean; settings: AppSettings; twoPc: TwoPcStatus | null; priming: PrimingData | null;
  onSwitch: (id: string) => void | Promise<void>; onRefreshComplete: () => void | Promise<void>; onRelogin: () => void;
  onDelete: (id: string) => void | Promise<void>;
  onUpdateAccount: (id: string, name?: string, notes?: string, accountExpiresAt?: string) => Promise<void>;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<CardDialog | null>(null);
  const [notice, setNotice] = useState<ResetOutcome | null>(null);
  useEffect(() => { if (!notice) return; const t = setTimeout(() => setNotice(null), 10_000); return () => clearTimeout(t); }, [notice]);
  const kind = effectiveKind(account);
  const subscription = kind === 'chatgpt_oauth';
  const w = subscription ? codexWindows(account.cached_quota, now) : null;
  const unusable = isUnusable(account);
  const low = !!w && (w.five <= 10 || (w.week != null && w.week <= 10));
  const switchUnavailable = unusable || !w || w.five <= 0 || (w.week != null && w.week <= 0);
  const out = w && !unusable ? limitOut(codexSlotUsage(w), now) : null;

  const peer = twoPc?.enabled && twoPc.peer ? twoPc.peer : null;
  const onPeer = !!peer && (peer.live_accounts.some(l => l.account.name === account.name) || peer.selected?.name === account.name);
  const localLive = twoPc?.local.live_accounts.find(l => l.account.name === account.name);

  // Renew the login first when it has expired or the quota call is rejected; only a
  // renewal the backend reports as impossible leaves the account flagged for re-login.
  const refreshChatgpt = async () => {
    const quota = () => invoke('get_quota_by_id', { id: account.id });
    const heal = async () => {
      const r = await invoke<{ outcome: string; detail?: string }>('heal_account_token', { id: account.id });
      if (r.outcome === 'needs_login') throw new Error('NEEDS_LOGIN');
      if (r.outcome === 'retry') throw new Error(`Couldn't renew the login yet; it retries automatically every 10 min. ${r.detail ?? ''}`);
    };
    const exp = accessTokenExpiry(account);
    if (!current && exp && exp <= Date.now()) await heal();
    try { await quota(); }
    catch (e) {
      if (current || !/401|403|TOKEN_INVALID|TOKEN_REFRESH_TRANSIENT|refresh_token/i.test(String(e))) throw e;
      await heal();
      await quota();
    }
  };
  const refresh = async () => {
    setRefreshing(true);
    try {
      if (kind === 'chatgpt_oauth' && settings.remote_mode !== 'client') await refreshChatgpt();
      else await invoke(refreshCommand(account, settings), { id: account.id });
      setError(null);
      await onRefreshComplete();
    } catch (e) { setError(String(e)); await onRefreshComplete(); }
    finally { setRefreshing(false); }
  };
  const onResetResult = async (outcome: ResetOutcome) => {
    setNotice(outcome);
    if (outcome.refresh) await refresh();
  };
  const doSwitch = async () => { setSwitching(true); try { await onSwitch(account.id); } finally { setSwitching(false); } };
  // One-shot actions from the ⋯ menu; the outcome shows on the card like a reset does.
  const runAction = async (label: string, action: () => Promise<string>) => {
    try { setNotice({ ok: true, text: await action(), refresh: false }); await onRefreshComplete(); }
    catch (e) { setNotice({ ok: false, text: `${label} failed: ${String(e)}`, refresh: false }); }
  };
  const relay = kind === 'relay' ? relayCurrentState(account, settings.current_relay_accounts) : null;
  const googleCurrent = kind === 'antigravity_oauth' && settings.current_antigravity_account_id === account.id;
  const expiry = accountExpiryInfo(account.account_expires_at);
  const link = kind === 'relay' ? relayLink(account) : '';
  const menu: MenuItem[] = [
    ...(subscription ? [{ label: `Window priming (${primingWindowKind(account) === 'weekly' ? '7d' : '5h'})…`, onSelect: () => setDialog('priming') }] : []),
    ...(relay && relay.models.length > 0 && !relay.allCurrent ? [{ label: 'Use for its models', title: `Set current for: ${relay.models.join(', ')} (Codex / Google unchanged)`,
      onSelect: () => void runAction('Model switch', async () => { await invoke('switch_relay_model_account', { id: account.id, model: null }); return `${account.name} is now the current account for its models`; }) }] : []),
    ...(kind === 'antigravity_oauth' && !googleCurrent ? [{ label: 'Make Google current', title: 'Codex current account unchanged',
      onSelect: () => void runAction('Google switch', async () => { await invoke('switch_antigravity_account', { id: account.id }); return `Google current account switched to ${account.name}`; }) }] : []),
    ...(kind === 'relay' && isMimoRelay(account) ? [{ label: 'MiMo quota cookie…', onSelect: () => setDialog('cookie') }] : []),
    ...(link ? [{ label: 'Open provider console', title: link, onSelect: () => void openUrl(link).catch(e => setNotice({ ok: false, text: `Could not open ${link}: ${e}`, refresh: false })) }] : []),
    { label: 'Account expiry date…', onSelect: () => setDialog('expiry') },
    { label: 'Widget number & emoji…', onSelect: () => setDialog('widget') },
    { label: 'Copy account name', onSelect: () => void navigator.clipboard.writeText(account.name).then(() => setNotice({ ok: true, text: 'Account name copied', refresh: false })) },
    ...(settings.remote_mode === 'client' && kind !== 'antigravity_oauth' ? [{ label: 'Push to server', onSelect: () => void runAction('Push', async () => {
      const r = await invoke<{ upserted: string; quota_refreshed?: boolean }>('remote_push_account', { id: account.id });
      const action = r.upserted === 'created' ? 'new' : r.upserted === 'merged' ? 'merged into the account with the same email' : 'updated';
      return `${account.name} pushed to server (${action}${r.quota_refreshed ? ', quota refreshed' : ''})`;
    }) }] : []),
    { label: 'Delete account…', danger: true, onSelect: () => setDialog('delete') },
  ];

  const prime = codexPrimingStatus(account, priming, now);
  const needsLogin = subscription && !account.is_banned && (account.is_logged_out || account.is_token_invalid);
  const plan = w?.plan ? w.plan.toUpperCase() : kind === 'relay' ? 'RELAY' : kind === 'openai_key' ? 'API' : kind === 'antigravity_oauth' ? 'GOOGLE' : '';

  return <article className={`dash-card ${current ? 'current' : ''} ${low || unusable ? 'low' : ''} ${out ? `out-${out.kind}` : ''}`}>
    <div className="dash-top">
      <span className="dash-av">{account.name.charAt(0).toUpperCase()}</span>
      <span className="dash-name" title={account.name}>{account.name}</span>
      {current && <span className="dash-b cur">Current</span>}
      {onPeer && <span className="dash-b peer" title="The other PC is using or has selected this account">On {peer!.name || 'other PC'}</span>}
      {localLive && !current && <span className="dash-b cur">{localLive.connections} live</span>}
      {account.is_banned && <span className="dash-b bad">Banned</span>}
      {plan && <span className="dash-b">{plan}</span>}
      {subscription && <ResetCreditsChip quota={account.cached_quota} onOpen={() => setDialog('reset')} />}
      {account.is_session_anchor && <span className="dash-b info" title="Phone anchor: ~/.codex/auth.json follows this account; switching others moves the proxy only">📱 Anchor</span>}
      {relay?.isCurrent && <span className="dash-b cur" title={`Current for: ${relay.active.join(', ')}`}>{relay.label}</span>}
      {kind === 'antigravity_oauth' && <span className="dash-b">Google proxy</span>}
      {googleCurrent && <span className="dash-b cur">Google current</span>}
      {expiry.badge && <button type="button" className={`dash-b ${expiry.tone === 'expired' ? 'bad' : 'warn'} clickable`} title={expiry.title} onClick={() => setDialog('expiry')}>📅 {expiry.badge}</button>}
    </div>
    <OutBanner out={out} now={now} />
    {w ? <div className="dash-meters">
      <Meter label="5h" left={w.five} reset={countdown(w.fiveReset, now)} tone={toneFor(w.five)} />
      {w.week != null && <Meter label="7d" left={w.week} reset={countdown(w.weekReset, now)} tone={toneFor(w.week)} />}
    </div> : kind === 'relay' ? <RelayMeters account={account} now={now} onEditCookie={isMimoRelay(account) ? () => setDialog('cookie') : undefined} />
      : kind === 'antigravity_oauth' ? <GoogleMeters account={account} now={now} />
      : <div className="dash-placeholder">{subscription ? 'No quota data yet · refresh' : 'API key · billed per use, no quota window'}</div>}
    {error && !needsLogin && <div className="dash-sub bad" title={error}>Refresh failed · {error.replace(/^Error: /, '').slice(0, 90)}</div>}
    {notice && <div className={`dash-sub ${notice.ok ? 'ok' : 'bad'}`} role="status" title={notice.text}>{notice.text}</div>}
    <div className="dash-foot">
      {subscription && <span className={`dash-prime ${prime.tone}`} title={prime.title}><span className="dot" />{prime.text}</span>}
      <span className="sp" />
      <span title={account.cached_quota?.updated_at}>{account.cached_quota?.updated_at ? `synced ${ago(account.cached_quota.updated_at, now)}` : ''}</span>
      {!current && subscription && <button className="dash-act primary" disabled={switchUnavailable || switching} onClick={() => void doSwitch()}
        title={switchUnavailable ? 'Unavailable: invalid login or no quota left' : 'Switch to this account'}>{switching ? '…' : 'Switch'}</button>}
      {needsLogin && <button className="dash-act primary" onClick={onRelogin} title="Sign in with OpenAI to renew this account's saved login">Re-login</button>}
      <button className="dash-act" onClick={() => void refresh()} disabled={refreshing} title="Refresh quota" aria-label="Refresh quota"><RefreshCw size={12} className={refreshing ? 'spinning' : ''} /></button>
      <CardMenu items={menu} />
    </div>
    {dialog === 'reset' && <ResetCreditsModal id={account.id} name={account.name} onClose={() => setDialog(null)} onResult={onResetResult} />}
    {dialog === 'expiry' && <ExpiryEditor account={account} settings={settings} onUpdateAccount={onUpdateAccount} onClose={() => setDialog(null)} onSaved={onRefreshComplete} />}
    {dialog === 'widget' && <WidgetIdentityEditor account={account} onClose={() => setDialog(null)} onSaved={onRefreshComplete} />}
    {dialog === 'priming' && <PrimingEditor account={account} settings={settings} onClose={() => setDialog(null)} onSaved={onRefreshComplete} />}
    {dialog === 'cookie' && <MimoCookieEditor account={account} onClose={() => setDialog(null)} onSaved={refresh} />}
    <ConfirmModal isOpen={dialog === 'delete'} title="Confirm delete account"
      message={<p>Permanently delete account <strong>{account.name}</strong>?<br /><br />This cannot be undone; local auth for this account will be removed.</p>}
      confirmText="Delete permanently" onCancel={() => setDialog(null)}
      onConfirm={() => { setDialog(null); void onDelete(account.id); }} />
  </article>;
}

/** Manual reset credits ("🔄 N"): click to list them and spend one. Same rules as the table view. */
function ResetCreditsChip({ quota, onOpen }: { quota: Account['cached_quota']; onOpen: () => void }) {
  const credits = quota?.reset_credits;
  // A bucket at 0 means requests are rate limited; that is when a reset helps most.
  const limited = !!quota && (quota.five_hour_left === 0 || quota.weekly_left === 0
    || (!!quota.spark && (quota.spark.five_hour_left === 0 || quota.spark.weekly_left === 0)));
  if (credits === 0) return <span className="dash-b reset" title="Manual reset credits: 0 left, cannot reset">🔄 0</span>;
  if (credits == null) return <button type="button" className="dash-b reset clickable" onClick={onOpen}
    title="Upstream returned no reset-credit count (not necessarily zero). Click to query the credits.">🔄 ?</button>;
  return <button type="button" className={`dash-b reset clickable ${limited ? 'hot' : ''}`} onClick={onOpen}
    aria-label={`${credits} manual reset credit${credits === 1 ? '' : 's'}${limited ? ', rate limited' : ''}`}
    title={limited ? 'Rate limited (a quota bucket is at 0). Spend a manual reset now to recover; click for details.'
      : 'Manual reset credits. Click to list them (with expiry) and spend one to reset an exhausted window.'}>{limited ? '⚡' : ''}🔄 {credits}</button>;
}

type MenuItem = { label: string; title?: string; danger?: boolean; onSelect: () => void };

/** The card's ⋯ menu. Closes on Escape, an outside click or after a choice. */
function CardMenu({ items }: { items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key);
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key); };
  }, [open]);
  return <span className="dash-menu-wrap" ref={root}>
    <button className="dash-act" onClick={() => setOpen(o => !o)} aria-haspopup="menu" aria-expanded={open} title="More actions" aria-label="More actions"><MoreHorizontal size={12} /></button>
    {open && <div className="dash-menu" role="menu">
      {items.map(item => <button key={item.label} role="menuitem" className={item.danger ? 'danger' : ''} title={item.title}
        onClick={() => { setOpen(false); item.onSelect(); }}>{item.label}</button>)}
    </div>}
  </span>;
}

const pctTone = (left: number): Tone => toneFor(left);

/** Relay quota: reported windows as meters, otherwise the percentage or balance. */
function RelayMeters({ account, now, onEditCookie }: { account: Account; now: number; onEditCookie?: () => void }) {
  const cache = account.relay_usage_cache;
  if (!cache) return <div className="dash-placeholder">{onEditCookie ? <button className="dash-act" onClick={onEditCookie}>Add MiMo cookie to read quota</button> : 'No balance data yet · refresh'}</div>;
  const onlyGemini = /28100/.test(account.relay_base_url || '');
  const windows = (cache.windows ?? []).filter(w => !onlyGemini || /gemini models/i.test(w.label));
  if (windows.length) return <div className="dash-meters">{windows.map(w => {
    const known = typeof w.remaining_percent === 'number' && Number.isFinite(w.remaining_percent);
    const label = /gemini models/i.test(w.label) ? `G ${/7d|周/i.test(w.label) ? '7d' : '5h'}` : /claude and gpt/i.test(w.label) ? `C ${/7d|周/i.test(w.label) ? '7d' : '5h'}` : w.label.slice(0, 6);
    return known ? <Meter key={w.label} label={label} left={w.remaining_percent!} reset={countdown(w.reset_at ? w.reset_at * 1000 : null, now)} tone={pctTone(w.remaining_percent!)} title={w.label} />
      : <div key={w.label} className="dash-sub">{w.label}: unknown</div>;
  })}</div>;
  const unit = cache.unit ?? '';
  if (unit.includes('%')) return <div className="dash-meters"><Meter label="Quota" left={cache.remaining} reset={countdown(cache.next_reset_at ? cache.next_reset_at * 1000 : null, now)} tone={pctTone(cache.remaining)} /></div>;
  return <div className="dash-balance"><span className="dash-sub">Balance</span><b className={cache.is_active ? 'ok' : 'bad'}>{cache.remaining.toFixed(2)} {unit}</b></div>;
}

const antigravityGroup: Record<AntigravityWindow['group'], string> = {
  gemini: 'Gemini', 'gemini-argon': 'Gemini Argon', 'gemini-carbon': 'Gemini Carbon',
  shared: 'Claude & GPT (shared)', claude: 'Claude', gpt: 'GPT',
};

function AntigravityCard({ account, now, onRelogin, onChanged }: {
  account: AntigravityAccount;
  now: number;
  onRelogin: () => void;
  onChanged: () => Promise<unknown>;
}) {
  const [editTag, setEditTag] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const sampleFresh = account.at != null && now - account.at <= 15 * 60_000;
  const usable = account.enabled && account.auth === 'authenticated' && sampleFresh;
  const crossedReset = (w: AntigravityWindow) => w.awaitingRefresh ||
    (w.resetAt != null && account.at != null && account.at <= w.resetAt && w.resetAt <= now);
  const awaiting = usable && account.windows.some(crossedReset);
  const badge = account.auth === 'authenticated' ? 'Signed in' :
    account.auth === 'unauthenticated' ? 'Sign-in required' : 'Sign-in unknown';
  const status = awaiting ? 'Waiting for a fresh quota reading' :
    account.reason === 'token_expired' ? 'Google login expired · use ⋯ → Re-sign in to renew; showing last known' :
    account.reason === 'usage_unavailable' ? 'Quota unavailable' :
    !sampleFresh && account.auth === 'authenticated' && account.enabled ? 'Quota sample missing or stale' :
    account.state === 'limited' ? 'Limit reported' : account.state === 'available' ? 'Quota reported' : null;
  const id = antigravityIdentity(account.instanceId, account.label, account.tag, account.color);
  const menu: MenuItem[] = [
    { label: 'Tag & colour…', title: 'Short badge shown on this card and in the floating widget', onSelect: () => setEditTag(true) },
    { label: 'Re-sign in with Google…', title: 'Refresh this account’s Google OAuth token', onSelect: onRelogin },
    ...(account.managed ? [{ label: 'Remove account…', danger: true, title: 'Remove this Switcher-added Antigravity account', onSelect: () => setConfirmRemove(true) }] : []),
  ];
  const doRemove = async () => {
    setRemoving(true);
    try {
      await invoke('remove_switcher_antigravity_account', { instanceId: account.instanceId });
      setConfirmRemove(false);
      await onChanged();
    } finally {
      setRemoving(false);
    }
  };
  return <article className={`dash-card antigravity ${account.enabled && account.auth === 'authenticated' ? 'current' : ''}`}>
    <div className="dash-top">
      <span className="dash-av tagged" style={{ background: id.color }}
        title={`${id.tag} · ${account.email ?? account.instanceId}`}>{id.tag}</span>
      <AntigravityIcon size={13} />
      <span className="dash-name" title={account.email ?? account.instanceId}>{id.displayName}</span>
      <span className="dash-b">{account.managed ? 'Switcher' : account.enabled ? 'T3' : 'Disabled'}</span>
      {account.enabled && <span className="dash-b">{badge}</span>}
      <CardMenu items={menu} />
    </div>
    <div className="dash-meters">{account.windows.map(window => {
      const group = antigravityGroup[window.group];
      const period = window.kind === 'session' ? '5h' : window.kind === 'weekly' ? '7d' : 'Quota';
      const label = `${group} · ${period}`;
      const title = window.scope === 'models' ? `${label} · ${window.modelIds.join(', ')}` :
        window.scope === 'group' ? `${label} · group total` : `${label} · applicability unknown`;
      const lastKnownCrossed = window.lastKnownResetAt != null && account.at != null && account.at <= window.lastKnownResetAt && window.lastKnownResetAt <= now;
      const left = usable && !crossedReset(window)
        ? window.left
        : (account.enabled && account.auth === 'authenticated' && !lastKnownCrossed ? (window.lastKnownLeft ?? null) : null);
      const resetMs = usable ? window.resetAt : (!lastKnownCrossed ? (window.lastKnownResetAt ?? null) : null);
      return left == null ? <div key={window.id} className="dash-sub" title={title}>{label} · unknown</div>
        : <div key={window.id}>
          <div className="dash-sub" title={title}>{group}</div>
          <Meter label={period} title={title} left={left} tone={toneFor(left)} reset={countdown(resetMs, now)} />
        </div>;
    })}</div>
    <div className="dash-foot">
      <span>{status ?? (account.windows.length ? '' : 'No quota reported')}</span><span className="sp" />
      {usable && !awaiting && account.checkAfter != null && account.checkAfter > now &&
        <span title={new Date(account.checkAfter).toLocaleString()}>Check in {countdown(account.checkAfter, now)}</span>}
      {account.at != null && <span title={new Date(account.at).toLocaleString()}>Sample {ago(new Date(account.at).toISOString(), now)}</span>}
    </div>
    {editTag && <AntigravityTagEditor
      account={{ instanceId: account.instanceId, label: id.displayName, tag: account.tag ?? id.tag, color: account.color ?? id.color }}
      onClose={() => setEditTag(false)}
      onSaved={onChanged}
    />}
    <ConfirmModal
      isOpen={confirmRemove}
      title={`Remove Antigravity · ${id.displayName}?`}
      message={`Removes ${account.email ?? id.displayName} from Switcher’s Antigravity list. T3 files are never touched.`}
      confirmText="Remove"
      cancelText="Cancel"
      isLoading={removing}
      onConfirm={() => void doRemove()}
      onCancel={() => setConfirmRemove(false)}
    />
  </article>;
}

/** Google (Antigravity) per-model quota, lowest first; the rest are counted in the title. */
function GoogleMeters({ account, now }: { account: Account; now: number }) {
  const quotas = (account.auth_json as { model_quotas?: Record<string, AntigravityModelQuota> } | null)?.model_quotas ?? {};
  const rows = Object.entries(quotas)
    .map(([model, q]) => ({ model, left: typeof q.remaining_fraction === 'number' && Number.isFinite(q.remaining_fraction) ? q.remaining_fraction * 100 : null, reset: q.reset_time ? Date.parse(q.reset_time) : null }))
    .filter((r): r is { model: string; left: number; reset: number | null } => r.left != null)
    .sort((a, b) => a.left - b.left);
  if (!rows.length) return <div className="dash-placeholder">No model quota yet · refresh</div>;
  const visible = rows.slice(0, 3);
  return <div className="dash-meters" title={rows.map(r => `${r.model}: ${Math.round(r.left)}%`).join('\n')}>
    {visible.map(r => <Meter key={r.model} label={r.model.replace(/^gemini-/, 'g').replace(/^claude-/, 'c').slice(0, 6)} left={r.left} reset={countdown(r.reset, now)} tone={pctTone(r.left)} title={r.model} />)}
    {rows.length > visible.length && <div className="dash-sub">+{rows.length - visible.length} more models · hover for all</div>}
  </div>;
}

/** Expiry (ms) of the stored ChatGPT access token, read from its JWT `exp` claim. */
function accessTokenExpiry(account: Account): number | null {
  const auth = account.auth_json as { tokens?: { access_token?: string } } | null;
  const part = auth?.tokens?.access_token?.split('.')[1];
  if (!part) return null;
  try {
    const exp = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=')))?.exp;
    return typeof exp === 'number' ? exp * 1000 : null;
  } catch { return null; }
}

function codexPrimingStatus(account: Account, priming: PrimingData | null, now: number): { tone: string; text: string; title: string } {
  if (account.is_banned) return { tone: 'bad', text: 'Banned', title: 'OpenAI deactivated this account' };
  if (account.is_logged_out || account.is_token_invalid)
    return { tone: 'bad', text: 'Sign-in expired', title: `The saved login can't be renewed automatically. ${account.keepalive?.last_error ?? ''}` };
  const latest = priming?.monitor.events.filter(e => e.account === account.name).slice(-1)[0];
  // Background quota checks never renew tokens (by design), so an idle account whose
  // access token has expired fails every check with 401/403 until a manual refresh.
  const exp = accessTokenExpiry(account);
  if (exp && exp <= now)
    return { tone: 'warn', text: 'Renewing login…', title: `Access token expired ${new Date(exp).toLocaleString()}. It renews automatically within 10 minutes; ↻ renews it now.` };
  if (latest && /401\/403/.test(latest.message) && now - Date.parse(latest.at) < 60 * 60_000)
    return { tone: 'warn', text: 'Renewing login…', title: `${latest.message}${latest.count && latest.count > 1 ? ` (×${latest.count})` : ''}` };
  if (latest && eventTone(latest.status) === 'bad' && now - Date.parse(latest.at) < 60 * 60_000)
    return { tone: 'bad', text: latest.status.replace(/_/g, ' '), title: `${latest.message}${latest.count && latest.count > 1 ? ` (×${latest.count})` : ''}` };
  const p = account.window_priming;
  const weeklyMode = (account.cached_quota?.primary_window_seconds ?? 0) >= 86_400;
  const enabled = p?.configured ? (weeklyMode ? p.weekly_enabled : p.five_hour_enabled) : true;
  if (!enabled) return { tone: 'dim', text: 'Priming off', title: 'Window priming disabled for this account' };
  return { tone: 'ok', text: weeklyMode ? 'Weekly auto-prime' : '5h auto-prime', title: p?.last_success_at ? `Last success ${new Date(p.last_success_at).toLocaleString()}` : 'No priming success recorded yet' };
}

// ---------------- Claude card ----------------

type ClaudeNotice = { kind: 'added' | 'removed' | 'error'; label: string; path: string };

/** After Add: the folder to put into T3 before anyone signs in, so no login lands in another slot. */
function ClaudeSetupNotice({ notice, onClose }: { notice: ClaudeNotice; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => { try { await navigator.clipboard.writeText(notice.path); setCopied(true); } catch { setCopied(false); } };
  return <div className={`dash-notice ${notice.kind === 'error' ? 'bad' : ''}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
    {notice.kind === 'added' && <>
      <strong>{notice.label} is ready.</strong> Before signing in, add a Claude provider in T3 with this home path:
      <code className="dash-path">{notice.path}</code>
      <span className="dash-notice-acts"><button className="dash-act" onClick={() => void copy()}>{copied ? 'Copied' : 'Copy path'}</button>
        <span>Then press <b>Sign in</b> on the {notice.label} card.</span></span>
    </>}
    {notice.kind === 'removed' && <><strong>{notice.label} removed.</strong> Its login was kept in <code className="dash-path">{notice.path}</code>
      <span className="dash-notice-acts"><span>Remove or repoint its T3 provider too.</span></span></>}
    {notice.kind === 'error' && <><strong>{notice.label} failed.</strong> {notice.path}</>}
    <button className="dash-notice-x" onClick={onClose} aria-label="Dismiss">×</button>
  </div>;
}

function ClaudeCard({ slot, index, now, t3, priming, duplicateOf, onRefresh, onSignIn, onRemove, onTagSaved }: {
  slot: ClaudeSlot; index: number; duplicateOf?: string; now: number; t3: T3Status | null; priming: PrimingData | null; onRefresh: () => void; onSignIn: () => void; onRemove?: () => void; onTagSaved: () => Promise<unknown>;
}) {
  const { account, usage, error, loading, signingIn, loginError, overrides } = slot;
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [editTag, setEditTag] = useState(false);
  const [copied, setCopied] = useState(false);
  const menu: MenuItem[] = [
    { label: 'Tag & colour…', title: 'The short tag shown on this card and in the widget', onSelect: () => setEditTag(true) },
    { label: copied ? 'Folder path copied' : 'Copy folder path (T3 home path)', title: account.config_dir,
      onSelect: () => void navigator.clipboard.writeText(account.config_dir).then(() => setCopied(true), () => setCopied(false)) },
    ...(onRemove ? [{ label: 'Remove account…', danger: true, title: 'Hide this slot; its folder and login are kept', onSelect: () => setConfirmRemove(true) }] : []),
  ];
  const profile = t3?.connected ? t3.profiles.find(p => p.id === account.id) : undefined;
  const t3Badge = profile?.selected_threads ? (profile.active_threads > 0 ? 'Active in T3' : 'Current in T3') : null;
  const session = claudeSession(usage);
  const sessionLeft = session ? Math.max(0, 100 - session.used_percent) : null;
  const claudePriming = (priming?.claude_accounts ?? []).find(p => p.profile_id === account.id) ?? (priming?.claude_accounts ?? [])[index];
  const out = usage ? limitOut(claudeSlotUsage(account.id, usage), now) : null;

  return <article className={`dash-card claude ${t3Badge ? 'current' : ''} ${sessionLeft != null && sessionLeft <= 10 ? 'low' : ''} ${out ? `out-${out.kind}` : ''}`}>
    <div className="dash-top">
      <span className={`dash-av${account.tag ? ' tagged' : ''}`} style={account.tag && account.color ? { background: account.color } : undefined}
        title={account.tag ? `${account.tag} · ${account.label}` : account.label}>{account.tag ?? claudeSlotNumber(account.id) ?? index + 1}</span>
      <span className="dash-name" title={usage?.account ?? account.label}>{account.label}{usage?.account ? ` · ${usage.account}` : ''}</span>
      {t3Badge && <span className="dash-b t3" title={`${profile!.selected_threads} unsettled T3 thread(s); ${profile!.active_threads} active turn(s)`}>{t3Badge}</span>}
      {usage ? <span className="dash-b" title={usage.rate_limit_tier ?? undefined}>{claudePlan(usage)}</span> : !loading && <span className="dash-b warn">Sign in</span>}
      {usage?.credits && <ClaudeCreditsChip credits={usage.credits} />}
      {overrides.length > 0 && <span className="dash-b warn" title={`This account's settings.json sets ${overrides.join(', ')}. That can replace the subscription login with an API key or another endpoint, so usage billed there is not on this subscription. Read-only: nothing here is changed.`}>⚠ {overrides.length === 1 ? overrides[0] : `${overrides.length} auth overrides`}</span>}
    </div>
    <OutBanner out={out} now={now} />
    {duplicateOf && <div className="dash-sub bad" role="alert" title="Two slots on one login share one quota. Re-login this slot with a different Claude account.">Same Claude login as {duplicateOf} — counted twice. Re-login with a different account.</div>}
    {signingIn && <div className="dash-placeholder">Finish Claude sign-in in your browser…</div>}
    {!signingIn && usage && <div className="dash-meters">
      {usage.windows.map((w, i) => {
        const left = Math.max(0, 100 - w.used_percent);
        const isSession = w === session;
        const tone = toneFor(left) === 'ok' ? (isSession || i === 1 ? 'claude' : 'claude-alt') : toneFor(left);
        return <Meter key={`${w.label}-${i}`} label={meterLabel(w.label)} left={left} reset={countdown(w.resets_at ? Date.parse(w.resets_at) : null, now)} tone={tone}
          threshold={isSession} title={`${w.label}${w.weekly_allowance_percent != null ? ` · ${w.weekly_allowance_percent}% of weekly quota` : ''}`} />;
      })}
    </div>}
    {!signingIn && !usage && <div className="dash-placeholder" title={error ?? undefined}>{loading ? 'Reading subscription limits…' : 'Not signed in · no usage yet'}</div>}
    {(loginError || (error && usage && !signingIn)) && <div className="dash-sub bad" title={loginError ?? error ?? ''}>{loginError ?? `${error!.slice(0, 80)} · showing last known`}</div>}
    <div className="dash-foot">
      {claudePriming && <span className={`dash-prime ${claudePriming.last_error ? 'bad' : claudePriming.enabled ? 'ok' : 'dim'}`} title={claudePriming.last_error ?? claudePriming.status}>
        <span className="dot" />{claudePriming.last_error ? 'Priming error' : claudePriming.enabled ? '5h auto-prime' : 'Priming off'}</span>}
      <span className="sp" />
      {usage && <span title={usage.updated_at}>{ago(usage.updated_at, now)}</span>}
      <button className={`dash-act ${usage ? '' : 'primary'}`} disabled={signingIn || loading} onClick={onSignIn}>{signingIn ? 'Signing in…' : usage ? 'Re-login' : 'Sign in'}</button>
      <button className="dash-act" disabled={loading || signingIn} onClick={onRefresh} title="Refresh usage" aria-label="Refresh usage"><RefreshCw size={12} className={loading ? 'spinning' : ''} /></button>
      <CardMenu items={menu} />
    </div>
    {editTag && <ClaudeTagEditor account={account} onClose={() => setEditTag(false)} onSaved={onTagSaved} />}
    {onRemove && <ConfirmModal isOpen={confirmRemove} title={`Remove ${account.label}?`}
      message={<p>{account.label}{usage?.account ? ` (${usage.account})` : ''} disappears from the cards, widget and priming.<br /><br />
        Its folder is renamed, not deleted, so the login can be restored. Remove or repoint its T3 provider too, or T3 keeps using that login.</p>}
      confirmText="Remove account" onCancel={() => setConfirmRemove(false)}
      onConfirm={() => { setConfirmRemove(false); onRemove(); }} />}
  </article>;
}

/** Claude has no manual reset credits. Its only way past a limit before the reset is
 *  Usage credits (paid extra usage), which the account holder turns on at claude.ai. */
function ClaudeCreditsChip({ credits }: { credits: NonNullable<ClaudeUsageData['credits']> }) {
  const note = 'Claude has no manual reset credits like ChatGPT.';
  if (credits.enabled && credits.spend_limit_reached)
    return <span className="dash-b bad" title={`${note} Usage credits are on, but this period's spending cap is reached: at a plan limit this account now waits for the reset.`}>Credits capped</span>;
  if (credits.enabled)
    return <span className="dash-b t3" title={`${note} Usage credits are on: after a plan limit, usage continues and is billed as credits.`}>Credits on</span>;
  return <span className="dash-b" title={`${note} Usage credits are ${credits.user_disabled ? 'switched off' : 'off'}: at a plan limit this account waits for the reset time shown on its meter. They can be turned on in this account's claude.ai settings.`}>Credits off</span>;
}

/** "Session · 5 hours" → "5h", "Weekly · all models" → "7d", "Weekly · Fable" → "Fable". */
function meterLabel(label: string) {
  if (/session|5 hours/i.test(label)) return '5h';
  if (/all models/i.test(label)) return '7d';
  const scoped = label.split('·')[1]?.trim();
  return scoped ? scoped.slice(0, 6) : label.slice(0, 6);
}
