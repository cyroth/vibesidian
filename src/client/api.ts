export interface NoteSummary {
  id: string;
  path: string;
  title: string;
  is_folder: boolean;
  tags: string[];
  created_at: number;
  updated_at: number;
}

export interface NoteDetail extends NoteSummary {
  content: string;
}

export interface Backlink {
  id: string;
  path: string;
  title: string;
  updated_at: number;
}

export interface OutgoingLink {
  target_key: string;
  target_id: string | null;
  target_path: string | null;
  target_title: string | null;
}

export interface NoteResponse {
  note: NoteDetail;
  backlinks: Backlink[];
  outgoing: OutgoingLink[];
}

export interface SearchResult {
  id: string;
  path: string;
  title: string;
  tags: string[];
  updated_at: number;
  match_in: string;
  snippet: string;
}

export interface CurrentUser {
  id: number;
  login: string;
  avatar_url: string | null;
}

export interface VaultConfig {
  owner: string;
  repo: string;
  branch: string;
}

export interface RepoOption {
  full_name: string;
  owner: string;
  name: string;
  default_branch: string;
  private: boolean;
  can_push: boolean;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) }
  });
  if (res.status === 204) return undefined as T;
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON response */
  }
  if (!res.ok) {
    const message =
      data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `Request failed (${res.status})`;
    throw new ApiError(res.status, message);
  }
  return data as T;
}

function noteUrl(id: string): string {
  return `/api/notes/${id.split('/').map(encodeURIComponent).join('/')}`;
}

export const api = {
  me: () => request<{ user: CurrentUser; vault: VaultConfig | null }>('/api/me'),
  listRepos: () => request<{ repos: RepoOption[] }>('/api/vault/repos'),
  selectVault: (vault: VaultConfig) =>
    request<{ vault: VaultConfig; repo: { full_name: string; default_branch: string; private: boolean } }>('/api/vault/select', {
      method: 'POST',
      body: JSON.stringify(vault)
    }),
  listNotes: () => request<{ notes: NoteSummary[] }>('/api/notes'),
  getNote: (id: string) => request<NoteResponse>(noteUrl(id)),
  createNote: (path: string, content = '', isFolder = false) =>
    request<{ note: NoteDetail }>('/api/notes', {
      method: 'POST',
      body: JSON.stringify({ path, content, is_folder: isFolder })
    }),
  updateNote: (id: string, patch: { path?: string; content?: string }) =>
    request<{ note: NoteDetail }>(noteUrl(id), { method: 'PUT', body: JSON.stringify(patch) }),
  deleteNote: (id: string) => request<{ ok: boolean }>(noteUrl(id), { method: 'DELETE' }),
  moveNote: (id: string, destination: { path?: string; destination?: string }) =>
    request<{ note: NoteDetail }>(`${noteUrl(id)}/move`, { method: 'POST', body: JSON.stringify(destination) }),
  search: (q: string) => request<{ results: SearchResult[] }>(`/api/search?q=${encodeURIComponent(q)}`),
  logout: () => request<{ ok: boolean }>('/auth/logout', { method: 'POST' })
};
