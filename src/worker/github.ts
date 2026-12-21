import { timingSafeEqual } from './crypto';
import type { VaultConfig } from './env';

const API = 'https://api.github.com';

export function githubApiBase(env: { GITHUB_API_BASE?: string }): string {
  const override = env.GITHUB_API_BASE?.trim();
  return override ? override.replace(/\/+$/, '') : API;
}

const BLOB_BATCH_SIZE = 100;

export class GitHubError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface GitTreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
  /** Present (base64) when a blob is requested through the recursive tree endpoint. */
  content?: string;
  encoding?: string;
}

export interface GitCommit {
  sha: string;
  tree: { sha: string };
  parents: { sha: string }[];
  committed_at?: string;
}

export interface GitRef {
  ref: string;
  object: { sha: string; type: string };
}

export interface RepoInfo {
  full_name: string;
  default_branch: string;
  private: boolean;
  permissions?: { push?: boolean; admin?: boolean; maintain?: boolean };
}

export class GitHubClient {
  constructor(
    private token: string,
    private owner: string,
    private repo: string,
    private apiBase: string = API,
    private graphqlBaseOverride?: string
  ) { }

  private graphqlBase(): string {
    if (this.graphqlBaseOverride) return this.graphqlBaseOverride;
    return `${this.apiBase.replace(/\/*$/, '')}/graphql`;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.apiBase}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'vibesidian',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {})
      }
    });
    if (!res.ok) {
      let detail = '';
      try {
        const err = (await res.json()) as { message?: string };
        detail = err.message ? `: ${err.message}` : '';
      } catch {
        /* ignore */
      }
      throw new GitHubError(res.status, `GitHub API ${res.status}${detail}`);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  getRepo(): Promise<RepoInfo> {
    return this.request(`/repos/${this.owner}/${this.repo}`);
  }

  /**
   * Resolves a branch to its head commit and tree sha. The commits endpoint returns both in one
   * response, halving the subrequest cost versus fetching the ref and then the commit separately.
   */
  async getBranchHead(branch: string): Promise<{ commitSha: string; treeSha: string }> {
    const commit = await this.request<{
      sha: string;
      commit: { tree: { sha: string } };
    }>(`/repos/${this.owner}/${this.repo}/commits/${encodeURIComponent(branch)}`);
    return { commitSha: commit.sha, treeSha: commit.commit.tree.sha };
  }

  async listTree(branch: string): Promise<GitTreeEntry[]> {
    const head = await this.getBranchHead(branch);
    return this.listTreeAt(head.treeSha);
  }

  /** Recursive tree listing for an already-resolved tree sha (one subrequest, no head lookup). */
  async listTreeAt(treeSha: string): Promise<GitTreeEntry[]> {
    const tree = await this.request<{ tree: GitTreeEntry[]; truncated: boolean }>(
      `/repos/${this.owner}/${this.repo}/git/trees/${treeSha}?recursive=1`
    );
    return tree.tree;
  }

  /**
   * Fetches blob contents for many SHAs in as few requests as possible. GitHub REST returns one
   * blob per request (`getBlobText`), which burns the free-tier 50-subrequest budget quickly on
   * larger vaults; the GraphQL API can return up to BLOB_BATCH_SIZE blobs (by Git object OID) in a
   * single request. Falls back to REST per-SHA for any blob GraphQL does not return.
   */
  async getBlobTexts(shas: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const unique = Array.from(new Set(shas));
    const owner = this.owner;
    const repo = this.repo;
    for (let i = 0; i < unique.length; i += BLOB_BATCH_SIZE) {
      const chunk = unique.slice(i, i + BLOB_BATCH_SIZE);
      const fields = chunk.map((sha, idx) => `b${idx}: object(oid: ${JSON.stringify(sha)}) { ... on Blob { text isBinary } }`).join(' ');
      const query = `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${fields} } }`;
      const res = await fetch(`${this.graphqlBase()}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'vibesidian'
        },
        body: JSON.stringify({ query, variables: { owner, repo } })
      });
      if (!res.ok) throw new GitHubError(res.status, `GitHub GraphQL ${res.status}`);
      const payload = (await res.json()) as {
        data?: { repository?: Record<string, { text?: string | null; isBinary?: boolean } | null> };
        errors?: { type?: string; message?: string }[];
      };
      const repoData = payload.data?.repository;
      if (!repoData) {
        const msg = payload.errors?.[0]?.message ?? 'GitHub GraphQL returned no data';
        if (payload.errors?.some((e) => e.type === 'FORBIDDEN' || /scope/i.test(e.message ?? ''))) {
          throw new GitHubError(403, msg);
        }
        throw new GitHubError(502, msg);
      }
      chunk.forEach((sha, idx) => {
        const blob = repoData[`b${idx}`];
        if (blob && !blob.isBinary && typeof blob.text === 'string') out.set(sha, blob.text);
      });
    }
    // Anything GraphQL omitted (binary, null, or too large to inline) is fetched through REST.
    const missing = unique.filter((sha) => !out.has(sha));
    for (const sha of missing) {
      out.set(sha, await this.getBlobText(sha));
    }
    return out;
  }

  async getBlobText(sha: string): Promise<string> {
    const blob = await this.request<{ content: string; encoding: string }>(
      `/repos/${this.owner}/${this.repo}/git/blobs/${sha}`
    );
    return decodeBase64(blob.content);
  }

  async createTree(
    baseTree: string | undefined,
    entries: { path: string; mode: string; type: 'blob'; sha?: string | null; content?: string }[]
  ): Promise<string> {
    const body: Record<string, unknown> = { tree: entries };
    if (baseTree) body.base_tree = baseTree;
    const tree = await this.request<{ sha: string }>(`/repos/${this.owner}/${this.repo}/git/trees`, {
      method: 'POST',
      body: JSON.stringify(body)
    });
    return tree.sha;
  }

  async createCommit(message: string, treeSha: string, parentSha: string): Promise<string> {
    const commit = await this.request<{ sha: string }>(`/repos/${this.owner}/${this.repo}/git/commits`, {
      method: 'POST',
      body: JSON.stringify({ message, tree: treeSha, parents: [parentSha] })
    });
    return commit.sha;
  }

  async updateBranch(branch: string, commitSha: string): Promise<void> {
    await this.request(`/repos/${this.owner}/${this.repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commitSha, force: false })
    });
  }
}

