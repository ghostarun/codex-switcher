// Accounts page card view: glance strip, one card per Codex and Claude account,
// and detail tabs. The classic table stays available behind "Table view".
import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { RefreshCw, MoreHorizontal, Table2 } from 'lucide-react';
import { effectiveKind, type Account, type AppSettings } from '../../hooks/useAccounts';
import { claudePlan, type ClaudeUsageData } from '../ClaudeUsage';
import {
  ago, claudeSession, codexWindows, countdown, eventTone, isUnusable, toneFor,
  useClaudeSlots, useNextPreview, usePriming, useT3Status, useTwoPc,
  type ClaudeSlot, type PrimingData, type T3Status, type Tone, type TwoPcStatus,
} from './dashboardData';
import { DashboardTabs } from './DashboardTabs';
import { ResetCreditsModal, type ResetOutcome } from '../ResetCreditsModal';
import './AccountsDashboard.css';

type Props = {
  accounts: Account[];
  currentId: string | null;
  settings: AppSettings;
  onSwitch: (id: string) => void | Promise<void>;
  onRefreshComplete: () => void | Promise<void>;
  onOpenTable: () => void;
  onRelogin: (account: Account) => void;
};

function useNow(intervalMs = 30_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), intervalMs); return () => clearInterval(t); }, [intervalMs]);
  return now;
}

