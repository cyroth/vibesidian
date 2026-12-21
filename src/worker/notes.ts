import { Hono } from 'hono';
import type { AppEnv, VaultConfig } from './env';
import { GitHubClient, GitHubError, commitChanges, githubApiBase, type GitTreeEntry } from './github';
import { deriveTitle, extractTags, extractWikilinks, normalizeTargetKey } from './markdown';
import { authenticate } from './auth';
import { createSession, sessionCookie } from './session';

export const vaultRoutes = new Hono<AppEnv>();
export const noteRoutes = new Hono<AppEnv>();

interface VaultNote {
  id: string;
  path: string;
  title: string;
  is_folder: boolean;
  tags: string[];
  created_at: number;
  updated_at: number;
}

interface IndexedNote extends VaultNote {
  content: string;
  links: string[];
}

export interface VaultIndex {
  notes: IndexedNote[];
}

/** Suffix used when a note is "deleted": the file is kept in git, but hidden from the vault. */
export const TRASH_SUFFIX = '.md.trash';

function isHiddenSegment(seg: string): boolean {
  return seg.startsWith('.') || seg === 'node_modules';
}

function isHiddenPath(p: string): boolean {
  return p.split('/').some(isHiddenSegment);
}

function isTrashPath(p: string): boolean {
  return p.toLowerCase().endsWith(TRASH_SUFFIX);
}

/** Rejects names that would look like trash, e.g. `Note.trash` (stored as `Note.trash.md`) or `Note.md.trash`. */
function hasTrashName(p: string): boolean {
  return /\.trash(\.md)?$/i.test(p);
}

/** True for any path that the app must never surface as a note, folder, or search hit. */
function isVisibleNotePath(p: string): boolean {
  return !isHiddenPath(p) && !isTrashPath(p);
}

