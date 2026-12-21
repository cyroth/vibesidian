import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { renderPreviewHtml } from '../markdown';
import type { NoteDetail } from '../api';

export type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

interface EditorPaneProps {
  note: NoteDetail;
  draft: string;
  dirty: boolean;
  saveState: SaveState;
  saveError: string | null;
  mode: 'split' | 'edit' | 'preview';
  onModeChange: (mode: 'split' | 'edit' | 'preview') => void;
  onDraftChange: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
  onWikilinkClick: (target: string, anchor?: string) => void;
  onRename: (newPath: string) => void;
  onMove: (destinationPath: string) => void;
  onDelete: () => void;
}

export function saveLabel(state: SaveState, dirty: boolean): string {
  if (state === 'saving') return 'Saving…';
  if (state === 'error') return 'Save failed';
  if (state === 'saved' && !dirty) return 'Saved';
  if (dirty) return 'Unsaved changes';
  return 'Up to date';
}

export function EditorPane(props: EditorPaneProps) {
  const { note, draft, mode } = props;
  const previewRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const html = useMemo(() => renderPreviewHtml(draft), [draft]);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [copiedBlock, setCopiedBlock] = useState<Element | null>(null);
  const copiedTimer = useRef<number | null>(null);

  // Close the file menu on outside click or Escape.
  useEffect(() => {
    if (!menuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  useEffect(() => {
    return () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    };
  }, []);

  // In split view the textarea and the preview panel are separate scroll containers.
  // Whichever pane the user scrolls drives the other one to the same relative position.
  // Programmatic scrolls are tracked explicitly so they never bounce back as user input.
  const scrollSync = useRef({
    lastEditorScrollAt: 0,
    lastPreviewScrollAt: 0,
    autoEditorScrollAt: 0,
    autoPreviewScrollAt: 0
  });

  // A note always opens at the top of the file, in every pane. The same DOM nodes are reused
  // across notes and view modes, so the browser's scroll position would otherwise carry over
  // (e.g. a long note opening scrolled to the bottom because the previous one was).
  useEffect(() => {
    const editorEl = textareaRef.current;
    const previewEl = previewRef.current;
    const now = performance.now();
    scrollSync.current.autoEditorScrollAt = now;
    scrollSync.current.autoPreviewScrollAt = now;
    if (editorEl) {
      editorEl.scrollTop = 0;
      if (mode === 'edit' || mode === 'split') {
        editorEl.focus({ preventScroll: true });
        editorEl.setSelectionRange(0, 0);
      }
    }
    if (previewEl) previewEl.scrollTop = 0;
  }, [note.id, mode]);

  const syncScroll = (source: "editor" | "preview") => {
    if (mode !== "split") return;
    const sourceEl = source === "editor" ? textareaRef.current : previewRef.current;
    const targetEl = source === "editor" ? previewRef.current : textareaRef.current;
    if (!sourceEl || !targetEl) return;
    const sync = scrollSync.current;
    const now = performance.now();

    if (source === "editor") {
      if (now - sync.autoEditorScrollAt < 80) return;
      sync.lastEditorScrollAt = now;
    } else {
      if (now - sync.autoPreviewScrollAt < 80) return;
      sync.lastPreviewScrollAt = now;
    }

    const sourceMax = sourceEl.scrollHeight - sourceEl.clientHeight;
    const targetMax = targetEl.scrollHeight - targetEl.clientHeight;
    if (sourceMax <= 0 || targetMax <= 0) return;
    const next = Math.round((sourceEl.scrollTop / sourceMax) * targetMax);
    if (Math.abs(targetEl.scrollTop - next) > 1) {
      if (source === "editor") sync.autoPreviewScrollAt = now;
      else sync.autoEditorScrollAt = now;
      targetEl.scrollTop = next;
    }
  };

  const onEditorScroll = () => syncScroll("editor");
  const onPreviewScroll = () => syncScroll("preview");

  // When the preview is (re)rendered, keep the preview aligned with the editor without
  // letting the programmatic scroll bounce back into the editor.
  useEffect(() => {
    if (mode !== "split") return;
    const editorEl = textareaRef.current;
    const previewEl = previewRef.current;
    if (!editorEl || !previewEl) return;
    const editorMax = editorEl.scrollHeight - editorEl.clientHeight;
    const previewMax = previewEl.scrollHeight - previewEl.clientHeight;
    if (editorMax > 0 && previewMax > 0) {
      scrollSync.current.autoPreviewScrollAt = performance.now();
      previewEl.scrollTop = Math.round((editorEl.scrollTop / editorMax) * previewMax);
    }
  }, [mode, html, note.id]);

  const handlePreviewClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    const copyBtn = target.closest('button.copy-btn') as HTMLButtonElement | null;
    if (copyBtn) {
      e.preventDefault();
      const block = copyBtn.closest('.code-block');
      const codeEl = block?.querySelector('pre code');
      if (!codeEl) return;
      const text = codeEl.textContent ?? '';
      const markCopied = () => {
        copyBtn.textContent = 'Copied!';
        copyBtn.classList.add('copied');
        if (copiedBlock && copiedBlock !== copyBtn) {
          copiedBlock.textContent = 'Copy';
          copiedBlock.classList.remove('copied');
        }
        setCopiedBlock(copyBtn);
        if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
        copiedTimer.current = window.setTimeout(() => {
          copyBtn.textContent = 'Copy';
          copyBtn.classList.remove('copied');
        }, 1400);
      };
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(text).then(markCopied).catch(() => {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          try {
            document.execCommand('copy');
            markCopied();
          } finally {
            ta.remove();
          }
        });
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand('copy');
          markCopied();
        } finally {
          ta.remove();
        }
      }
      return;
    }
    const anchor = target.closest('a.wikilink, span.wikilink-embed') as HTMLElement | null;
    if (!anchor) return;
    const target2 = anchor.getAttribute('data-wikilink-target');
    if (target2) {
      e.preventDefault();
      props.onWikilinkClick(target2, anchor.getAttribute('data-wikilink-anchor') ?? undefined);
    }
  };

  const handleEditorKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      props.onSave();
    } else if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      const el = textareaRef.current;
      if (!el) return;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = draft.slice(0, start) + '  ' + draft.slice(end);
      props.onDraftChange(next);
      queueMicrotask(() => {
        el.selectionStart = el.selectionEnd = start + 2;
      });
    }
  };

  return (
    <main class="editor-pane">
      <header class="editor-header">
        <div class="note-title" title={note.path}>
          <span class="note-title-text">{note.title}</span>
          <span class="note-path">{note.path}</span>
        </div>
        <div class="editor-toolbar">
          <div class="segmented" role="group" aria-label="Editor view mode">
            {(['edit', 'preview', 'split'] as const).map((m) => (
              <button
                key={m}
                class={`seg-btn ${mode === m ? 'active' : ''}`}
                onClick={() => props.onModeChange(m)}
                title={m === 'edit' ? 'Editor only' : m === 'split' ? 'Split view' : 'Preview only'}
              >
                {m === 'edit' ? 'Edit' : m === 'split' ? 'Split' : 'Preview'}
              </button>
            ))}
          </div>
          <div class="file-menu" ref={menuRef}>
            <button
              class={`btn small quiet file-menu-trigger ${menuOpen ? 'open' : ''}`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              title="File actions"
              onClick={() => setMenuOpen((v) => !v)}
            >
              ⋯ File
            </button>
            {menuOpen && (
              <div class="menu-pop" role="menu">
                <button
                  class="menu-item"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    const input = prompt('Rename note (without .md extension):', note.path.replace(/\.md$/i, ''));
                    if (input && input.trim()) props.onRename(input.trim());
                  }}
                >
                  ✎ Rename…
                </button>
                <button
                  class="menu-item"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    const current = note.is_folder ? note.path : note.path.replace(/\.md$/i, '');
                    const input = prompt('Move to folder (e.g. Notes/Projects). Leave empty for the vault root:', current.includes('/') ? current.slice(0, current.lastIndexOf('/')) : '');
                    if (input !== null) props.onMove(input.trim());
                  }}
                >
                  ↪ Move…
                </button>
                <button
                  class="menu-item danger"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    props.onDelete();
                  }}
                >
                  🗑 Delete…
                </button>
              </div>
            )}
          </div>
          <button
            class="btn small"
            onClick={props.onCancel}
            disabled={!props.dirty || props.saveState === 'saving'}
            title="Discard unsaved changes"
          >
            Cancel
          </button>
          <button class="btn small primary" onClick={props.onSave} disabled={!props.dirty || props.saveState === 'saving'}>
            {props.saveState === 'saving' ? 'Saving…' : 'Save'}
          </button>
        </div>
      </header>
      {props.saveState === 'error' && props.saveError && <div class="banner error">⚠ {props.saveError}</div>}
      <div class={`editor-body mode-${mode}`}>
        {mode !== 'preview' && (
          <div class="editor-column">
            <textarea
              ref={textareaRef}
              class="editor-textarea"
              spellcheck={false}
              value={draft}
              placeholder="# Start writing…\n\nUse [[Note name]] to link notes."
              onInput={(e) => props.onDraftChange((e.target as HTMLTextAreaElement).value)}
              onKeyDown={handleEditorKeyDown}
              onScroll={onEditorScroll}
            />
            <div class="editor-status">
              <span class={`save-indicator ${props.saveState} ${props.dirty ? 'dirty' : ''}`}>
                {saveLabel(props.saveState, props.dirty)}
              </span>
              <span class="status-meta">{draft.length} chars · Ctrl/Cmd+S to save</span>
            </div>
          </div>
        )}
        {mode !== 'edit' && (
          <div class="preview-column">
            <div
              ref={previewRef}
              class="markdown-preview"
              onClick={handlePreviewClick}
              onScroll={onPreviewScroll}
              dangerouslySetInnerHTML={{ __html: html || '<p class="preview-empty">Nothing to preview yet…</p>' }}
            />
            {mode === 'preview' && (
              <div class="editor-status">
                <span class={`save-indicator ${props.saveState} ${props.dirty ? 'dirty' : ''}`}>
                  {saveLabel(props.saveState, props.dirty)}
                </span>
                <span class="status-meta">Preview</span>
              </div>
            )}
          </div>
        )}
      </div>
    </main>
  );
}
