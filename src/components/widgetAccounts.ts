export type WidgetAccount = { id: string };
export type ClaudeActivity = { connected: boolean; profiles: { id: string; active_threads: number; selected_threads: number }[] };

/** Safety cap on widget rows per provider. The real limit is the saved count: Codex up to three, Claude one per Switcher slot. */
export const MAX_WIDGET_SLOTS = 32;
/** The six fixed Claude slots, in order. Slots added later are `account-N` (N >= 7). */
export const CLAUDE_SLOT_IDS = ['default', 'secondary', 'tertiary', 'quaternary', 'quinary', 'senary'] as const;
/** The card number of a Claude slot: 1-6 for the fixed slots, N for `account-N`; null if unknown. */
export function claudeSlotNumber(id: string | null | undefined): number | null {
  const fixed = CLAUDE_SLOT_IDS.indexOf(id as typeof CLAUDE_SLOT_IDS[number]);
  if (fixed >= 0) return fixed + 1;
  const m = /^account-([1-9]\d?)$/.exec(id ?? '');
  return m && Number(m[1]) >= 7 ? Number(m[1]) : null;
}
export function selectWidgetAccounts<T extends WidgetAccount>(accounts: T[], mode: 'active' | 'selected' | 'smart', count: number, selectedIds: string[], activeIds: string[]): T[] {
  const ids = mode === 'selected' ? selectedIds : [...activeIds, ...accounts.map(a => a.id)];
  return [...new Set(ids)].map(id => accounts.find(a => a.id === id)).filter((a): a is T => a != null).slice(0, Math.max(1, Math.min(MAX_WIDGET_SLOTS, count)));
}

export function activeClaudeIds(status: ClaudeActivity | null): string[] {
  if (!status?.connected) return [];
  return status.profiles.filter(p => p.active_threads > 0 || p.selected_threads > 0)
    .sort((a, b) => b.active_threads - a.active_threads || b.selected_threads - a.selected_threads)
    .map(p => p.id);
}

export type BrokerAccount = {
  instanceId: string; switcherId: string; activeTurns: number; threads: number;
  limit: { state: 'available' | 'stopped' | 'unknown'; until: string | null };
  tier: string | null; rank: number | null; isNext: boolean;
};
export type BrokerStatus = { available: boolean; reason?: string; generatedAt?: string; connected?: boolean; accounts?: BrokerAccount[];
  recent?: { at: string; kind: 'moved' | 'resumed' | 'scheduled'; title: string; from: string | null; to: string | null }[];
  upcoming?: { kind: 'scheduled_resume' | 'needs_click' | 'pending'; title: string; account: string | null; at: string | null }[] };
export type SlotUsage = { id: string; left5?: number; left7?: number; reset5?: number | null; reset7?: number | null };
export type SmartState = { ids: string[]; pending: string[] | null; immediateKey: string };
export type LimitKind = '5h' | '7d' | 'stop';
export type LimitedAccount<T> = { account: T; until: number | null; kind: LimitKind };

/** A window counts as spent at 0% left (weekly: at 1%, matching the broker's 99%-used stop) until its reset passes. */
const spent = (left: number | undefined, reset: number | null | undefined, floor: number, now: number) =>
  left != null && left <= floor && (reset == null || reset * 1000 > now);

/** Which limit keeps an account out now, and when it is back (epoch seconds). The weekly limit outranks the 5h one. */
export function limitOut(u: Omit<SlotUsage, 'id'> | undefined, now = Date.now()): { kind: '5h' | '7d'; until: number | null } | null {
  if (!u) return null;
  const week = spent(u.left7, u.reset7, 1, now), five = spent(u.left5, u.reset5, 0, now);
  if (!week && !five) return null;
  const times = [week ? u.reset7 : null, five ? u.reset5 : null].filter((n): n is number => n != null && Number.isFinite(n));
  return { kind: week ? '7d' : '5h', until: times.length ? Math.max(...times) : null };
}

/** Headroom that can really be used now: the 5h window only counts while the weekly window has room. */
export function usableLeft(u: Omit<SlotUsage, 'id'> | undefined, now = Date.now()): number {
  if (!u || limitOut(u, now)) return 0;
  const live = (left: number | undefined, reset: number | null | undefined) => left == null ? 100 : reset != null && reset * 1000 <= now ? 100 : left;
  return Math.max(0, Math.min(100, live(u.left5, u.reset5), live(u.left7, u.reset7)));
}

/** Handoff candidate status for one Claude slot (the "Claude handoff" pane). An account is eligible only when it is
 *  signed in, its sign-in did not fail, neither the weekly nor the 5h limit keeps it out now, and the headroom that
 *  weekly limits allow is above the handoff threshold. (It used to look at the 5h window alone, so an account out for
 *  the week showed as "Eligible" at 100% and handoffs and spawns could be sent to it.) */
