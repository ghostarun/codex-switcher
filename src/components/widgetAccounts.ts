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
export function brokerActiveRunningIds(status: BrokerStatus): string[] {
  return [...(status.accounts ?? [])].filter(a => a.activeTurns > 0)
    .sort((a, b) => b.activeTurns - a.activeTurns || b.threads - a.threads).map(a => a.switcherId);
}
export function claudeUsagePriority(usage: SlotUsage[], now = Date.now()): string[] {
  const twHours = (a: SlotUsage) => a.reset7 != null && a.reset7 * 1000 > now ? (a.reset7 * 1000 - now) / 3_600_000 : null;
  const expiring = (a: SlotUsage) => { const tw = twHours(a); return a.left7 != null && a.left7 >= 10 && tw != null && tw <= 48; };
  const lowSession = (a: SlotUsage) => a.left5 != null && a.left5 < 25;
  const urgency = (a: SlotUsage) => { const tw = twHours(a); return tw != null && tw > 0 && a.left7 != null ? a.left7 / tw : -1; };
  const headroom = (a: SlotUsage) => Math.min(a.left5 ?? -1, a.left7 ?? -1);
  return [...usage].sort((a, b) => Number(expiring(b)) - Number(expiring(a))
    || Number(lowSession(a)) - Number(lowSession(b))
    || urgency(b) - urgency(a)
    || headroom(b) - headroom(a)
    || (a.reset7 ?? Infinity) - (b.reset7 ?? Infinity)).map(a => a.id);
}