export function AccountsDashboard({ accounts, currentId, settings, onSwitch, onRefreshComplete, onOpenTable, onRelogin }: Props) {
  const now = useNow();
  const next = useNextPreview();
  const twoPc = useTwoPc();
  const priming = usePriming();
  const t3 = useT3Status();
  const claude = useClaudeSlots();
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
  const codexAccounts = accounts;
  const refreshCodexAll = async () => {
    setRefreshingAll(true);
    const cmd = settings.remote_mode === 'client' ? 'remote_refresh_account_quota' : 'get_quota_by_id';
    await Promise.allSettled(codexAccounts.filter(a => effectiveKind(a) === 'chatgpt_oauth').map(a => invoke(cmd, { id: a.id })));
    await onRefreshComplete();
    setRefreshingAll(false);
  };

  return <div className="dash">
    <GlanceStrip accounts={codexAccounts} now={now} next={next} twoPc={twoPc.data} priming={priming.data} claude={claude.slots} handoff={handoff} />

    <div className="dash-prov">
      <h2>Codex</h2><span className="dash-rule" />
      <button className="dash-tool" onClick={() => void refreshCodexAll()} disabled={refreshingAll}><RefreshCw size={12} className={refreshingAll ? 'spinning' : ''} /> Refresh all</button>
      <button className="dash-tool" onClick={onOpenTable}><Table2 size={12} /> Table view</button>
    </div>
    {codexAccounts.length === 0
      ? <p className="dash-empty">No Codex accounts yet. Use “+ Add Account”.</p>
      : <section className="dash-grid">{codexAccounts.map(a => <CodexCard key={a.id} account={a} now={now} current={a.id === currentId}
          settings={settings} twoPc={twoPc.data} priming={priming.data} onSwitch={onSwitch} onRefreshComplete={onRefreshComplete} onOpenTable={onOpenTable} onRelogin={() => onRelogin(a)} />)}</section>}

    {claude.slots.length > 0 && <>
      <div className="dash-prov claude">
        <h2>Claude</h2><span className="dash-rule" />
        <button className="dash-tool" onClick={claude.refreshAll}><RefreshCw size={12} /> Refresh all</button>
      </div>
      <section className="dash-grid">{claude.slots.map((slot, index) => <ClaudeCard key={slot.account.id} slot={slot} index={index} now={now}
        t3={t3.data} priming={priming.data} onRefresh={() => void claude.refreshOne(slot.account.id, true)} onSignIn={() => void claude.signIn(slot.account.id)} />)}</section>
    </>}
    {claude.listError && <p className="dash-alert" role="alert">Claude accounts: {claude.listError}</p>}

    <DashboardTabs now={now} twoPc={twoPc.data} twoPcError={twoPc.error} priming={priming.data} primingError={priming.error}
      claude={claude.slots} t3={t3.data} handoff={handoff} handoffError={handoffError} onToggleHandoff={toggleHandoff} />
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

  const codex = accounts.filter(a => effectiveKind(a) === 'chatgpt_oauth').map(a => ({ a, w: codexWindows(a.cached_quota, now) })).filter(x => x.w);
  const fiveSum = codex.reduce((s, x) => s + x.w!.five, 0);
  const weekly = codex.filter(x => x.w!.week != null);
  const weekSum = weekly.reduce((s, x) => s + x.w!.week!, 0);
  const lowCount = codex.filter(x => x.w!.five <= 10).length;

  const signedIn = claude.map(s => ({ s, w: claudeSession(s.usage) })).filter(x => x.w);
  const claudeSum = signedIn.reduce((s, x) => s + Math.max(0, 100 - x.w!.used_percent), 0);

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
      <div className="dash-k"><span>Codex pool · 5h</span><span>{Math.round(fiveSum)} / {codex.length * 100}%</span></div>
      <Pool parts={codex.map(x => ({ key: x.a.id, value: x.w!.five, tone: toneFor(x.w!.five), title: `${x.a.name}: ${Math.round(x.w!.five)}%` }))} total={codex.length * 100} />
      <div className="dash-sub">{weekly.length ? `Weekly ${Math.round(weekSum)} / ${weekly.length * 100}%` : 'No weekly data'}{lowCount ? ` · ${lowCount} low` : ''}</div>
    </div>

    <div className="dash-g">
      <div className="dash-k"><span>Claude pool · 5h</span><span>{signedIn.length ? `${Math.round(claudeSum)} / ${claude.length * 100}%` : '—'}</span></div>
      <Pool claude parts={signedIn.map(x => ({ key: x.s.account.id, value: Math.max(0, 100 - x.w!.used_percent), tone: toneFor(100 - x.w!.used_percent), title: `${x.s.account.label}: ${Math.round(100 - x.w!.used_percent)}%` }))} total={Math.max(1, claude.length) * 100} />
      <div className="dash-sub">{signedIn.length}/{claude.length} signed in · handoff {handoff == null ? '…' : handoff ? 'on at 10%' : 'off'}</div>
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

function CodexCard({ account, now, current, settings, twoPc, priming, onSwitch, onRefreshComplete, onOpenTable, onRelogin }: {
  account: Account; now: number; current: boolean; settings: AppSettings; twoPc: TwoPcStatus | null; priming: PrimingData | null;
  onSwitch: (id: string) => void | Promise<void>; onRefreshComplete: () => void | Promise<void>; onOpenTable: () => void; onRelogin: () => void;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [notice, setNotice] = useState<ResetOutcome | null>(null);
  useEffect(() => { if (!notice) return; const t = setTimeout(() => setNotice(null), 10_000); return () => clearTimeout(t); }, [notice]);
  const kind = effectiveKind(account);
  const subscription = kind === 'chatgpt_oauth';
  const w = subscription ? codexWindows(account.cached_quota, now) : null;
  const unusable = isUnusable(account);
  const low = !!w && (w.five <= 10 || (w.week != null && w.week <= 10));
  const switchUnavailable = unusable || !w || w.five <= 0 || (w.week != null && w.week <= 0);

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
      if (kind === 'relay') await invoke('refresh_relay_usage', { id: account.id });
      else if (kind === 'antigravity_oauth') await invoke('refresh_antigravity_quota', { id: account.id });
      else if (settings.remote_mode === 'client') await invoke('remote_refresh_account_quota', { id: account.id });
      else await refreshChatgpt();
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

  const prime = codexPrimingStatus(account, priming, now);
  const needsLogin = subscription && !account.is_banned && (account.is_logged_out || account.is_token_invalid);
  const plan = w?.plan ? w.plan.toUpperCase() : kind === 'relay' ? 'RELAY' : kind === 'openai_key' ? 'API' : kind === 'antigravity_oauth' ? 'GOOGLE' : '';

  return <article className={`dash-card ${current ? 'current' : ''} ${low || unusable ? 'low' : ''}`}>
    <div className="dash-top">
      <span className="dash-av">{account.name.charAt(0).toUpperCase()}</span>
      <span className="dash-name" title={account.name}>{account.name}</span>
      {current && <span className="dash-b cur">Current</span>}
      {onPeer && <span className="dash-b peer" title="The other PC is using or has selected this account">On {peer!.name || 'other PC'}</span>}
      {localLive && !current && <span className="dash-b cur">{localLive.connections} live</span>}
      {account.is_banned && <span className="dash-b bad">Banned</span>}
      {plan && <span className="dash-b">{plan}</span>}
      {subscription && <ResetCreditsChip quota={account.cached_quota} onOpen={() => setResetOpen(true)} />}
    </div>
    {w ? <div className="dash-meters">
      <Meter label="5h" left={w.five} reset={countdown(w.fiveReset, now)} tone={toneFor(w.five)} />
      {w.week != null && <Meter label="7d" left={w.week} reset={countdown(w.weekReset, now)} tone={toneFor(w.week)} />}
    </div> : <div className="dash-placeholder">{subscription ? 'No quota data yet · refresh' : 'Balance and model quota in table view'}</div>}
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
      <button className="dash-act" onClick={onOpenTable} title="More actions (priming, expiry, delete…) in table view" aria-label="More actions"><MoreHorizontal size={12} /></button>
    </div>
    {resetOpen && <ResetCreditsModal id={account.id} name={account.name} onClose={() => setResetOpen(false)} onResult={onResetResult} />}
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

function ClaudeCard({ slot, index, now, t3, priming, onRefresh, onSignIn }: {
  slot: ClaudeSlot; index: number; now: number; t3: T3Status | null; priming: PrimingData | null; onRefresh: () => void; onSignIn: () => void;
}) {
  const { account, usage, error, loading, signingIn, loginError } = slot;
  const profile = t3?.connected ? t3.profiles.find(p => p.id === account.id) : undefined;
  const t3Badge = profile?.selected_threads ? (profile.active_threads > 0 ? 'Active in T3' : 'Current in T3') : null;
  const session = claudeSession(usage);
  const sessionLeft = session ? Math.max(0, 100 - session.used_percent) : null;
  const claudePriming = (priming?.claude_accounts ?? []).find(p => p.profile_id === account.id) ?? (priming?.claude_accounts ?? [])[index];

  return <article className={`dash-card claude ${t3Badge ? 'current' : ''} ${sessionLeft != null && sessionLeft <= 10 ? 'low' : ''}`}>
    <div className="dash-top">
      <span className="dash-av">{index + 1}</span>
      <span className="dash-name" title={usage?.account ?? account.label}>{account.label}{usage?.account ? ` · ${usage.account}` : ''}</span>
      {t3Badge && <span className="dash-b t3" title={`${profile!.selected_threads} unsettled T3 thread(s); ${profile!.active_threads} active turn(s)`}>{t3Badge}</span>}
      {usage ? <span className="dash-b" title={usage.rate_limit_tier ?? undefined}>{claudePlan(usage)}</span> : !loading && <span className="dash-b warn">Sign in</span>}
      {usage?.credits && <ClaudeCreditsChip credits={usage.credits} />}
    </div>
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
    </div>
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