export type HandoffStatus = { tone: 'ok' | 'warn' | 'bad'; label: string; usable: number; eligible: boolean };
export function handoffEligibility(input: { hasUsage: boolean; usage: Omit<SlotUsage, 'id'> | undefined; loginError?: string | null; signingIn?: boolean; floor?: number }, now = Date.now()): HandoffStatus {
  const floor = input.floor ?? 10;
  if (input.signingIn) return { tone: 'warn', label: 'Signing in…', usable: 0, eligible: false };
  if (input.loginError) return { tone: 'bad', label: 'Sign-in failed', usable: 0, eligible: false };
  if (!input.hasUsage) return { tone: 'warn', label: 'Sign in', usable: 0, eligible: false };
  const out = limitOut(input.usage, now);
  if (out) return { tone: 'bad', label: `${out.kind === '7d' ? 'Out for the week' : '5h limit'}${out.until != null ? ` · back ${istWhen(out.until * 1000, now)}` : ''}`, usable: 0, eligible: false };
  const usable = usableLeft(input.usage, now);
  if (usable <= floor) return { tone: 'bad', label: 'Below threshold', usable, eligible: false };
  return { tone: 'ok', label: 'Eligible', usable, eligible: true };
}

type ClaudeWindowLike = { label: string; used_percent: number; resets_at?: string | null };
/** Claude usage windows → slot usage (session and the all-models weekly window). */
export function claudeSlotUsage(id: string, usage: { windows: ClaudeWindowLike[] } | null | undefined): SlotUsage {
  const session = usage?.windows.find(w => w.label.startsWith('Session'));
  const weekly = usage?.windows.find(w => w.label === 'Weekly · all models');
  const reset = (s?: string | null) => s && Number.isFinite(Date.parse(s)) ? Date.parse(s) / 1000 : null;
  return { id, left5: session ? 100 - session.used_percent : undefined, left7: weekly ? 100 - weekly.used_percent : undefined, reset5: reset(session?.resets_at), reset7: reset(weekly?.resets_at) };
}

/** Soonest return first; unknown return times last. */
export const byReturn = <L extends { until: number | null }>(a: L, b: L) => (a.until ?? Infinity) - (b.until ?? Infinity);

/** Short widget label for why broker data is not shown. The backend reason strings come from
 *  src-tauri/src/t3_broker.rs; "Broker off" alone hid whether the broker was stopped or only
 *  waiting for T3 to reconnect (20 Nov 2026). */
export function brokerOffLabel(status: BrokerStatus | null, now = Date.now()): string {
  if (!status) return 'Broker status unreadable';
  const r = status.reason ?? '';
  if (/absent|not running/i.test(r)) return 'Broker not running';
  if (/disconnected|awaiting shell snapshot/i.test(r)) return 'Broker waiting for T3';
  if (/expired|future/i.test(r)) return 'Broker stalled (no update for 2.5 min)';
  if (status.available && !status.connected) return 'Broker waiting for T3';
  if (status.available) {
    const age = now - Date.parse(status.generatedAt ?? '');
    if (!(age >= 0 && age <= 150_000)) return 'Broker stalled (no update for 2.5 min)';
  }
  return 'Broker status unreadable';
}
export function freshBroker(status: BrokerStatus | null, now = Date.now()): BrokerStatus | null {
  const age = now - Date.parse(status?.generatedAt ?? '');
  return status?.available && status.connected && age >= 0 && age <= 150_000 ? status : null;
}
export function brokerActiveIds(status: BrokerStatus): string[] {
  return [...(status.accounts ?? [])].filter(a => a.activeTurns > 0 || a.threads > 0)
    .sort((a,b) => b.activeTurns - a.activeTurns || b.threads - a.threads).map(a => a.switcherId);
}
export function claudeUsagePriority(usage: SlotUsage[], now = Date.now()): string[] {
  const expiring = (a: SlotUsage) => a.left7 != null && a.left7 >= 10 && a.reset7 != null && a.reset7 * 1000 > now && a.reset7 * 1000 - now <= 48 * 3600_000;
  const headroom = (a: SlotUsage) => Math.min(a.left5 ?? -1, a.left7 ?? -1);
  return [...usage].sort((a,b) => Number(expiring(b)) - Number(expiring(a))
    || (expiring(a) && expiring(b) ? a.reset7! - b.reset7! : headroom(b) - headroom(a))).map(a => a.id);
}

