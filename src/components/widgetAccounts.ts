export type WidgetAccount = { id: string };
export type ClaudeActivity = { connected: boolean; profiles: { id: string; active_threads: number; selected_threads: number }[] };

export function selectWidgetAccounts<T extends WidgetAccount>(accounts: T[], mode: 'active' | 'selected', count: number, selectedIds: string[], activeIds: string[]): T[] {
  const ids = mode === 'selected' ? selectedIds : [...activeIds, ...accounts.map(a => a.id)];
  return [...new Set(ids)].map(id => accounts.find(a => a.id === id)).filter((a): a is T => a != null).slice(0, Math.max(1, Math.min(3, count)));
}

export function activeClaudeIds(status: ClaudeActivity | null): string[] {
  if (!status?.connected) return [];
  return status.profiles.filter(p => p.active_threads > 0 || p.selected_threads > 0)
    .sort((a, b) => b.active_threads - a.active_threads || b.selected_threads - a.selected_threads)
    .map(p => p.id);
}
