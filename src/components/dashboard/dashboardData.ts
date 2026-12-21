// Data hooks and pure helpers for the Accounts dashboard. Every hook polls one
// existing backend command; nothing here invents values the backend did not send.
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { Account, CachedQuota } from '../../hooks/useAccounts';
import type { ClaudeUsageData } from '../ClaudeUsage';

/** Poll a Tauri command; keeps the last good value when a later poll fails. */
export function usePoll<T>(command: string, intervalMs: number, refreshEvent?: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try { setData(await invoke<T>(command)); setError(null); }
    catch (e) { setError(String(e)); }
  }, [command]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), intervalMs);
    const unlisten = refreshEvent ? listen(refreshEvent, () => void refresh()) : null;
    return () => { clearInterval(timer); void unlisten?.then(f => f()); };
  }, [refresh, intervalMs, refreshEvent]);
  return { data, error, refresh };
}

// ---- Backend payload shapes (mirrors of existing commands) ----
export type NextPreview = { candidates: { id: string; name: string; override_allowed: boolean }[]; override_id: string | null };
type Identity = { key: string; name: string };
export type PcNode = { live_accounts: { account: Identity; connections: number; since: number }[]; switcher_version: string; t3_version: string | null; protocol_version: number; name: string; ip: string; primary: boolean; proxy_running: boolean; selected: Identity | null; last_served: Identity | null; last_request_at: number | null };
export type TwoPcStatus = { enabled: boolean; prefer_separate: boolean; local: PcNode; peer: PcNode | null; peer_ip: string; peer_online: boolean; sharing: boolean; error: string | null };
export type PrimingEvent = { at: string; first_at?: string | null; count?: number; account: string; status: string; message: string };
export type ClaudePrimingState = { profile_id?: string; label?: string; account: string; enabled: boolean; status: string; last_check_at: string | null; last_success_at: string | null; last_error: string | null; reset_at: string | null };
export type PrimingData = {
  monitor: { last_check_at: string | null; owner: string; events: PrimingEvent[] };
  claude?: ClaudePrimingState; claude_accounts?: ClaudePrimingState[]; claude_local_owner?: boolean;
  local_owner: boolean; mode: string;
  accounts: { id: string; name: string; blocked: boolean; reset_at: number | null; priming: { five_hour_enabled: boolean; weekly_enabled: boolean; last_attempt_at: string | null; last_success_at: string | null; last_error: string | null } | null }[];
};
export type T3Status = { connected: boolean; profiles: { id: string; active_threads: number; selected_threads: number }[] };
export type BrokerThread = { title: string; active: boolean; model: string | null; updatedAt: string | null };
export type BrokerAccount = { instanceId?: string; switcherId: string; activeTurns: number; threads: number; threadList?: BrokerThread[]; limit: { state: 'available' | 'stopped' | 'unknown'; until: string | null }; tier?: string | null; rank?: number | null; isNext?: boolean };
export type BrokerRecent = { at: string; kind: 'moved' | 'resumed' | 'scheduled'; title: string; from: string | null; to: string | null };
export type BrokerUpcoming = { kind: 'scheduled_resume' | 'needs_click' | 'pending'; title: string; account: string | null; at: string | null };
export type T3Broker = { available: true; connected: boolean; generatedAt: string; accounts: BrokerAccount[]; state?: string; brokerPid?: number; versionVerified?: boolean; recent?: BrokerRecent[]; upcoming?: BrokerUpcoming[] } | { available: false; reason: string };
export type AntigravityWindow = {
  id: string;
  kind: 'session' | 'weekly' | 'other';
  group: 'gemini' | 'gemini-argon' | 'gemini-carbon' | 'shared' | 'claude' | 'gpt';
  scope: 'group' | 'models' | 'unknown';
  modelIds: string[];
  left: number | null;
  resetAt: number | null;
  awaitingRefresh: boolean;
  lastKnownLeft?: number | null;
  lastKnownResetAt?: number | null;
};
export type AntigravityAccount = {
  instanceId: string;
  label: string;
  enabled: boolean;
  auth: 'authenticated' | 'unauthenticated' | 'unknown';
  at: number | null;
  state: 'unknown' | 'available' | 'held' | 'limited';
  reason: 'unverified_broker' | 'disabled' | 'auth_unknown' | 'usage_unavailable' | 'stale_sample' | 'awaiting_refresh' | 'applicability_unknown' | 'token_expired' | null;
  checkAfter: number | null;
  windows: AntigravityWindow[];
  tag?: string | null;
  color?: string | null;
  email?: string | null;
  managed?: boolean | null;
};
export type T3Antigravity = { status: 'available'; generatedAt: string; accounts: AntigravityAccount[] }
  | { status: 'unavailable'; reason: string };
