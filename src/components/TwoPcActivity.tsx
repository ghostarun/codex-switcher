import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

type Identity = { key: string; name: string };
type Node = { live_accounts: { account: Identity; connections: number; since: number }[]; switcher_version: string; t3_version: string | null; protocol_version: number; name: string; ip: string; primary: boolean; proxy_running: boolean; selected: Identity | null; last_served: Identity | null; last_request_at: number | null };
type Status = { enabled: boolean; prefer_separate: boolean; local: Node; peer: Node | null; peer_ip: string; peer_online: boolean; sharing: boolean; error: string | null };
export function TwoPcActivity() {
  const [status, setStatus] = useState<Status | null>(null);
  useEffect(() => {
    let stopped = false;
    const refresh = () => invoke<Status>('get_two_pc_status').then(s => { if (!stopped) setStatus(s); }).catch(() => {});
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => { stopped = true; clearInterval(timer); };
  }, []);
  if (!status?.enabled) return null;
  const node = (n: Node, local: boolean) => <div className="pc-node" key={local ? 'local' : 'peer'}>
    <div><strong>{n.name || (local ? 'This PC' : 'Other PC')}</strong><span className={`pc-status ${n.proxy_running ? 'online' : ''}`}>{n.proxy_running ? 'Online' : 'Proxy stopped'}</span></div>
    <p>{n.live_accounts.length ? n.live_accounts.map(a => `${a.account.name} · ${a.connections} live`).join(', ') : 'Idle · no live requests'}</p>
    <small>Selected: {n.selected?.name ?? 'None'}</small>
    <details><summary>Connection details</summary><small>{n.ip} · Switcher {n.switcher_version} · T3 {n.t3_version ?? 'not detected'}<br/>Last served: {n.last_served?.name ?? 'No request recorded'}{n.last_request_at ? ` · ${new Date(n.last_request_at * 1000).toLocaleTimeString()}` : ''}</small></details>
  </div>;
  return <section className="two-pc-footer" aria-label="Two-PC activity"><header><h3>Two-PC activity</h3><span>{status.peer_online ? 'Peer connected' : 'Peer offline'}</span></header><div className="pc-grid">{node(status.local, true)}{status.peer ? node(status.peer, false) : <p>{status.peer_ip} · {status.peer_online ? 'Activity unavailable' : 'Offline'}</p>}</div>{status.sharing && <p>Sharing an account until another eligible account is available.</p>}{status.error && <p role="status">{status.error}</p>}</section>;
}
