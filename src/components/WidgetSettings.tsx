import { useEffect, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
export type WidgetOptions = {
  enabled: boolean;
  t3_broker_integration: boolean;
  visibility: 't3' | 'codex' | 'either' | 'always';
  always_on_top: boolean;
  scale: number;
  opacity: number;
  show_codex: boolean;
  show_claude: boolean;
  show_antigravity: boolean;
  show_antigravity_other: boolean;
  show_fable: boolean;
  show_resets: boolean;
  codex_account_mode: 'active' | 'selected' | 'smart';
  claude_account_mode: 'active' | 'selected' | 'smart';
  codex_account_count: number;
  claude_account_count: number;
  codex_account_ids: string[];
  claude_account_ids: string[];
};
export const DEFAULT_WIDGET: WidgetOptions = {
  t3_broker_integration: false, enabled: true, visibility: 't3', always_on_top: true, scale: 1, opacity: .94,
  show_codex: true, show_claude: true, show_antigravity: true, show_antigravity_other: false, show_fable: false, show_resets: true,
  codex_account_mode: 'active', claude_account_mode: 'active',
  codex_account_count: 1, claude_account_count: 1,
  codex_account_ids: [], claude_account_ids: ['default'],
};
export function WidgetSettings({ value, onChange, children, accounts = [] }: { accounts?: { id: string; name: string }[]; value: WidgetOptions; onChange: (value: WidgetOptions) => void; children?: ReactNode }) {
  const [claudeSlots, setClaudeSlots] = useState<{ id: string; name: string }[]>([{ id: 'default', name: 'Claude Account 1' }]);
  useEffect(() => {
    let active = true;
    invoke<{ id: string; label: string }[]>('get_claude_accounts')
      .then(list => { if (active && list.length) setClaudeSlots(list.map(a => ({ id: a.id, name: `Claude ${a.label}` }))); })
      .catch(() => {});
    return () => { active = false; };
  }, []);
  const update = <K extends keyof WidgetOptions>(key: K, next: WidgetOptions[K]) => onChange({ ...value, [key]: next });
  const toggle = (key: 't3_broker_integration' | 'enabled' | 'always_on_top' | 'show_codex' | 'show_claude' | 'show_antigravity' | 'show_antigravity_other' | 'show_fable' | 'show_resets', label: string, description: string) =>
    <div className="setting-item" key={key}><div className="setting-info"><span className="setting-label">{label}</span><span className="setting-desc">{description}</span></div><label className="toggle"><input type="checkbox" aria-label={label} checked={value[key]} onChange={e => update(key, e.target.checked)} /><span className="toggle-slider" /><span className={`toggle-text ${value[key] ? 'on' : ''}`}>{value[key] ? 'On' : 'Off'}</span></label></div>;
  const accountControls = (provider: 'codex' | 'claude', candidates: { id: string; name: string }[]) => {
    const label = provider === 'codex' ? 'Codex' : 'Claude';
    const modeKey = `${provider}_account_mode` as const;
    const countKey = `${provider}_account_count` as const;
    const idsKey = `${provider}_account_ids` as const;
    const count = value[countKey];
    const ids = value[idsKey];
    const fill = (nextCount: number) => [...new Set([...ids.filter(id => candidates.some(a => a.id === id)), ...candidates.map(a => a.id)])].slice(0, nextCount);
    return <div className="widget-account-controls">
      <div className="setting-item"><div className="setting-info"><span className="setting-label">{label} accounts to show</span><span className="setting-desc">{provider === 'codex' ? 'Up to three Codex accounts.' : `Up to ${claudeSlots.length} Claude accounts, one per Switcher slot.`}</span></div>
        <select className="select-input" aria-label={`${label} account count`} value={count} onChange={e => { const n = Number(e.target.value); onChange({ ...value, [countKey]: n, [idsKey]: fill(n) }); }}>
          {Array.from({ length: provider === 'codex' ? 3 : Math.max(claudeSlots.length, count) }, (_, i) => i + 1).map(n => <option key={n} value={n}>{n} {n === 1 ? 'account' : 'accounts'}</option>)}
        </select></div>
      <div className="setting-item"><div className="setting-info"><span className="setting-label">{label} account selection</span><span className="setting-desc">Active first follows automatic switches. Extra slots show other accounts.</span></div>
        <select className="select-input" aria-label={`${label} account selection`} value={value[modeKey]} onChange={e => onChange({ ...value, [modeKey]: e.target.value, [idsKey]: fill(count) })}>
          <option value="active">Active first · automatic</option><option value="selected">Choose accounts</option><option value="smart">Smart · active + next in line</option>
        </select></div>
      {value[modeKey] === 'selected' && Array.from({ length: Math.min(count, candidates.length) }, (_, index) =>
        <div className="setting-item" key={index}><span className="setting-label">{label} slot {index + 1}</span>
          <select className="select-input" aria-label={`${label} slot ${index + 1}`} value={ids[index] ?? ''} onChange={e => { const next = [...ids]; next[index] = e.target.value; update(idsKey, next); }}>
            <option value="" disabled>Choose an account</option>
            {candidates.filter(a => a.id === ids[index] || !ids.includes(a.id)).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select></div>)}
      {value[modeKey] === 'selected' && candidates.length < count && <p className="setting-desc">{candidates.length} {label} account(s) available. Add accounts to fill the remaining slots.</p>}
    </div>;
  };
  return <section className="settings-section" aria-label="Widget settings">
    <h3>Widget</h3>
    {toggle('enabled', 'Show floating widget', 'Keep subscription limits within sight while you work.')}
    <div className="setting-item"><div className="setting-info"><span className="setting-label">Show while using</span><span className="setting-desc">T3 Code is the default. Always visible works across all apps.</span></div>
      <select className="select-input" aria-label="Widget visibility" value={value.visibility} onChange={e => update('visibility', e.target.value as WidgetOptions['visibility'])}>
        <option value="t3">T3 Code</option><option value="codex">Codex Desktop</option><option value="either">T3 Code or Codex Desktop</option><option value="always">All apps · always visible</option>
      </select></div>
    {toggle('always_on_top', 'Keep in foreground', 'Pin above other windows without taking keyboard focus.')}
    {toggle('show_codex', 'Codex limits', 'Show Codex accounts and their remaining quota.')}
    {value.show_codex && accountControls('codex', accounts)}
    {toggle('show_claude', 'Claude limits', 'Show Claude subscription session and weekly quota remaining.')}
    {value.show_claude && accountControls('claude', claudeSlots)}
    {value.show_claude && toggle('show_fable', 'Fable limit', 'Also show the weekly Fable allowance when your Claude plan reports one.')}
    {toggle('show_antigravity', 'Antigravity limits', 'Show T3 Antigravity accounts with their Gemini 5-hour and weekly quota.')}
    {value.show_antigravity && toggle('show_antigravity_other', 'Antigravity Claude and GPT limits', 'Also show the Claude and GPT quota pools of each Antigravity account. Off by default.')}
    {toggle('t3_broker_integration', 'T3 broker integration', 'Live Claude status from the account broker.')}
    {toggle('show_resets', 'Reset countdowns', 'Display time remaining until each quota resets.')}
    <div className="setting-item"><div className="setting-info"><span className="setting-label">Size · {Math.round(value.scale * 100)}%</span></div><input aria-label="Widget size" type="range" min="80" max="180" step="10" value={value.scale * 100} onChange={e => update('scale', Number(e.target.value) / 100)} /></div>
    <div className="setting-item"><div className="setting-info"><span className="setting-label">Background opacity · {Math.round(value.opacity * 100)}%</span></div><input aria-label="Widget opacity" type="range" min="40" max="100" step="1" value={value.opacity * 100} onChange={e => update('opacity', Number(e.target.value) / 100)} /></div>
    {children}
    <p className="setting-desc">Drag anywhere on the widget to move it, or drag to a screen edge to tuck into a hover-peek rail. Save settings to apply. Enable at least one provider.</p>
  </section>;
}
