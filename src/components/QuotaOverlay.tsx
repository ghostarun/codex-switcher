import {
    activeClaudeIds,
    antigravityLimitedAccounts,
    brokerActiveIds,
    brokerActiveRunningIds,
    brokerOffLabel,
    brokerSwapLine,
    byReturn,
    claudeSlotUsage,
    claudeUsagePriority,
    emailName,
    freshBroker,
    istWhen,
    selectSmartAccounts,
    selectWidgetAccounts,
    type BrokerAccount,
    type BrokerStatus,
    type ClaudeActivity,
    type LimitKind,
    type SlotUsage,
    type SmartState,
} from './widgetAccounts';
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import './QuotaOverlay.css';
import { claudePlan, type ClaudeUsageData } from './ClaudeUsage';
import { DEFAULT_WIDGET, type WidgetOptions } from './WidgetSettings';
import { antigravityIdentity } from './antigravityBadge';
import type { AntigravityAccount, AntigravityWindow, T3Antigravity } from './dashboard/dashboardData';

const KIND_LABEL: Record<LimitKind, string> = { '7d': '7D', '5h': '5H', stop: 'OUT' };
const KIND_TEXT: Record<LimitKind, string> = {
    '7d': 'weekly limit reached',
    '5h': '5-hour limit reached',
    stop: 'limit stop reported by the broker',
};

type WidgetModeState = {
    mode: 'floating' | 'docked' | 'peek';
    edge: 'left' | 'right' | null;
    visible: boolean;
    shadow_pad: number;
};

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
type ClaudeReadingEntry = { usage: ClaudeUsageData | null; error: string | null };
type StatusCue = { text: string; tone?: 'active' | 'priority' | 'stop'; title?: string };
type SlotBadge = { tag?: string | null; color?: string | null };
type WidgetProvider = 'codex' | 'claude' | 'antigravity';

const quotaTone = (value?: number) => value == null ? 'unknown' : value <= 10 ? 'low' : value <= 30 ? 'mid' : 'high';
const pct = (value: number | undefined) => value == null ? '—' : `${Math.round(value)}%`;
const barWidth = (value?: number) => `${Math.max(0, Math.min(100, value ?? 0))}%`;

const formatReset = (at?: number | null, weekly = false) => {
    if (!at) return '--';
    const remaining = at - Math.floor(Date.now() / 1000);
    if (remaining <= 0) return 'now';
    const days = Math.floor(remaining / 86400);
    const hours = Math.floor(remaining / 3600);
    const minutes = Math.floor((remaining % 3600) / 60);
    if (weekly && days > 0) return `${days}d ${Math.floor((remaining % 86400) / 3600)}h`;
    return `${hours}h ${minutes}m`;
};

/** Monochrome provider marks so identity color stays exclusively on the user's account badge. */
function ProviderGlyph({ provider }: { provider: WidgetProvider }) {
    if (provider === 'codex') {
        return (
            <span className="qo-prov-icon" aria-hidden="true" title="Codex">
                <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                    <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="3" stroke="currentColor" strokeWidth="1.5" />
                    <path d="M5.6 6.2L7.7 8L5.6 9.8M8.8 9.8H10.8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
            </span>
        );
    }
    if (provider === 'claude') {
        return (
            <span className="qo-prov-icon" aria-hidden="true" title="Claude">
                <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                    <path d="M8 1.5V14.5M1.5 8H14.5M3.4 3.4L12.6 12.6M12.6 3.4L3.4 12.6" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
                </svg>
            </span>
        );
    }
    return (
        <span className="qo-prov-icon" aria-hidden="true" title="Antigravity">
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                <path d="M8 1.5L9.7 6.3L14.5 8L9.7 9.7L8 14.5L6.3 9.7L1.5 8L6.3 6.3L8 1.5Z" fill="currentColor" />
            </svg>
        </span>
    );
}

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