// Cross-project quota balance (A7 + Claude, earliest reset first), from `t3-broker balance --write` (get_quota_balance).
export type BalanceRow = { tag: string; switcherId: string; instanceId: string | null; weeklyLeft: number | null; weeklyResetAt: string | null;
  sessionLeft: number | null; activeTurns: number | null; cap: number; eligible: boolean; reserved: boolean; reasons: string[] };
export type BalanceDecision = { family: 'claude' | 'antigravity' | 'none'; instanceId: string | null; tag: string | null; model: string | null;
  reason: string | null; warning: string | null; deferUntil: string | null };
export type BalancePlan = {
  version: 1; generatedAt: string;
  claude: { rows: BalanceRow[]; edf: string[]; reserve: string[]; totalLeftPercent: number | null; wasteAtRiskPercent: number | null; statusFresh: boolean };
  antigravity: { instanceId: string; state: string; weeklyLeft: number | null; weeklyResetAt: string | null; sessionLeft: number | null;
    avgBurnPerH: number | null; needRatePerH: number | null; paceRatio: number | null; exhaustInH: number | null; reasons: string[] };
  decisions: Record<string, BalanceDecision>; pins: { title: string }[];
};
export type QuotaBalance = { status: 'available'; plan: BalancePlan } | { status: 'unavailable'; reason: string };
export type ClaudeAccount = { id: string; label: string; config_dir: string; tag?: string | null; color?: string | null };

export const useNextPreview = () => usePoll<NextPreview>('get_next_account_options', 10_000, 'accounts-updated');
export const useTwoPc = () => usePoll<TwoPcStatus>('get_two_pc_status', 5_000);
export const usePriming = () => usePoll<PrimingData>('get_priming_monitor', 10_000);
export const useT3Status = () => usePoll<T3Status>('get_claude_t3_status', 10_000);
export const useT3Broker = () => usePoll<T3Broker>('get_t3_broker_status', 10_000);
export const useT3Antigravity = () => usePoll<T3Antigravity>('get_t3_antigravity_status', 10_000, 'antigravity-accounts-updated');
export const useQuotaBalance = () => usePoll<QuotaBalance>('get_quota_balance', 30_000);

// ---- Claude usage for every slot, lifted so cards, glance strip and handoff tab share it ----
export type ClaudeSlot = {
  account: ClaudeAccount;
  usage: ClaudeUsageData | null;
  error: string | null;
  loading: boolean;
  signingIn: boolean;
  loginError: string | null;
  /** Names (never values) of auth-overriding settings in this slot's settings.json. */
  overrides: string[];
};

/** Slots signed in as the same Claude account as an earlier slot: id → that earlier slot's label.
 *  Two slots on one login share one quota, so the second only looks like extra capacity. */
export function duplicateLogins(slots: ClaudeSlot[]): Record<string, string> {
  const first = new Map<string, string>();
  const out: Record<string, string> = {};
  for (const s of slots) {
    const who = s.usage?.account?.trim().toLowerCase();
    if (!who || !who.includes('@')) continue;
    const earlier = first.get(who);
    if (earlier) out[s.account.id] = earlier; else first.set(who, s.account.label);
  }
  return out;
}

