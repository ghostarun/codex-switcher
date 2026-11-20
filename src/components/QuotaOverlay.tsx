import { activeClaudeIds, brokerOffLabel, selectWidgetAccounts, claudeSlotUsage, byReturn, type LimitKind, selectSmartAccounts, freshBroker, brokerActiveIds, claudeUsagePriority, brokerSwapLine, istWhen, emailName, type BrokerStatus, type BrokerAccount, type SmartState, type SlotUsage, type ClaudeActivity } from './widgetAccounts';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import './QuotaOverlay.css';
import { claudePlan, type ClaudeUsageData } from './ClaudeUsage';
import { DEFAULT_WIDGET, type WidgetOptions } from './WidgetSettings';

/** Out-list tags: WEEK = weekly limit spent (long wait), 5H = 5-hour window spent, STOP = the broker saw a limit stop. */
const KIND_TAG: Record<LimitKind, string> = { '7d': 'WEEK', '5h': '5H', stop: 'STOP' };
const KIND_TEXT: Record<LimitKind, string> = { '7d': 'weekly limit reached', '5h': '5-hour limit reached', stop: 'limit stop reported by the broker' };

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
    if (weekly && days > 0) return `${days}d ${Math.floor((remaining % 86400) / 3600)}h`;
    return `${hours}h ${minutes}m`;
};

function Meter({ name, ariaName, left, resetAt, weekly, showReset }: { name: string; ariaName: string; left?: number; resetAt?: number | null; weekly?: boolean; showReset: boolean }) {
    return (
        <div className={`qo-meter ${quotaTone(left)}${showReset ? '' : ' no-reset'}`} role="img" aria-label={`${ariaName} ${pct(left)}`}>
            <b>{name}</b>
            <span className="qo-bar"><i style={{ width: barWidth(left) }} /></span>
            <strong>{pct(left)}</strong>
            {showReset && <small>{formatReset(resetAt, weekly)}</small>}
        </div>
    );
}

/** Provider-striped account block: stripe colour says Codex or Claude, the tag says its state. */
type SlotBadge = { tag?: string | null; color?: string | null };
/** The account's own tag in its colour (e.g. "MR" in green); falls back to the provider name. */
function AccountBadge({ provider, badge }: { provider: 'codex' | 'claude'; badge?: SlotBadge }) {
    return badge?.tag
        ? <span className="qo-pv qo-badge" style={{ background: badge.color ?? undefined }}>{badge.tag}</span>
        : <span className="qo-pv">{provider === 'codex' ? 'CODEX' : 'CLAUDE'}</span>;
}

function AccountBlock({ provider, name, title, tag, dim, stale, badge, children }: { provider: 'codex' | 'claude'; name: string; title?: string; tag?: { text: string; tone?: 'live' | 'stop'; title?: string } | null; dim?: boolean; stale?: string | null; badge?: SlotBadge; children: ReactNode }) {
    return (
        <div className={`qo-acct ${provider}${dim ? ' dim' : ''}`}>
            <div className="qo-acct-head" title={title}>
                <AccountBadge provider={provider} badge={badge} />
                <span className="qo-nm">{name}</span>
                {stale && <span className="qo-stale" title={stale}>stale</span>}
                {tag && <span className={`qo-tag${tag.tone ? ` ${tag.tone}` : ''}`} title={tag.title}>{tag.text}</span>}
            </div>
            {children}
        </div>
    );
}

