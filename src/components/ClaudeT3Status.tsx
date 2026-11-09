import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
type T3Status = { connected: boolean; profiles: { id: string; active_threads: number; selected_threads: number }[] };
export function ClaudeT3Status({ accountId }: { accountId: string }) {
  const [status, setStatus] = useState<T3Status | null>(null);
  useEffect(() => {
    let mounted = true;
    const refresh = () => void invoke<T3Status>('get_claude_t3_status')
      .then(value => { if (mounted) setStatus(value); }).catch(() => { if (mounted) setStatus(null); });
    refresh();
    const timer = window.setInterval(refresh, 10_000);
    return () => { mounted = false; window.clearInterval(timer); };
  }, []);
  const profile = status?.connected ? status.profiles.find(p => p.id === accountId) : undefined;
  if (!profile?.selected_threads) return null;
  const active = profile.active_threads > 0;
  return <span className={`claude-t3-tag${active ? ' active' : ''}`} title={`${profile.selected_threads} unsettled T3 thread(s) use this account; ${profile.active_threads} active turn(s). Verified by T3 within the last 150 seconds.`}>{active ? 'Active in T3' : 'Current in T3'}</span>;
}