function AccountBlock({ provider, name, title, cue, dim, stale, badge, children }: {
    provider: WidgetProvider;
    name: string;
    title?: string;
    cue?: StatusCue | null;
    dim?: boolean;
    stale?: string | null;
    badge?: SlotBadge;
    children: ReactNode;
}) {
    return (
        <div className={`qo-acct${dim ? ' dim' : ''}`}>
            <div className="qo-acct-head" title={title}>
                <ProviderGlyph provider={provider} />
                {badge?.tag && (
                    <span className="qo-badge" style={{ background: badge.color ?? undefined }}>{badge.tag}</span>
                )}
                <span className="qo-nm">{name}</span>
                {stale && <span className="qo-stale-dot" title={stale} aria-label="Stale reading" />}
                {cue && <span className={`qo-cue${cue.tone ? ` ${cue.tone}` : ''}`} title={cue.title}>{cue.text}</span>}
            </div>
            {children}
        </div>
    );
}

function antigravityWindowShort(w: AntigravityWindow): string {
    const p = w.kind === 'session' ? '5' : w.kind === 'weekly' ? '7' : 'Q';
    if (w.group === 'gemini' || w.group === 'gemini-argon' || w.group === 'gemini-carbon') return `G${p}`;
    if (w.group === 'shared') return `S${p}`;
    if (w.group === 'claude') return `C${p}`;
    return `O${p}`;
}

const GEMINI_GROUPS: AntigravityWindow['group'][] = ['gemini', 'gemini-argon', 'gemini-carbon'];
const KIND_ORDER: Record<AntigravityWindow['kind'], number> = { session: 0, weekly: 1, other: 2 };

