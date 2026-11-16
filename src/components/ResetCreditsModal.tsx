// Manual reset credits for a ChatGPT subscription account: lists the credits
// (GET wham/rate-limit-reset-credits) and spends one on request
// (POST …/consume). Shared by the card view and the table view.
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import './AddAccountModal.css';
import './ResetCreditsModal.css';

export interface ResetCreditResult {
    ok: boolean;
    status_code: number;
    code: string;
    windows_reset: number;
    message: string;
    consumed_credit_id?: string | null;
    upstream_raw: string;
}

/** One manual reset credit; times are Unix seconds. */
export interface ResetCreditItem {
    id: string;
    expires_at?: number | null;
    granted_at?: number | null;
    title: string;
    source: string;
}

/** Outcome handed back to the caller after a reset attempt. `refresh` = quota changed or should be re-read. */
export type ResetOutcome = { ok: boolean; text: string; refresh: boolean };

/** Format Unix expiry seconds as local short time e.g. "07-18 00:34" */
export function fmtExpiry(ts?: number | null): string {
    if (!ts || ts <= 0) return 'Unknown';
    return new Date(ts * 1000).toLocaleString(undefined, {
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
}

/** Days until expiry (floor; 0 if expired; null if none) */
export function daysLeft(ts?: number | null): number | null {
    if (!ts || ts <= 0) return null;
    return Math.max(0, Math.floor((ts - Math.floor(Date.now() / 1000)) / 86400));
}

/** Map Tauri/backend errors to readable messages. */
export function humanizeRefreshError(raw: string): string {
    const s = raw.toLowerCase();
    if (s.includes('account_banned')) return 'Account banned';
    if (s.includes('token_invalid')) return 'Token invalid — re-login required';
    if (s.includes('account_logged_out')) return 'Login invalid: refresh_token expired or revoked — sign in again';
    if (s.includes('token_refresh_transient')) return 'Refresh failed: transient network/service error; account not marked invalid';
    if (s.includes('timeout') || s.includes('timed out')) return 'Request timeout (OpenAI slow/throttled)';
    if (s.includes('network')) return 'Network request failed — check proxy/network';
    if (s.includes('refresh')) return 'refresh_token refresh failed';
    if (s.includes('relay_account')) return 'For relay accounts use Relay balance refresh';
    if (raw.length > 160) return raw.slice(0, 160) + '…';
    return raw;
}

export function ResetCreditsModal({ id, name, onClose, onResult }: {
    id: string;
    name: string;
    onClose: () => void;
    /** Called once after a reset attempt; the modal is already closed by then. */
    onResult: (outcome: ResetOutcome) => void | Promise<void>;
}) {
    const [list, setList] = useState<ResetCreditItem[] | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [resetting, setResetting] = useState(false);
    const version = useRef(0);

    const load = useCallback(async () => {
        const v = ++version.current;
        setList(null);
        setError(null);
        setLoading(true);
        try {
            const items = await invoke<ResetCreditItem[]>('list_reset_credits', { id });
            if (v === version.current) setList(items);
        } catch (e) {
            if (v === version.current) setError(humanizeRefreshError(String(e)));
        } finally {
            if (v === version.current) setLoading(false);
        }
    }, [id]);

    useEffect(() => { void load(); return () => { version.current++; }; }, [load]);

    const close = () => { if (!resetting) onClose(); };

    const consume = async () => {
        if (resetting || loading || error || !list?.length) return;
        const snapshot = list;
        setResetting(true);
        let outcome: ResetOutcome;
        try {
            const res = await invoke<ResetCreditResult>('consume_reset_credit', { id });
            let text = `${name}: ${res.message}`;
            const burned = res.ok && res.consumed_credit_id ? snapshot.find(c => c.id === res.consumed_credit_id) : undefined;
            if (burned?.expires_at) text = `${name}: ${res.message} (used credit expiring ${fmtExpiry(burned.expires_at)})`;
            // After a reset (or nothing_to_reset) re-read quota and the credit count.
            outcome = { ok: res.ok, text, refresh: res.ok || res.code === 'nothing_to_reset' };
        } catch (e) {
            outcome = { ok: false, text: `${name} reset failed: ${humanizeRefreshError(String(e))}`, refresh: false };
        }
        setResetting(false);
        onClose();
        await onResult(outcome);
    };

    return (
        <div className="modal-overlay" onClick={close}>
            <div className="modal-content reset-credit-modal" role="dialog" aria-modal="true" aria-label={`Manual reset · ${name}`} onClick={e => e.stopPropagation()}>
                <div className="modal-header">
                    <div className="header-top">
                        <h2>Manual reset · {name}</h2>
                        <button className="close-btn" onClick={close} disabled={resetting} aria-label="Close">×</button>
                    </div>
                </div>
                <div className="modal-body">
                    {loading ? (
                        <p className="modal-tip">Loading reset credits…</p>
                    ) : error ? (
                        <p className="modal-tip err" role="alert">Failed to load details: {error}<br />Available count unknown — not necessarily zero. Retry later.</p>
                    ) : list && list.length > 0 ? (
                        <>
                            <p className="modal-tip" style={{ marginBottom: 10 }}>
                                <strong>{list.length}</strong> credit(s), sorted by expiry (earliest first). All credits are <strong>equivalent</strong>; server picks which to consume (usually earliest expiry).
                            </p>
                            <ul className="reset-credit-list">
                                {list.map((c, i) => {
                                    const dl = daysLeft(c.expires_at);
                                    const urgency = dl == null ? '' : dl < 3 ? 'urgent' : dl < 7 ? 'warn' : '';
                                    return (
                                        <li key={c.id} className={`reset-credit-row ${urgency}`}>
                                            <span className="rc-mark">{i === 0 ? '▸' : ''}</span>
                                            <span className="rc-expiry">{fmtExpiry(c.expires_at)}</span>
                                            <span className="rc-days">{dl == null ? '' : `${dl}d left`}</span>
                                            <span className="rc-source">{c.source}</span>
                                            {i === 0 && <span className="rc-badge">Will be used</span>}
                                        </li>
                                    );
                                })}
                            </ul>
                            <p className="modal-tip" style={{ marginTop: 8, fontSize: 12, opacity: 0.8 }}>
                                Using 1 credit clears exhausted 5H / weekly window immediately; irreversible. If quota not maxed, upstream may return nothing to reset and <strong>not deduct</strong>.
                            </p>
                        </>
                    ) : (
                        <p className="modal-tip">No manual reset credits for this account.</p>
                    )}
                </div>
                <div className="modal-footer">
                    <button type="button" className="btn btn-ghost" onClick={close} disabled={resetting}>Cancel</button>
                    <button type="button" className="btn btn-ghost" onClick={() => void load()} disabled={resetting || loading}>Query again</button>
                    <button type="button" className="btn btn-primary" onClick={() => void consume()}
                        disabled={resetting || loading || !!error || !list?.length}>
                        {resetting ? 'Resetting…' : 'Reset now'}
                    </button>
                </div>
            </div>
        </div>
    );
}
