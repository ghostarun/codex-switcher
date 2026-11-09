import { activeClaudeIds, selectWidgetAccounts, selectSmartAccounts, freshBroker, brokerActiveIds, claudeUsagePriority, brokerSwapLine, istTime, type BrokerStatus, type BrokerAccount, type SmartState, type SlotUsage, type ClaudeActivity } from './widgetAccounts';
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

function ClaudeAccountMeters({ accountId, label, showFable, showResets, brokerAccount, initialUsage }: { accountId: string; label: string; showFable: boolean; showResets: boolean; brokerAccount?: BrokerAccount; initialUsage?: ClaudeUsageData | null }) {
    const [usage, setUsage] = useState<ClaudeUsageData | null>(initialUsage ?? null);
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
            <div className="qo-section" title={error ?? usage?.account}>{label} {!brokerAccount && <ClaudeT3Status accountId={accountId} />}{error && <span className="qo-stale">{usage ? ' · stale' : ' · unavailable'}</span>}</div>
            {brokerAccount && <div className="qo-broker-tags">
                {brokerAccount.threads > 0 && <span>{brokerAccount.activeTurns > 0 ? 'Active in T3' : 'Current in T3'} · {brokerAccount.threads} threads</span>}
                {brokerAccount.limit.state === 'stopped' && <span>Stopped until {istTime(brokerAccount.limit.until)}</span>}
                {brokerAccount.isNext && <span>Next</span>}
            </div>}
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
    const [brokerStatus, setBrokerStatus] = useState<BrokerStatus | null>(null);
    const smartState = useRef<{codex: SmartState | null; claude: SmartState | null}>({codex:null,claude:null});
    const claudeReadings = useRef<{at:number;usage:SlotUsage[];raw:Record<string,ClaudeUsageData | null>}>({at:0,usage:[],raw:{}});
    const [smartCodex, setSmartCodex] = useState<ReturnType<typeof selectSmartAccounts<Account>> | null>(null);
    const [smartClaude, setSmartClaude] = useState<ReturnType<typeof selectSmartAccounts<{id:string;label:string}>> | null>(null);

    useEffect(() => {
        if (!embedded) {
            document.documentElement.classList.add('is-quota-overlay');
            document.body.classList.add('is-quota-overlay');
        }
        let mounted = true;
        let refreshing = false;
        const refresh = async () => {
            if (refreshing) return;
            refreshing = true;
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
                const options = {...DEFAULT_WIDGET,...settings.widget};
                const [broker, next] = await Promise.all([
                    options.t3_broker_integration ? invoke<BrokerStatus>('get_t3_broker_status').catch(() => null) : Promise.resolve(null),
                    options.codex_account_mode === 'smart' ? invoke<{candidates:{id:string}[]}>('get_next_account_options').catch(() => ({candidates:[]})) : Promise.resolve({candidates:[]}),
                ]);
                if (!mounted) return;
                const fresh = freshBroker(broker);
                if (options.claude_account_mode === 'smart' && Date.now() - claudeReadings.current.at >= 60_000) {
                    const raw: Record<string,ClaudeUsageData | null> = {};
                    const usage = await Promise.all(claudeProfiles.map(async profile => {
                        const u = await invoke<ClaudeUsageData>('get_claude_usage',{accountId:profile.id,force:false})
                            .catch(() => invoke<ClaudeUsageData | null>('get_last_claude_usage',{accountId:profile.id}).catch(() => null));
                        raw[profile.id] = u;
                        const session = u?.windows.find(w=>w.label.startsWith('Session'));
                        const weekly = u?.windows.find(w=>w.label === 'Weekly · all models');
                        const reset = (s?:string|null) => s && Number.isFinite(Date.parse(s)) ? Date.parse(s)/1000 : null;
                        return {id:profile.id,left5:session ? 100-session.used_percent : undefined,left7:weekly ? 100-weekly.used_percent : undefined,reset5:reset(session?.resets_at),reset7:reset(weekly?.resets_at)};
                    }));
                    claudeReadings.current={at:Date.now(),usage,raw};
                }
                if (!mounted) return;
                if (options.codex_account_mode === 'smart') {
                    const candidates = accounts.filter(a => a.id === account?.id || a.kind === 'chatgpt_oauth' || !a.kind || a.kind === 'legacy');
                    const usage = candidates.map(a => ({id:a.id,left5:a.cached_quota?.five_hour_left,left7:a.cached_quota?.weekly_left,reset5:a.cached_quota?.five_hour_reset_at,reset7:a.cached_quota?.weekly_reset_at}));
                    const result = selectSmartAccounts({accounts:candidates,count:options.codex_account_count,activeIds:account ? [account.id] : [],priorityIds:next.candidates.map(a=>a.id),usage,previous:smartState.current.codex});
                    smartState.current.codex=result.state;setSmartCodex(result);
                } else {smartState.current.codex=null;setSmartCodex(null);}
                if (options.claude_account_mode === 'smart') {
                    const result = selectSmartAccounts({accounts:claudeProfiles,count:options.claude_account_count,activeIds:fresh ? brokerActiveIds(fresh) : activeClaudeIds(t3Status),priorityIds:claudeUsagePriority(claudeReadings.current.usage),usage:claudeReadings.current.usage,broker:fresh,previous:smartState.current.claude});
                    smartState.current.claude=result.state;setSmartClaude(result);
                } else {smartState.current.claude=null;setSmartClaude(null);}
                setBrokerStatus(broker);
                setWidget(options);
                if (mounted) { setClaudeAccounts(claudeProfiles); setClaudeActivity(t3Status); }
                if (mounted) setData({
                    accounts,
                    account: account ?? null,
                    source: routed ? live || verified ? 'PROXY VERIFIED' : 'PROXY SELECTED' : 'DIRECT · DISK ID',
                    identityMode: settings.quota_widget_identity === 'emoji' ? 'emoji' : 'number',
                });
            } catch {
                if (mounted) {setBrokerStatus(null);setData({ accounts: [], account: null, source: 'UNAVAILABLE', identityMode: 'number' });}
            } finally { refreshing = false; }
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

    const broker = widget.t3_broker_integration ? freshBroker(brokerStatus) : null;
    const codexAccounts = widget.codex_account_mode === 'smart' ? smartCodex?.accounts ?? [] : selectWidgetAccounts(
        data.accounts.filter(a => a.id === data.account?.id || a.kind === 'chatgpt_oauth' || !a.kind || a.kind === 'legacy'),
        widget.codex_account_mode, widget.codex_account_count, widget.codex_account_ids,
        [data.account?.id ?? '', ...[...data.accounts].filter(a => !a.is_logged_out).sort((a, b) => Date.parse(b.last_used ?? '') - Date.parse(a.last_used ?? '')).map(a => a.id)],
    );
    const visibleClaudeAccounts = widget.claude_account_mode === 'smart' ? smartClaude?.accounts ?? [] : selectWidgetAccounts(claudeAccounts, widget.claude_account_mode,
        widget.claude_account_count, widget.claude_account_ids, broker ? brokerActiveIds(broker) : activeClaudeIds(claudeActivity));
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
            {widget.show_codex && widget.codex_account_mode === 'smart' && smartCodex?.limited.map(({account,until}) => <div className="qo-limited-chip" key={account.id}>Acct {account.widget_number ?? compactAccountName(account.name)} · back {istTime(until == null ? null : until*1000)}</div>)}
            {widget.show_codex && !codexAccounts.length && <div className="qo-section">No Codex account available</div>}
            {widget.show_claude && visibleClaudeAccounts.map(account => <ClaudeAccountMeters key={account.id} accountId={account.id} label={`Claude ${account.label}`} showFable={widget.show_fable} showResets={widget.show_resets} brokerAccount={broker?.accounts?.find(a=>a.switcherId===account.id)} initialUsage={widget.claude_account_mode === 'smart' ? claudeReadings.current.raw[account.id] : null} />)}
            {widget.show_claude && widget.claude_account_mode === 'smart' && smartClaude?.limited.map(({account,until}) => <div className="qo-limited-chip" key={account.id} title={broker?.accounts?.find(a=>a.switcherId===account.id)?.limit.state === 'stopped' ? `Stopped until ${istTime(until == null ? null : until*1000)}` : undefined}>Acct {['default','secondary','tertiary'].indexOf(account.id)+1} · back {istTime(until == null ? null : until*1000)}</div>)}
            {widget.show_claude && broker && brokerSwapLine(broker) && <div className="qo-swap-line" title={`${brokerSwapLine(broker)} IST · ${broker.recent?.[0]?.title ?? broker.upcoming?.[0]?.title ?? ''}`}>{brokerSwapLine(broker)}</div>}
            {widget.show_claude && widget.t3_broker_integration && !broker && <div className="qo-broker-off" title={brokerStatus?.reason}>Broker off</div>}
            {widget.show_claude && !visibleClaudeAccounts.length && <div className="qo-section">No Claude account available</div>}
        </div>
    );
}
