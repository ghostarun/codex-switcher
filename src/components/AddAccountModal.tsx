import { useState, useEffect, useRef } from 'react';
import { listen, emit } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { readFile } from '@tauri-apps/plugin-fs';
import { Check, ChevronDown, ChevronRight, Copy, ExternalLink, FolderPlus, KeyRound, Terminal } from 'lucide-react';
import { useAccounts } from '../hooks/useAccounts';
import { AntigravityIcon } from './antigravityBadge';
import './AddAccountModal.css';

export type AddAccountProvider = 'codex' | 'claude' | 'antigravity';

export interface AddAccountModalProps {
    isOpen: boolean;
    initialProvider?: AddAccountProvider;
    reloginAccount?: { id: string; name: string } | null;
    reloginAntigravity?: { instanceId: string; label: string } | null;
    onClose: () => void;
    onAdd: (name: string, notes?: string) => Promise<void>;
    onSuccess?: () => void;
}

type CodexImportMode = 'official' | 'session' | 'bulk';

interface ClaudeAccount {
    id: string;
    label: string;
    config_dir: string;
    tag?: string | null;
    color?: string | null;
}

interface AddedAntigravitySummary {
    instance_id: string;
    label: string;
    email: string;
    tag?: string | null;
    color?: string | null;
    updated_existing: boolean;
}

interface ImportedSessionInfo {
    email: string | null;
    plan_type: string | null;
    account_id: string | null;
    expires_at: string | null;
    has_refresh_token: boolean;
    id_token_synthetic: boolean;
}

interface ImportedAccountItem {
    account: { id: string; name: string };
    info: ImportedSessionInfo;
}

interface ImportSessionResult {
    ok: ImportedAccountItem[];
    errors: { source_path: string; reason: string }[];
}

interface BulkImportSummary {
    format: string;
    parsed: number;
    errors: string[];
}

interface BulkParsedAccountInfo {
    email: string;
    plan_type: string | null;
    account_id: string | null;
    needs_refresh: boolean;
}

interface BulkImportResult {
    summaries: BulkImportSummary[];
    accounts: BulkParsedAccountInfo[];
    fatal: string[];
}

const BULK_FORMAT_LABEL: Record<string, string> = {
    cpa: 'cpa (codex_credentials)',
    sub2api: 'sub2api',
    cockpit: 'Cockpit',
    'four-segment-rt': 'four-segment RT',
    native: 'codex-switcher',
};

const TAG_COLOURS = [
    '#2563eb', '#7c3aed', '#db2777', '#0d9488', '#d97706', '#1e3a8a',
    '#dc2626', '#16a34a', '#0891b2', '#65a30d', '#9333ea', '#475569',
];

function bytesToBase64(bytes: Uint8Array): string {
    const CHUNK = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += CHUNK) {
        const slice = bytes.subarray(i, i + CHUNK);
        binary += String.fromCharCode.apply(null, Array.from(slice));
    }
    return btoa(binary);
}

async function copyText(text: string): Promise<boolean> {
    try {
        await invoke('copy_to_clipboard', { text });
        return true;
    } catch {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            return false;
        }
    }
}

