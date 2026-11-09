import { activeClaudeIds, selectWidgetAccounts, type ClaudeActivity } from './widgetAccounts';
import { ClaudeT3Status } from './ClaudeT3Status';
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import './QuotaOverlay.css';
import type { ClaudeUsageData } from './ClaudeUsage';
import { DEFAULT_WIDGET, type WidgetOptions } from './WidgetSettings';

type Account = {
    id: string;
    name: string;
    kind?: string;
    last_used: string | null;
    is_session_anchor: boolean;
    is_logged_out: boolean;
    widget_number?: number | null;
    widget_emoji?: string | null;
    cached_quota: {
        five_hour_left: number;
        five_hour_reset_at?: number | null;
        weekly_left: number;
        weekly_reset_at?: number | null;
        updated_at: string;
    } | null;
};

type OverlayData = { accounts: Account[]; account: Account | null; source: string; identityMode: 'number' | 'emoji' };

const quotaTone = (value?: number) => value == null ? 'unknown' : value <= 10 ? 'low' : value <= 30 ? 'mid' : 'high';
const pct = (value: number | undefined) => value == null ? '—' : `${Math.round(value)}%`;
const barWidth = (value?: number) => `${Math.max(0, Math.min(100, value ?? 0))}%`;
const formatReset = (at?: number | null, weekly = false) => {
    if (!at) return '--';
    const remaining = at - Math.floor(Date.now() / 1000);
    if (remaining <= 0) return 'resetting';
    const days = Math.floor(remaining / 86400);
    const hours = Math.floor(remaining / 3600);
    const minutes = Math.floor((remaining % 3600) / 60);
    if (weekly) return `${days}d ${Math.floor((remaining % 86400) / 3600)}h ${minutes}m`;
    return `${hours}h ${minutes}m`;
};

function Meter({ name, ariaName, left, resetAt, weekly, showReset }: { name: string; ariaName: string; left?: number; resetAt?: number | null; weekly?: boolean; showReset: boolean }) {
    return (
        <div className={`qo-meter ${quotaTone(left)}`}>
            <div className="qo-meter-label">
                <span>{name}</span>
                <div className="qo-battery" role="img" aria-label={`${ariaName} ${pct(left)}`}>
                    <span className="qo-battery-track"><i style={{ width: barWidth(left) }} /></span>
                    <strong>{pct(left)}</strong>
                </div>
            </div>
            {showReset && <small className="qo-reset">↻ {formatReset(resetAt, weekly)}</small>}
        </div>
    );
}

function ClaudeAccountMeters({ accountId, label, showFable, showResets }: { accountId: string; label: string; showFable: boolean; showResets: boolean }) {
    const [usage, setUsage] = useState<ClaudeUsageData | null>(null);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        let active = true;
        const poll = (force = false) => invoke<ClaudeUsageData>('get_claude_usage', { force, accountId })
            .then(next => { if (active) { setUsage(next); setError(null); } })
            .catch(async e => {
                if (!active) return;
                setError(String(e));
                const last = await invoke<ClaudeUsageData | null>('get_last_claude_usage', { accountId }).catch(() => null);
                if (active && last) setUsage(current => current ?? last);
            });
        void poll();
        const timer = window.setInterval(() => void poll(), 60_000);
        const unlisten = listen('claude-accounts-updated', () => void poll(true));
        return () => { active = false; window.clearInterval(timer); void unlisten.then(fn => fn()); };
    }, [accountId]);
    const find = (match: (label: string) => boolean) => usage?.windows.find(w => match(w.label));
    const toMeter = (w: ClaudeUsageData['windows'][number] | undefined) => ({
        left: w ? Math.max(0, 100 - w.used_percent) : undefined,
        resetAt: w?.resets_at && Number.isFinite(Date.parse(w.resets_at)) ? Math.floor(Date.parse(w.resets_at) / 1000) : null,
    });
    const session = toMeter(find(l => l.startsWith('Session')));
    const weekly = toMeter(find(l => l === 'Weekly · all models'));
    const fable = toMeter(find(l => /fable/i.test(l)));
    return (
        <>
            <div className="qo-section" title={error ?? usage?.account}>{label} <ClaudeT3Status accountId={accountId} />{error && <span className="qo-stale">{usage ? ' · stale' : ' · unavailable'}</span>}</div>
            <div className="qo-values">
                <Meter name="5H" ariaName={`${label} 5-hour quota`} showReset={showResets} {...session} />
                <Meter name="7D" ariaName={`${label} weekly quota`} showReset={showResets} weekly {...weekly} />
                {showFable && <Meter name="FBL" ariaName={`${label} Fable weekly quota`} showReset={showResets} weekly {...fable} />}
            </div>
        </>
    );
}

