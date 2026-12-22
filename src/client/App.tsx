import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from './api';
import type { Backlink, CurrentUser, NoteDetail, NoteSummary, OutgoingLink, RepoOption, SearchResult, VaultConfig } from './api';
import { Sidebar } from './components/Sidebar';
import { EditorPane, type SaveState } from './components/EditorPane';
import { BacklinkPanel } from './components/BacklinkPanel';

type Mode = 'edit' | 'split' | 'preview';

function vaultKey(v: VaultConfig): string {
  return `${v.owner}/${v.repo}@${v.branch}`;
}

function VaultPicker(props: {
  repos: RepoOption[];
  loading: boolean;
  error: string | null;
  onPick: (owner: string, repo: string, branch: string) => void;
  onLoadRepos: () => void;
  onDismissError: () => void;
  onLogout: () => void;
}) {
  const [branchOverrides, setBranchOverrides] = useState<Record<string, string>>({});
  return (
    <div class="login-screen">
      <div class="login-card vault-card">
        <div class="login-logo">🗂</div>
        <h1>Choose your vault</h1>
        <p class="login-sub">
          Notes are stored in a GitHub repository you own or collaborate on. Pick a repository and branch to open it
          as a Markdown vault — nothing is stored in Cloudflare.
        </p>
        {props.error && (
          <div class="banner error picker-error" title="Dismiss">
            <span>⚠ {props.error}</span>
            <button class="btn small" onClick={props.onDismissError}>Dismiss</button>
          </div>
        )}
        {props.loading ? (
          <p class="panel-empty">Loading repositories…</p>
        ) : props.repos.length === 0 ? (
          <button class="btn primary" onClick={props.onLoadRepos}>Load my repositories</button>
        ) : (
          <ul class="repo-list">
            {props.repos.map((r) => {
              const branch = branchOverrides[r.full_name] ?? r.default_branch;
              return (
                <li key={r.full_name} class="repo-row">
                  <div class="repo-meta">
                    <div class="repo-name">📄 {r.full_name}</div>
                    <div class="repo-sub">
                      {r.private ? 'Private' : 'Public'}
                      {!r.can_push && ' · read-only'}
                    </div>
                  </div>
                  <input
                    class="repo-branch"
                    aria-label={`Branch for ${r.full_name}`}
                    value={branch}
                    onInput={(e) =>
                      setBranchOverrides((prev) => ({ ...prev, [r.full_name]: (e.target as HTMLInputElement).value }))
                    }
                  />
                  <button class="btn primary small" onClick={() => props.onPick(r.owner, r.name, branch.trim() || r.default_branch)}>
                    Open
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <div class="vault-footer">
          <button class="btn small" onClick={props.onLoadRepos}>Refresh repositories</button>
          <button class="btn small" onClick={props.onLogout}>Sign out</button>
        </div>
      </div>
    </div>
  );
}


function authErrorMessage(code: string | null): string | null {
  if (!code) return null;
  if (code === 'not_allowed') return 'Your GitHub account is not on the allowlist for this vault.';
  if (code === 'access_denied') return 'GitHub access was denied.';
  return `Sign-in failed: ${code}`;
}

export function App() {
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [vault, setVault] = useState<VaultConfig | null>(null);
  const [repos, setRepos] = useState<RepoOption[]>([]);
  const [reposLoading, setReposLoading] = useState(false);
  const [reposError, setReposError] = useState<string | null>(null);
  const [booted, setBooted] = useState(false);
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [active, setActive] = useState<NoteDetail | null>(null);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [outgoing, setOutgoing] = useState<OutgoingLink[]>([]);
  const [draft, setDraft] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>('edit');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const activeIdRef = useRef<string | null>(null);
  const vaultKeyRef = useRef<string | null>(null);
  const draftRef = useRef('');
  const dirtyRef = useRef(false);
  const searchSeqRef = useRef(0);
  const searchTimerRef = useRef<number | null>(null);

  const authError = authErrorMessage(new URLSearchParams(location.search).get('auth_error'));

  const setDraftBoth = (value: string) => {
    draftRef.current = value;
    setDraft(value);
  };

  const setDirtyBoth = (value: boolean) => {
    dirtyRef.current = value;
    setDirty(value);
  };

  const refreshList = useCallback(async () => {
    const { notes: list } = await api.listNotes();
    setNotes(list);
    return list;
  }, []);

  // Edits stay in memory until the user explicitly saves (Ctrl/Cmd+S or the Save button).
  const saveActive = useCallback(async (): Promise<boolean> => {
    const id = activeIdRef.current;
    if (id === null) return true;
    const content = draftRef.current;
    setSaveState('saving');
    setSaveError(null);
    try {
      const { note } = await api.updateNote(id, { content });
      // Server may normalize the title from the first markdown heading.
      setActive((prev) => (prev && prev.id === id ? { ...prev, ...note } : prev));
      setNotes((prev) =>
        prev.map((n) => (n.id === id ? { ...n, title: note.title, updated_at: note.updated_at, tags: note.tags } : n))
      );
      if (activeIdRef.current === id) {
        if (draftRef.current === content) {
          setDirtyBoth(false);
          setSaveState('saved');
        } else {
          // Draft changed while the save was in flight; still unsaved.
          setSaveState('dirty');
        }
      }
      // Refresh backlinks/outgoing since wikilinks may have changed.
      const fresh = await api.getNote(id);
      if (activeIdRef.current === id) {
        setBacklinks(fresh.backlinks);
        setOutgoing(fresh.outgoing);
      }
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setUser(null);
        setVault(null);
        return false;
      }
      setSaveState('error');
      setSaveError(err instanceof Error ? err.message : 'Save failed');
      return false;
    }
  }, []);

  // Unsaved edits are discarded when leaving a note, so the user is asked first.
  const discardIfDirty = useCallback((): boolean => {
    if (!dirtyRef.current) return true;
    return confirm('You have unsaved changes. Discard them?');
  }, []);

  const openNote = useCallback(
    async (id: string) => {
      if (id === activeIdRef.current) return;
      if (!discardIfDirty()) return;
      setNotice(null);
      try {
        const res = await api.getNote(id);
        activeIdRef.current = res.note.id;
        setActive(res.note);
        setDraftBoth(res.note.content);
        setDirtyBoth(false);
        setSaveState('idle');
        setSaveError(null);
        setBacklinks(res.backlinks);
        setOutgoing(res.outgoing);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) setUser(null);
        else setNotice(err instanceof Error ? err.message : 'Failed to open note');
      }
    },
    [discardIfDirty]
  );

  const cancelEdits = useCallback(() => {
    const note = active;
    if (!note || !dirtyRef.current) return;
    if (!confirm('Discard your unsaved changes?')) return;
    setDraftBoth(note.content);
    setDirtyBoth(false);
    setSaveState('idle');
    setSaveError(null);
  }, [active]);

  const resolveOrCreateNote = useCallback(
    async (target: string) => {
      const key = target.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '').toLowerCase();
      if (!key) return;
      if (!discardIfDirty()) return;
      try {
        const list = await refreshList();
        const match =
          list.find((n) => !n.is_folder && n.path.replace(/\.md$/i, '').toLowerCase() === key) ??
          list.find((n) => !n.is_folder && n.path.replace(/\.md$/i, '').toLowerCase().endsWith(`/${key}`));
        if (match) {
          await openNote(match.id);
          return;
        }
        const cleanPath = target.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '');
        if (!/^[\w][\w .()\/-]*$/.test(cleanPath)) {
          setNotice(`Cannot create note "${target}": invalid path characters.`);
          return;
        }
        const { note } = await api.createNote(cleanPath, `# ${cleanPath.split('/').pop()}\n\n`);
        await refreshList();
        await openNote(note.id);
        setNotice(`Created "${note.path}"`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) setUser(null);
        else setNotice(err instanceof Error ? err.message : 'Failed to open target note');
      }
    },
    [discardIfDirty, openNote, refreshList]
  );

  const createNewNote = useCallback(
    async (parentPath: string) => {
      const suggested = parentPath ? `${parentPath}/` : '';
      const input = prompt('New note path (relative to vault, .md is added automatically):', suggested);
      if (!input?.trim()) return;
      try {
        if (!discardIfDirty()) return;
        const { note } = await api.createNote(input.trim(), `# ${input.trim().split('/').pop()}\n\n`);
        await refreshList();
        await openNote(note.id);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) setUser(null);
        else setNotice(err instanceof Error ? err.message : 'Failed to create note');
      }
    },
    [discardIfDirty, openNote, refreshList]
  );

  const createNewFolder = useCallback(
    async () => {
      const input = prompt('New folder path (e.g. Projects/2026):', '');
      if (!input?.trim()) return;
      try {
        await api.createNote(input.trim(), '', true);
        await refreshList();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) setUser(null);
        else setNotice(err instanceof Error ? err.message : 'Failed to create folder');
      }
    },
    [refreshList]
  );

  const deleteNote = useCallback(
    async (id: string, label: string, confirmFirst = false) => {
      if (confirmFirst && !confirm(`Move "${label}" to trash? It will be hidden from the vault as a ${'.md.trash'} file, but not removed from git.`)) return;
      try {
        await api.deleteNote(id);
        if (activeIdRef.current === id) {
          activeIdRef.current = null;
          setActive(null);
          setDraftBoth('');
          setDirtyBoth(false);
          setBacklinks([]);
          setOutgoing([]);
          setSaveState('idle');
        }
        await refreshList();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) setUser(null);
        else setNotice(err instanceof Error ? err.message : 'Failed to delete note');
      }
    },
    [refreshList]
  );

  // Renames, moves and deletes can target any note or folder from the sidebar context menu, not
  // just the open one. Edits to the active note are carried along; other notes are untouched.
  const renameNote = useCallback(
    async (target: NoteSummary, newPath?: string) => {
      const input = newPath ?? prompt('Rename note (without .md extension):', target.path.replace(/\.md$/i, ''));
      if (!input || !input.trim()) return;
      const isActive = activeIdRef.current === target.id;
      try {
        const { note } = await api.updateNote(
          target.id,
          isActive ? { path: input.trim(), content: draftRef.current } : { path: input.trim() }
        );
        if (isActive) {
          // Note ids are derived from the path, so the active reference must follow the rename.
          activeIdRef.current = note.id;
          setActive(note);
          setDraftBoth(note.content);
          setDirtyBoth(false);
          setSaveState('saved');
        }
        await refreshList();
        if (isActive) {
          const fresh = await api.getNote(note.id);
          setBacklinks(fresh.backlinks);
          setOutgoing(fresh.outgoing);
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) setUser(null);
        else setNotice(err instanceof Error ? err.message : 'Failed to rename note');
      }
    },
    [refreshList]
  );

  const moveNote = useCallback(
    async (target: NoteSummary, destination?: string) => {
      let dest = destination;
      if (dest === undefined) {
        const current = target.is_folder ? target.path : target.path.replace(/\.md$/i, '');
        const input = prompt(
          'Move to folder (e.g. Notes/Projects). Leave empty for the vault root:',
          current.includes('/') ? current.slice(0, current.lastIndexOf('/')) : ''
        );
        if (input === null) return;
        dest = input.trim();
      }
      const isActive = activeIdRef.current === target.id;
      try {
        // Moving keeps the current draft untouched: it is a path change only, no content commit.
        const { note } = await api.moveNote(target.id, { destination: dest });
        if (isActive) {
          // Note ids derive from the path, so the active reference must follow the move.
          activeIdRef.current = note.id;
          setActive(note);
        }
        await refreshList();
        if (isActive) {
          const fresh = await api.getNote(note.id);
          setBacklinks(fresh.backlinks);
          setOutgoing(fresh.outgoing);
        }
        setNotice(`Moved to "${note.path}"`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) setUser(null);
        else setNotice(err instanceof Error ? err.message : 'Failed to move note');
      }
    },
    [refreshList]
  );

  const createTodayNote = useCallback(() => {
    const now = new Date();
    const iso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const path = `Daily notes/${iso}.md`;
    (async () => {
      try {
        if (!discardIfDirty()) return;
        const list = await refreshList();
        const existing = list.find((n) => n.path === path);
        if (existing) {
          await openNote(existing.id);
          return;
        }
        await api.createNote(`Daily notes/${iso}`, `# ${iso}\n\n`);
        await refreshList();
        await openNote(path);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) setUser(null);
        else setNotice(err instanceof Error ? err.message : 'Failed to create daily note');
      }
    })();
  }, [discardIfDirty, openNote, refreshList]);

  const handleDraftChange = useCallback((value: string) => {
    setDraftBoth(value);
    if (!dirtyRef.current) setDirtyBoth(true);
    setSaveState('dirty');
  }, []);

  const onSearchChange = useCallback((query: string) => {
    setSearchQuery(query);
    if (searchTimerRef.current !== null) clearTimeout(searchTimerRef.current);
    if (!query.trim()) {
      setSearchResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const seq = ++searchSeqRef.current;
    searchTimerRef.current = window.setTimeout(async () => {
      try {
        const { results } = await api.search(query);
        if (seq === searchSeqRef.current) setSearchResults(results);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) setUser(null);
      } finally {
        if (seq === searchSeqRef.current) setSearching(false);
      }
    }, 180);
  }, []);

  const hardSave = useCallback(() => {
    void saveActive();
  }, [saveActive]);

  // Boot: check auth then load vault
  useEffect(() => {
    (async () => {
      try {
        const { user: me, vault: current } = await api.me();
        setUser(me);
        setVault(current);
      } catch {
        setUser(null);
        setVault(null);
      } finally {
        setBooted(true);
        // Drop the one-shot OAuth error code from the address bar after it has been shown.
        if (location.search.includes('auth_error')) {
          const url = new URL(location.href);
          url.searchParams.delete('auth_error');
          history.replaceState(null, '', url.pathname + url.search + url.hash);
        }
      }
    })();
  }, []);

  const loadRepos = useCallback(async () => {
    setReposLoading(true);
    setReposError(null);
    try {
      const { repos: list } = await api.listRepos();
      setRepos(list);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setUser(null);
      else setReposError(err instanceof Error ? err.message : 'Failed to load repositories');
    } finally {
      setReposLoading(false);
    }
  }, []);

  // Load the repository list whenever a signed-in user has not picked a vault yet.
  useEffect(() => {
    if (user && !vault && repos.length === 0 && !reposLoading && !reposError) {
      void loadRepos();
    }
  }, [user, vault, repos.length, reposLoading, reposError, loadRepos]);

  const selectVault = useCallback(async (owner: string, repo: string, branch: string) => {
    setReposError(null);
    setLoadError(null);
    try {
      const res = await api.selectVault({ owner, repo, branch });
      activeIdRef.current = null;
      setActive(null);
      setDraftBoth('');
      setDirtyBoth(false);
      setBacklinks([]);
      setOutgoing([]);
      setNotes([]);
      setSearchQuery('');
      setSearchResults([]);
      setSaveState('idle');
      setVault(res.vault);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setUser(null);
      else setReposError(err instanceof Error ? err.message : 'Failed to select vault');
    }
  }, []);

  const changeVault = useCallback(() => {
    if (!discardIfDirty()) return;
    activeIdRef.current = null;
    setActive(null);
    setDraftBoth('');
    setDirtyBoth(false);
    setNotes([]);
    setBacklinks([]);
    setOutgoing([]);
    setSearchQuery('');
    setSearchResults([]);
    setSaveState('idle');
    setVault(null);
    void loadRepos();
  }, [discardIfDirty, loadRepos]);

  const dismissPickerError = useCallback(() => {
    setReposError(null);
    setLoadError(null);
  }, []);

  useEffect(() => {
    if (!user || !vault) return;
    let cancelled = false;
    vaultKeyRef.current = vaultKey(vault);
    (async () => {
      try {
        setLoadError(null);
        const list = await refreshList();
        if (cancelled) return;
        const firstNote = list.find((n) => !n.is_folder);
        if (firstNote) await openNote(firstNote.id);
        else if (list.length === 0) {
          // Seed a welcome note for brand-new vaults so the editor has something to show.
          try {
            const welcome = [
              '# Welcome to your vault',
              '',
              'This is your personal Markdown knowledge base. Notes are grouped into folders on the left, and `[[wikilinks]]` connect them together.',
              '',
              '## Getting started',
              '',
              '- Create a note with **New note** in the sidebar.',
              '- Type `[[Another note]]` in any note to link to it. Clicking a link that points to a missing note creates it.',
              '- Open a note to see its **Backlinks**, **Tags**, and **Outline** on the right.',
              '- Nothing is committed while you type. Press **Save** (or **Ctrl/Cmd+S**) to commit your changes to GitHub, or **Cancel** to discard them.',
              '- Use the **Preview / Edit / Split** switch above the editor; Split keeps the editor and preview scrolled together. Code blocks in the preview have a Copy button.',
              '- Right-click a note or folder in the sidebar to **rename**, **move**, or **delete** it. Deleting renames the note to a `.md.trash` file: it disappears from the vault but stays in git.',
              '- Use the 📅 button in the sidebar to create today\'s **daily note** in the `Daily notes/` folder.',
              '',
              '## Example links',
              '',
              'Try clicking [[Project Ideas]] to create a new note. Tags like #welcome and #getting-started appear in the sidebar.',
              '',
              '---',
              '',
              'Notes live in git; the app runs on Cloudflare Workers with Hono.'
            ].join('\n');
            const { note } = await api.createNote('Welcome', welcome);
            await refreshList();
            await openNote(note.id);
          } catch {
            /* ignore seeding failure (e.g. already exists) */
          }
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setUser(null);
          return;
        }
        setLoadError(err instanceof Error ? err.message : 'Failed to load notes');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user, vault, openNote, refreshList]);

  // If booting with a stored vault fails (deleted repo, revoked access, wrong branch), fall back to the vault picker.
  const staleVaultRef = useRef<string | null>(null);
  useEffect(() => {
    if (!booted || !user || !vault || !loadError) return;
    const key = vaultKey(vault);
    if (staleVaultRef.current === key) return;
    staleVaultRef.current = key;
    setVault(null);
    void loadRepos();
  }, [booted, user, vault, loadError, loadRepos]);

  // Warn before losing unsaved edits on tab close/reload; nothing is written without an explicit save.
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current) e.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  const handleLogout = async () => {
    if (!discardIfDirty()) return;
    try {
      await api.logout();
    } finally {
      activeIdRef.current = null;
      setUser(null);
      setVault(null);
      setRepos([]);
      setNotes([]);
      setActive(null);
      setDraftBoth('');
      setDirtyBoth(false);
    }
  };

  if (!booted) {
    return <div class="boot-screen">Loading vault…</div>;
  }

  if (!user) {
    return (
      <div class="login-screen">
        <div class="login-card">
          <div class="login-logo">🗂</div>
          <h1>Vibesidian</h1>
          <p class="login-sub">
            A Markdown knowledge base in your browser. Sign in with GitHub to open your vault.
          </p>
          {(reposError ?? loadError) && (
            <div class="banner error picker-error">
              <span>⚠ {reposError ?? loadError}</span>
            </div>
          )}
          {authError && <div class="banner error">⚠ {authError}</div>}
          <a class="btn primary large" href="/auth/login">
            <span class="gh-icon" aria-hidden="true">●</span> Sign in with GitHub
          </a>
          <p class="login-foot">Your notes are stored in a GitHub repository of your choice.</p>
        </div>
      </div>
    );
  }

  if (!vault) {
    const pickerError = loadError ?? reposError;
    return (
      <VaultPicker
        repos={repos}
        loading={reposLoading}
        error={pickerError}
        onPick={(owner, repo, branch) => void selectVault(owner, repo, branch)}
        onLoadRepos={() => void loadRepos()}
        onDismissError={dismissPickerError}
        onLogout={() => void handleLogout()}
      />
    );
  }

  return (
    <div class="app-shell">
      <header class="topbar">
        <div class="topbar-left">
          <span class="topbar-brand">Vibesidian</span>
          <span class="topbar-vault" title="Active vault repository and branch">
            {vault.owner}/{vault.repo} @ {vault.branch}
          </span>
          <button class="btn small" onClick={changeVault} title="Switch vault repository">Switch vault</button>
        </div>
        <div class="topbar-right">
          {user.avatar_url && <img class="avatar" src={user.avatar_url} alt="" />}
          <span class="user-login">@{user.login}</span>
          <button class="btn small" onClick={handleLogout}>
            Sign out
          </button>
        </div>
      </header>
      {notice && (
        <div class="banner info" onClick={() => setNotice(null)} title="Dismiss">
          {notice}
        </div>
      )}
      {loadError && <div class="banner error">⚠ {loadError}</div>}
      <div class="layout">
        <Sidebar
          notes={notes}
          activeId={active?.id ?? null}
          onOpen={(id) => void openNote(id)}
          onNewNote={(parent) => void createNewNote(parent)}
          onNewFolder={() => void createNewFolder()}
          onRename={(note) => void renameNote(note)}
          onMove={(note) => void moveNote(note)}
          onDelete={(note) => void deleteNote(note.id, note.path)}
          onNewDailyNote={() => createTodayNote()}
          onSearch={onSearchChange}
          onReturn={() => onSearchChange('')}
        />
        <section class="center-pane">
          {searchQuery.trim() ? (
            <div class="search-results">
              <div class="search-results-header">
                <h2>Search results for “{searchQuery.trim()}”</h2>
                <button class="btn small" onClick={() => onSearchChange('')}>Clear</button>
              </div>
              {searching ? (
                <p class="panel-empty">Searching…</p>
              ) : searchResults.length === 0 ? (
                <p class="panel-empty">No notes match your search.</p>
              ) : (
                <ul class="search-list">
                  {searchResults.map((r) => (
                    <li key={r.id}>
                      <button
                        class="search-item"
                        onClick={() => {
                          onSearchChange('');
                          void openNote(r.id);
                        }}
                      >
                        <div class="search-item-title">
                          {r.title}
                          <span class="match-badge">{r.match_in}</span>
                        </div>
                        <div class="search-item-path">{r.path}</div>
                        {r.snippet && <div class="search-item-snippet">…{r.snippet}…</div>}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : active ? (
            <EditorPane
              note={active}
              draft={draft}
              dirty={dirty}
              saveState={saveState}
              saveError={saveError}
              mode={mode}
              onModeChange={setMode}
              onDraftChange={handleDraftChange}
              onSave={hardSave}
              onCancel={cancelEdits}
              onWikilinkClick={(target) => void resolveOrCreateNote(target)}
            />
          ) : (
            <div class="empty-state">
              <div class="empty-icon">📝</div>
              <h2>No note selected</h2>
              <p>Pick a note from the sidebar or create a new one to start writing.</p>
              <button class="btn primary" onClick={() => void createNewNote('')}>＋ New note</button>
            </div>
          )}
        </section>
        {active && !searchQuery.trim() ? (
          <BacklinkPanel
            note={active}
            draft={draft}
            backlinks={backlinks}
            outgoing={outgoing}
            onOpen={(id) => void openNote(id)}
            onWikilinkClick={(target) => void resolveOrCreateNote(target)}
          />
        ) : (
          <aside class="sidebar right">
            <p class="panel-empty">Open a note to see its backlinks, tags, and outline.</p>
          </aside>
        )}
      </div>
    </div>
  );
}
