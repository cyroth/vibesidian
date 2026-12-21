import { useMemo } from 'preact/hooks';
import type { Backlink, NoteDetail, OutgoingLink } from '../api';

interface OutlineItem {
  level: number;
  text: string;
  id: string;
}

function extractOutline(markdown: string): OutlineItem[] {
  const body = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
  const items: OutlineItem[] = [];
  let inFence = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) items.push({ level: m[1].length, text: m[2], id: `${items.length}` });
  }
  return items;
}

interface BacklinkPanelProps {
  note: NoteDetail;
  draft: string;
  backlinks: Backlink[];
  outgoing: OutgoingLink[];
  onOpen: (id: string) => void;
  onWikilinkClick: (target: string) => void;
}

export function BacklinkPanel(props: BacklinkPanelProps) {
  const outline = useMemo(() => extractOutline(props.draft), [props.draft]);
  const tags = useMemo(() => {
    // Client-side tag extraction mirrors the server rules for live feedback while typing.
    const set = new Set<string>();
    const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(props.draft);
    if (fm) {
      const lines = fm[1].split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const inline = /^tags\s*:\s*(.*)$/i.exec(lines[i]);
        if (!inline) continue;
        const rest = inline[1].trim();
        if (rest.startsWith('[') && rest.endsWith(']')) {
          for (const v of rest.slice(1, -1).split(',')) {
            const tag = v.trim().replace(/^['"]|['"]$/g, '').replace(/^#+/, '');
            if (tag) set.add(tag);
          }
        } else if (rest) {
          for (const v of rest.split(/[,\s]+/)) {
            const tag = v.trim().replace(/^['"]|['"]$/g, '').replace(/^#+/, '');
            if (tag) set.add(tag);
          }
        } else {
          for (let j = i + 1; j < lines.length; j++) {
            const m = /^\s*-\s*(.+)$/.exec(lines[j]);
            if (!m) break;
            const tag = m[1].trim().replace(/^['"]|['"]$/g, '').replace(/^#+/, '');
            if (tag) set.add(tag);
          }
        }
      }
    }
    const body = props.draft
      .slice(fm ? fm[0].length : 0)
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`[^`]*`/g, '');
    for (const m of body.matchAll(/(^|[\s(])#([A-Za-z][A-Za-z0-9_/-]*)/g)) set.add(m[2]);
    return Array.from(set);
  }, [props.draft]);

  const targetKey = props.note.path.replace(/\.md$/i, '').toLowerCase();

  return (
    <aside class="sidebar right">
      <section class="panel">
        <h3 class="panel-title">Backlinks {props.backlinks.length > 0 && <span class="badge">{props.backlinks.length}</span>}</h3>
        {props.backlinks.length === 0 ? (
          <p class="panel-empty">No notes link here yet. Use <code>[[{props.note.title}]]</code> in another note.</p>
        ) : (
          <ul class="panel-list">
            {props.backlinks.map((b) => (
              <li key={b.id}>
                <button class="link-item" onClick={() => props.onOpen(b.id)} title={b.path}>
                  <span class="link-title">📄 {b.title}</span>
                  <span class="link-path">{b.path}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section class="panel">
        <h3 class="panel-title">Tags {tags.length > 0 && <span class="badge">{tags.length}</span>}</h3>
        {tags.length === 0 ? (
          <p class="panel-empty">No tags. Add frontmatter <code>tags: [a, b]</code> or inline <code>#tag</code>.</p>
        ) : (
          <div class="tag-cloud">
            {tags.map((t) => (
              <span key={t} class="tag">#{t}</span>
            ))}
          </div>
        )}
      </section>

      <section class="panel">
        <h3 class="panel-title">Outline</h3>
        {outline.length === 0 ? (
          <p class="panel-empty">No headings in this note.</p>
        ) : (
          <ul class="outline-list">
            {outline.map((item, i) => (
              <li key={`${item.id}-${i}`} style={{ paddingLeft: `${(item.level - 1) * 12}px` }}>
                <span class="outline-level">H{item.level}</span> {item.text}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section class="panel">
        <h3 class="panel-title">Links to</h3>
        {props.outgoing.length === 0 ? (
          <p class="panel-empty">No outgoing wikilinks.</p>
        ) : (
          <ul class="panel-list">
            {Array.from(new Map(props.outgoing.map((o) => [o.target_key, o])).values()).map((o) => {
              const resolvedTarget = (o.target_path ?? o.target_key).replace(/\.md$/i, '');
              const isSelf = targetKey === resolvedTarget.toLowerCase();
              return (
                <li key={o.target_key}>
                  {o.target_id ? (
                    <button class="link-item" onClick={() => props.onOpen(o.target_id!)} title={o.target_path ?? undefined}>
                      <span class="link-title">🔗 {o.target_title ?? resolvedTarget}</span>
                      <span class="link-path">{o.target_path}</span>
                    </button>
                  ) : (
                    <button
                      class={`link-item missing ${isSelf ? 'self' : ''}`}
                      onClick={() => !isSelf && props.onWikilinkClick(resolvedTarget)}
                      title={isSelf ? 'Self-reference' : 'Click to create this note'}
                    >
                      <span class="link-title">⊕ {resolvedTarget}</span>
                      <span class="link-path">not created — click to create</span>
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </aside>
  );
}
