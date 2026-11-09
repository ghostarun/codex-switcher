export type WidgetAccount = { id: string };
export type ClaudeActivity = { connected: boolean; profiles: { id: string; active_threads: number; selected_threads: number }[] };

export function selectWidgetAccounts<T extends WidgetAccount>(accounts: T[], mode: 'active' | 'selected' | 'smart', count: number, selectedIds: string[], activeIds: string[]): T[] {
  const ids = mode === 'selected' ? selectedIds : [...activeIds, ...accounts.map(a => a.id)];
  return [...new Set(ids)].map(id => accounts.find(a => a.id === id)).filter((a): a is T => a != null).slice(0, Math.max(1, Math.min(3, count)));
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
export type LimitedAccount<T> = { account: T; until: number | null };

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
export function selectSmartAccounts<T extends WidgetAccount>({ accounts, count, activeIds, priorityIds, usage = [], broker = null, previous = null }:
  { accounts: T[]; count: number; activeIds: string[]; priorityIds: string[]; usage?: SlotUsage[]; broker?: BrokerStatus | null; previous?: SmartState | null }):
  { accounts: T[]; limited: LimitedAccount<T>[]; state: SmartState } {
  const limited: LimitedAccount<T>[] = [];
  for (const account of accounts) {
    const b = broker?.accounts?.find(a => a.switcherId === account.id);
    const u = usage.find(a => a.id === account.id);
    const usageBlocked = u != null && ((u.left5 ?? 1) <= 0 || (u.left7 ?? 1) <= 0);
    const blocked = b?.limit.state === 'stopped' || (b?.limit.state !== 'available' && usageBlocked);
    if (blocked) {
      const times = [u?.left5 != null && u.left5 <= 0 ? u.reset5 : null, u?.left7 != null && u.left7 <= 0 ? u.reset7 : null].filter((n): n is number => n != null && Number.isFinite(n));
      const at = b?.limit.until ? Date.parse(b.limit.until) / 1000 : null;
      limited.push({account,until:b?.limit.state === 'stopped' ? at != null && Number.isFinite(at) ? at : null : times.length ? Math.max(...times) : null});
    }
  }
  const eligible = accounts.filter(a => !limited.some(l => l.account.id === a.id));
  const first = activeIds.find(id => eligible.some(a => a.id === id));
  const priorities = broker ? [...(broker.accounts ?? [])].filter(a => a.rank != null).sort((a,b) => a.rank! - b.rank!).map(a => a.switcherId) : priorityIds;
  const desired = [...new Set([...(first ? [first] : []), ...priorities, ...eligible.map(a => a.id)])].filter(id => eligible.some(a => a.id === id)).slice(0,Math.max(1,Math.min(3,count)));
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
const accountLabel = (id: string | null) => id === 'default' ? 'Acct 1' : id === 'secondary' ? 'Acct 2' : id === 'tertiary' ? 'Acct 3' : 'account';
const shortTitle = (title: string) => title.length > 9 ? `${title.slice(0,8)}…` : title;
export function brokerSwapLine(status: BrokerStatus): string | null {
  const recent = [...(status.recent ?? [])].sort((a,b)=>Date.parse(b.at)-Date.parse(a.at))[0];
  if (recent) return `${recent.kind === 'moved' ? 'Moved' : recent.kind === 'resumed' ? 'Resumed' : 'Scheduled'} ${shortTitle(recent.title)}: ${recent.from ? `${accountLabel(recent.from)} → ` : ''}${accountLabel(recent.to)}, ${istTime(recent.at)}`;
  const next = [...(status.upcoming ?? [])].sort((a,b)=>(a.at ? Date.parse(a.at) : Infinity)-(b.at ? Date.parse(b.at) : Infinity))[0];
  if (!next) return null;
  return next.kind === 'needs_click' ? `Needs your click: ${shortTitle(next.title)}` : next.kind === 'scheduled_resume'
    ? `Resumes at ${istTime(next.at)} on ${accountLabel(next.account)}` : `Pending: ${shortTitle(next.title)}`;
}
