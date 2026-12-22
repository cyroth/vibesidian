# Vibesidian

An Obsidian-style Markdown knowledge base that runs entirely on Cloudflare Workers.
Sign in with GitHub, pick any repository and branch you have access to, and edit the
`.md` files in it from the browser — with folders, `[[wikilinks]]`, backlinks, tags,
an outline, search, and GitHub-flavoured Markdown preview.

## How storage works

- **Notes live in git, not in Cloudflare.** The selected GitHub repository/branch is the single
  source of truth. There is no D1 database, R2 bucket, or KV namespace.
- Each read lists the branch tree (via the Git Data API) and loads the Markdown blobs; each
  create/update/rename/delete becomes a commit on the branch (with a single automatic retry on
  non-fast-forward conflicts).
- **Free-tier friendly:** reads batch note blobs through a single GitHub GraphQL request (up to
  100 blobs per request, REST fallback for anything missing) and reuse an in-memory parsed index
  keyed by the branch's commit SHA (no Cloudflare storage — git is still the only source of
  truth). Writes commit with inline tree `content`, so create/update/rename/move/delete are
  3 GitHub calls regardless of file count. A typical API call stays well under Cloudflare's
  50-subrequest limit for a vault of a few hundred notes.
- The repository is **user-selectable**: after login you choose a repository and branch
  (default branch pre-filled, editable per repo). You need push access to commit.
- The session is a **stateless, HMAC-signed HttpOnly cookie** carrying the GitHub profile, the
  OAuth token, and the selected vault (`owner/repo@branch`). No server-side session store exists;
  logout simply clears the cookie. Nothing is persisted by the Worker.

## Stack

