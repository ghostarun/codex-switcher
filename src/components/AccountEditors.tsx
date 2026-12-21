// Per-account editor dialogs shared by the card view and the table view:
// account expiry, widget identifier, window priming and the MiMo quota cookie.
// Each dialog owns its draft state and calls the same backend commands the
// table always used.
import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { Account, AppSettings } from '../hooks/useAccounts';
import './AddAccountModal.css';
import './AccountEditors.css';

export const WIDGET_EMOJIS = [
    { value: '📱', label: '📱 Phone' },
    { value: '⭐', label: '⭐ Star' },
    { value: '⚡', label: '⚡ Bolt' },
    { value: '🌙', label: '🌙 Moon' },
    { value: '🔥', label: '🔥 Fire' },
    { value: '🚀', label: '🚀 Rocket' },
    { value: '🧠', label: '🧠 Brain' },
    { value: '💎', label: '💎 Diamond' },
    { value: '🟢', label: '🟢 Green' },
    { value: '🔵', label: '🔵 Blue' },
    { value: '🟣', label: '🟣 Purple' },
    { value: '🟠', label: '🟠 Orange' },
    { value: '🌸', label: '🌸 Flower' },
    { value: '🐼', label: '🐼 Panda' },
];

export type AccountExpiryInfo = {
    text: string;
    badge: string | null;
    tone: 'unset' | 'normal' | 'soon' | 'expired';
    title: string;
};

/** Manually entered subscription expiry (YYYY-MM-DD) → display text, badge and tone. */
export function accountExpiryInfo(value?: string | null): AccountExpiryInfo {
    if (!value) {
        return { text: 'Not set', badge: null, tone: 'unset', title: 'Click to set account expiry date' };
    }
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) {
        return { text: value, badge: 'Invalid date', tone: 'expired', title: 'Bad date format — click to fix' };
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
        return { text: value, badge: 'Invalid date', tone: 'expired', title: 'Bad date value — click to fix' };
    }
    const now = new Date();
    const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const remainingDays = Math.round((parsed.getTime() - todayUtc) / 86_400_000);

    if (remainingDays < 0) {
        return { text: `${value} · expired`, badge: 'Account expired', tone: 'expired', title: `Expired on ${value} — click to edit` };
    }
    if (remainingDays === 0) {
        return { text: `${value} · today`, badge: 'Expires today', tone: 'soon', title: 'Expires today — click to edit' };
    }
    if (remainingDays <= 7) {
        return { text: `${value} · ${remainingDays}d`, badge: `${remainingDays}d left`, tone: 'soon', title: `${remainingDays} day(s) left — click to edit` };
    }
    return { text: value, badge: null, tone: 'normal', title: `Expiry ${value} — click to edit` };
}

/** Which window priming manages for this account: the primary window's length decides. */
export function primingWindowKind(account: Account): 'five_hour' | 'weekly' {
    const seconds = account.cached_quota?.primary_window_seconds;
    if (typeof seconds === 'number' && seconds > 0) {
        return seconds >= 24 * 60 * 60 ? 'weekly' : 'five_hour';
    }
    const primaryLabel = account.cached_quota?.five_hour_label ?? '';
    if (/周|weekly|7\s*d/i.test(primaryLabel)) {
        return 'weekly';
    }
    return 'five_hour';
}

/** Whether priming is on for the window this account uses (unconfigured = on). */
export function primingEnabled(account: Account): boolean {
    const p = account.window_priming;
    if (!p?.configured) return true;
    return primingWindowKind(account) === 'weekly' ? !!p.weekly_enabled : !!p.five_hour_enabled;
}

export function isMimoRelay(account: Account): boolean {
    return [account.relay_usage_preset, account.relay_base_url, account.relay_homepage, account.name]
        .some(v => (v ?? '').toLowerCase().includes('mimo') || (v ?? '').toLowerCase().includes('xiaomimimo'));
}

