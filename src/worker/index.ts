import { Hono } from 'hono';
import type { AppEnv } from './env';
import { authRoutes, authenticate } from './auth';
import { vaultRoutes, noteRoutes } from './notes';

const app = new Hono<AppEnv>();

app.route('/auth', authRoutes);

app.use('/api/*', async (c, next) => {
  const session = await authenticate(c);
  if (!session) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  c.set('user', session.u);
  c.set('accessToken', session.t);
  if (session.v) {
    c.set('vault', { owner: session.v.o, repo: session.v.r, branch: session.v.b });
  }
  await next();
});

app.get('/api/me', (c) => {
  const user = c.get('user');
  const vault = c.get('vault') ?? null;
  return c.json({ user: { id: user.id, login: user.login, avatar_url: user.avatar_url }, vault });
});

app.route('/api', vaultRoutes);
app.route('/api', noteRoutes);

app.notFound((c) => c.json({ error: 'Not found' }, 404));
app.onError((err, c) => {
  console.error('Unhandled error:', err);
  return c.json({ error: 'Internal server error' }, 500);
});

export default app;