export function useClaudeSlots() {
  const [slots, setSlots] = useState<ClaudeSlot[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const slotsRef = useRef(slots);
  slotsRef.current = slots;
  const patch = (id: string, change: Partial<ClaudeSlot>) =>
    setSlots(current => current.map(s => s.account.id === id ? { ...s, ...change } : s));

  const refreshOne = useCallback(async (id: string, force = false) => {
    patch(id, { loading: true });
    try {
      const usage = await invoke<ClaudeUsageData>('get_claude_usage', { force, accountId: id });
      const overrides = await invoke<string[]>('get_claude_auth_overrides', { accountId: id }).catch(() => [] as string[]);
      patch(id, { usage, error: null, loading: false, overrides });
    } catch (e) {
      const last = await invoke<ClaudeUsageData | null>('get_last_claude_usage', { accountId: id }).catch(() => null);
      setSlots(current => current.map(s => s.account.id === id
        ? { ...s, error: String(e), loading: false, usage: s.usage ?? last } : s));
    }
  }, []);

  const signIn = useCallback(async (id: string) => {
    patch(id, { signingIn: true, loginError: null });
    try {
      const notice = await invoke<string | null>('start_claude_login', { accountId: id });
      patch(id, { usage: null });
      await refreshOne(id, true);
      if (notice) patch(id, { loginError: notice });
    } catch (e) { patch(id, { loginError: String(e) }); }
    finally { patch(id, { signingIn: false }); }
  }, [refreshOne]);

  /** Re-reads the slot list, keeping what each existing card already shows. */
  const reload = useCallback(async () => {
    const accounts = await invoke<ClaudeAccount[]>('get_claude_accounts');
    const known = new Map(slotsRef.current.map(s => [s.account.id, s]));
    setSlots(accounts.map(account => { const k = known.get(account.id); return k ? { ...k, account } : null; }).map((k, i) => k ?? { account: accounts[i], usage: null, error: null, loading: false, signingIn: false, loginError: null, overrides: [] }));
    setListError(null);
    accounts.filter(a => !known.has(a.id)).forEach(a => void refreshOne(a.id));
    return accounts;
  }, [refreshOne]);

  useEffect(() => {
    let active = true;
    invoke<ClaudeAccount[]>('get_claude_accounts').then(accounts => {
      if (!active) return;
      setSlots(accounts.map(account => ({ account, usage: null, error: null, loading: false, signingIn: false, loginError: null, overrides: [] })));
      accounts.forEach(a => void refreshOne(a.id));
    }).catch(e => { if (active) setListError(String(e)); });
    const timer = setInterval(() => slotsRef.current.forEach(s => void refreshOne(s.account.id)), 300_000);
    const unlisten = listen<{ accountId?: string }>('claude-accounts-updated', (event) => {
      void reload().then(() => {
        const id = event.payload?.accountId;
        if (id) void refreshOne(id, true);
      });
    });
    return () => { active = false; clearInterval(timer); void unlisten.then(f => f()); };
  }, [refreshOne, reload]);

  const refreshAll = () => slotsRef.current.forEach(s => void refreshOne(s.account.id, true));
  /** Creates the next `account-N` folder. Returns the new account so its folder can be put into T3. */
  const addSlot = useCallback(async () => { const added = await invoke<ClaudeAccount>('add_claude_account'); await reload(); return added; }, [reload]);
  /** Parks an added slot's folder (renamed, never deleted). */
  const removeSlot = useCallback(async (id: string) => { const parked = await invoke<string>('remove_claude_account', { accountId: id }); await reload(); return parked; }, [reload]);
  return { slots, listError, refreshOne, refreshAll, signIn, addSlot, removeSlot, reload };
}

// ---- Pure helpers ----

/** Remaining %, treating a window whose reset has passed since the last fetch as full. */
export function effectiveLeft(left: number, resetAt: number | null | undefined, updatedAt: string | undefined, now: number) {
  if (resetAt && Date.parse(updatedAt ?? '') < resetAt * 1000 && resetAt * 1000 <= now) return 100;
  return left;
}

/** Compact countdown: "32m", "4h 02m", "5d 2h". */
export function countdown(targetMs: number | null | undefined, now: number): string | null {
  if (!targetMs || !Number.isFinite(targetMs)) return null;
  const minutes = Math.ceil((targetMs - now) / 60_000);
  if (minutes <= 0) return 'now';
  const d = Math.floor(minutes / 1440), h = Math.floor((minutes % 1440) / 60), m = minutes % 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m`;
}

export function ago(iso: string | null | undefined, now: number): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return 'never';
  const minutes = Math.max(0, Math.round((now - t) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

export type Tone = 'ok' | 'warn' | 'bad';
export const toneFor = (left: number): Tone => left <= 10 ? 'bad' : left <= 30 ? 'warn' : 'ok';

export type CodexWindows = { five: number; week: number | null; fiveReset: number | null; weekReset: number | null; plan: string };
export function codexWindows(q: CachedQuota | null | undefined, now: number): CodexWindows | null {
  if (!q) return null;
  const free = (q.plan_type ?? '').toLowerCase() === 'free';
  return {
    five: effectiveLeft(q.five_hour_left, q.five_hour_reset_at, q.updated_at, now),
    week: q.weekly_reset_at || !free ? effectiveLeft(q.weekly_left, q.weekly_reset_at, q.updated_at, now) : null,
    fiveReset: q.five_hour_reset_at ? q.five_hour_reset_at * 1000 : null,
    weekReset: q.weekly_reset_at ? q.weekly_reset_at * 1000 : null,
    plan: q.plan_type ?? '',
  };
}

export function isUnusable(account: Account) {
  return account.is_banned || account.is_logged_out || account.is_token_invalid;
}

/** Event status → timeline colour class. */
export function eventTone(status: string): 'ok' | 'info' | 'bad' {
  if (['success', 'recovered', 'quota_checked'].includes(status)) return 'ok';
  if (['failed', 'auth_required', 'storage_error', 'quota_error', 'restarting'].includes(status)) return 'bad';
  return 'info';
}

/** Claude 5-hour session window, by label (backend labels it "Session · 5 hours"). */
export function claudeSession(usage: ClaudeUsageData | null) {
  return usage?.windows.find(w => /session|5 hours/i.test(w.label)) ?? usage?.windows[0] ?? null;
}
