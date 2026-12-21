export interface Env {
  ASSETS: Fetcher;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  SESSION_SECRET: string;
  ALLOWED_GITHUB_USERS?: string;
  APP_URL?: string;
  /** Override GitHub REST API origin (e.g. for local verification against a mock). Defaults to https://api.github.com */
  GITHUB_API_BASE?: string;
}

export interface VaultConfig {
  owner: string;
  repo: string;
  branch: string;
}

export interface Variables {
  user: { id: number; github_id: number; login: string; avatar_url: string | null };
  vault: VaultConfig;
  accessToken: string;
}

export type AppEnv = { Bindings: Env; Variables: Variables };