function compactAccountName(name: string) {
    const local = name.split('@')[0];
    return local.length > 9 ? `${local.slice(0, 6)}…${local.slice(-2)}` : local;
}

export function QuotaOverlay({ embedded = false }: { embedded?: boolean } = {}) {
    const container = useRef<HTMLDivElement>(null);
    const [widget, setWidget] = useState<WidgetOptions>(DEFAULT_WIDGET);
    const [data, setData] = useState<OverlayData>({ accounts: [], account: null, source: 'Loading', identityMode: 'number' });

    const [dock, setDock] = useState<'left' | 'right' | null>(null);
    const [claudeAccounts, setClaudeAccounts] = useState<{ id: string; label: string }[]>([]);
    const [claudeActivity, setClaudeActivity] = useState<ClaudeActivity | null>(null);

    useEffect(() => {
        if (!embedded) {
            document.documentElement.classList.add('is-quota-overlay');
            document.body.classList.add('is-quota-overlay');
        }
        let mounted = true;
        const refresh = async () => {
            try {
                const [accounts, currentId, proxy, history, sync, settings, activity, claudeProfiles, t3Status] = await Promise.all([
                    invoke<Account[]>('get_accounts'),
                    invoke<string | null>('get_current_account_id'),
                    invoke<{ is_running: boolean; desktop_proxy_configured: boolean }>('get_proxy_status'),
                    invoke<Array<{ account_id: string; timestamp: string; codex_desktop: boolean }>>('get_token_history', { days: 1 }),
                    invoke<{ matching_id: string | null }>('get_sync_status'),
                    invoke<{ quota_widget_identity?: string; widget?: WidgetOptions }>('get_settings'),
                    invoke<{ local: { last_served?: { key: string }; last_request_at?: number } | null }>('get_two_pc_status'),
                    invoke<{ id: string; label: string }[]>('get_claude_accounts'),
                    invoke<ClaudeActivity>('get_claude_t3_status').catch(() => null),
                ]);
                const selected = accounts.find(a => a.id === currentId);
                const desktopMode = settings.widget?.visibility === 'codex';
                const routed = proxy.is_running && (!desktopMode || proxy.desktop_proxy_configured);
                const latest = history.filter(e => (!desktopMode || e.codex_desktop) && e.account_id).slice(-1)[0];
                const verified = routed && latest && Date.now() - Date.parse(latest.timestamp) < 10 * 60_000
                    && (!selected?.last_used || Date.parse(latest.timestamp) >= Date.parse(selected.last_used));
                const live = !desktopMode && activity.local?.last_served && activity.local.last_request_at
                    && Date.now() / 1000 - activity.local.last_request_at < 600
                    ? accounts.find(a => a.id === activity.local?.last_served?.key) : null;
                const account = routed
                    ? live ?? (verified ? accounts.find(a => a.id === latest.account_id) : null) ?? selected
                    : accounts.find(a => a.id === sync.matching_id) ?? accounts.find(a => a.is_session_anchor) ?? selected;
                if (mounted) setWidget({ ...DEFAULT_WIDGET, ...settings.widget });
                if (mounted) { setClaudeAccounts(claudeProfiles); setClaudeActivity(t3Status); }
                if (mounted) setData({
                    accounts,
                    account: account ?? null,
                    source: routed ? live || verified ? 'PROXY VERIFIED' : 'PROXY SELECTED' : 'DIRECT · DISK ID',
                    identityMode: settings.quota_widget_identity === 'emoji' ? 'emoji' : 'number',
                });
            } catch {
                if (mounted) setData({ accounts: [], account: null, source: 'UNAVAILABLE', identityMode: 'number' });
            }
        };
        void refresh();
        const timer = window.setInterval(refresh, 10_000);
        const unlisten = listen('accounts-updated', refresh);
        const unlistenSettings = listen('settings-updated', refresh);
        const unlistenClaude = listen('claude-accounts-updated', refresh);
        return () => {
            mounted = false;
            window.clearInterval(timer);
            unlisten.then(fn => fn());
            unlistenSettings.then(fn => fn());
            unlistenClaude.then(fn => fn());
            if (!embedded) {
                document.documentElement.classList.remove('is-quota-overlay');
                document.body.classList.remove('is-quota-overlay');
            }
        };
    }, [embedded]);

    useEffect(() => {
        if (embedded || dock || !container.current) return;
        let previous = '';
        const observer = new ResizeObserver(() => {
            const rect = container.current?.getBoundingClientRect();
            if (!rect) return;
            const width = Math.ceil(rect.width), height = Math.ceil(rect.height);
            const key = `${width}:${height}`;
            if (key === previous) return;
            previous = key;
            void invoke('resize_quota_overlay', { width, height }).catch(console.error);
        });
        observer.observe(container.current);
        return () => observer.disconnect();
    }, [embedded, widget.scale, dock]);

    const codexAccounts = selectWidgetAccounts(
        data.accounts.filter(a => a.id === data.account?.id || a.kind === 'chatgpt_oauth' || !a.kind || a.kind === 'legacy'),
        widget.codex_account_mode, widget.codex_account_count, widget.codex_account_ids,
        [data.account?.id ?? '', ...[...data.accounts].filter(a => !a.is_logged_out).sort((a, b) => Date.parse(b.last_used ?? '') - Date.parse(a.last_used ?? '')).map(a => a.id)],
    );
    const visibleClaudeAccounts = selectWidgetAccounts(claudeAccounts, widget.claude_account_mode,
        widget.claude_account_count, widget.claude_account_ids, activeClaudeIds(claudeActivity));
    const identity = (account: Account) => data.identityMode === 'emoji'
        ? account.widget_emoji ?? (account.widget_number ? `#${account.widget_number}` : compactAccountName(account.name))
        : account.widget_number ? `#${account.widget_number}` : compactAccountName(account.name);
    const overlayWindow = getCurrentWebviewWindow();
    const setDocked = (docked: boolean) => void invoke<string>('dock_quota_overlay', { docked })
        .then(edge => setDock(docked && (edge === 'left' || edge === 'right') ? edge : null)).catch(console.error);

    if (dock) {
        return <button type="button" className={`qo-dock qo-dock-${dock}`} title="Show subscription limits" aria-label="Show quota widget"
            style={{ background: `rgba(15, 23, 42, ${Math.max(widget.opacity, 0.85)})` }} onClick={() => setDocked(false)}>{dock === 'right' ? '‹' : '›'}</button>;
    }

    return (
        <div ref={container} className={`quota-overlay${embedded ? ' embedded' : ''}`} style={{ transform: embedded ? undefined : `scale(${widget.scale})`, transformOrigin: 'top left', background: `rgba(15, 23, 42, ${widget.opacity})` }} role="status" aria-label="Subscription quota widget">
            <div className="qo-header" onMouseDown={e => { if (!embedded && e.button === 0) void overlayWindow.startDragging(); }} title={embedded ? undefined : 'Drag to move'}>
                <span>Subscription limits</span>
                {!embedded && <button type="button" className="qo-hide qo-dock-btn" title="Tuck into the screen edge" aria-label="Tuck quota widget into the screen edge"
                    onMouseDown={e => e.stopPropagation()} onClick={() => setDocked(true)}>»</button>}
                {!embedded && <button type="button" className="qo-hide" title="Hide widget (show again from the tray menu or Settings → Widget)" aria-label="Hide quota widget"
                    onMouseDown={e => e.stopPropagation()} onClick={() => void invoke('toggle_quota_overlay').catch(() => {})}>×</button>}
            </div>
            {widget.show_codex && codexAccounts.map(account => {
                const isActive = account.id === data.account?.id;
                const quota = account.cached_quota;
                return <div key={account.id}>
                    <div className="qo-section" title={account.name}>Codex {identity(account)}
                        <span className="qo-source-tag">{account.is_logged_out ? 'LOGIN' : isActive ? data.source === 'PROXY VERIFIED' ? 'LIVE' : 'CURRENT' : 'SAVED'}</span>
                    </div>
                    <div className="qo-values">
                        <Meter name="5H" ariaName={`Codex ${identity(account)} 5-hour quota`} left={quota?.five_hour_left} resetAt={quota?.five_hour_reset_at} showReset={widget.show_resets} />
                        <Meter name="7D" ariaName={`Codex ${identity(account)} weekly quota`} left={quota?.weekly_left} resetAt={quota?.weekly_reset_at} weekly showReset={widget.show_resets} />
                    </div>
                </div>;
            })}
            {widget.show_codex && !codexAccounts.length && <div className="qo-section">No Codex account available</div>}
            {widget.show_claude && visibleClaudeAccounts.map(account => <ClaudeAccountMeters key={account.id} accountId={account.id} label={`Claude ${account.label}`} showFable={widget.show_fable} showResets={widget.show_resets} />)}
            {widget.show_claude && !visibleClaudeAccounts.length && <div className="qo-section">No Claude account available</div>}
        </div>
    );
}
