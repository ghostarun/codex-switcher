import { ClaudeT3Status } from './ClaudeT3Status';
import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import './ClaudeUsage.css';

export type ClaudeUsageData = { account: string; plan: string; rate_limit_tier?: string | null; updated_at: string; windows: { label: string; used_percent: number; resets_at: string | null; weekly_allowance_percent?: number | null }[];
  /** Usage credits (paid usage past plan limits); absent when Anthropic did not report it. */
  credits?: { enabled: boolean; spend_limit_reached: boolean; user_disabled: boolean } | null };
export function claudePlan(usage: ClaudeUsageData) {
  const plan = usage.plan.replace(/[_-]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  const tier = usage.rate_limit_tier ?? '';
  const multiplier = tier.includes('20x') ? '20×' : tier.includes('5x') ? '5×' : '';
  return `${plan}${multiplier ? ` · ${multiplier}` : ''}`;
}
function resetText(at: string | null, now: number) {
  if (!at || !Number.isFinite(Date.parse(at))) return null;
  const minutes = Math.ceil((Date.parse(at) - now) / 60000);
  if (minutes <= 0) return 'Reset pending refresh';
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60);
  return `Resets in ${days ? `${days}d ` : ''}${hours}h ${minutes % 60}m`;
}
type ClaudeAccount = { id: string; label: string; config_dir: string };

export function ClaudeUsage() {
  const [handoff, setHandoff] = useState(false);
  const [saving, setSaving] = useState(false);
  const [accounts, setAccounts] = useState<ClaudeAccount[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void invoke<{ enabled: boolean }>('get_claude_handoff_settings').then(next => { if (active) setHandoff(next.enabled); }).catch(e => { if (active) setError(String(e)); });
    void invoke<ClaudeAccount[]>('get_claude_accounts').then(next => { if (active) setAccounts(next); })
      .catch(e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, []);
  const toggleHandoff = async (enabled: boolean) => {
    setSaving(true);
    try { await invoke('set_claude_handoff_enabled', { enabled }); setHandoff(enabled); setError(null); }
    catch (e) { setError(String(e)); }
    finally { setSaving(false); }
  };
  return <div className="claude-accounts">
    <label className="cu-handoff"><input type="checkbox" checked={handoff} disabled={saving} onChange={e => void toggleHandoff(e.target.checked)} /><span><strong>T3 automatic account handoff · 10% remaining</strong><small>When 5-hour quota reaches 10%, switch to an eligible signed-in account after the current turn. T3 keeps the conversation and model. Only signed-in accounts on this PC are eligible.</small></span></label>
    {error && <p role="alert">{error}</p>}
    {accounts.map(account => <ClaudeAccountUsage key={account.id} account={account} />)}
  </div>;
}

function ClaudeAccountUsage({ account }: { account: ClaudeAccount }) {
  const [usage, setUsage] = useState<ClaudeUsageData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(Date.now());
  const refresh = async (force = false) => {
    setLoading(true);
    try { setUsage(await invoke<ClaudeUsageData>('get_claude_usage', { force, accountId: account.id })); setError(null); }
    catch (e) {
      setError(String(e));
      const last = await invoke<ClaudeUsageData | null>('get_last_claude_usage', { accountId: account.id }).catch(() => null);
      if (last) setUsage(current => current ?? last);
    }
    finally { setLoading(false); }
  };
  const signIn = async () => {
    setSigningIn(true);
    setLoginError(null);
    try {
      const notice = await invoke<string | null>('start_claude_login', { accountId: account.id });
      setUsage(null);
      await refresh(true);
      if (notice) setLoginError(notice);
    } catch (e) { setLoginError(String(e)); }
    finally { setSigningIn(false); }
  };
  useEffect(() => {
    let active = true;
    const poll = async () => { if (active) await refresh(); };
    void poll();
    const timer = setInterval(() => void poll(), 300_000);
    const clock = setInterval(() => setNow(Date.now()), 30_000);
    return () => { active = false; clearInterval(timer); clearInterval(clock); };
  }, [account.id]);
  const copyHome = async () => {
    try {
      await navigator.clipboard.writeText(account.config_dir);
      setCopied(true);
    } catch (e) { setLoginError(String(e)); }
  };
  return <section className="claude-usage" aria-label={`Claude ${account.label} subscription limits`}>
    <header className="cu-header">
      <div className="cu-brand"><span className="cu-star" aria-hidden="true">✳</span><div><h3>Claude</h3><span className="cu-subtitle">{account.label} · Subscription usage</span><ClaudeT3Status accountId={account.id} /></div></div>
      <div className="cu-actions">{usage && <span className="cu-plan" title={usage.rate_limit_tier ?? undefined}>{claudePlan(usage)}</span>}
        <button className="cu-refresh cu-login" disabled={signingIn || loading} onClick={() => void signIn()}>{signingIn ? 'Signing in…' : usage ? 'Re-login' : 'Sign in'}</button>
        <button className="cu-refresh" disabled={loading || signingIn} onClick={() => void refresh(true)}>{loading ? 'Updating…' : '↻ Refresh'}</button></div>
    </header>
    {signingIn && <p className="cu-notice" role="status">Finish Claude sign-in in your browser.{account.id !== 'default' ? ` Choose the Claude login for ${account.label}.` : ''} Usage will refresh automatically when you finish.</p>}
    {loginError && <p className="cu-notice" role="alert">{loginError}</p>}
    {usage && <p className="cu-account">{usage.account}</p>}
    {error && !signingIn && <p className="cu-notice" role="status">{error}{usage ? ' Showing last known limits.' : ''}</p>}
    {!usage && !error && !signingIn && <p className="cu-notice">Reading subscription limits…</p>}
    {usage && <>
      <div className="cu-meters">{usage.windows.map((w, index) => {
        const left = Math.max(0, 100 - w.used_percent);
        const reset = resetText(w.resets_at, now);
        return <div className={`cu-meter${left <= 10 ? ' exhausted' : ''}`} key={`${w.label}-${index}`}>
          <div className="cu-meter-heading"><span>{w.label}</span><strong>{left.toFixed(1)}% <small>left</small></strong></div>
          <div className="cu-track" role="progressbar" aria-label={`${w.label} remaining`} aria-valuenow={Math.min(100, left)} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${Math.min(100, left)}%` }} /></div>
          {reset && <div className="cu-meter-detail"><time title={w.resets_at ?? undefined}>{reset}</time></div>}
          {w.weekly_allowance_percent != null && <p className="cu-allowance">Included allowance · {w.weekly_allowance_percent}% of weekly quota</p>}
        </div>;
      })}</div>
      <footer className="cu-footer">{error ? 'Last successful update' : 'Updated'} {new Date(usage.updated_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}<span>Auto-refresh · 5 min</span></footer>
    </>}
    <details className="cu-setup">
      <summary>Use {account.label} in T3 Code</summary>
      <p>In T3 Settings → Providers, add a Claude provider for this account. Set its Home path to this folder, then choose that provider when starting a thread.</p>
      <div className="cu-config"><code>{account.config_dir}</code><button className="cu-refresh" onClick={() => void copyHome()}>{copied ? 'Copied' : 'Copy home path'}</button></div>
      <p>Each account keeps its own login, settings and session history. A running thread stays on its chosen account. Automatic handoff follows the switch above.</p>
    </details>
  </section>;
}
