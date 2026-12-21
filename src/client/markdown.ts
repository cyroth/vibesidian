import { Marked } from 'marked';
import DOMPurify from 'dompurify';

const marked = new Marked({
  gfm: true,
  breaks: true
});

// Wikilinks are rendered as anchors with data attributes; click handling lives in the preview component.
const WIKILINK_SPLIT = /(!?)\[\[([^\[\]]+)\]\]/g;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderWikilink(embed: boolean, inner: string): string {
  const [targetPart, ...aliasParts] = inner.split('|');
  const alias = aliasParts.join('|').trim();
  const [target, ...anchorParts] = targetPart.split('#');
  const anchor = anchorParts.join('#').trim();
  const display = alias || (anchor ? `${target.trim()} › ${anchor}` : target.trim()) || inner;
  const label = escapeHtml(display);
  // Emitted as an inline HTML token: no blank lines around it, otherwise marked ends the paragraph.
  if (embed) {
    return `<span class="wikilink wikilink-embed" data-wikilink-target="${escapeHtml(target.trim())}">${label}</span>`;
  }
  return `<a href="#" class="wikilink" data-wikilink-target="${escapeHtml(target.trim())}"${
    anchor ? ` data-wikilink-anchor="${escapeHtml(anchor)}"` : ''
  }>${label}</a>`;
}

function preprocessWikilinks(markdown: string): string {
  // Protect fenced code blocks and inline code from wikilink rendering.
  const protectedSegments: string[] = [];
  const mask = (segment: string): string => {
    const index = protectedSegments.push(segment) - 1;
    return `\u0000CODE${index}\u0000`;
  };
  let text = markdown.replace(/```[\s\S]*?```|`[^`\n]*`/g, (m) => mask(m));
  text = text.replace(WIKILINK_SPLIT, (whole, bang: string, inner: string) => {
    if (!inner.trim()) return whole;
    return renderWikilink(bang === '!', inner);
  });
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, i: string) => protectedSegments[Number(i)] ?? '');
  return text;
}

export function renderMarkdown(markdown: string): string {
  // Strip YAML frontmatter from display output
  const body = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
  const html = marked.parse(preprocessWikilinks(body)) as string;
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'iframe'],
    ADD_ATTR: ['target', 'data-wikilink-target', 'data-wikilink-anchor']
  });
}

/** Rendered code blocks are wrapped in a container with a copy-to-clipboard button. */
export function renderPreviewHtml(markdown: string): string {
  return renderMarkdown(markdown).replace(
    /<pre><code([^>]*)>([\s\S]*?)<\/code><\/pre>/g,
    (_m, attrs: string, code: string) =>
      `<div class="code-block"><button type="button" class="copy-btn" data-copy-code title="Copy code to clipboard">Copy</button><pre><code${attrs}>${code}</code></pre></div>`
  );
}
