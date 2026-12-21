import type { Env, Variables } from './env';
import { hmacHex, timingSafeEqual } from './crypto';

export const SESSION_COOKIE = 'wo_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

export type SessionUser = Variables['user'];

export interface SessionPayload {
  u: SessionUser;
  /** GitHub OAuth access token used to read/write the user's chosen repository. */
  t: string;
  /** Selected vault (owner/repo/branch), if the user has chosen one. */
  v?: { o: string; r: string; b: string };
  exp: number;
}

export function parseCookies(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function sessionCookie(token: string, maxAgeSeconds: number, secure = true): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly;${secure ? ' Secure;' : ''} SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export function clearSessionCookie(): string {
  return sessionCookie('', 0);
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): string {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/**
 * Stateless signed session: `<base64url(JSON payload)>.<hmac>`.
 * Nothing is stored in Cloudflare; the payload carries the GitHub profile, the OAuth token and the chosen vault.
 */
export async function createSession(env: Env, payload: Omit<SessionPayload, 'exp'>): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = Date.now() + SESSION_TTL_SECONDS * 1000;
  const body = toBase64Url(JSON.stringify({ ...payload, exp: expiresAt }));
  const sig = await hmacHex(env.SESSION_SECRET, body);
  return { token: `${body}.${sig}`, expiresAt };
}

export async function readSession(env: Env, token: string | undefined): Promise<SessionPayload | null> {
  if (!token || !env.SESSION_SECRET) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = await hmacHex(env.SESSION_SECRET, body);
  if (!timingSafeEqual(sig, expected)) return null;
  try {
    const parsed = JSON.parse(fromBase64Url(body)) as SessionPayload;
    if (!parsed.u || typeof parsed.u.login !== 'string' || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function authenticateRequest(c: {
  env: Env;
  req: { header: (name: string) => string | undefined };
}): Promise<SessionPayload | null> {
  const cookies = parseCookies(c.req.header('Cookie'));
  return readSession(c.env, cookies[SESSION_COOKIE]);
}