function ClaudeAccountMeters({ accountId, label, badge, showFable, showResets, brokerAccount, t3, initialUsage, onName }: { accountId: string; label: string; badge?: SlotBadge; showFable: boolean; showResets: boolean; brokerAccount?: BrokerAccount; t3?: { active_threads: number; selected_threads: number }; initialUsage?: ClaudeUsageData | null; onName?: (id: string, name: string) => void }) {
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
    useEffect(() => { if (usage?.account) onName?.(accountId, emailName(usage.account) ?? label); }, [usage?.account, accountId]);
    const nowSec = Date.now() / 1000;
    const blockedUntil = [session, weekly].filter(m => m.left != null && m.left <= 0 && (m.resetAt == null || m.resetAt > nowSec)).map(m => m.resetAt ?? null);
    const stopped = brokerAccount?.limit.state === 'stopped' || (brokerAccount?.limit.state !== 'available' && blockedUntil.length > 0);
    const until = brokerAccount?.limit.state === 'stopped' ? brokerAccount.limit.until
        : blockedUntil.length && blockedUntil.every(t => t != null) ? Math.max(...(blockedUntil as number[])) * 1000 : null;
    const threads = brokerAccount?.threads ?? t3?.selected_threads ?? 0;
    const activeTurns = brokerAccount?.activeTurns ?? t3?.active_threads ?? 0;
    const plan = usage ? claudePlan(usage).toUpperCase() : null;
    const tag = stopped ? { text: until == null ? 'STOPPED' : `BACK ${istWhen(until)}`, tone: 'stop' as const, title: `Limit reached · back ${istWhen(until)} IST` }
        : threads > 0 ? { text: `${activeTurns > 0 ? 'ACTIVE' : 'T3'} · ${threads}`, tone: 'live' as const, title: `${threads} T3 ${threads === 1 ? 'thread' : 'threads'} on this account; ${activeTurns} running now` }
        : brokerAccount?.isNext ? { text: 'NEXT', title: 'The broker moves the next limited thread here' }
        : plan ? { text: plan } : null;
    return (
        <AccountBlock provider="claude" badge={badge} name={emailName(usage?.account) ?? label} title={[label, usage?.account, plan].filter(Boolean).join(' · ')}
            tag={tag} dim={stopped} stale={error ? (usage ? `Showing last known usage: ${error}` : error) : null}>
            <Meter name="5H" ariaName={`${label} 5-hour quota`} showReset={showResets} {...session} />
            <Meter name="7D" ariaName={`${label} weekly quota`} showReset={showResets} weekly {...weekly} />
            {showFable && <Meter name="FBL" ariaName={`${label} Fable weekly quota`} showReset={showResets} weekly {...fable} />}
        </AccountBlock>
    );
}