- Cloudflare Workers + Wrangler, [Hono](https://hono.dev) for `/auth/*` and `/api/*` and for serving the SPA assets
- GitHub OAuth 2.0 Authorization Code flow (`read:user repo` scope) and the GitHub Git Data API
- Preact + Vite SPA, split/toggleable Markdown editor (`Preview`, `Edit`, `Split` views, default `Edit` with the two panes scroll-synced in `Split`), `marked` + DOMPurify preview, strict TypeScript
- Edits stay local until you press **Save** (or Ctrl/Cmd+S) — only then is a commit created. **Cancel** discards unsaved changes, and leaving a dirty note asks for confirmation.
- The toolbar ends with **Cancel** then **Save** — destructive operations are not in the toolbar. **Rename…**, **Move…** and **Delete…** live in a right-click context menu on sidebar notes and folders; right-clicking a folder also offers **New note here**. A **📅** button in the sidebar creates today's daily note at `Daily notes/yyyy-mm-dd.md` (or opens it if it already exists). Files in the sidebar no longer show a hover delete button.
- Code blocks in the preview have a **Copy** button that copies the block's raw text to the clipboard.
- **Delete** (right-click → *Move to trash…*) does not erase history: the note is renamed to `<name>.md.trash` in the same commit (e.g. `Notes/Ideas.md` → `Notes/Ideas.md.trash`). Trash files are hidden from the note tree, search, and backlink index, but remain in git. Deleting a name again creates `<name>.2.md.trash`, and creating or renaming a note to a `*.trash` / `*.md.trash` name is rejected. Deleting an empty folder removes it as before.

## File layout

```
wrangler.jsonc            Worker config (assets binding; no D1/R2/KV bindings)
.dev.vars.example         Local secrets template
src/
  worker/
    index.ts              Hono app, auth middleware for /api/*, /api/me, error handling
    auth.ts               /auth/login, /auth/callback, /auth/logout
    session.ts            Stateless signed session cookie (create/read/verify)
    github.ts             GitHub REST client: repo, branch head, tree, blobs, commits
    notes.ts              /api/vault/repos, /api/vault/select and /api/notes CRUD + /api/search
    markdown.ts           Wikilink/tag extraction, target normalization, title derivation
    crypto.ts             HMAC-SHA256, SHA-256, random tokens, timing-safe compare
    env.ts                Worker Env typings
  client/
    App.tsx               SPA shell, login screen, vault picker, draft state and manual save/cancel
    api.ts                Typed fetch wrapper for the API
    markdown.ts           marked + DOMPurify + clickable [[wikilinks]]
    components/           Sidebar, EditorPane, BacklinkPanel
    styles.css            Dark Obsidian-inspired theme
```

## Configuration

Secrets (Wrangler secrets — never commit them):

| Name | Required | Purpose |
| --- | --- | --- |
| `GITHUB_CLIENT_ID` | yes | OAuth App client ID |
| `GITHUB_CLIENT_SECRET` | yes | OAuth App client secret |
| `SESSION_SECRET` | yes | Random string (≥ 32 chars) signing the session and OAuth state cookies |

Optional environment variables (`wrangler.jsonc` `vars` or `.dev.vars`):

| Name | Purpose |
| --- | --- |
| `ALLOWED_GITHUB_USERS` | Comma-separated GitHub logins allowed to sign in (empty = any GitHub user) |
| `APP_URL` | Public origin used to build the OAuth callback (defaults to the request origin) |
| `GITHUB_API_BASE` | Developer-only override of the GitHub API origin (for local mocks); leave unset |

## GitHub OAuth App

Create one at GitHub → Settings → Developer settings → OAuth Apps → New OAuth App.

- **Homepage URL**: `http://localhost:8787` for local dev, `https://<your-worker>.<subdomain>.workers.dev` in production
- **Authorization callback URL**: `http://localhost:8787/auth/callback` for local dev,
  `https://<your-worker>.<subdomain>.workers.dev/auth/callback` in production

The app requests the `repo` and `read:user` scopes so it can read and commit to the repository
you select (public or private).

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars   # fill in real client id/secret and a random SESSION_SECRET
npm run dev                      # builds the SPA then starts wrangler dev on http://localhost:8787
```

## Build and type-check

```bash
npm run typecheck
npm run build
```

## Deploy

```bash
npx wrangler login
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put SESSION_SECRET        # e.g. `openssl rand -hex 32`
# optional: restrict who may sign in
npx wrangler secret put ALLOWED_GITHUB_USERS  # or edit "vars" in wrangler.jsonc
npm run deploy                                # builds frontend + Worker and runs wrangler deploy
```

After deploying, set `APP_URL` to the Worker URL if you serve it from a custom domain or a
different origin, and update the OAuth App callback URL to match.

## API

All `/api/*` routes require a valid session cookie (401 otherwise) and operate on the vault
selected in that cookie (400 if none selected).

| Route | Description |
| --- | --- |
| `GET /api/me` | Current user and selected vault |
| `GET /api/vault/repos` | Repositories the user can access (for the vault picker) |
| `POST /api/vault/select` | Validate `{ owner, repo, branch }` and re-issue the session cookie with that vault |
| `GET /api/notes` | Flat list of notes and folders (`id`, `path`, `title`, `is_folder`, `updated_at`, `tags`) |
| `GET /api/notes/:id` | Note content, `backlinks`, and `outgoing` links; 409 for folders |
| `POST /api/notes` | Create note (`path`, `content`) or folder (`path`, `is_folder: true` → `.gitkeep`) |
| `PUT /api/notes/:id` | Update `content` and/or rename via `path` (committed as one commit) |
| `POST /api/notes/:id/move` | Move a note or folder subtree to another folder (`{ destination: "Notes/Projects" }`, `""` for root) or to a full path (`{ path }`); one git commit, returns `{ note }` |
| `DELETE /api/notes/:id` | Move a note to trash (rename to `.md.trash`, returns `{ ok, trashed }`), or delete an empty folder |
| `GET /api/search?q=` | Case-insensitive search across titles, paths, and note bodies |

Backlink resolution: a `[[Target]]` or `![[Target]]` link resolves to a note when its normalized
target key matches the note's full path key or a trailing path suffix, so `[[Other]]` from any
folder points at `Notes/Other.md`.