/** Console/homepage link for a relay account ('' when none). */
export function relayLink(account: Account): string {
    return isMimoRelay(account)
        ? 'https://platform.xiaomimimo.com/console/plan-manage'
        : (account.relay_homepage || account.relay_base_url || '');
}

/** In client/solo mode the server owns the account; mirror a local edit to it. */
async function pushIfRemote(settings: AppSettings, id: string) {
    if (settings.remote_mode !== 'client' && settings.remote_mode !== 'solo') return;
    try {
        await invoke('remote_push_account', { id });
    } catch (err) {
        throw new Error(`Saved locally but Server sync failed: ${String(err)}`);
    }
}

type EditorProps = { account: Account; onClose: () => void; onSaved: () => void | Promise<void> };

export function ExpiryEditor({ account, settings, onUpdateAccount, onClose, onSaved }: EditorProps & {
    settings: AppSettings;
    onUpdateAccount: (id: string, name?: string, notes?: string, accountExpiresAt?: string) => Promise<void>;
}) {
    const [value, setValue] = useState(account.account_expires_at ?? '');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const save = async () => {
        if (saving) return;
        setSaving(true);
        setError(null);
        try {
            await onUpdateAccount(account.id, undefined, undefined, value);
            await pushIfRemote(settings, account.id);
            await onSaved();
            onClose();
        } catch (err) {
            setError(String(err));
        } finally {
            setSaving(false);
        }
    };
    return (
        <div className="modal-overlay" onClick={() => !saving && onClose()}>
            <div className="modal-content account-expiry-modal" role="dialog" aria-modal="true" aria-label="Account expiry date" onClick={e => e.stopPropagation()}>
                <div className="account-expiry-modal-header">
                    <div>
                        <h2>Account expiry date</h2>
                        <p>{account.name}</p>
                    </div>
                    <button className="close-btn" onClick={onClose} disabled={saving} aria-label="Close">×</button>
                </div>
                <div className="account-expiry-modal-body">
                    <label htmlFor="account-expiry-date">Expiry date</label>
                    <input id="account-expiry-date" type="date" value={value} onChange={e => setValue(e.target.value)} disabled={saving} />
                    <p className="account-expiry-help">ChatGPT / Codex do not expose a reliable subscription expiry API — set it manually here. Does not change login token, quota reset, or auto-switch. Clear the date and save to remove.</p>
                    {error && <p className="account-expiry-error">{error}</p>}
                </div>
                <div className="account-expiry-modal-actions">
                    <button className="secondary-btn" onClick={() => setValue('')} disabled={saving || !value}>Clear date</button>
                    <div className="account-expiry-modal-actions-right">
                        <button className="secondary-btn" onClick={onClose} disabled={saving}>Cancel</button>
                        <button className="primary-btn" onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
                    </div>
                </div>
            </div>
        </div>
    );
}