/** Candidate trash paths for a note; the first one that does not already exist wins. */
function trashPathFor(notePath: string, existing: Set<string>): string {
  const base = notePath.replace(/\.md$/i, '');
  const first = `${base}${TRASH_SUFFIX}`;
  if (!existing.has(first)) return first;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}.${i}${TRASH_SUFFIX}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${base}.${Date.now()}${TRASH_SUFFIX}`;
}

function githubErrorResponse(err: unknown): { error: string; status: number } {
  if (err instanceof GitHubError) {
    if (err.status === 401) return { error: 'GitHub authorization failed. Sign in again.', status: 401 };
    if (err.status === 403) return { error: 'GitHub denied access to this repository.', status: 403 };
    if (err.status === 404) return { error: 'Repository, branch, or note was not found.', status: 404 };
    if (err.status === 409 || err.status === 422) return { error: 'Repository changed while saving. Please retry.', status: 409 };
    return { error: err.message, status: 502 };
  }
  return { error: err instanceof Error ? err.message : 'GitHub request failed', status: 502 };
}

function artistId(path: string): string {
  // Path-based id: stable across listing and detail requests, no server-side numbering needed.
  return path;
}

function sanitizePath(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim().replace(/\\/g, '/');
  if (trimmed.startsWith('/')) return null;
  const raw = trimmed.replace(/\/+$/g, '');
  if (!raw || raw.length > 512) return null;
  const parts = raw.split('/').filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  for (const p of parts) {
    if (p === '.' || p === '..' || p.startsWith('.') || /[\u0000-\u001f\u007f]/.test(p) || p.length > 255) return null;
  }
  return parts.join('/');
}

/** Folder rows synthesized from note paths, plus explicit `.gitkeep` folders. */
function buildNotes(files: { path: string; content?: string }[]): IndexedNote[] {
  const notes = new Map<string, IndexedNote>();
  const folders = new Set<string>();
  const now = 0;

  const addFolder = (folderPath: string): void => {
    if (!folderPath || folders.has(folderPath)) return;
    const idx = folderPath.lastIndexOf('/');
    if (idx >= 0) addFolder(folderPath.slice(0, idx));
    folders.add(folderPath);
    notes.set(folderPath, {
      id: artistId(folderPath),
      path: folderPath,
      title: folderPath.split('/').pop()!,
      is_folder: true,
      tags: [],
      created_at: now,
      updated_at: now,
      content: '',
      links: []
    });
  };

  for (const file of files) {
    if (!/\.md$/i.test(file.path)) continue;
    if (!isVisibleNotePath(file.path)) continue;
    const content = file.content ?? '';
    const idx = file.path.lastIndexOf('/');
    if (idx >= 0) addFolder(file.path.slice(0, idx));
    notes.set(file.path, {
      id: artistId(file.path),
      path: file.path,
      title: deriveTitle(file.path, content),
      is_folder: false,
      tags: extractTags(content),
      created_at: now,
      updated_at: now,
      content,
      links: extractWikilinks(content).map((l) => l.key)
    });
  }

  return Array.from(notes.values());
}

function resolveTarget(notes: IndexedNote[], key: string): IndexedNote | undefined {
  const matchPath = (n: IndexedNote): string => n.path.replace(/\.md$/i, '').toLowerCase();
  return (
    notes.find((n) => !n.is_folder && matchPath(n) === key) ??
    notes.find((n) => !n.is_folder && matchPath(n).endsWith(`/${key}`))
  );
}

function noteJson(n: IndexedNote): Omit<IndexedNote, 'content' | 'links'> {
  const { content: _c, links: _l, ...rest } = n;
  return rest;
}

interface TreeSnapshot {
  entries: GitTreeEntry[];
  head: { commitSha: string; treeSha: string };
  notes: IndexedNote[];
}

// Parsed index cache, keyed by repo + branch + commit sha. Git remains the only source of truth:
// the key includes the branch's current commit, so any change (from this app or elsewhere) misses
// the cache and re-fetches. Kept in module memory only (no Cloudflare storage bindings) and bounded.
interface CachedIndex {
  entries: GitTreeEntry[];
  notes: IndexedNote[];
}
const INDEX_CACHE = new Map<string, CachedIndex>();
const INDEX_CACHE_MAX = 4;

/**
 * Loads the whole vault: 1 branch head lookup (2 GitHub calls: ref + commit), 1 recursive tree,
 * then batched GraphQL blob reads (up to 100 per request) for the `.md` files that are visible in
 * the vault. That's roughly 4 + ceil(notes/100) subrequests instead of 2 + 1-per-note, which is
 * what kept large vaults under the Cloudflare free-tier limit of 50 subrequests per invocation.
 */
async function loadVault(client: GitHubClient, vault: VaultConfig): Promise<TreeSnapshot> {
  const head = await client.getBranchHead(vault.branch);
  const cacheKey = `${vault.owner}/${vault.repo}@${vault.branch}#${head.commitSha}`;
  const cached = INDEX_CACHE.get(cacheKey);
  if (cached) return { entries: cached.entries, head, notes: cached.notes };

  const entries = await client.listTreeAt(head.treeSha);
  const mdFiles = entries.filter((e) => e.type === 'blob' && /\.md$/i.test(e.path) && isVisibleNotePath(e.path));
  const blobs = await client.getBlobTexts(mdFiles.map((e) => e.sha));
  const notes = buildIndex(entries, (f) => blobs.get(f.sha) ?? '');
  remember(cacheKey, entries, notes);
  return { entries, head, notes };
}

function remember(cacheKey: string, entries: GitTreeEntry[], notes: IndexedNote[]): void {
  if (INDEX_CACHE.size >= INDEX_CACHE_MAX) {
    const oldest = INDEX_CACHE.keys().next().value;
    if (oldest !== undefined) INDEX_CACHE.delete(oldest);
  }
  INDEX_CACHE.set(cacheKey, { entries, notes });
}

