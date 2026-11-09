import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'widget-accounts-'));
try {
  execFileSync('./node_modules/.bin/tsc', ['src/components/widgetAccounts.ts', '--outDir', dir, '--target', 'es2022', '--module', 'es2022', '--skipLibCheck']);
  const { selectWidgetAccounts, activeClaudeIds } = await import(`data:text/javascript;base64,${readFileSync(join(dir, 'widgetAccounts.js')).toString('base64')}`);
  const accounts = ['default', 'secondary', 'tertiary'].map(id => ({ id }));
  const ids = rows => rows.map(a => a.id);
  assert.deepEqual(ids(selectWidgetAccounts(accounts, 'active', 1, [], ['tertiary'])), ['tertiary']);
  assert.deepEqual(ids(selectWidgetAccounts(accounts, 'active', 1, [], ['secondary'])), ['secondary']);
  assert.deepEqual(ids(selectWidgetAccounts(accounts, 'selected', 3, ['tertiary', 'default', 'secondary'], ['secondary'])), ['tertiary', 'default', 'secondary']);
  assert.deepEqual(ids(selectWidgetAccounts(accounts, 'active', 3, [], ['tertiary', 'tertiary'])), ['tertiary', 'default', 'secondary']);
  assert.deepEqual(ids(selectWidgetAccounts(accounts, 'selected', 2, ['deleted', 'secondary', 'default'], [])), ['secondary', 'default']);
  assert.deepEqual(activeClaudeIds({ connected: true, profiles: [
    { id: 'default', active_threads: 0, selected_threads: 4 },
    { id: 'secondary', active_threads: 1, selected_threads: 1 },
    { id: 'tertiary', active_threads: 2, selected_threads: 2 },
  ] }), ['tertiary', 'secondary', 'default']);
  assert.deepEqual(activeClaudeIds({ connected: false, profiles: [{ id: 'tertiary', active_threads: 1, selected_threads: 1 }] }), []);
  assert.deepEqual(ids(selectWidgetAccounts(accounts, 'active', 1, [], [])), ['default']);
  assert.equal(selectWidgetAccounts(accounts, 'active', 3, [], []).length + selectWidgetAccounts(accounts, 'active', 3, [], []).length, 6);
  console.log('Widget selection: 9 scenarios passed (active switches, pinned choices, six accounts, missing IDs, stale T3 status).');
} finally { rmSync(dir, { recursive: true, force: true }); }
