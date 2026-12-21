export interface Wikilink {
  /** Raw target text before `|` and `#`, e.g. "Notes/Foo" */
  target: string;
  /** Normalized lookup key */
  key: string;
  /** Optional heading/anchor text after # */
  anchor?: string;
  /** True when written as ![[embed]] */
  embed: boolean;
}

const WIKILINK_RE = /(!?)\[\[([^\[\]]+)\]\]/g;

export function normalizeTargetKey(target: string): string {
  return target
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.md$/i, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function extractWikilinks(markdown: string): Wikilink[] {
  const found: Wikilink[] = [];
  let match: RegExpExecArray | null;
  WIKILINK_RE.lastIndex = 0;
  while ((match = WIKILINK_RE.exec(markdown)) !== null) {
    const embed = match[1] === '!';
    const inner = match[2].trim();
    if (!inner) continue;
    const withoutAlias = inner.split('|')[0];
    const [rawTarget, ...anchorParts] = withoutAlias.split('#');
    const target = rawTarget.trim();
    if (!target) continue;
    const anchor = anchorParts.join('#').trim() || undefined;
    found.push({ target, key: normalizeTargetKey(target), anchor, embed });
  }
  return found;
}

/** Extract frontmatter tag list: YAML `tags: [a, b]`, flow list, block list, or inline `#tag` in body. */
export function extractTags(markdown: string): string[] {
  const tags = new Set<string>();

  // YAML frontmatter block
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  let bodyStart = 0;
  if (fm) {
    bodyStart = fm[0].length;
    const fmBody = fm[1];
    const lines = fmBody.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const inline = /^tags\s*:\s*(.*)$/i.exec(line);
      if (!inline) continue;
      const rest = inline[1].trim();
      if (rest.startsWith('[') && rest.endsWith(']')) {
        for (const item of rest.slice(1, -1).split(',')) addTag(tags, item.replace(/^['"]|['"]$/g, ''));
      } else if (rest) {
        // "tags: a, b" or "tags: a b"
        for (const item of rest.split(/[,\s]+/)) addTag(tags, item);
      } else {
        // Block list following the key
        for (let j = i + 1; j < lines.length; j++) {
          const m = /^\s*-\s*(.+)$/.exec(lines[j]);
          if (!m) break;
          addTag(tags, m[1].replace(/^['"]|['"]$/g, ''));
        }
      }
    }
  }

  // Strip fenced code blocks and inline code before scanning inline #tags
  const body = markdown.slice(bodyStart).replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
  for (const m of body.matchAll(/(^|[\s(])#([A-Za-z][A-Za-z0-9_/-]*)/g)) {
    addTag(tags, m[2]);
  }
  return Array.from(tags);
}

function addTag(set: Set<string>, raw: string): void {
  const tag = raw.trim().replace(/^#+/, '').replace(/[,;.]+$/, '');
  if (tag && tag.length <= 64) set.add(tag);
}

export function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
}

export function deriveTitle(path: string, content?: string): string {
  const base = path.split('/').pop() ?? path;
  const fromPath = base.replace(/\.md$/i, '');
  if (content) {
    const heading = /^#\s+(.+)$/m.exec(content);
    if (heading && heading[1].trim()) return heading[1].trim();
  }
  return fromPath;
}
