import { Hono } from 'hono';
import type { AppEnv } from './env';
import { hmacHex, randomToken, timingSafeEqual } from './crypto';
import {
  SESSION_COOKIE,
  clearSessionCookie,
  createSession,
  parseCookies,
  readSession,
  sessionCookie,
  type SessionPayload
} from './session';

const STATE_COOKIE = 'wo_oauth_state';
const STATE_TTL_SECONDS = 600;

export const authRoutes = new Hono<AppEnv>();

export function appBaseUrl(c: { env: { APP_URL?: string }; req: { url: string } }): string {
  const configured = c.env.APP_URL?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  return new URL(c.req.url).origin;
}

authRoutes.get('/login', async (c) => {
  const { GITHUB_CLIENT_ID, SESSION_SECRET } = c.env;
  if (!GITHUB_CLIENT_ID || !SESSION_SECRET) {
    return c.text('OAuth is not configured (GITHUB_CLIENT_ID / SESSION_SECRET).', 500);
  }
  const state = randomToken(24);
  const sig = await hmacHex(SESSION_SECRET, state);
  const cookieValue = `${state}.${sig}`;
  const redirectUri = `${appBaseUrl(c)}/auth/callback`;
  const params = new URLSearchParams({
    client_id: GITHUB_CLIENT_ID,
    redirect_uri: redirectUri,
    // `repo` lets the Worker read and commit to the private/public vault repository the user selects.
    scope: 'read:user repo',
    state,
    allow_signup: 'false'
  });
  c.header(
    'Set-Cookie',
    `${STATE_COOKIE}=${encodeURIComponent(cookieValue)}; Path=/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=${STATE_TTL_SECONDS}`
  );
  return c.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`, 302);
});

authRoutes.get('/callback', async (c) => {
  const { GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, SESSION_SECRET, ALLOWED_GITHUB_USERS } = c.env;
  const url = new URL(c.req.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const err = url.searchParams.get('error');

  const clearState = `${STATE_COOKIE}=; Path=/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

  if (err) {
    c.header('Set-Cookie', clearState);
    return c.redirect('/?auth_error=' + encodeURIComponent(err), 302);
  }
  if (!code || !state || !SESSION_SECRET) {
    c.header('Set-Cookie', clearState);
    return c.text('Invalid OAuth callback.', 400);
  }

  const cookies = parseCookies(c.req.header('Cookie'));
  const stored = cookies[STATE_COOKIE];
  const [storedState, storedSig] = (stored ?? '').split('.');
  if (!storedState || !storedSig) {
    c.header('Set-Cookie', clearState);
    return c.text('Missing OAuth state cookie.', 400);
  }
  const expectedSig = await hmacHex(SESSION_SECRET, storedState);
  if (!timingSafeEqual(storedSig, expectedSig) || !timingSafeEqual(storedState, state)) {
    c.header('Set-Cookie', clearState);
    return c.text('OAuth state mismatch.', 400);
  }

  if (!GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET) {
    c.header('Set-Cookie', clearState);
    return c.text('OAuth is not configured.', 500);
  }

  const redirectUri = `${appBaseUrl(c)}/auth/callback`;
  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: GITHUB_CLIENT_ID,
      client_secret: GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri
    })
  });
  if (!tokenRes.ok) {
    c.header('Set-Cookie', clearState);
    return c.text('GitHub token exchange failed.', 502);
  }
  const tokenJson = (await tokenRes.json()) as { access_token?: string; error?: string };
  if (!tokenJson.access_token) {
    c.header('Set-Cookie', clearState);
    return c.text('GitHub token exchange was rejected.', 401);
  }

  const userRes = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${tokenJson.access_token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'vibesidian'
    }
  });
  if (!userRes.ok) {
    c.header('Set-Cookie', clearState);
    return c.text('Failed to fetch GitHub profile.', 502);
  }
  const gh = (await userRes.json()) as { id: number; login: string; avatar_url?: string | null };
  if (!gh.id || !gh.login) {
    c.header('Set-Cookie', clearState);
    return c.text('Invalid GitHub profile response.', 502);
  }

  const allowlist = (ALLOWED_GITHUB_USERS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (allowlist.length > 0 && !allowlist.includes(gh.login.toLowerCase())) {
    c.header('Set-Cookie', clearState);
    return c.redirect('/?auth_error=' + encodeURIComponent('not_allowed'), 302);
  }

  const { token } = await createSession(c.env, {
    u: { id: gh.id, github_id: gh.id, login: gh.login, avatar_url: gh.avatar_url ?? null },
    t: tokenJson.access_token
  });
  const headers = new Headers({ Location: '/' });
  headers.append('Set-Cookie', clearState);
  const secure = appBaseUrl(c).startsWith('https://');
  headers.append('Set-Cookie', sessionCookie(token, 30 * 24 * 60 * 60, secure));
  return new Response(null, { status: 302, headers });
});

authRoutes.post('/logout', async (c) => {
  c.header('Set-Cookie', clearSessionCookie());
  return c.json({ ok: true });
});

export async function authenticate(c: {
  env: AppEnv['Bindings'];
  req: { header: (name: string) => string | undefined };
}): Promise<SessionPayload | null> {
  const cookies = parseCookies(c.req.header('Cookie'));
  return readSession(c.env, cookies[SESSION_COOKIE]);
}