export function antigravityWidgetWindows(windows: AntigravityWindow[], showOther: boolean): AntigravityWindow[] {
    const gemini = windows.filter(w => GEMINI_GROUPS.includes(w.group) && w.kind !== 'other');
    const pick = (kind: 'session' | 'weekly') => gemini.filter(w => w.kind === kind)
        .sort((a, b) => (a.left ?? Infinity) - (b.left ?? Infinity))[0];
    const rows = [pick('session'), pick('weekly')].filter((w): w is AntigravityWindow => w != null);
    if (!showOther) return rows;
    const other = windows.filter(w => !GEMINI_GROUPS.includes(w.group))
        .sort((a, b) => a.group.localeCompare(b.group) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
    return [...rows, ...other];
}

function AntigravityAccountMeters({ account, showResets, showOther }: { account: AntigravityAccount; showResets: boolean; showOther: boolean }) {
    const now = Date.now();
    const id = antigravityIdentity(account.instanceId, account.label, account.tag, account.color);
    const sampleFresh = account.at != null && now - account.at <= 15 * 60_000;
    const usable = account.enabled && account.auth === 'authenticated' && sampleFresh;
    const windows = antigravityWidgetWindows(account.windows, showOther);

    const cue: StatusCue | null = account.auth === 'unauthenticated'
        ? { text: 'SIGN IN', tone: 'stop', title: 'Sign in under T3 → Settings → Providers' }
        : account.reason === 'token_expired'
            ? { text: 'EXPIRED', tone: 'stop', title: 'Google login expired: open this account in T3 once to renew' }
            : account.state === 'limited'
                ? { text: account.checkAfter ? `BACK ${istWhen(account.checkAfter)}` : 'LIMIT', tone: 'stop', title: 'Quota limit reached' }
                : !usable
                    ? { text: 'WAIT', title: account.reason ?? 'Waiting for quota reading' }
                    : null;

    return (
        <AccountBlock
            provider="antigravity"
            badge={{ tag: id.tag, color: id.color }}
            name={id.displayName}
            title={`${id.tag} · ${account.instanceId}`}
            cue={cue}
            dim={!usable || account.state === 'limited'}
            stale={account.auth === 'authenticated' && !sampleFresh ? 'Antigravity quota sample missing or stale' : null}
        >
            {windows.length > 0
                ? windows.map(w => {
                    const lastKnownResetCrossed = w.lastKnownResetAt != null && account.at != null && account.at <= w.lastKnownResetAt && w.lastKnownResetAt <= now;
                    const displayLeft = usable && !w.awaitingRefresh
                        ? (w.left ?? undefined)
                        : (account.enabled && account.auth === 'authenticated' && !lastKnownResetCrossed ? (w.lastKnownLeft ?? undefined) : undefined);
                    const displayReset = usable ? w.resetAt : (!lastKnownResetCrossed ? (w.lastKnownResetAt ?? null) : null);
                    return (
                        <Meter
                            key={w.id}
                            name={antigravityWindowShort(w)}
                            ariaName={`${id.displayName} ${w.id}`}
                            left={displayLeft}
                            resetAt={displayReset ? Math.floor(displayReset / 1000) : null}
                            weekly={w.kind === 'weekly'}
                            showReset={showResets}
                        />
                    );
                })
                : <div className="qo-ag-note">{account.auth === 'unauthenticated' ? 'Sign in in T3' : account.reason === 'token_expired' ? 'Login expired · open in T3' : 'Waiting for quota'}</div>}
        </AccountBlock>
    );
}

/** Pure presentational Claude meter block — usage comes from the single parent fetcher. */
function ClaudeAccountMeters({ label, badge, showFable, showResets, brokerAccount, t3, reading }: {
    label: string;
    badge?: SlotBadge;
    showFable: boolean;
    showResets: boolean;
    brokerAccount?: BrokerAccount;
    t3?: { active_threads: number; selected_threads: number };
    reading?: ClaudeReadingEntry;
}) {
    const usage = reading?.usage ?? null;
    const error = reading?.error ?? null;
    const find = (match: (label: string) => boolean) => usage?.windows.find(w => match(w.label));
    const toMeter = (w: ClaudeUsageData['windows'][number] | undefined) => ({
        left: w ? Math.max(0, 100 - w.used_percent) : undefined,
        resetAt: w?.resets_at && Number.isFinite(Date.parse(w.resets_at)) ? Math.floor(Date.parse(w.resets_at) / 1000) : null,
    });
    const session = toMeter(find(l => l.startsWith('Session')));
    const weekly = toMeter(find(l => l === 'Weekly · all models'));
    const fable = toMeter(find(l => /fable/i.test(l)));
    const nowSec = Date.now() / 1000;
    const blockedUntil = [session, weekly]
        .filter(m => m.left != null && m.left <= 0 && (m.resetAt == null || m.resetAt > nowSec))
        .map(m => m.resetAt ?? null);
    const stopped = brokerAccount?.limit.state === 'stopped' || (brokerAccount?.limit.state !== 'available' && blockedUntil.length > 0);
    const until = brokerAccount?.limit.state === 'stopped' ? brokerAccount.limit.until
        : blockedUntil.length && blockedUntil.every(t => t != null) ? Math.max(...(blockedUntil as number[])) * 1000 : null;
    const threads = brokerAccount?.threads ?? t3?.selected_threads ?? 0;
    const activeTurns = brokerAccount?.activeTurns ?? t3?.active_threads ?? 0;
    const plan = usage ? claudePlan(usage).toUpperCase() : null;

    // One concise cue per account: BACK > ACTIVE > PRIO > NEXT > EXPIRING
    const cue: StatusCue | null = stopped
        ? { text: until == null ? 'OUT' : `BACK ${istWhen(until)}`, tone: 'stop', title: `Limit reached · back ${istWhen(until)} IST` }
        : activeTurns > 0
            ? { text: `ACTIVE·${activeTurns}`, tone: 'active', title: `${activeTurns} running turn${activeTurns === 1 ? '' : 's'} (${threads} thread${threads === 1 ? '' : 's'})` }
            : brokerAccount?.tier === 'priority'
                ? { text: 'PRIO', tone: 'priority', title: 'Pinned to deplete first in the T3 broker' }
                : brokerAccount?.isNext
                    ? { text: 'NEXT', tone: 'active', title: 'Next account in line for T3 broker moves' }
                    : brokerAccount?.tier === 'use-first'
                        ? { text: 'EXPIRING', tone: 'priority', title: 'Weekly allowance expires soon' }
                        : null;

    return (
        <AccountBlock
            provider="claude"
            badge={badge}
            name={emailName(usage?.account) ?? label}
            title={[label, usage?.account, plan].filter(Boolean).join(' · ')}
            cue={cue}
            dim={stopped}
            stale={error ? (usage ? `Showing last known usage: ${error}` : error) : null}
        >
            <Meter name="5H" ariaName={`${label} 5-hour quota`} showReset={showResets} {...session} />
            <Meter name="7D" ariaName={`${label} weekly quota`} showReset={showResets} weekly {...weekly} />
            {showFable && <Meter name="FBL" ariaName={`${label} Fable weekly quota`} showReset={showResets} weekly {...fable} />}
        </AccountBlock>
    );
}

export function QuotaOverlay({ embedded = false }: { embedded?: boolean } = {}) {
    const cardRef = useRef<HTMLDivElement>(null);
    const [widget, setWidget] = useState<WidgetOptions>(DEFAULT_WIDGET);
    const [data, setData] = useState<OverlayData>({ accounts: [], account: null, source: 'Loading', identityMode: 'number' });
    const [modeState, setModeState] = useState<WidgetModeState>({ mode: 'floating', edge: null, visible: true, shadow_pad: 12 });
    const [claudeAccounts, setClaudeAccounts] = useState<{ id: string; label: string; tag?: string | null; color?: string | null }[]>([]);
    const [claudeActivity, setClaudeActivity] = useState<ClaudeActivity | null>(null);
    const [brokerStatus, setBrokerStatus] = useState<BrokerStatus | null>(null);
    const [antigravityStatus, setAntigravityStatus] = useState<T3Antigravity | null>(null);
    const [claudeMap, setClaudeMap] = useState<Record<string, ClaudeReadingEntry>>({});
    const claudeFetchAt = useRef<number>(0);
    const claudeMapRef = useRef<Record<string, ClaudeReadingEntry>>({});
    const smartState = useRef<{ codex: SmartState | null; claude: SmartState | null }>({ codex: null, claude: null });
    const [smartCodex, setSmartCodex] = useState<ReturnType<typeof selectSmartAccounts<Account>> | null>(null);
    const [smartClaude, setSmartClaude] = useState<ReturnType<typeof selectSmartAccounts<{ id: string; label: string }>> | null>(null);

    // Sync authoritative Rust widget mode (floating / docked / peek / auto-hide visibility).
    useEffect(() => {
        if (embedded) return;
        let mounted = true;
        void invoke<WidgetModeState>('get_widget_mode')
            .then(m => { if (mounted) setModeState(m); })
            .catch(() => {});
        const unlisten = listen<WidgetModeState>('widget-mode', e => {
            if (mounted && e.payload) setModeState(e.payload);
        });
        return () => {
            mounted = false;
            void unlisten.then(fn => fn());
        };
    }, [embedded]);

    // Unified data + single Claude usage poller (eliminates duplicate per-card IPC calls).
    useEffect(() => {
        if (!embedded) {
            document.documentElement.classList.add('is-quota-overlay');
            document.body.classList.add('is-quota-overlay');
        }
        let mounted = true;
        let refreshing = false;

        const fetchClaudeBatch = async (ids: string[], force: boolean) => {
            if (!ids.length) return claudeMapRef.current;
            const entries = await Promise.all(ids.map(async id => {
                try {
                    const usage = await invoke<ClaudeUsageData>('get_claude_usage', { force, accountId: id });
                    return [id, { usage, error: null }] as const;
                } catch (e) {
                    const last = await invoke<ClaudeUsageData | null>('get_last_claude_usage', { accountId: id }).catch(() => null);
                    const prev = claudeMapRef.current[id]?.usage ?? null;
                    return [id, { usage: prev ?? last, error: String(e) }] as const;
                }
            }));
            const nextMap = { ...claudeMapRef.current };
            for (const [id, entry] of entries) nextMap[id] = entry;
            claudeMapRef.current = nextMap;
            claudeFetchAt.current = Date.now();
            if (mounted) setClaudeMap(nextMap);
            return nextMap;
        };

        const refresh = async (forceClaude = false) => {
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
                const options = { ...DEFAULT_WIDGET, ...settings.widget };
                const [broker, next, ag] = await Promise.all([
                    options.t3_broker_integration ? invoke<BrokerStatus>('get_t3_broker_status').catch(() => null) : Promise.resolve(null),
                    options.codex_account_mode === 'smart' ? invoke<{ candidates: { id: string }[] }>('get_next_account_options').catch(() => ({ candidates: [] })) : Promise.resolve({ candidates: [] }),
                    options.show_antigravity ? invoke<T3Antigravity>('get_t3_antigravity_status').catch(() => null) : Promise.resolve(null),
                ]);
                if (!mounted) return;
                const fresh = freshBroker(broker);

                // Determine which Claude slots need usage fetched (all in smart mode, visible slots otherwise).
                let readingsMap = claudeMapRef.current;
                if (options.show_claude && claudeProfiles.length > 0) {
                    const targetIds = options.claude_account_mode === 'smart'
                        ? claudeProfiles.map(p => p.id)
                        : selectWidgetAccounts(
                            claudeProfiles,
                            options.claude_account_mode,
                            options.claude_account_count,
                            options.claude_account_ids,
                            fresh ? brokerActiveIds(fresh) : activeClaudeIds(t3Status),
                        ).map(p => p.id);
                    const missingAny = targetIds.some(id => !(id in readingsMap));
                    if (forceClaude || missingAny || Date.now() - claudeFetchAt.current >= 60_000) {
                        readingsMap = await fetchClaudeBatch(targetIds, forceClaude);
                    }
                }
                if (!mounted) return;

                if (options.codex_account_mode === 'smart') {
                    const candidates = accounts.filter(a => a.id === account?.id || a.kind === 'chatgpt_oauth' || !a.kind || a.kind === 'legacy');
                    const usage = candidates.map(a => ({
                        id: a.id,
                        left5: a.cached_quota?.five_hour_left,
                        left7: a.cached_quota?.weekly_left,
                        reset5: a.cached_quota?.five_hour_reset_at,
                        reset7: a.cached_quota?.weekly_reset_at,
                    }));
                    const result = selectSmartAccounts({
                        accounts: candidates,
                        count: options.codex_account_count,
                        activeIds: account ? [account.id] : [],
                        priorityIds: next.candidates.map(a => a.id),
                        usage,
                        previous: smartState.current.codex,
                    });
                    smartState.current.codex = result.state;
                    setSmartCodex(result);
                } else {
                    smartState.current.codex = null;
                    setSmartCodex(null);
                }

                if (options.claude_account_mode === 'smart') {
                    const usage: SlotUsage[] = claudeProfiles.map(p => claudeSlotUsage(p.id, readingsMap[p.id]?.usage));
                    const runningIds = fresh ? brokerActiveRunningIds(fresh) : activeClaudeIds(t3Status);
                    const result = selectSmartAccounts({
                        accounts: claudeProfiles,
                        count: options.claude_account_count,
                        activeIds: runningIds,
                        priorityIds: claudeUsagePriority(usage),
                        usage,
                        broker: fresh,
                        previous: smartState.current.claude,
                    });
                    smartState.current.claude = result.state;
                    setSmartClaude(result);
                } else {
                    smartState.current.claude = null;
                    setSmartClaude(null);
                }

                setBrokerStatus(broker);
                setAntigravityStatus(ag);
                setWidget(options);
                setClaudeAccounts(claudeProfiles);
                setClaudeActivity(t3Status);
                setData({
                    accounts,
                    account: account ?? null,
                    source: routed ? (live || verified ? 'PROXY VERIFIED' : 'PROXY SELECTED') : 'DIRECT · DISK ID',
                    identityMode: settings.quota_widget_identity === 'emoji' ? 'emoji' : 'number',
                });
            } catch {
                if (mounted) {
                    setBrokerStatus(null);
                    setData({ accounts: [], account: null, source: 'UNAVAILABLE', identityMode: 'number' });
                }
            } finally {
                refreshing = false;
            }
        };

        void refresh(false);
        const timer = window.setInterval(() => void refresh(false), 10_000);
        const unlisten = listen('accounts-updated', () => void refresh(false));
        const unlistenSettings = listen('settings-updated', () => void refresh(false));
        const unlistenClaude = listen('claude-accounts-updated', () => void refresh(true));
        const unlistenAg = listen('antigravity-accounts-updated', () => void refresh(false));
        return () => {
            mounted = false;
            window.clearInterval(timer);
            void unlisten.then(fn => fn());
            void unlistenSettings.then(fn => fn());
            void unlistenClaude.then(fn => fn());
            void unlistenAg.then(fn => fn());
            if (!embedded) {
                document.documentElement.classList.remove('is-quota-overlay');
                document.body.classList.remove('is-quota-overlay');
            }
        };
    }, [embedded]);

    const isDocked = !embedded && modeState.mode === 'docked';

    // Measure card layout dimensions cleanly (scaled via `--s` CSS custom property, never CSS `zoom`).
    useEffect(() => {
        if (embedded || isDocked || !cardRef.current) return;
        let previous = '';
        const sendSize = () => {
            const el = cardRef.current;
            if (!el) return;
            const rect = el.getBoundingClientRect();
            if (rect.width < 100 || rect.height < 28) return;
            const width = Math.ceil(rect.width);
            const height = Math.ceil(rect.height);
            const key = `${width}:${height}`;
            if (key === previous) return;
            previous = key;
            void invoke('resize_quota_overlay', { width, height }).catch(() => {});
        };
        sendSize();
        const raf = window.requestAnimationFrame(sendSize);
        const observer = new ResizeObserver(sendSize);
        observer.observe(cardRef.current);
        return () => { window.cancelAnimationFrame(raf); observer.disconnect(); };
    }, [embedded, isDocked, widget.scale]);

    const broker = widget.t3_broker_integration ? freshBroker(brokerStatus) : null;
    const codexAccounts = widget.codex_account_mode === 'smart'
        ? smartCodex?.accounts ?? []
        : selectWidgetAccounts(
            data.accounts.filter(a => a.id === data.account?.id || a.kind === 'chatgpt_oauth' || !a.kind || a.kind === 'legacy'),
            widget.codex_account_mode,
            widget.codex_account_count,
            widget.codex_account_ids,
            [
                data.account?.id ?? '',
                ...[...data.accounts]
                    .filter(a => !a.is_logged_out)
                    .sort((a, b) => Date.parse(b.last_used ?? '') - Date.parse(a.last_used ?? ''))
                    .map(a => a.id),
            ],
        );
    const visibleClaudeAccounts = widget.claude_account_mode === 'smart'
        ? smartClaude?.accounts ?? []
        : selectWidgetAccounts(
            claudeAccounts,
            widget.claude_account_mode,
            widget.claude_account_count,
            widget.claude_account_ids,
            broker ? brokerActiveIds(broker) : activeClaudeIds(claudeActivity),
        );
    const visibleAntigravity = widget.show_antigravity && antigravityStatus?.status === 'available'
        ? antigravityStatus.accounts.filter(a => a.enabled)
        : [];

    const identity = (account: Account) => {
        const mark = data.identityMode === 'emoji'
            ? account.widget_emoji ?? (account.widget_number ? `#${account.widget_number}` : null)
            : account.widget_number ? `#${account.widget_number}` : null;
        const local = emailName(account.name) ?? account.name;
        return mark ? `${mark} ${local}` : local;
    };
    const claudeName = (id: string) =>
        emailName(claudeMap[id]?.usage?.account) ?? claudeAccounts.find(a => a.id === id)?.label ?? id;

    // Unified returns strip: Codex + Claude + Antigravity accounts currently at a limit.
    const agLimited = widget.show_antigravity && antigravityStatus?.status === 'available'
        ? antigravityLimitedAccounts(antigravityStatus.accounts)
        : [];
    const outRows = [
        ...(widget.show_codex && widget.codex_account_mode === 'smart' ? smartCodex?.limited ?? [] : [])
            .map(l => ({ provider: 'codex' as const, id: l.account.id, name: identity(l.account), until: l.until, kind: l.kind, badge: null as SlotBadge | null })),
        ...(widget.show_claude && widget.claude_account_mode === 'smart' ? smartClaude?.limited ?? [] : [])
            .map(l => {
                const slot = claudeAccounts.find(a => a.id === l.account.id);
                return { provider: 'claude' as const, id: l.account.id, name: claudeName(l.account.id), until: l.until, kind: l.kind, badge: slot ? { tag: slot.tag, color: slot.color } : null };
            }),
        ...agLimited.map(l => {
            const match = antigravityStatus?.status === 'available'
                ? antigravityStatus.accounts.find(a => a.instanceId === l.id)
                : undefined;
            const id = antigravityIdentity(l.id, l.label, match?.tag, match?.color);
            return { provider: 'antigravity' as const, id: l.id, name: id.displayName, until: l.until, kind: l.kind, badge: { tag: id.tag, color: id.color } };
        }),
    ].sort(byReturn);

    const swapLine = widget.show_claude && broker
        ? brokerSwapLine(broker, Date.now(), Object.fromEntries(claudeAccounts.map(a => [a.id, claudeName(a.id)])))
        : null;

    // Compute docked rail summary: worst visible meter drives bar color; top active meter drives %.
    const railMetrics = (() => {
        const mins: number[] = [];
        let primaryPct: number | undefined;
        if (widget.show_codex && codexAccounts[0]?.cached_quota) {
            const q = codexAccounts[0].cached_quota;
            const v = Math.min(q.five_hour_left, q.weekly_left);
            mins.push(v);
            primaryPct = primaryPct ?? v;
        }
        for (const a of visibleClaudeAccounts) {
            const u = claudeMap[a.id]?.usage;
            if (!u) continue;
            const s = u.windows.find(w => w.label.startsWith('Session'));
            const wk = u.windows.find(w => w.label === 'Weekly · all models');
            const vals = [s, wk].filter(Boolean).map(w => Math.max(0, 100 - w!.used_percent));
            if (vals.length) {
                const m = Math.min(...vals);
                mins.push(m);
                const b = broker?.accounts?.find(x => x.switcherId === a.id);
                if (b?.activeTurns && b.activeTurns > 0) primaryPct = m;
                else if (primaryPct == null) primaryPct = m;
            }
        }
        for (const ag of visibleAntigravity) {
            const gw = antigravityWidgetWindows(ag.windows, false).map(w => w.left).filter((v): v is number => v != null);
            if (gw.length) {
                const m = Math.min(...gw);
                mins.push(m);
                if (primaryPct == null) primaryPct = m;
            }
        }
        const worst = mins.length ? Math.min(...mins) : undefined;
        return { tone: quotaTone(worst), pctText: primaryPct == null ? '—' : `${Math.round(primaryPct)}` };
    })();

    // Whole-card dragging with 3px threshold (keeps buttons & tooltips working; never waits on mouseup).
    const overlayWindow = getCurrentWebviewWindow();
    const onCardPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (embedded || e.button !== 0) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest('button, [data-nodrag]')) return;
        const startX = e.clientX;
        const startY = e.clientY;
        const onMove = (ev: PointerEvent) => {
            if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 3) return;
            cleanup();
            void invoke('widget_pointer_state', { state: 'drag_start' }).catch(() => {});
            void overlayWindow.startDragging().catch(() => {});
        };
        const cleanup = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', cleanup);
            window.removeEventListener('pointercancel', cleanup);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', cleanup, { once: true });
        window.addEventListener('pointercancel', cleanup, { once: true });
    };

    const setDocked = (docked: boolean) =>
        void invoke<string>('dock_quota_overlay', { docked }).catch(() => {});
    const sendPointer = (state: 'enter_card' | 'leave_card' | 'enter_rail' | 'leave_rail') => {
        if (!embedded) void invoke('widget_pointer_state', { state }).catch(() => {});
    };

    const edgeClass = modeState.edge ? ` edge-${modeState.edge}` : '';
    const stageClass = embedded
        ? 'qo-stage embedded-stage'
        : `qo-stage mode-${modeState.mode}${edgeClass}`;

    const isPeek = !embedded && modeState.mode === 'peek';
    const stageStyle = { '--s': embedded ? 1 : widget.scale } as CSSProperties;
    // Keep text readable even when user drags opacity low, while honoring the slider range.
    const cardAlpha = Math.min(0.98, Math.max(0.58, widget.opacity));

    if (isDocked) {
        const edge = modeState.edge ?? 'right';
        return (
            <div className={stageClass} style={stageStyle}>
                <button
                    type="button"
                    data-nodrag
                    className={`qo-rail ${edge} ${railMetrics.tone}`}
                    title="Hover to peek · click to unpin widget"
                    aria-label="Show quota widget"
                    onMouseEnter={() => sendPointer('enter_rail')}
                    onMouseLeave={() => sendPointer('leave_rail')}
                    onClick={() => setDocked(false)}
                >
                    <span className="qo-rail-bar" />
                    <span className="qo-rail-pct">{railMetrics.pctText}</span>
                </button>
            </div>
        );
    }

    return (
        <div className={stageClass} style={stageStyle}>
            <div
                ref={cardRef}
                className={`quota-overlay${embedded ? ' embedded' : ''}`}
                style={{
                    background: `rgba(14, 14, 17, ${cardAlpha})`,
                }}
                role="status"
                aria-label="Subscription quota widget"
                onPointerDown={onCardPointerDown}
                onMouseEnter={() => sendPointer('enter_card')}
                onMouseLeave={() => sendPointer('leave_card')}
            >
                {!embedded && (
                    <div className="qo-actions" data-nodrag>
                        <button
                            type="button"
                            className="qo-act-btn"
                            title={isPeek ? 'Pin widget open' : 'Tuck into screen edge'}
                            aria-label={isPeek ? 'Pin widget open' : 'Tuck into screen edge'}
                            onClick={() => setDocked(!isPeek)}
                        >
                            {isPeek ? '↙' : '›'}
                        </button>
                        <button
                            type="button"
                            className="qo-act-btn"
                            title="Hide widget (restore from tray or Settings → Widget)"
                            aria-label="Hide quota widget"
                            onClick={() => void invoke('toggle_quota_overlay').catch(() => {})}
                        >
                            ×
                        </button>
                    </div>
                )}

                {widget.show_codex && codexAccounts.map(account => {
                    const isActive = account.id === data.account?.id;
                    const quota = account.cached_quota;
                    const cue: StatusCue | null = account.is_logged_out
                        ? { text: 'SIGN IN', tone: 'stop', title: 'Signed out: log in again from Accounts' }
                        : isActive && data.source === 'PROXY VERIFIED'
                            ? { text: 'ACTIVE', tone: 'active', title: 'Serving traffic through proxy now' }
                            : null;
                    return (
                        <AccountBlock key={account.id} provider="codex" name={identity(account)} title={account.name} cue={cue} dim={account.is_logged_out}>
                            <Meter name="5H" ariaName={`Codex ${identity(account)} 5-hour quota`} left={quota?.five_hour_left} resetAt={quota?.five_hour_reset_at} showReset={widget.show_resets} />
                            <Meter name="7D" ariaName={`Codex ${identity(account)} weekly quota`} left={quota?.weekly_left} resetAt={quota?.weekly_reset_at} weekly showReset={widget.show_resets} />
                        </AccountBlock>
                    );
                })}
                {widget.show_codex && !codexAccounts.length && <div className="qo-empty">No Codex account available</div>}

                {widget.show_claude && visibleClaudeAccounts.map(account => (
                    <ClaudeAccountMeters
                        key={account.id}
                        label={`Claude ${account.label}`}
                        badge={claudeAccounts.find(a => a.id === account.id)}
                        showFable={widget.show_fable}
                        showResets={widget.show_resets}
                        brokerAccount={broker?.accounts?.find(a => a.switcherId === account.id)}
                        t3={broker ? undefined : claudeActivity?.connected ? claudeActivity.profiles.find(p => p.id === account.id) : undefined}
                        reading={claudeMap[account.id]}
                    />
                ))}

                {visibleAntigravity.map(account => (
                    <AntigravityAccountMeters
                        key={account.instanceId}
                        account={account}
                        showResets={widget.show_resets}
                        showOther={widget.show_antigravity_other}
                    />
                ))}

                {outRows.length > 0 && (
                    <div className="qo-out" aria-label="Accounts at a limit, soonest back first">
                        <div className="qo-out-head">
                            <span>LIMITED</span>
                            <span>BACK · IST</span>
                        </div>
                        {outRows.map(r => {
                            const futureMs = r.until != null && r.until * 1000 > Date.now() ? r.until * 1000 : null;
                            const whenText = futureMs != null ? istWhen(futureMs) : 'Stopped';
                            return (
                                <div
                                    className={`qo-out-row k${r.kind}${r.badge?.tag ? '' : ' no-badge'}`}
                                    key={`${r.provider}:${r.id}`}
                                    title={`${r.name} · ${KIND_TEXT[r.kind]}${futureMs != null ? ` · back ${whenText} IST` : ''}`}
                                >
                                    {r.badge?.tag ? (
                                        <span className="qo-badge qo-badge-fixed" style={{ background: r.badge.color ?? undefined }}>
                                            {r.badge.tag}
                                        </span>
                                    ) : (
                                        <span className="qo-out-name">{r.name}</span>
                                    )}
                                    <span className="qo-out-kind">{KIND_LABEL[r.kind]}</span>
                                    <span className={`qo-out-time${futureMs == null ? ' muted' : ''}`}>{whenText}</span>
                                </div>
                            );
                        })}
                    </div>
                )}

                {swapLine && <div className="qo-swap-line" title={`${swapLine} (IST)`}>{swapLine}</div>}
                {widget.show_claude && widget.t3_broker_integration && !broker && (
                    <div className="qo-broker-off" title={brokerStatus?.reason}>{brokerOffLabel(brokerStatus)}</div>
                )}
                {widget.show_claude && !visibleClaudeAccounts.length && <div className="qo-empty">No Claude account available</div>}
            </div>
        </div>
    );
}
