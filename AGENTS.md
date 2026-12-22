# AGENTS.md

Instructions for anyone (human or agent) changing this project.

## What this is

Vibesidian is a GitHub-backed, Obsidian-style Markdown vault. It is a Cloudflare Worker
(Hono) that serves a Preact/Vite SPA and a small JSON API. Users sign in with GitHub, pick
any repository + branch they can push to, and edit the `.md` files in it from the browser.

## Non-negotiable constraints

- **Notes live in git only.** The user-selected GitHub repo/branch is the single source of
  truth. Do **not** add D1, R2, KV, Durable Objects, or any other Cloudflare storage. There is
  no database and no server-side session store; state is a stateless HMAC-signed cookie.
- **No secrets in the repo.** `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `SESSION_SECRET`
  come from Wrangler secrets / `.dev.vars` (gitignored). Never hardcode tokens or commit
  `.dev.vars`. `GITHUB_API_BASE` is a dev-only override for local mocks — leave it unset in
  real environments.
- **Manual save only.** Typing must never commit. Commits happen only on **Save** / Ctrl+S;
  **Cancel** discards the draft; leaving a dirty note asks for confirmation. Do not add
  auto-save.
- **Sanitize rendered Markdown.** Preview HTML is produced with `marked` and passed through
  DOMPurify (`src/client/markdown.ts`). Never bypass this.
- **Delete is a soft delete.** Deleting renames to `<name>.md.trash` (or `<name>.N.md.trash`
  on collision) in the same commit; trash files are hidden from tree, search, backlinks, and
  rejected on create/rename. Never hard-delete a note blob.
- **Stay free-tier friendly.** The Worker runs on the Cloudflare free tier (50 subrequests per
  invocation). GitHub API calls are batched: one GraphQL request for up to 100 blobs (REST
  fallback), a single commit request with inline tree `content` (no per-file createBlob), and
  an in-memory `INDEX_CACHE` keyed by commit SHA. When you touch `src/worker/github.ts` or
  `src/worker/notes.ts`, keep request counts flat as file count grows and check you did not
  reintroduce per-file loops. The cache is best-effort per isolate and must always return
  `entries` and `notes` together.
- **Enforce per-user scoping.** All note routes read the vault from the signed session
  (`ctx.vault`) and operate only on that repo/branch. Never accept an owner/repo from the
  request body for note operations.
- **TypeScript strict mode** is on for both client and worker (`tsconfig.json`,
  `tsconfig.worker.json`). Keep it passing.
- Keep dependencies minimal. No heavy graph/visualization libraries unless explicitly asked.

## Layout

```
wrangler.jsonc            Worker config, assets binding, run_worker_first for /api/* and /auth/*
.dev.vars.example         Local secrets template (copy to .dev.vars)
src/worker/
  index.ts                Hono app, auth middleware on /api/*, /api/me, error handling
  auth.ts                 /auth/login, /auth/callback, /auth/logout (GitHub OAuth)
  session.ts              Stateless signed `wo_session` cookie
  github.ts               GitHub REST/GraphQL client; batching and commitChanges()
  notes.ts                /api/vault/repos, /api/vault/select, /api/notes CRUD, /move, /api/search
  markdown.ts             Server-side wikilink/tag/frontmatter parsing
  crypto.ts, env.ts       HMAC/SHA helpers and Worker Env types
src/client/
  App.tsx                 SPA shell: auth, vault picker, draft/dirty state, actions
  api.ts                  Typed fetch wrapper
  markdown.ts             marked + DOMPurify + clickable wikilinks
  components/
    Sidebar.tsx           Folder tree, search, new note/folder, daily note, right-click menu
    EditorPane.tsx        Preview/Edit/Split views, scroll sync, copy-code button, save/cancel
    BacklinkPanel.tsx     Backlinks, tags, outline
  styles.css              Dark theme
```

## UI behaviours to preserve

- View switch order is **Preview · Edit · Split**; default view is **Edit**. Split syncs the
  editor and preview scroll positions.
- Opening a note (or switching notes/modes) must start scrolled to the **top** of the file and
  put the caret at position 0 in edit/split.
- Toolbar ends with **Cancel** then **Save**; no destructive buttons in the toolbar. Rename,
  Move and Delete live in a right-click context menu on sidebar notes and folders. Folder
  right-click also offers **New note here**. Sidebar items have no hover delete button.
- The 📅 button creates `Daily notes/yyyy-mm-dd.md` (local date, `# yyyy-mm-dd` heading) or
  opens it if it already exists.
- Code blocks in preview have a **Copy** button.

## When making changes

1. Read the relevant files first; `notes.ts` is the place for API behaviour, `App.tsx` for
   state and flows, `Sidebar.tsx`/`EditorPane.tsx` for UI.
2. Keep API shapes in `src/client/api.ts` and the worker responses in sync. After a rename or
   move, note ids change (they derive from the path) — update `activeIdRef` and refetch the
   note if it is the active one.
3. If you change behaviour, update `README.md` and the welcome note text in `App.tsx` if it
   mentions the changed feature (the welcome note is seeded for empty vaults only).
4. Prefer surgical edits. Do not reformat unrelated code.
5. Do not commit unless the user explicitly asks.

## Verification

Run before finishing:

```bash
npm run typecheck   # tsc --noEmit for client + worker
npm run build       # vite build (dist/client) + tsc worker
```

Notes:

- `npm run build` writes the SPA to `dist/client`; the Worker serves it via the `ASSETS`
  binding, so rebuild after every client change.
- `npm run dev` runs `vite build && wrangler dev`. Local OAuth needs a `.dev.vars` copied from
  `.dev.vars.example` with real OAuth app credentials and `APP_URL=http://localhost:<port>`
  matching the GitHub OAuth App callback URL (`<origin>/auth/callback`).
- There is no test framework. For UI changes, build and drive the built SPA in a headless
  browser (e.g. `puppeteer-core` + `/usr/bin/google-chrome --no-sandbox`) with a small local
  server that mocks `/api/me`, `/api/notes`, `/api/notes/:id`, `/api/notes/:id/move`,
  `/api/search` and serves `dist/client`. Clean up temporary harness directories afterwards.
- For API changes, a local mock GitHub server is possible via `GITHUB_API_BASE` in a backup /
  temporary `.dev.vars` (remove it afterwards). Mint a `wo_session` cookie signed with
  `SESSION_SECRET` (`base64url(payload).hmacHex`, payload `{u,t,v,exp}`) to call the API as a
  signed-in user. Verify unauthenticated `/api/*` still returns `401` and `/auth/login`
  redirects to `github.com/login/oauth/authorize` with a `state` cookie.
- Do not leave `.dev.vars` modified or stray processes/temp files behind.
