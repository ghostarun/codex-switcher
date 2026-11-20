// Settings → About: our own changelog (CHANGELOG.md at the repo root, bundled at build time).
// A small renderer for the subset the file uses: ## / ### headings, "- " bullets with wrapped
// lines, **bold**, `code` and [text](url) links shown as text. No HTML injection.
import type { ReactNode } from 'react';
import changelog from '../../CHANGELOG.md?raw';
import './Changelog.css';

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*(.+?)\*\*|`(.+?)`|\[(.+?)\]\((.+?)\)/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(<strong key={m.index}>{m[1]}</strong>);
    else if (m[2]) out.push(<code key={m.index}>{m[2]}</code>);
    else out.push(m[3]);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

type Block = { kind: 'h2' | 'h3' | 'p' | 'li'; text: string };

function parse(md: string): Block[] {
  const blocks: Block[] = [];
  for (const raw of md.split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim() || line.startsWith('# ')) continue;
    if (line.startsWith('### ')) blocks.push({ kind: 'h3', text: line.slice(4) });
    else if (line.startsWith('## ')) blocks.push({ kind: 'h2', text: line.slice(3) });
    else if (line.startsWith('- ')) blocks.push({ kind: 'li', text: line.slice(2) });
    else {
      const prev = blocks[blocks.length - 1];
      // A wrapped line continues the bullet or paragraph above it.
      if (prev && (prev.kind === 'li' || prev.kind === 'p') && raw.startsWith(prev.kind === 'li' ? '  ' : '')) prev.text += ' ' + line.trim();
      else blocks.push({ kind: 'p', text: line.trim() });
    }
  }
  return blocks;
}

export function Changelog() {
  const blocks = parse(changelog);
  const out: ReactNode[] = [];
  let items: ReactNode[] = [];
  const flush = () => { if (items.length) { out.push(<ul key={`ul${out.length}`}>{items}</ul>); items = []; } };
  blocks.forEach((b, i) => {
    if (b.kind === 'li') { items.push(<li key={i}>{inline(b.text)}</li>); return; }
    flush();
    if (b.kind === 'h2') out.push(<h4 key={i}>{inline(b.text)}</h4>);
    else if (b.kind === 'h3') out.push(<h5 key={i}>{inline(b.text)}</h5>);
    else out.push(<p key={i}>{inline(b.text)}</p>);
  });
  flush();
  return (
    <details className="changelog">
      <summary>Changelog</summary>
      <div className="changelog-body">{out}</div>
    </details>
  );
}