export function QuotaOverlay({ embedded = false }: { embedded?: boolean } = {}) {
    const container = useRef<HTMLDivElement>(null);
    const [widget, setWidget] = useState<WidgetOptions>(DEFAULT_WIDGET);
    const [data, setData] = useState<OverlayData>({ accounts: [], account: null, source: 'Loading', identityMode: 'number' });

    const [dock, setDock] = useState<'left' | 'right' | null>(null);
    const [claudeNames, setClaudeNames] = useState<Record<string, string>>({});
    const rememberClaudeName = useCallback((id: string, name: string) => setClaudeNames(n => n[id] === name ? n : { ...n, [id]: name }), []);
    const [claudeAccounts, setClaudeAccounts] = useState<{ id: string; label: string; tag?: string | null; color?: string | null }[]>([]);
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
                    invoke<{ id: string; label: string; tag?: string | null; color?: string | null }[]>('get_claude_accounts'),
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
                        return claudeSlotUsage(profile.id, u);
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
    // Codex: email name, prefixed by the widget number or emoji when one is set.
    const identity = (account: Account) => {
        const mark = data.identityMode === 'emoji' ? account.widget_emoji ?? (account.widget_number ? `#${account.widget_number}` : null) : account.widget_number ? `#${account.widget_number}` : null;
        const local = emailName(account.name) ?? account.name;
        return mark ? `${mark} ${local}` : local;
    };
    const claudeName = (id: string) => claudeNames[id] ?? emailName(claudeReadings.current.raw[id]?.account) ?? claudeAccounts.find(a => a.id === id)?.label ?? id;
    // One list of accounts at a limit, Codex and Claude together, soonest back on top.
    const outRows = [
        ...(widget.show_codex && widget.codex_account_mode === 'smart' ? smartCodex?.limited ?? [] : []).map(l => ({ provider: 'codex' as const, id: l.account.id, name: identity(l.account), until: l.until, kind: l.kind })),
        ...(widget.show_claude && widget.claude_account_mode === 'smart' ? smartClaude?.limited ?? [] : []).map(l => ({ provider: 'claude' as const, id: l.account.id, name: claudeName(l.account.id), until: l.until, kind: l.kind })),
    ].sort(byReturn);
    const swapLine = widget.show_claude && broker ? brokerSwapLine(broker, Date.now(), Object.fromEntries(claudeAccounts.map(a => [a.id, claudeName(a.id)]))) : null;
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
                const tag = account.is_logged_out ? { text: 'LOGIN', tone: 'stop' as const, title: 'Signed out: log in again from the Accounts page' }
                    : isActive ? data.source === 'PROXY VERIFIED' ? { text: 'LIVE', tone: 'live' as const, title: 'Serving traffic through the proxy now' } : { text: 'CURRENT', title: data.source }
                    : { text: 'SAVED', title: 'Last saved quota reading' };
                return <AccountBlock key={account.id} provider="codex" name={identity(account)} title={account.name} tag={tag} dim={account.is_logged_out}>
                    <Meter name="5H" ariaName={`Codex ${identity(account)} 5-hour quota`} left={quota?.five_hour_left} resetAt={quota?.five_hour_reset_at} showReset={widget.show_resets} />
                    <Meter name="7D" ariaName={`Codex ${identity(account)} weekly quota`} left={quota?.weekly_left} resetAt={quota?.weekly_reset_at} weekly showReset={widget.show_resets} />
                </AccountBlock>;
            })}
            {widget.show_codex && !codexAccounts.length && <div className="qo-empty">No Codex account available</div>}
            {widget.show_claude && visibleClaudeAccounts.map(account => <ClaudeAccountMeters key={account.id} accountId={account.id} label={`Claude ${account.label}`} badge={claudeAccounts.find(a => a.id === account.id)} showFable={widget.show_fable} showResets={widget.show_resets}
                brokerAccount={broker?.accounts?.find(a=>a.switcherId===account.id)} t3={broker ? undefined : claudeActivity?.connected ? claudeActivity.profiles.find(p => p.id === account.id) : undefined}
                initialUsage={widget.claude_account_mode === 'smart' ? claudeReadings.current.raw[account.id] : null} onName={rememberClaudeName} />)}
            {outRows.length > 0 && <div className="qo-out" aria-label="Accounts at a limit, soonest back first">
                {outRows.map(r => <div className={`qo-limited-chip ${r.provider} k${r.kind}`} key={`${r.provider}:${r.id}`}
                    title={`${r.provider === 'codex' ? 'Codex' : 'Claude'} ${r.name} · ${KIND_TEXT[r.kind]} · back ${istWhen(r.until == null ? null : r.until * 1000)} IST`}>
                    <span className="qo-lk">{KIND_TAG[r.kind]}</span>{r.provider === 'claude' && claudeAccounts.find(a => a.id === r.id)?.tag && <span className="qo-badge qo-badge-sm" style={{ background: claudeAccounts.find(a => a.id === r.id)?.color ?? undefined }}>{claudeAccounts.find(a => a.id === r.id)!.tag}</span>}<span className="qo-ln">{r.name}</span><span className="qo-lt">{istWhen(r.until == null ? null : r.until * 1000)}</span>
                </div>)}
            </div>}
            {swapLine && <div className="qo-swap-line" title={`${swapLine} (IST)`}>{swapLine}</div>}
            {widget.show_claude && widget.t3_broker_integration && !broker && <div className="qo-broker-off" title={brokerStatus?.reason}>{brokerOffLabel(brokerStatus)}</div>}
            {widget.show_claude && !visibleClaudeAccounts.length && <div className="qo-empty">No Claude account available</div>}
        </div>
    );
}