function buildIndex(entries: GitTreeEntry[], contentFor: (e: GitTreeEntry) => string): IndexedNote[] {
  const files = entries.filter((e) => e.type === 'blob');
  const mdFiles = files.filter((f) => /\.md$/i.test(f.path) && isVisibleNotePath(f.path));
  // buildNotes synthesizes implicit folder rows from note paths; explicit folders (committed with a
  // `.gitkeep` placeholder) are added below, since `.gitkeep` itself sits in a dot-directory.
  const notes = buildNotes(mdFiles.map((f) => ({ path: f.path, content: contentFor(f) })));
  const byPath = new Map(notes.map((n) => [n.path, n]));
  const now = Date.now();
  const addFolder = (folderPath: string): void => {
    const idx = folderPath.lastIndexOf('/');
    if (idx >= 0) addFolder(folderPath.slice(0, idx));
    if (byPath.has(folderPath)) return;
    byPath.set(folderPath, {
      id: folderPath,
      path: folderPath,
      title: folderPath.split('/').pop()!,
      is_folder: true,
      tags: [],
      created_at: now,
      updated_at: now,
      content: '',
      links: []
    });
  };
  for (const f of files) {
    if (!f.path.endsWith('/.gitkeep')) continue;
    const folder = f.path.slice(0, -'/.gitkeep'.length);
    const segments = folder.split('/').filter(Boolean);
    if (segments.length === 0 || segments.some((seg) => seg.startsWith('.') || seg === 'node_modules')) continue;
    addFolder(folder);
  }
  for (const n of notes) {
    if (n.created_at === 0) n.created_at = now;
    if (n.updated_at === 0) n.updated_at = now;
  }
  return Array.from(byPath.values());
}

async function requireVault(c: any): Promise<{ vault: VaultConfig; client: GitHubClient } | Response> {
  const vault = c.get('vault') as VaultConfig | undefined;
  if (!vault) {
    return c.json({ error: 'No vault selected. Choose a GitHub repository first.' }, 400);
  }
  const token = c.get('accessToken') as string;
  return { vault, client: new GitHubClient(token, vault.owner, vault.repo, githubApiBase(c.env)) };
}

// --- Vault selection -------------------------------------------------------