export function AddAccountModal({
    isOpen,
    initialProvider = 'codex',
    reloginAccount,
    reloginAntigravity,
    onClose,
    onAdd,
    onSuccess,
}: AddAccountModalProps) {
    const { startOAuthLogin, finalizeOAuthLogin } = useAccounts();

    const isReloginCodex = Boolean(reloginAccount);
    const isReloginAg = Boolean(reloginAntigravity);
    const isRelogin = isReloginCodex || isReloginAg;

    const [provider, setProvider] = useState<AddAccountProvider>(initialProvider);

    // Shared OAuth state (Codex & Antigravity)
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [status, setStatus] = useState('');
    const [showPasteCallback, setShowPasteCallback] = useState(false);
    const [callbackInput, setCallbackInput] = useState('');
    const [submittingCallback, setSubmittingCallback] = useState(false);

    // Codex secondary import drawer
    const [showCodexMore, setShowCodexMore] = useState(false);
    const [codexImportMode, setCodexImportMode] = useState<CodexImportMode>('official');
    const [officialName, setOfficialName] = useState('');
    const [officialNotes, setOfficialNotes] = useState('');
    const [sessionInput, setSessionInput] = useState('');
    const [sessionBusy, setSessionBusy] = useState(false);
    const [sessionResult, setSessionResult] = useState<ImportSessionResult | null>(null);
    const [sessionError, setSessionError] = useState<string | null>(null);
    const [bulkBusy, setBulkBusy] = useState(false);
    const [bulkResult, setBulkResult] = useState<BulkImportResult | null>(null);
    const [bulkError, setBulkError] = useState<string | null>(null);

    // Claude state
    const [claudeTag, setClaudeTag] = useState('');
    const [claudeColor, setClaudeColor] = useState(TAG_COLOURS[3]);
    const [claudeBusy, setClaudeBusy] = useState(false);
    const [claudeSigningIn, setClaudeSigningIn] = useState(false);
    const [createdClaude, setCreatedClaude] = useState<ClaudeAccount | null>(null);
    const [claudeStatus, setClaudeStatus] = useState('');
    const [claudeError, setClaudeError] = useState<string | null>(null);
    const [copiedClaudePath, setCopiedClaudePath] = useState(false);
    const [existingClaudeSlots, setExistingClaudeSlots] = useState<ClaudeAccount[]>([]);
    const [showExistingClaude, setShowExistingClaude] = useState(false);

    // Antigravity state
    const [agTag, setAgTag] = useState('');
    const [agColor, setAgColor] = useState('#06b6d4');
    const agTagRef = useRef(agTag);
    const agColorRef = useRef(agColor);
    agTagRef.current = agTag;
    agColorRef.current = agColor;

    // Sync active provider on open
    useEffect(() => {
        if (!isOpen) return;
        if (reloginAccount) {
            setProvider('codex');
        } else if (reloginAntigravity) {
            setProvider('antigravity');
        } else {
            setProvider(initialProvider);
        }
    }, [isOpen, initialProvider, reloginAccount, reloginAntigravity]);

    // Load Claude slots when switching to Claude tab (for optional existing-slot sign-in)
    useEffect(() => {
        if (!isOpen || provider !== 'claude') return;
        invoke<ClaudeAccount[]>('get_claude_accounts')
            .then(setExistingClaudeSlots)
            .catch(() => setExistingClaudeSlots([]));
    }, [isOpen, provider]);

    // Close on Escape
    useEffect(() => {
        if (!isOpen) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') handleClose();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    });

    // Listen for Codex OAuth callback
    useEffect(() => {
        if (!isOpen) return;
        const unlisten = listen<string>('oauth-callback-received', async (event) => {
            const code = event.payload;
            setStatus('Authorization code received — exchanging token…');
            setError(null);
            try {
                await finalizeOAuthLogin(code, reloginAccount?.id);
                setStatus(reloginAccount ? 'Account re-authenticated.' : 'Codex account added.');
                setLoading(false);
                setTimeout(() => {
                    onSuccess?.();
                    handleClose();
                }, 850);
            } catch (err) {
                setError(String(err));
                setStatus('');
                setLoading(false);
            }
        });
        return () => { void unlisten.then(f => f()); };
    }, [isOpen, finalizeOAuthLogin, reloginAccount]);

    // Listen for Antigravity OAuth callback
    useEffect(() => {
        if (!isOpen) return;
        const unlisten = listen<string>('antigravity-oauth-callback-received', async (event) => {
            setStatus('Google authorization received — verifying account & limits…');
            setError(null);
            try {
                const summary = await invoke<AddedAntigravitySummary>('finalize_switcher_antigravity_login', {
                    code: event.payload,
                    tag: reloginAntigravity ? null : (agTagRef.current.trim() || null),
                    color: reloginAntigravity ? null : agColorRef.current,
                    targetInstanceId: reloginAntigravity?.instanceId ?? null,
                });
                setStatus(
                    summary.updated_existing
                        ? `Updated Antigravity login for ${summary.email}.`
                        : `Connected Antigravity (${summary.email}).`,
                );
                setLoading(false);
                setTimeout(() => {
                    onSuccess?.();
                    handleClose();
                }, 900);
            } catch (err) {
                setError(String(err));
                setStatus('');
                setLoading(false);
            }
        });
        return () => { void unlisten.then(f => f()); };
    }, [isOpen, reloginAntigravity]);

    if (!isOpen) return null;

    const resetTransient = () => {
        setLoading(false);
        setError(null);
        setStatus('');
        setShowPasteCallback(false);
        setCallbackInput('');
        setClaudeError(null);
        setClaudeStatus('');
        setSessionError(null);
        setBulkError(null);
    };

    const handleSwitchProvider = (next: AddAccountProvider) => {
        if (next === provider || isRelogin) return;
        if (provider === 'antigravity') {
            void invoke('cancel_antigravity_oauth_login').catch(() => undefined);
        }
        resetTransient();
        setProvider(next);
    };

    const handleClose = () => {
        void invoke('cancel_antigravity_oauth_login').catch(() => undefined);
        resetTransient();
        setOfficialName('');
        setOfficialNotes('');
        setShowCodexMore(false);
        if (sessionResult && sessionResult.ok.length > 0) {
            setSessionInput('');
            setSessionResult(null);
        }
        setBulkResult(null);
        setClaudeTag('');
        setCreatedClaude(null);
        setCopiedClaudePath(false);
        setShowExistingClaude(false);
        setAgTag('');
        onClose();
    };

    // ---- Codex actions ----

    const handleOpenAILogin = async () => {
        setLoading(true);
        setError(null);
        setStatus('Opening OpenAI sign-in in your browser…');
        try {
            await startOAuthLogin(true);
            setStatus('Complete OpenAI authorization in your browser — callback returns automatically.');
        } catch (err) {
            setError(String(err));
            setStatus('');
            setLoading(false);
        }
    };

    const handleCopyCodexLink = async () => {
        setLoading(true);
        setError(null);
        setStatus('Generating OpenAI auth link…');
        try {
            const url = await startOAuthLogin(false);
            const ok = await copyText(url);
            setStatus(ok
                ? 'Auth link copied — paste in any browser profile; callback returns here.'
                : `Copy this link manually:\n${url}`);
        } catch (err) {
            setError(String(err));
            setStatus('');
            setLoading(false);
        }
    };

    const handleSubmitCallback = async () => {
        const input = callbackInput.trim();
        if (!input) return;
        setSubmittingCallback(true);
        setError(null);
        try {
            const cmd = provider === 'antigravity' ? 'submit_antigravity_oauth_callback' : 'submit_oauth_callback';
            await invoke(cmd, { input });
            setStatus('Callback URL submitted — finishing sign-in…');
            setCallbackInput('');
            setShowPasteCallback(false);
        } catch (err) {
            setError(String(err));
        } finally {
            setSubmittingCallback(false);
        }
    };

    const handleSubmitOfficial = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!officialName.trim()) {
            setError('Enter an account name.');
            return;
        }
        setLoading(true);
        setError(null);
        try {
            await onAdd(officialName.trim(), officialNotes.trim() || undefined);
            handleClose();
        } catch (err) {
            setError(String(err));
        } finally {
            setLoading(false);
        }
    };

    const handleSessionImport = async () => {
        setSessionError(null);
        setSessionResult(null);
        if (!sessionInput.trim()) {
            setSessionError('Paste ChatGPT session JSON first.');
            return;
        }
        setSessionBusy(true);
        try {
            const r = await invoke<ImportSessionResult>('import_chatgpt_session', { sessionJson: sessionInput });
            setSessionResult(r);
            if (r.ok.length > 0) {
                await emit('accounts-updated');
                onSuccess?.();
            }
        } catch (e) {
            setSessionError(String(e));
        } finally {
            setSessionBusy(false);
        }
    };

    const handleBulkPickAndImport = async () => {
        setBulkError(null);
        setBulkResult(null);
        const selection = await openDialog({
            multiple: true,
            filters: [
                { name: 'Account import files', extensions: ['json', 'zip', 'txt'] },
                { name: 'All files', extensions: ['*'] },
            ],
        });
        const paths: string[] = Array.isArray(selection) ? selection : (selection ? [selection] : []);
        if (paths.length === 0) return;
        setBulkBusy(true);
        try {
            const files = await Promise.all(paths.map(async (p) => {
                const bytes = await readFile(p);
                const filename = p.split('/').pop() || p;
                return { filename, content_b64: bytesToBase64(bytes) };
            }));
            const r = await invoke<BulkImportResult>('bulk_import_accounts', { files });
            setBulkResult(r);
            await emit('accounts-updated');
            onSuccess?.();
        } catch (e) {
            setBulkError(String(e));
        } finally {
            setBulkBusy(false);
        }
    };

    // ---- Claude actions ----

    const runClaudeSignIn = async (slot: ClaudeAccount) => {
        setClaudeSigningIn(true);
        setClaudeError(null);
        setClaudeStatus(`Launching claude auth login for ${slot.label} — complete sign-in in your browser…`);
        try {
            const notice = await invoke<string | null>('start_claude_login', { accountId: slot.id });
            await emit('claude-accounts-updated', { accountId: slot.id });
            onSuccess?.();
            if (notice) {
                setClaudeError(notice);
                setClaudeStatus('');
            } else {
                setClaudeStatus(`Signed in to ${slot.label}. Quota is refreshing on the dashboard.`);
            }
        } catch (err) {
            setClaudeError(String(err));
            setClaudeStatus('');
        } finally {
            setClaudeSigningIn(false);
        }
    };

    const handleCreateClaude = async (alsoSignIn: boolean) => {
        setClaudeBusy(true);
        setClaudeError(null);
        setClaudeStatus('');
        try {
            const created = await invoke<ClaudeAccount>('add_claude_account');
            const trimmedTag = claudeTag.trim();
            if (trimmedTag) {
                await invoke('set_claude_account_tag', {
                    accountId: created.id,
                    tag: trimmedTag,
                    color: claudeColor,
                });
                created.tag = trimmedTag;
                created.color = claudeColor;
            }
            setCreatedClaude(created);
            await emit('claude-accounts-updated', { accountId: created.id });
            onSuccess?.();
            setClaudeBusy(false);
            if (alsoSignIn) {
                await runClaudeSignIn(created);
            } else {
                setClaudeStatus(`${created.label} folder created. Copy its Home path into T3, then sign in.`);
            }
        } catch (err) {
            setClaudeError(String(err));
            setClaudeBusy(false);
        }
    };

    const handleCopyClaudePath = async (path: string) => {
        const ok = await copyText(path);
        if (ok) {
            setCopiedClaudePath(true);
            setTimeout(() => setCopiedClaudePath(false), 2000);
        }
    };

    // ---- Antigravity actions ----

    const handleAntigravityLogin = async () => {
        setLoading(true);
        setError(null);
        setStatus('Opening Google account picker in your browser…');
        try {
            await invoke<string>('start_antigravity_oauth_login', { openBrowser: true });
            setStatus('Pick your Google account and approve access — callback returns automatically.');
        } catch (err) {
            setError(String(err));
            setStatus('');
            setLoading(false);
        }
    };

    const handleCopyAntigravityLink = async () => {
        setLoading(true);
        setError(null);
        setStatus('Generating Google auth link…');
        try {
            const url = await invoke<string>('start_antigravity_oauth_login', { openBrowser: false });
            const ok = await copyText(url);
            setStatus(ok
                ? 'Google auth link copied — paste in any browser profile; callback returns here.'
                : `Copy this link manually:\n${url}`);
        } catch (err) {
            setError(String(err));
            setStatus('');
            setLoading(false);
        }
    };

    const title = isReloginCodex
        ? `Re-authenticate Codex`
        : isReloginAg
            ? `Re-sign in Antigravity`
            : 'Add Account';

    const subtitle = isReloginCodex
        ? reloginAccount!.name
        : isReloginAg
            ? reloginAntigravity!.label
            : 'Codex · Claude · Antigravity';

    return (
        <div className="modal-overlay" onClick={handleClose}>
            <div className="modal-content aam-modal" role="dialog" aria-modal="true" aria-label={title} onClick={e => e.stopPropagation()}>
                <div className="modal-header aam-header">
                    <div className="header-top aam-header-top">
                        <div className="aam-title-wrap">
                            <h2>{title}</h2>
                            <span className="aam-subtitle">{subtitle}</span>
                        </div>
                        <button className="close-btn" onClick={handleClose} aria-label="Close">×</button>
                    </div>

                    {!isRelogin && (
                        <div className="aam-providers" role="tablist" aria-label="Account provider">
                            <button
                                type="button"
                                role="tab"
                                aria-selected={provider === 'codex'}
                                className={`aam-prov aam-prov-codex${provider === 'codex' ? ' active' : ''}`}
                                onClick={() => handleSwitchProvider('codex')}
                            >
                                <span className="aam-prov-dot codex" aria-hidden="true" />
                                <span>Codex</span>
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={provider === 'claude'}
                                className={`aam-prov aam-prov-claude${provider === 'claude' ? ' active' : ''}`}
                                onClick={() => handleSwitchProvider('claude')}
                            >
                                <span className="aam-prov-dot claude" aria-hidden="true" />
                                <span>Claude</span>
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={provider === 'antigravity'}
                                className={`aam-prov aam-prov-ag${provider === 'antigravity' ? ' active' : ''}`}
                                onClick={() => handleSwitchProvider('antigravity')}
                            >
                                <AntigravityIcon size={13} />
                                <span>Antigravity</span>
                            </button>
                        </div>
                    )}
                </div>

                <div className="modal-body aam-body">
                    {/* ==================== CODEX ==================== */}
                    {provider === 'codex' && (
                        <div className="aam-panel">
                            <div className="aam-hero">
                                <div className="aam-hero-badge codex">
                                    <Terminal size={16} />
                                </div>
                                <div>
                                    <h3>{isReloginCodex ? `Renew ${reloginAccount!.name}` : 'Sign in with OpenAI'}</h3>
                                    <p>
                                        {isReloginCodex
                                            ? 'Sign in with the same OpenAI account to refresh its token and clear login errors.'
                                            : 'Adds a ChatGPT / Codex subscription to Switcher and routes T3 Codex traffic automatically.'}
                                    </p>
                                </div>
                            </div>

                            <div className="aam-actions">
                                <button
                                    type="button"
                                    className="aam-btn aam-btn-primary codex"
                                    onClick={() => void handleOpenAILogin()}
                                    disabled={loading}
                                >
                                    <ExternalLink size={14} />
                                    {loading ? 'Waiting for browser…' : isReloginCodex ? 'Sign in again with OpenAI' : 'Sign in with OpenAI'}
                                </button>
                                <button
                                    type="button"
                                    className="aam-btn aam-btn-secondary"
                                    onClick={() => void handleCopyCodexLink()}
                                    disabled={loading}
                                    title="Copy the login URL to open in a specific browser profile or incognito window"
                                >
                                    <Copy size={14} />
                                    Copy auth link
                                </button>
                            </div>

                            <button
                                type="button"
                                className="aam-link-toggle"
                                onClick={() => setShowPasteCallback(v => !v)}
                            >
                                {showPasteCallback ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                Browser didn&apos;t redirect? Paste callback URL
                            </button>

                            {showPasteCallback && (
                                <div className="aam-callback-box">
                                    <input
                                        type="text"
                                        placeholder="http://localhost:1455/auth/callback?code=..."
                                        value={callbackInput}
                                        onChange={e => setCallbackInput(e.target.value)}
                                        disabled={submittingCallback}
                                    />
                                    <button
                                        type="button"
                                        className="aam-btn aam-btn-secondary"
                                        onClick={() => void handleSubmitCallback()}
                                        disabled={submittingCallback || !callbackInput.trim()}
                                    >
                                        {submittingCallback ? 'Submitting…' : 'Submit'}
                                    </button>
                                </div>
                            )}

                            {status && <div className="aam-status">{status}</div>}
                            {error && <div className="error-message">{error}</div>}

                            {!isReloginCodex && (
                                <div className="aam-drawer">
                                    <button
                                        type="button"
                                        className="aam-drawer-trigger"
                                        onClick={() => setShowCodexMore(v => !v)}
                                    >
                                        {showCodexMore ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                        <span>Other Codex import methods</span>
                                        <span className="aam-drawer-hint">CLI auth · Session JSON · Bulk files</span>
                                    </button>

                                    {showCodexMore && (
                                        <div className="aam-drawer-body">
                                            <div className="aam-subtabs" role="tablist">
                                                <button
                                                    type="button"
                                                    className={codexImportMode === 'official' ? 'active' : ''}
                                                    onClick={() => { setCodexImportMode('official'); setError(null); }}
                                                >
                                                    Official CLI
                                                </button>
                                                <button
                                                    type="button"
                                                    className={codexImportMode === 'session' ? 'active' : ''}
                                                    onClick={() => { setCodexImportMode('session'); setSessionError(null); }}
                                                >
                                                    Session JSON
                                                </button>
                                                <button
                                                    type="button"
                                                    className={codexImportMode === 'bulk' ? 'active' : ''}
                                                    onClick={() => { setCodexImportMode('bulk'); setBulkError(null); }}
                                                >
                                                    Bulk files
                                                </button>
                                            </div>

                                            {codexImportMode === 'official' && (
                                                <form onSubmit={handleSubmitOfficial} className="aam-subform">
                                                    <p className="aam-note">
                                                        Imports the currently signed-in account from <code>~/.codex/auth.json</code>.
                                                    </p>
                                                    <div className="form-group">
                                                        <label htmlFor="codex-official-name">Account name *</label>
                                                        <input
                                                            id="codex-official-name"
                                                            type="text"
                                                            value={officialName}
                                                            onChange={e => setOfficialName(e.target.value)}
                                                            placeholder="e.g. Work Pro"
                                                            disabled={loading}
                                                        />
                                                    </div>
                                                    <div className="form-group">
                                                        <label htmlFor="codex-official-notes">Notes (optional)</label>
                                                        <input
                                                            id="codex-official-notes"
                                                            type="text"
                                                            value={officialNotes}
                                                            onChange={e => setOfficialNotes(e.target.value)}
                                                            placeholder="Optional note"
                                                            disabled={loading}
                                                        />
                                                    </div>
                                                    <button type="submit" className="aam-btn aam-btn-primary codex" disabled={loading}>
                                                        {loading ? 'Importing…' : 'Import from ~/.codex/auth.json'}
                                                    </button>
                                                </form>
                                            )}

                                            {codexImportMode === 'session' && (
                                                <div className="aam-subform">
                                                    <p className="aam-note">
                                                        Paste JSON from <code>chatgpt.com/api/auth/session</code> (no refresh token; re-import when access token expires).
                                                    </p>
                                                    <textarea
                                                        rows={4}
                                                        value={sessionInput}
                                                        onChange={e => setSessionInput(e.target.value)}
                                                        placeholder='{"user":{"email":"..."},"accessToken":"eyJhbG..."}'
                                                        disabled={sessionBusy}
                                                        className="aam-mono-area"
                                                    />
                                                    <button
                                                        type="button"
                                                        className="aam-btn aam-btn-primary codex"
                                                        onClick={() => void handleSessionImport()}
                                                        disabled={sessionBusy || !sessionInput.trim()}
                                                    >
                                                        {sessionBusy ? 'Importing…' : 'Import session'}
                                                    </button>
                                                    {sessionError && <div className="error-message">{sessionError}</div>}
                                                    {sessionResult && (
                                                        <div className="aam-import-result">
                                                            <span className="bulk-stat ok">Imported {sessionResult.ok.length}</span>
                                                            {sessionResult.errors.length > 0 && (
                                                                <span className="bulk-stat fail">Failed {sessionResult.errors.length}</span>
                                                            )}
                                                            {sessionResult.errors.map((e, i) => (
                                                                <div key={i} className="bulk-fatal">{e.source_path}: {e.reason}</div>
                                                            ))}
                                                        </div>
                                                    )}
                                                </div>
                                            )}

                                            {codexImportMode === 'bulk' && (
                                                <div className="aam-subform">
                                                    <p className="aam-note">
                                                        Select <code>.json</code>, <code>.zip</code>, or <code>.txt</code> files (CPA, sub2api, Cockpit, or codex-switcher).
                                                    </p>
                                                    <button
                                                        type="button"
                                                        className="aam-btn aam-btn-secondary"
                                                        onClick={() => void handleBulkPickAndImport()}
                                                        disabled={bulkBusy}
                                                    >
                                                        {bulkBusy ? 'Importing…' : 'Choose files to import…'}
                                                    </button>
                                                    {bulkError && <div className="error-message">{bulkError}</div>}
                                                    {bulkResult && (
                                                        <div className="aam-import-result">
                                                            <div className="aam-stat-row">
                                                                <span className="bulk-stat ok">Imported {bulkResult.accounts.length}</span>
                                                                {bulkResult.summaries.some(s => s.errors.length > 0) && (
                                                                    <span className="bulk-stat skip">
                                                                        Skipped {bulkResult.summaries.reduce((a, s) => a + s.errors.length, 0)}
                                                                    </span>
                                                                )}
                                                                {bulkResult.fatal.length > 0 && (
                                                                    <span className="bulk-stat fail">Failed {bulkResult.fatal.length}</span>
                                                                )}
                                                            </div>
                                                            {bulkResult.summaries.map((s, i) => (
                                                                <div key={i} className="bulk-summary-item">
                                                                    <span className="format-tag">{BULK_FORMAT_LABEL[s.format] ?? s.format}</span>
                                                                    <span>Parsed {s.parsed}</span>
                                                                </div>
                                                            ))}
                                                            {bulkResult.fatal.map((f, i) => (
                                                                <div key={i} className="bulk-fatal">{f}</div>
                                                            ))}
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    )}

                    {/* ==================== CLAUDE ==================== */}
                    {provider === 'claude' && (
                        <div className="aam-panel">
                            {!createdClaude ? (
                                <>
                                    <div className="aam-hero">
                                        <div className="aam-hero-badge claude">
                                            <FolderPlus size={16} />
                                        </div>
                                        <div>
                                            <h3>New Claude subscription slot</h3>
                                            <p>
                                                Creates an isolated <code>account-N</code> folder with your shared hooks &amp; skills, ready for T3 and Switcher.
                                            </p>
                                        </div>
                                    </div>

                                    <div className="aam-tag-block">
                                        <div className="aam-tag-row">
                                            <div className="aam-tag-field">
                                                <label htmlFor="aam-claude-tag">Badge tag (optional, 1–3 chars)</label>
                                                <input
                                                    id="aam-claude-tag"
                                                    maxLength={3}
                                                    placeholder="e.g. MR"
                                                    value={claudeTag}
                                                    disabled={claudeBusy}
                                                    onChange={e => setClaudeTag(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
                                                />
                                            </div>
                                            <div className="aam-tag-preview-wrap">
                                                <span className="aam-tag-preview-label">Preview</span>
                                                <span
                                                    className="aam-tag-pill"
                                                    style={{ background: claudeTag ? claudeColor : 'var(--bg-primary)', color: claudeTag ? '#fff' : 'var(--text-muted)' }}
                                                >
                                                    {claudeTag || 'C#'}
                                                </span>
                                            </div>
                                        </div>
                                        <div className="aam-swatches" role="radiogroup" aria-label="Claude badge colour">
                                            {TAG_COLOURS.map(c => (
                                                <button
                                                    key={c}
                                                    type="button"
                                                    role="radio"
                                                    aria-checked={claudeColor === c}
                                                    aria-label={c}
                                                    className={`aam-swatch${claudeColor === c ? ' on' : ''}`}
                                                    style={{ background: c }}
                                                    onClick={() => setClaudeColor(c)}
                                                    disabled={claudeBusy}
                                                />
                                            ))}
                                            <input
                                                type="color"
                                                aria-label="Custom colour"
                                                className="aam-color-input"
                                                value={claudeColor}
                                                onChange={e => setClaudeColor(e.target.value)}
                                                disabled={claudeBusy}
                                            />
                                        </div>
                                    </div>

                                    <div className="aam-actions">
                                        <button
                                            type="button"
                                            className="aam-btn aam-btn-primary claude"
                                            onClick={() => void handleCreateClaude(true)}
                                            disabled={claudeBusy || claudeSigningIn}
                                        >
                                            <ExternalLink size={14} />
                                            {claudeBusy ? 'Creating slot…' : 'Create slot & sign in'}
                                        </button>
                                        <button
                                            type="button"
                                            className="aam-btn aam-btn-secondary"
                                            onClick={() => void handleCreateClaude(false)}
                                            disabled={claudeBusy || claudeSigningIn}
                                        >
                                            Create slot only
                                        </button>
                                    </div>

                                    {claudeError && <div className="error-message">{claudeError}</div>}

                                    {existingClaudeSlots.length > 0 && (
                                        <div className="aam-drawer">
                                            <button
                                                type="button"
                                                className="aam-drawer-trigger"
                                                onClick={() => setShowExistingClaude(v => !v)}
                                            >
                                                {showExistingClaude ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                                <span>Sign in to an existing Claude slot</span>
                                                <span className="aam-drawer-hint">{existingClaudeSlots.length} slots</span>
                                            </button>
                                            {showExistingClaude && (
                                                <div className="aam-drawer-body aam-slot-list">
                                                    {existingClaudeSlots.map(slot => (
                                                        <div key={slot.id} className="aam-slot-row">
                                                            <span
                                                                className="aam-tag-pill sm"
                                                                style={{
                                                                    background: slot.tag && slot.color ? slot.color : 'var(--bg-primary)',
                                                                    color: slot.tag ? '#fff' : 'var(--text-muted)',
                                                                }}
                                                            >
                                                                {slot.tag || slot.label.replace('Account ', 'C')}
                                                            </span>
                                                            <div className="aam-slot-meta">
                                                                <strong>{slot.label}</strong>
                                                                <code>{slot.config_dir}</code>
                                                            </div>
                                                            <button
                                                                type="button"
                                                                className="aam-btn aam-btn-ghost sm"
                                                                disabled={claudeSigningIn}
                                                                onClick={() => {
                                                                    setCreatedClaude(slot);
                                                                    void runClaudeSignIn(slot);
                                                                }}
                                                            >
                                                                Sign in
                                                            </button>
                                                        </div>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </>
                            ) : (
                                <div className="aam-created-claude">
                                    <div className="aam-created-head">
                                        <span
                                            className="aam-tag-pill"
                                            style={{
                                                background: createdClaude.tag && createdClaude.color ? createdClaude.color : '#d97757',
                                                color: '#fff',
                                            }}
                                        >
                                            {createdClaude.tag || createdClaude.label.replace('Account ', 'C')}
                                        </span>
                                        <div>
                                            <h3>{createdClaude.label} ready</h3>
                                            <p>Paste this folder into T3 → Settings → Providers → Claude (<strong>Home path</strong>).</p>
                                        </div>
                                    </div>

                                    <div className="aam-path-box">
                                        <code title={createdClaude.config_dir}>{createdClaude.config_dir}</code>
                                        <button
                                            type="button"
                                            className="aam-btn aam-btn-secondary sm"
                                            onClick={() => void handleCopyClaudePath(createdClaude.config_dir)}
                                        >
                                            {copiedClaudePath ? <><Check size={13} /> Copied</> : <><Copy size={13} /> Copy path</>}
                                        </button>
                                    </div>

                                    {claudeStatus && <div className="aam-status">{claudeStatus}</div>}
                                    {claudeError && <div className="error-message">{claudeError}</div>}

                                    <div className="aam-actions">
                                        <button
                                            type="button"
                                            className="aam-btn aam-btn-primary claude"
                                            onClick={() => void runClaudeSignIn(createdClaude)}
                                            disabled={claudeSigningIn}
                                        >
                                            <KeyRound size={14} />
                                            {claudeSigningIn ? 'Signing in…' : 'Sign in with Claude'}
                                        </button>
                                        <button
                                            type="button"
                                            className="aam-btn aam-btn-secondary"
                                            onClick={handleClose}
                                        >
                                            Done
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    {/* ==================== ANTIGRAVITY ==================== */}
                    {provider === 'antigravity' && (
                        <div className="aam-panel">
                            <div className="aam-hero">
                                <div className="aam-hero-badge ag">
                                    <AntigravityIcon size={18} />
                                </div>
                                <div>
                                    <h3>{isReloginAg ? `Renew ${reloginAntigravity!.label}` : 'Connect Google Antigravity'}</h3>
                                    <p>
                                        {isReloginAg
                                            ? 'Sign in with Google to refresh this account’s OAuth token for live 5h & 7d quota polling.'
                                            : 'Tracks 5h & 7d Gemini and Claude/GPT limits in Switcher and the floating widget — independent of T3.'}
                                    </p>
                                </div>
                            </div>

                            {!isReloginAg && (
                                <div className="aam-tag-block">
                                    <div className="aam-tag-row">
                                        <div className="aam-tag-field">
                                            <label htmlFor="aam-ag-tag">Badge tag (optional, 1–3 chars)</label>
                                            <input
                                                id="aam-ag-tag"
                                                maxLength={3}
                                                placeholder="e.g. A3"
                                                value={agTag}
                                                disabled={loading}
                                                onChange={e => setAgTag(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
                                            />
                                        </div>
                                        <div className="aam-tag-preview-wrap">
                                            <span className="aam-tag-preview-label">Preview</span>
                                            <span
                                                className="aam-tag-pill"
                                                style={{ background: agTag ? agColor : 'var(--bg-primary)', color: agTag ? '#fff' : 'var(--text-muted)' }}
                                            >
                                                {agTag || 'AG'}
                                            </span>
                                        </div>
                                    </div>
                                    <div className="aam-swatches" role="radiogroup" aria-label="Antigravity badge colour">
                                        {TAG_COLOURS.map(c => (
                                            <button
                                                key={c}
                                                type="button"
                                                role="radio"
                                                aria-checked={agColor === c}
                                                aria-label={c}
                                                className={`aam-swatch${agColor === c ? ' on' : ''}`}
                                                style={{ background: c }}
                                                onClick={() => setAgColor(c)}
                                                disabled={loading}
                                            />
                                        ))}
                                        <input
                                            type="color"
                                            aria-label="Custom colour"
                                            className="aam-color-input"
                                            value={agColor}
                                            onChange={e => setAgColor(e.target.value)}
                                            disabled={loading}
                                        />
                                    </div>
                                </div>
                            )}

                            <div className="aam-actions">
                                <button
                                    type="button"
                                    className="aam-btn aam-btn-primary ag"
                                    onClick={() => void handleAntigravityLogin()}
                                    disabled={loading}
                                >
                                    <ExternalLink size={14} />
                                    {loading ? 'Waiting for Google…' : isReloginAg ? 'Sign in again with Google' : 'Sign in with Google'}
                                </button>
                                <button
                                    type="button"
                                    className="aam-btn aam-btn-secondary"
                                    onClick={() => void handleCopyAntigravityLink()}
                                    disabled={loading}
                                    title="Copy the Google login link to paste into a specific browser profile"
                                >
                                    <Copy size={14} />
                                    Copy auth link
                                </button>
                            </div>

                            <button
                                type="button"
                                className="aam-link-toggle"
                                onClick={() => setShowPasteCallback(v => !v)}
                            >
                                {showPasteCallback ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                Browser didn&apos;t redirect? Paste callback URL
                            </button>

                            {showPasteCallback && (
                                <div className="aam-callback-box">
                                    <input
                                        type="text"
                                        placeholder="http://localhost:51121/oauth-callback?code=...&state=..."
                                        value={callbackInput}
                                        onChange={e => setCallbackInput(e.target.value)}
                                        disabled={submittingCallback}
                                    />
                                    <button
                                        type="button"
                                        className="aam-btn aam-btn-secondary"
                                        onClick={() => void handleSubmitCallback()}
                                        disabled={submittingCallback || !callbackInput.trim()}
                                    >
                                        {submittingCallback ? 'Submitting…' : 'Submit'}
                                    </button>
                                </div>
                            )}

                            {status && <div className="aam-status">{status}</div>}
                            {error && <div className="error-message">{error}</div>}

                            <p className="aam-footnote">
                                Google will prompt you to pick an account. Matching an existing T3 Antigravity email automatically upgrades its token without duplicating it. To run T3 threads on a brand-new account, also add it in <strong>T3 → Settings → Providers</strong>.
                            </p>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