export function WidgetIdentityEditor({ account, onClose, onSaved }: EditorProps) {
    const [number, setNumber] = useState(account.widget_number?.toString() ?? '');
    const [emoji, setEmoji] = useState(account.widget_emoji ?? '');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const save = async () => {
        if (saving) return;
        const raw = number.trim();
        const parsed = raw ? Number(raw) : null;
        if (parsed !== null && (!Number.isInteger(parsed) || parsed < 1 || parsed > 9999)) {
            setError('Enter a whole number from 1 to 9999, or leave it blank.');
            return;
        }
        setSaving(true);
        setError(null);
        try {
            await invoke('set_quota_widget_identity', { id: account.id, number: parsed, emoji: emoji || null });
            await onSaved();
            onClose();
        } catch (err) {
            setError(String(err));
        } finally {
            setSaving(false);
        }
    };
    return (
        <div className="modal-overlay" onClick={() => !saving && onClose()}>
            <div className="modal-content account-expiry-modal" role="dialog" aria-modal="true" aria-label="Widget account identifier" onClick={e => e.stopPropagation()}>
                <div className="account-expiry-modal-header">
                    <div>
                        <h2>Widget account identifier</h2>
                        <p>{account.name}</p>
                    </div>
                    <button className="close-btn" onClick={onClose} disabled={saving} aria-label="Close">×</button>
                </div>
                <div className="account-expiry-modal-body">
                    <label htmlFor="widget-account-number">Number ID</label>
                    <input id="widget-account-number" type="number" min={1} max={9999} step={1} placeholder="Optional"
                        value={number} onChange={e => setNumber(e.target.value)} disabled={saving} />
                    <label htmlFor="widget-account-emoji">Symbol / emoji</label>
                    <select id="widget-account-emoji" value={emoji} onChange={e => setEmoji(e.target.value)} disabled={saving}>
                        <option value="">None</option>
                        {WIDGET_EMOJIS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                    <p className="account-expiry-help">Choose Number or Emoji in Settings → Appearance. A missing identifier falls back to the shortened account name.</p>
                    {error && <p className="account-expiry-error">{error}</p>}
                </div>
                <div className="account-expiry-modal-actions">
                    <span />
                    <div className="account-expiry-modal-actions-right">
                        <button className="secondary-btn" onClick={onClose} disabled={saving}>Cancel</button>
                        <button className="primary-btn" onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
                    </div>
                </div>
            </div>
        </div>
    );
}

export function PrimingEditor({ account, settings, onClose, onSaved }: EditorProps & { settings: AppSettings }) {
    const p = account.window_priming;
    const mode = primingWindowKind(account);
    const [fiveHour, setFiveHour] = useState(mode === 'five_hour' ? (p?.configured ? (p?.five_hour_enabled ?? false) : true) : false);
    const [weekly, setWeekly] = useState(mode === 'weekly' ? (p?.configured ? (p?.weekly_enabled ?? false) : true) : false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const save = async () => {
        if (saving) return;
        setSaving(true);
        setError(null);
        try {
            await invoke('set_account_window_priming', { id: account.id, fiveHourEnabled: fiveHour, weeklyEnabled: weekly });
            await pushIfRemote(settings, account.id);
            await onSaved();
            onClose();
        } catch (err) {
            setError(String(err));
        } finally {
            setSaving(false);
        }
    };
    return (
        <div className="modal-overlay" onClick={() => !saving && onClose()}>
            <div className="modal-content account-expiry-modal window-prime-modal" role="dialog" aria-modal="true" aria-label="Window priming" onClick={e => e.stopPropagation()}>
                <div className="account-expiry-modal-header">
                    <div>
                        <h2>Window priming</h2>
                        <p>{account.name}</p>
                    </div>
                    <button className="close-btn" onClick={onClose} disabled={saving} aria-label="Close">×</button>
                </div>
                <div className="account-expiry-modal-body window-prime-options">
                    {mode === 'five_hour' ? (
                        <label className="window-prime-option">
                            <input type="checkbox" checked={fiveHour} onChange={e => setFiveHour(e.target.checked)} disabled={saving} />
                            <span><strong>API · 5-hour window</strong><small>Auto-detect from primary_window duration</small></span>
                        </label>
                    ) : (
                        <label className="window-prime-option">
                            <input type="checkbox" checked={weekly} onChange={e => setWeekly(e.target.checked)} disabled={saving} />
                            <span><strong>API · 7-day window</strong><small>Auto-detect from primary_window duration</small></span>
                        </label>
                    )}
                    <p className="account-expiry-help">By default all subscription accounts are managed using /wham/usage primary_window for 5H vs 7D (not plan name). First ambiguous 100% window gets one tiny request; then fixed reset_at schedule. Disable per account here; client/solo runs on Server only.</p>
                    {(p?.last_attempt_at || p?.last_success_at || p?.last_error) && (
                        <div className="window-prime-status">
                            {p?.last_attempt_at && <span>Last attempt: {new Date(p.last_attempt_at).toLocaleString()}</span>}
                            {p?.last_success_at && <span className="ok">Last success: {new Date(p.last_success_at).toLocaleString()}</span>}
                            {p?.last_error && <span className="err">Last result: {p.last_error}</span>}
                        </div>
                    )}
                    {error && <p className="account-expiry-error">{error}</p>}
                </div>
                <div className="account-expiry-modal-actions">
                    <span />
                    <div className="account-expiry-modal-actions-right">
                        <button className="secondary-btn" onClick={onClose} disabled={saving}>Cancel</button>
                        <button className="primary-btn" onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
                    </div>
                </div>
            </div>
        </div>
    );
}

/** Saves the MiMo console cookie used to read a MiMo relay's quota; the caller refreshes after. */
export function MimoCookieEditor({ account, onClose, onSaved }: EditorProps) {
    const [value, setValue] = useState(account.relay_usage_cookie ?? '');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const save = async () => {
        setSaving(true);
        setError(null);
        try {
            await invoke('update_relay_usage_cookie', { id: account.id, usageCookie: value.trim() || null });
            onClose();
            await onSaved();
        } catch (e) {
            setError(`Save MiMo Cookie failed: ${e}`);
        } finally {
            setSaving(false);
        }
    };
    return (
        <div className="modal-overlay" onClick={() => !saving && onClose()}>
            <div className="modal-content" role="dialog" aria-modal="true" aria-label="Edit MiMo quota Cookie" onClick={e => e.stopPropagation()}>
                <div className="modal-header">
                    <div className="header-top">
                        <h2>Edit MiMo quota Cookie</h2>
                        <button className="close-btn" onClick={onClose} disabled={saving} aria-label="Close">×</button>
                    </div>
                </div>
                <div className="modal-body">
                    <p className="modal-tip" style={{ marginBottom: 12 }}>
                        Account: {account.name}. Sign in at <code>platform.xiaomimimo.com</code>, copy <code>Cookie:</code> header from Network.
                    </p>
                    <textarea value={value} onChange={e => setValue(e.target.value)} rows={5}
                        placeholder="Cookie: api-platform_serviceToken=...; userId=...; api-platform_ph=..."
                        style={{ fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12, width: '100%' }} disabled={saving} />
                    {error && <p className="modal-tip err" role="alert">{error}</p>}
                </div>
                <div className="modal-footer">
                    <button type="button" className="btn btn-ghost" onClick={onClose} disabled={saving}>Cancel</button>
                    <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save and refresh'}</button>
                </div>
            </div>
        </div>
    );
}

const TAG_COLOURS = ['#2563eb', '#7c3aed', '#db2777', '#0d9488', '#d97706', '#1e3a8a', '#dc2626', '#16a34a', '#0891b2', '#65a30d', '#9333ea', '#475569'];

/** Short tag + colour for one Claude slot, shown on its card and in the widget. Empty tag clears it. */
export function ClaudeTagEditor({ account, onClose, onSaved }: { account: { id: string; label: string; tag?: string | null; color?: string | null }; onClose: () => void; onSaved: () => Promise<unknown> }) {
    const [tag, setTag] = useState(account.tag ?? '');
    const [color, setColor] = useState(account.color ?? TAG_COLOURS[0]);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const save = async () => {
        if (saving) return;
        setSaving(true);
        setError(null);
        try {
            await invoke('set_claude_account_tag', { accountId: account.id, tag: tag.trim(), color });
            await onSaved();
            onClose();
        } catch (err) {
            setError(String(err));
        } finally {
            setSaving(false);
        }
    };
    return (
        <div className="modal-overlay" onClick={() => !saving && onClose()}>
            <div className="modal-content account-expiry-modal" role="dialog" aria-modal="true" aria-label="Account tag and colour" onClick={e => e.stopPropagation()}>
                <div className="account-expiry-modal-header">
                    <div>
                        <h2>Tag &amp; colour</h2>
                        <p>Claude {account.label}</p>
                    </div>
                    <button className="close-btn" onClick={onClose} disabled={saving} aria-label="Close">×</button>
                </div>
                <div className="account-expiry-modal-body">
                    <label htmlFor="claude-tag">Tag (1–3 letters or digits)</label>
                    <input id="claude-tag" maxLength={3} placeholder="e.g. MR" value={tag} disabled={saving}
                        onChange={e => setTag(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} />
                    <label>Colour</label>
                    <div className="claude-tag-swatches" role="radiogroup" aria-label="Tag colour">
                        {TAG_COLOURS.map(c => <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={c} title={c}
                            className={`claude-tag-swatch${color === c ? ' on' : ''}`} style={{ background: c }} onClick={() => setColor(c)} disabled={saving} />)}
                        <input type="color" aria-label="Custom colour" value={color} onChange={e => setColor(e.target.value)} disabled={saving} />
                    </div>
                    <p className="account-expiry-help">Preview: <span className="claude-tag-preview" style={{ background: color }}>{tag || '—'}</span> Leave the tag empty to remove it.</p>
                    {error && <p className="account-expiry-error">{error}</p>}
                </div>
                <div className="account-expiry-modal-actions">
                    <span />
                    <div className="account-expiry-modal-actions-right">
                        <button className="secondary-btn" onClick={onClose} disabled={saving}>Cancel</button>
                        <button className="primary-btn" onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
                    </div>
                </div>
            </div>
        </div>
    );
}

/** Short tag + colour for one Antigravity account (T3 or Switcher-added), shown on its card and in the widget. */
export function AntigravityTagEditor({ account, onClose, onSaved }: {
    account: { instanceId: string; label: string; tag?: string | null; color?: string | null };
    onClose: () => void;
    onSaved: () => Promise<unknown>;
}) {
    const [tag, setTag] = useState(account.tag ?? '');
    const [color, setColor] = useState(account.color ?? '#06b6d4');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const save = async () => {
        if (saving) return;
        setSaving(true);
        setError(null);
        try {
            await invoke('set_antigravity_account_tag', { instanceId: account.instanceId, tag: tag.trim(), color });
            await onSaved();
            onClose();
        } catch (err) {
            setError(String(err));
        } finally {
            setSaving(false);
        }
    };
    return (
        <div className="modal-overlay" onClick={() => !saving && onClose()}>
            <div className="modal-content account-expiry-modal" role="dialog" aria-modal="true" aria-label="Antigravity tag and colour" onClick={e => e.stopPropagation()}>
                <div className="account-expiry-modal-header">
                    <div>
                        <h2>Tag &amp; colour</h2>
                        <p>Antigravity · {account.label}</p>
                    </div>
                    <button className="close-btn" onClick={onClose} disabled={saving} aria-label="Close">×</button>
                </div>
                <div className="account-expiry-modal-body">
                    <label htmlFor="ag-tag">Tag (1–3 letters or digits)</label>
                    <input id="ag-tag" maxLength={3} placeholder="e.g. A3" value={tag} disabled={saving}
                        onChange={e => setTag(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} />
                    <label>Colour</label>
                    <div className="claude-tag-swatches" role="radiogroup" aria-label="Tag colour">
                        {TAG_COLOURS.map(c => <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={c} title={c}
                            className={`claude-tag-swatch${color === c ? ' on' : ''}`} style={{ background: c }} onClick={() => setColor(c)} disabled={saving} />)}
                        <input type="color" aria-label="Custom colour" value={color} onChange={e => setColor(e.target.value)} disabled={saving} />
                    </div>
                    <p className="account-expiry-help">Preview: <span className="claude-tag-preview" style={{ background: color }}>{tag || '—'}</span> Leave the tag empty to reset to default.</p>
                    {error && <p className="account-expiry-error">{error}</p>}
                </div>
                <div className="account-expiry-modal-actions">
                    <span />
                    <div className="account-expiry-modal-actions-right">
                        <button className="secondary-btn" onClick={onClose} disabled={saving}>Cancel</button>
                        <button className="primary-btn" onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
                    </div>
                </div>
            </div>
        </div>
    );
}