export interface CommitResult {
  commitSha: string;
  treeSha: string;
}

/** Commit a set of file changes (content string or null to delete) to `branch` using the Git Data API. */
export async function commitChanges(
  client: GitHubClient,
  vault: VaultConfig,
  message: string,
  changes: { path: string; content: string | null }[],
  options: { retry?: boolean; head?: { commitSha: string; treeSha: string } } = {}
): Promise<CommitResult> {
  const { retry = true } = options;
  // Callers that just loaded the vault pass the head they already have; otherwise look it up.
  const head = options.head ?? (await client.getBranchHead(vault.branch));
  // GitHub's Create Tree API accepts inline `content` (it writes the blob itself), so a commit is
  // at most 3 subrequests (tree, commit, ref update) no matter how many files change. A separate
  // createBlob per file would exceed the free-tier limit when moving/renaming folders with many files.
  const entries: { path: string; mode: string; type: 'blob'; sha?: string | null; content?: string }[] = [];
  for (const change of changes) {
    if (change.content === null) {
      entries.push({ path: change.path, mode: '100644', type: 'blob', sha: null });
    } else {
      entries.push({ path: change.path, mode: '100644', type: 'blob', content: change.content });
    }
  }
  const treeSha = await client.createTree(head.treeSha, entries);
  const commitSha = await client.createCommit(message, treeSha, head.commitSha);
  try {
    await client.updateBranch(vault.branch, commitSha);
  } catch (err) {
    if (retry && err instanceof GitHubError && (err.status === 422 || err.status === 409)) {
      // The branch moved under us: retry from a fresh head.
      return commitChanges(client, vault, message, changes, { retry: false });
    }
    throw err;
  }
  return { commitSha, treeSha };
}

export function decodeBase64(value: string): string {
  const binary = atob(value.replace(/\s/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function encodeBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** Constant-time check helper re-exported for callers that compare opaque tokens. */
export function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(a, b);
}