vaultRoutes.get('/vault/repos', async (c) => {
  const token = c.get('accessToken') as string;
  const res = await fetch(`${githubApiBase(c.env)}/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'vibesidian'
    }
  });
  if (!res.ok) {
    const out = githubErrorResponse(new GitHubError(res.status, 'GitHub list repositories failed'));
    return c.json({ error: out.error }, out.status as 401 | 403 | 404 | 409 | 502);
  }
  const repos = (await res.json()) as { full_name: string; default_branch: string; private: boolean; permissions?: { push?: boolean } }[];
  return c.json({
    repos: repos.map((r) => ({
      full_name: r.full_name,
      owner: r.full_name.split('/')[0],
      name: r.full_name.split('/')[1],
      default_branch: r.default_branch,
      private: r.private,
      can_push: Boolean(r.permissions?.push)
    }))
  });
});

vaultRoutes.post('/vault/select', async (c) => {
  let body: { owner?: unknown; repo?: unknown; branch?: unknown };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const owner = typeof body.owner === 'string' ? body.owner.trim() : '';
  const repo = typeof body.repo === 'string' ? body.repo.trim() : '';
  const branch = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : 'main';
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo) || !/^[A-Za-z0-9_./-]+$/.test(branch)) {
    return c.json({ error: 'A valid repository (owner/name) and branch are required' }, 400);
  }
  try {
    const client = new GitHubClient((c.get('accessToken') as string), owner, repo, githubApiBase(c.env));
    const info = await client.getRepo();
    await client.getBranchHead(branch);
    const ownerLogin = info.full_name.split('/')[0];
    const repoName = info.full_name.split('/')[1];
    const session = await authenticate(c);
    if (session) {
      const { token } = await createSession(c.env, {
        u: session.u,
        t: session.t,
        v: { o: ownerLogin, r: repoName, b: branch }
      });
      const secure = new URL(c.req.url).protocol === 'https:';
      c.header('Set-Cookie', sessionCookie(token, 60 * 60 * 24 * 30, secure));
    }
    return c.json({
      vault: { owner: ownerLogin, repo: repoName, branch },
      repo: { full_name: info.full_name, default_branch: info.default_branch, private: info.private }
    });
  } catch (err) {
    const out = githubErrorResponse(err);
    return c.json({ error: out.error }, out.status as 401 | 403 | 404 | 409 | 502);
  }
});

// --- Notes -----------------------------------------------------------------

noteRoutes.get('/notes', async (c) => {
  const ctx = await requireVault(c);
  if (ctx instanceof Response) return ctx;
  try {
    const { notes } = await loadVault(ctx.client, ctx.vault);
    return c.json({ notes: notes.map(noteJson) });
  } catch (err) {
    const out = githubErrorResponse(err);
    return c.json({ error: out.error }, out.status as 401 | 403 | 404 | 409 | 502);
  }
});

noteRoutes.get('/notes/:id{.+}', async (c) => {
  const ctx = await requireVault(c);
  if (ctx instanceof Response) return ctx;
  const path = sanitizePath(c.req.param('id'));
  if (!path) return c.json({ error: 'Invalid note path' }, 400);
  try {
    const { notes } = await loadVault(ctx.client, ctx.vault);
    if (notes.some((n) => n.is_folder && n.path === path)) return c.json({ error: 'Not a note' }, 409);
    const note = notes.find((n) => n.path === path && !n.is_folder);
    if (!note) return c.json({ error: 'Note not found' }, 404);
    const key = normalizeTargetKey(note.path);
    // A `[[wikilink]]` points at this note when its normalized key matches the note's full path key
    // or a short suffix of it (so `[[Other]]` and `[[Notes/Other]]` both resolve to `Notes/Other.md`).
    const matches = (linkKey: string): boolean => key === linkKey || key.endsWith(`/${linkKey}`);
    const backlinks = notes
      .filter((n) => !n.is_folder && n.id !== note.id && n.links.some(matches))
      .map((n) => ({ id: n.id, path: n.path, title: n.title, updated_at: n.updated_at }));
    const outgoing = Array.from(new Set(note.links)).map((linkKey) => {
      const target = resolveTarget(notes, linkKey);
      return {
        target_key: linkKey,
        target_id: target?.id ?? null,
        target_path: target?.path ?? null,
        target_title: target?.title ?? null
      };
    });
    return c.json({ note: { ...noteJson(note), content: note.content }, backlinks, outgoing });
  } catch (err) {
    const out = githubErrorResponse(err);
    return c.json({ error: out.error }, out.status as 401 | 403 | 404 | 409 | 502);
  }
});

noteRoutes.post('/notes', async (c) => {
  const ctx = await requireVault(c);
  if (ctx instanceof Response) return ctx;
  let body: { path?: unknown; content?: unknown; is_folder?: unknown };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const path = sanitizePath(body.path);
  if (!path) return c.json({ error: 'A valid path is required' }, 400);
  const folder = body.is_folder === true || (typeof body.path === 'string' && body.path.trim().endsWith('/'));
  const notePath = folder ? path : /\.md$/i.test(path) ? path : `${path}.md`;
  if (!folder && hasTrashName(notePath)) return c.json({ error: 'Path uses a reserved extension' }, 400);
  if (typeof body.content === 'string' && body.content.length > 1_000_000) {
    return c.json({ error: 'Note content is too large' }, 413);
  }
  try {
    const { head, notes: existing } = await loadVault(ctx.client, ctx.vault);
    // Notes live at `name.md` while folders live at `name`, so a create collides if the path already
    // exists as a note, as a folder, or as a directory prefix used by an existing entry.
    const folderOfPath = folder ? notePath : notePath.replace(/\.md$/i, '');
    const collides = existing.some(
      (n) => n.path === notePath || n.path === folderOfPath || n.path.startsWith(`${notePath}/`) || n.path.startsWith(`${folderOfPath}/`)
    );
    if (collides) {
      return c.json({ error: 'A note or folder with that path already exists' }, 409);
    }
    const content = typeof body.content === 'string' ? body.content : '';
    const message = folder ? `Add folder ${notePath}` : `Create ${notePath}`;
    await commitChanges(ctx.client, ctx.vault, message, [{ path: folder ? `${notePath}/.gitkeep` : notePath, content: folder ? '' : content }], { head });
    const now = Date.now();
    const created: IndexedNote = {
      id: notePath,
      path: notePath,
      title: folder ? notePath.split('/').pop()! : deriveTitle(notePath, content),
      is_folder: folder,
      tags: folder ? [] : extractTags(content),
      created_at: now,
      updated_at: now,
      content: folder ? '' : content,
      links: folder ? [] : extractWikilinks(content).map((l) => l.key)
    };
    return c.json({ note: { ...noteJson(created), content: created.content } }, 201);
  } catch (err) {
    const out = githubErrorResponse(err);
    return c.json({ error: out.error }, out.status as 401 | 403 | 404 | 409 | 502);
  }
});

noteRoutes.put('/notes/:id{.+}', async (c) => {
  const ctx = await requireVault(c);
  if (ctx instanceof Response) return ctx;
  const oldPath = sanitizePath(c.req.param('id'));
  if (!oldPath) return c.json({ error: 'Invalid note path' }, 400);
  let body: { path?: unknown; content?: unknown };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  if (typeof body.content === 'string' && body.content.length > 1_000_000) {
    return c.json({ error: 'Note content is too large' }, 413);
  }
  try {
    const { head, notes } = await loadVault(ctx.client, ctx.vault);
    const existing = notes.find((n) => !n.is_folder && n.path === oldPath);
    if (!existing) return c.json({ error: 'Note not found' }, 404);
    const newContent = typeof body.content === 'string' ? body.content : existing.content;
    let newPath = existing.path;
    if (body.path !== undefined) {
      const sanitized = sanitizePath(body.path);
      if (!sanitized) return c.json({ error: 'A valid path is required' }, 400);
      newPath = /\.md$/i.test(sanitized) ? sanitized : `${sanitized}.md`;
      if (hasTrashName(newPath)) return c.json({ error: 'Path uses a reserved extension' }, 400);
    }
    const changes: { path: string; content: string | null }[] = [];
    if (newPath !== existing.path) {
      if (notes.some((n) => n.path === newPath)) {
        return c.json({ error: 'A note or folder with that path already exists' }, 409);
      }
      changes.push({ path: existing.path, content: null });
    }
    changes.push({ path: newPath, content: newContent });
    const message = newPath !== existing.path ? `Rename ${existing.path} to ${newPath}` : `Update ${existing.path}`;
    const result = await commitChanges(ctx.client, ctx.vault, message, changes, { head });
    // Derive the response locally: re-listing the whole vault after every save would add another
    // full tree load, and the fields below depend only on the path, content, and previous metadata.
    const updated: IndexedNote = {
      ...existing,
      id: newPath,
      path: newPath,
      title: deriveTitle(newPath, newContent),
      tags: extractTags(newContent),
      content: newContent,
      links: extractWikilinks(newContent).map((l) => l.key)
    };
    return c.json({ note: { ...noteJson(updated), content: newContent } });
  } catch (err) {
    const out = githubErrorResponse(err);
    return c.json({ error: out.error }, out.status as 401 | 403 | 404 | 409 | 502);
  }
});

// Moves a note or an entire folder subtree to a new path (single commit).
// `path` is the full destination path; `destination` is a folder path ("" or "/" for the vault root)
// and keeps the item's current name, changing only its parent folder.
noteRoutes.post('/notes/:id{.+}/move', async (c) => {
  const ctx = await requireVault(c);
  if (ctx instanceof Response) return ctx;
  const oldPath = sanitizePath(c.req.param('id').replace(/\/move$/, ''));
  if (!oldPath) return c.json({ error: 'Invalid note path' }, 400);
  let body: { path?: unknown; destination?: unknown };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  try {
    const { entries, head, notes } = await loadVault(ctx.client, ctx.vault);
    const existing = notes.find((n) => n.path === oldPath);
    if (!existing) return c.json({ error: 'Note not found' }, 404);

    let newPath: string;
    if (body.path !== undefined) {
      const sanitized = sanitizePath(body.path);
      if (!sanitized) return c.json({ error: 'A valid destination path is required' }, 400);
      newPath = existing.is_folder || /\.md$/i.test(sanitized) ? sanitized : `${sanitized}.md`;
    } else {
      const rawDest = body.destination === undefined ? '' : body.destination;
      if (typeof rawDest !== 'string') return c.json({ error: 'Invalid destination folder' }, 400);
      const trimmedDest = rawDest.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const destination = trimmedDest ? sanitizePath(trimmedDest) : '';
      if (destination === null) return c.json({ error: 'Invalid destination folder' }, 400);
      const baseName = existing.path.split('/').pop()!;
      newPath = destination ? `${destination}/${baseName}` : baseName;
    }
    // No segment of the destination may look like a trash or `.md`-suffixed folder name.
    if (newPath.split('/').some((seg) => hasTrashName(seg))) {
      return c.json({ error: 'Path uses a reserved extension' }, 400);
    }
    if (newPath === existing.path) {
      return c.json({ note: { ...noteJson(existing), content: existing.is_folder ? '' : existing.content } });
    }
    const insideOld = (p: string) => existing.is_folder && p.startsWith(`${existing.path}/`);
    if (insideOld(newPath)) return c.json({ error: 'Cannot move a folder inside itself' }, 400);

    // Collision: something other than the moved subtree already occupies the target path
    // (an explicit folder or a note), or the destination's parent is a note, not a folder.
    const targetFolder = newPath.includes('/') ? newPath.slice(0, newPath.lastIndexOf('/')) : '';
    const targetFolderIsNote = targetFolder
      ? notes.some((n) => !n.is_folder && (n.path === targetFolder || n.path === `${targetFolder}.md`))
      : false;
    const collides =
      targetFolderIsNote ||
      notes.some((n) => !insideOld(n.path) && (n.path === newPath || (existing.is_folder && n.path.startsWith(`${newPath}/`))));
    if (collides) return c.json({ error: 'A note or folder with that path already exists' }, 409);

    const files = entries.filter((t) => t.type === 'blob');
    const changes: { path: string; content: string | null }[] = [];
    if (existing.is_folder) {
      const inside = files.filter((f) => f.path.startsWith(`${existing.path}/`));
      // Read every moved file in one batched request rather than one subrequest per file.
      const contents = await ctx.client.getBlobTexts(inside.map((f) => f.sha));
      for (const f of inside) {
        const rel = f.path.slice(existing.path.length + 1);
        changes.push({ path: f.path, content: null });
        changes.push({ path: `${newPath}/${rel}`, content: contents.get(f.sha) ?? '' });
      }
      if (inside.length === 0) {
        changes.push({ path: `${existing.path}/.gitkeep`, content: null });
        changes.push({ path: `${newPath}/.gitkeep`, content: '' });
      }
    } else {
      changes.push({ path: existing.path, content: null });
      changes.push({ path: newPath, content: existing.content });
    }
    await commitChanges(ctx.client, ctx.vault, `Move ${existing.path} to ${newPath}`, changes, { head });
    const moved: IndexedNote = existing.is_folder
      ? { ...existing, id: newPath, path: newPath, title: newPath.split('/').pop()!, content: '' }
      : {
          ...existing,
          id: newPath,
          path: newPath,
          title: deriveTitle(newPath, existing.content)
        };
    return c.json({ note: { ...noteJson(moved), content: moved.is_folder ? '' : moved.content } });
  } catch (err) {
    const out = githubErrorResponse(err);
    return c.json({ error: out.error }, out.status as 401 | 403 | 404 | 409 | 502);
  }
});

noteRoutes.delete('/notes/:id{.+}', async (c) => {
  const ctx = await requireVault(c);
  if (ctx instanceof Response) return ctx;
  const path = sanitizePath(c.req.param('id'));
  if (!path) return c.json({ error: 'Invalid note path' }, 400);
  try {
    const { entries, head, notes } = await loadVault(ctx.client, ctx.vault);
    const existing = notes.find((n) => !n.is_folder && n.path === path);
    if (existing) {
      // "Delete" does not remove the file from git: it is renamed to `<name>.md.trash`
      // so it disappears from the vault while remaining recoverable from history.
      const allPaths = new Set(entries.map((t) => t.path));
      const trashPath = trashPathFor(existing.path, allPaths);
      await commitChanges(ctx.client, ctx.vault, `Trash ${existing.path}`, [
        { path: existing.path, content: null },
        { path: trashPath, content: existing.content }
      ], { head });
      return c.json({ ok: true, trashed: trashPath });
    }
    // Folders are not blobs: deleting one removes the `.gitkeep` placeholder of an empty folder.
    const folder = notes.find((n) => n.is_folder && n.path === path);
    if (folder) {
      const children = notes.filter((n) => n.path !== path && n.path.startsWith(path + '/'));
      if (children.length > 0) {
        return c.json({ error: 'Folder is not empty' }, 409);
      }
      await commitChanges(ctx.client, ctx.vault, `Delete folder ${path}`, [{ path: `${path}/.gitkeep`, content: null }], { head });
      return c.json({ ok: true });
    }
    return c.json({ error: 'Note not found' }, 404);
  } catch (err) {
    const out = githubErrorResponse(err);
    return c.json({ error: out.error }, out.status as 401 | 403 | 404 | 409 | 502);
  }
});

noteRoutes.get('/search', async (c) => {
  const ctx = await requireVault(c);
  if (ctx instanceof Response) return ctx;
  const q = (c.req.query('q') ?? '').trim();
  if (!q) return c.json({ results: [] });
  if (q.length > 200) return c.json({ error: 'Search query is too long' }, 400);
  try {
    const { notes } = await loadVault(ctx.client, ctx.vault);
    const needle = q.toLowerCase();
    const results = notes
      .filter((n) => !n.is_folder)
      .map((n) => {
        const lowerTitle = n.title.toLowerCase();
        const lowerPath = n.path.toLowerCase();
        const lowerContent = n.content.toLowerCase();
        if (!lowerTitle.includes(needle) && !lowerPath.includes(needle) && !lowerContent.includes(needle)) return null;
        const match_in = lowerTitle.includes(needle) ? 'title' : lowerPath.includes(needle) ? 'path' : 'body';
        const idx = lowerContent.indexOf(needle);
        const snippet = idx >= 0 ? n.content.slice(Math.max(0, idx - 40), idx + 120) : '';
        return { id: n.id, path: n.path, title: n.title, tags: n.tags, updated_at: n.updated_at, match_in, snippet };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .sort((a, b) => {
        const rank = (m: string) => (m === 'title' ? 0 : m === 'path' ? 1 : 2);
        return rank(a.match_in) - rank(b.match_in) || a.title.localeCompare(b.title);
      })
      .slice(0, 50);
    return c.json({ results });
  } catch (err) {
    const out = githubErrorResponse(err);
    return c.json({ error: out.error }, out.status as 401 | 403 | 404 | 409 | 502);
  }
});