// Pure refresh transition. Only confirmed priority changes wait for a second sample;
// activity, limits, membership and slot-count changes take effect immediately.
export function selectSmartAccounts<T extends WidgetAccount>({ accounts, count, activeIds, priorityIds, usage = [], broker = null, previous = null, now = Date.now() }:
  { accounts: T[]; count: number; activeIds: string[]; priorityIds: string[]; usage?: SlotUsage[]; broker?: BrokerStatus | null; previous?: SmartState | null; now?: number }):
  { accounts: T[]; limited: LimitedAccount<T>[]; state: SmartState } {
  const limited: LimitedAccount<T>[] = [];
  for (const account of accounts) {
    const b = broker?.accounts?.find(a => a.switcherId === account.id);
    const out = limitOut(usage.find(a => a.id === account.id), now);
    if (b?.limit.state === 'stopped') {
      const at = b.limit.until ? Date.parse(b.limit.until) / 1000 : NaN;
      limited.push({account, until: Number.isFinite(at) ? at : out?.until ?? null, kind: out?.kind ?? 'stop'});
    } else if (b?.limit.state !== 'available' && out) limited.push({account, until: out.until, kind: out.kind});
  }
  limited.sort(byReturn);
  const eligible = accounts.filter(a => !limited.some(l => l.account.id === a.id));
  const first = activeIds.find(id => eligible.some(a => a.id === id));
  const ranked = [...(broker?.accounts ?? [])].filter(a => a.rank != null).sort((a,b) => a.rank! - b.rank!).map(a => a.switcherId);
  const priorities = [...ranked,...priorityIds];
  const desired = [...new Set([...(first ? [first] : []), ...priorities, ...eligible.map(a => a.id)])].filter(id => eligible.some(a => a.id === id)).slice(0,Math.max(1,Math.min(MAX_WIDGET_SLOTS,count)));
  const immediateKey = JSON.stringify([activeIds[0] ?? '', first ?? '', count, accounts.map(a=>a.id).sort(), limited.map(l=>[l.account.id,l.until]).sort(), broker?.accounts?.map(a=>[a.switcherId,a.limit.state,a.limit.until]).sort() ?? null]);
  const same = (a: string[] | null, b: string[]) => JSON.stringify(a) === JSON.stringify(b);
  const immediate = !previous || previous.immediateKey !== immediateKey;
  const ids = immediate || same(previous?.ids ?? null, desired) || same(previous?.pending ?? null, desired) ? desired : previous!.ids;
  const state = {ids, immediateKey, pending:same(ids,desired) ? null : desired};
  return {accounts:ids.map(id=>eligible.find(a=>a.id===id)).filter((a):a is T=>a!=null),limited,state};
}
export const istTime = (at?: string | number | null): string => {
  if (at == null || !Number.isFinite(typeof at === 'number' ? at : Date.parse(at))) return 'unknown';
  return new Date(at).toLocaleTimeString('en-GB',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false});
};
/** IST time; adds the weekday (within 6 days) or the date when the moment is not today in IST. */
export const istWhen = (at?: string | number | null, now = Date.now()): string => {
  const ms = at == null ? NaN : typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(ms)) return 'unknown';
  const day = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  if (day(ms) === day(now)) return istTime(ms);
  const opts: Intl.DateTimeFormatOptions = Math.abs(ms - now) < 6 * 86400_000 ? { weekday: 'short' } : { day: 'numeric', month: 'short' };
  return `${new Date(ms).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', ...opts })} ${istTime(ms)}`;
};
/** The part of an email before the @, used as the account's display name. */
export const emailName = (email?: string | null): string | null => email?.split('@')[0]?.trim() || null;
const accountLabel = (id: string | null, names: Record<string, string> = {}) => (id && names[id]) || (claudeSlotNumber(id) ? `Acct ${claudeSlotNumber(id)}` : 'account');
/** One footer line: the latest broker move, else the next scheduled resume. Needs-click items are
 *  deliberately not shown: they are mostly idle subagents on a stopped account that need no action. */
export function brokerSwapLine(status: BrokerStatus, now = Date.now(), names: Record<string, string> = {}): string | null {
  const upcoming = (status.upcoming ?? []).filter(item => item.kind !== 'needs_click');
  const recent = [...(status.recent ?? [])].filter(item => item.kind !== 'scheduled'
    && Date.parse(item.at) <= now && now - Date.parse(item.at) < 2 * 3600_000)
    .sort((a,b)=>Date.parse(b.at)-Date.parse(a.at))[0];
  if (recent) return `${recent.kind === 'moved' ? 'Moved' : 'Resumed'} ${istTime(recent.at)} · ${recent.from ? `${accountLabel(recent.from, names)} → ` : ''}${accountLabel(recent.to, names)} · ${recent.title}`;
  const next = [...upcoming].filter(item => item.at ? Date.parse(item.at) > now : item.kind === 'pending')
    .sort((a,b)=>(a.at ? Date.parse(a.at) : Infinity)-(b.at ? Date.parse(b.at) : Infinity))[0];
  if (!next) return null;
  return next.kind === 'scheduled_resume' ? `Resume check ${istWhen(next.at, now)}` : `Pending: ${next.title}`;
}