// Smart selection with stable on-screen ordering:
// - Promotes ALL actively running accounts (up to count), then fills by broker rank / urgency.
// - Active, limit, priority/use-first tier, membership, and slot-count changes apply immediately.
// - Idle accounts keep their existing slot unless a challenger beats an incumbent by > 5 urgency
//   points (or broker rank promotes a priority/use-first account), and rows already visible keep
//   their relative order so the list never jumps around.
export function selectSmartAccounts<T extends WidgetAccount>({ accounts, count, activeIds, priorityIds, usage = [], broker = null, previous = null, now = Date.now() }:
  { accounts: T[]; count: number; activeIds: string[]; priorityIds: string[]; usage?: SlotUsage[]; broker?: BrokerStatus | null; previous?: SmartState | null; now?: number }):
  { accounts: T[]; limited: LimitedAccount<T>[]; state: SmartState } {
  const limited: LimitedAccount<T>[] = [];
  for (const account of accounts) {
    const b = broker?.accounts?.find(a => a.switcherId === account.id);
    const out = limitOut(usage.find(a => a.id === account.id), now);
    if (b?.limit.state === 'stopped') {
      const at = b.limit.until ? Date.parse(b.limit.until) / 1000 : NaN;
      const validBrokerUntil = Number.isFinite(at) && at * 1000 > now ? at : null;
      limited.push({ account, until: validBrokerUntil ?? out?.until ?? null, kind: out?.kind ?? 'stop' });
    } else if (b?.limit.state !== 'available' && out) limited.push({ account, until: out.until, kind: out.kind });
  }
  limited.sort(byReturn);
  const eligible = accounts.filter(a => !limited.some(l => l.account.id === a.id));
  const eligibleSet = new Set(eligible.map(a => a.id));
  const limit = Math.max(1, Math.min(MAX_WIDGET_SLOTS, count));

  const activePinned = [...new Set(activeIds.filter(id => eligibleSet.has(id)))].slice(0, limit);
  const rankedAccounts = [...(broker?.accounts ?? [])]
    .filter(a => a.rank != null && eligibleSet.has(a.switcherId))
    .sort((a, b) => a.rank! - b.rank!);
  const tierPinned = rankedAccounts
    .filter(a => a.tier === 'priority' || a.tier === 'use-first')
    .map(a => a.switcherId);
  const rankedIds = rankedAccounts.map(a => a.switcherId);
  const orderedPool = [...new Set([...activePinned, ...tierPinned, ...rankedIds, ...priorityIds, ...eligible.map(a => a.id)])]
    .filter(id => eligibleSet.has(id));

  // Score idle accounts on a 0-100 scale for anti-jitter replacement comparison (> 5pt gap required).
  const idleScore = (id: string): number => {
    const u = usage.find(x => x.id === id);
    if (!u) return 0;
    const tw = u.reset7 != null && u.reset7 * 1000 > now ? (u.reset7 * 1000 - now) / 3_600_000 : null;
    if (tw != null && tw > 0 && u.left7 != null) return Math.min(100, (u.left7 / tw) * 15);
    return usableLeft(u, now);
  };

  const mustInclude = [...new Set([...activePinned, ...tierPinned])].slice(0, limit);
  const prevIdle = (previous?.ids ?? []).filter(id => eligibleSet.has(id) && !mustInclude.includes(id));

  let chosenIds: string[];
  if (!previous) {
    chosenIds = orderedPool.slice(0, limit);
  } else {
    const slotsLeft = Math.max(0, limit - mustInclude.length);
    const keptIdle = prevIdle.slice(0, slotsLeft);
    const challengers = orderedPool.filter(id => !mustInclude.includes(id) && !keptIdle.includes(id));
    // Fill any open slots first.
    while (keptIdle.length < slotsLeft && challengers.length > 0) {
      keptIdle.push(challengers.shift()!);
    }
    // Only swap an incumbent idle row if a challenger beats it decisively (> 5 pts) or outranks it via broker.
    if (keptIdle.length > 0 && challengers.length > 0) {
      for (const ch of challengers) {
        const chScore = idleScore(ch);
        const chBrokerIdx = rankedIds.indexOf(ch);
        let worstIdx = -1;
        let worstScore = Infinity;
        for (let i = 0; i < keptIdle.length; i++) {
          const inc = keptIdle[i];
          const incScore = idleScore(inc);
          const incBrokerIdx = rankedIds.indexOf(inc);
          const brokerWins = chBrokerIdx >= 0 && incBrokerIdx >= 0 && chBrokerIdx + 1 < incBrokerIdx;
          if ((chScore - incScore > 5 || brokerWins) && incScore < worstScore) {
            worstScore = incScore;
            worstIdx = i;
          }
        }
        if (worstIdx >= 0) keptIdle[worstIdx] = ch;
      }
    }
    // Keep existing on-screen rows in their prior relative order; new promotions sit at the top.
    const selectedSet = new Set([...mustInclude, ...keptIdle]);
    const prevOrder = previous.ids.filter(id => selectedSet.has(id));
    const newcomers = orderedPool.filter(id => selectedSet.has(id) && !prevOrder.includes(id));
    // Always keep actively running accounts at the top; preserve order for stable idle rows.
    const activeSet = new Set(activePinned);
    const rest = [...newcomers.filter(id => !activeSet.has(id)), ...prevOrder.filter(id => !activeSet.has(id))];
    chosenIds = [...activePinned, ...rest].slice(0, limit);
  }

  const immediateKey = JSON.stringify([activePinned, tierPinned, limit, accounts.map(a => a.id).sort(), limited.map(l => [l.account.id, l.until]).sort()]);
  const state: SmartState = { ids: chosenIds, immediateKey, pending: null };
  return { accounts: chosenIds.map(id => eligible.find(a => a.id === id)).filter((a): a is T => a != null), limited, state };
}

export function antigravityLimitedAccounts(
  accounts: { instanceId: string; label: string; enabled: boolean; state: string; checkAfter?: number | null; windows: { kind: string; group: string; left: number | null; resetAt: number | null }[] }[],
  now = Date.now(),
): { id: string; label: string; until: number | null; kind: LimitKind }[] {
  const out: { id: string; label: string; until: number | null; kind: LimitKind }[] = [];
  for (const a of accounts) {
    if (!a.enabled) continue;
    const gemini = a.windows.filter(w => w.group.startsWith('gemini') && w.kind !== 'other');
    const spentWin = gemini.filter(w => w.left != null && w.left <= 0 && (w.resetAt == null || w.resetAt > now));
    if (a.state !== 'limited' && spentWin.length === 0) continue;
    const weeklySpent = spentWin.find(w => w.kind === 'weekly');
    const kind: LimitKind = weeklySpent ? '7d' : spentWin.length ? '5h' : 'stop';
    const times = spentWin.map(w => w.resetAt).filter((t): t is number => t != null && Number.isFinite(t));
    const untilMs = times.length ? Math.max(...times) : (a.checkAfter ?? null);
    out.push({ id: a.instanceId, label: a.label, until: untilMs != null ? Math.floor(untilMs / 1000) : null, kind });
  }
  return out.sort(byReturn);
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
