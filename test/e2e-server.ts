// Test-only: runs the real API on :3000 against an in-memory PostgreSQL, with an extra sign-in shortcut instead of
// Google, so the Angular app can be exercised end to end without a Google OAuth client. Never use this for real data.
//
// Start the web app (`npm start` in kudumbam-web, which proxies /api here), then open one of
//   http://localhost:4200/api/e2e/sign-in/editor   (or viewer, stranger)
// to be signed in as that test user. "Continue with Google" on the sign-in screen will not work here.
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { createApp } from '../src/app.ts';
import { createSession, findOrCreateUser, setSessionCookie } from '../src/auth.ts';
import { createPool, migrate, withTx } from '../src/db.ts';
import { cookieOptions } from '../src/google.ts';
import { createTree } from '../src/tree-repo.ts';

const SITE = 'http://localhost:4200';
const dbPort = 55432;

const pglite = await PGlite.create();
const socket = new PGLiteSocketServer({ db: pglite, port: dbPort, host: '127.0.0.1' });
await socket.start();
const db = createPool(`postgres://postgres:postgres@127.0.0.1:${dbPort}/postgres`, 1);
await migrate(db);
await withTx(db, async tx => {
  const editor = await findOrCreateUser(tx, { sub: 'e2e-editor', email: 'editor@example.com', name: 'Test Editor' });
  const treeId = await createTree(tx, 'Test family', { email: editor.email, userId: editor.id });
  await tx.query(`insert into tree_members (tree_id, email, role) values ($1, 'viewer@example.com', 'viewer')`, [treeId]);
});

const USERS: Record<string, string> = {
  editor: 'editor@example.com', viewer: 'viewer@example.com', stranger: 'stranger@example.com',
};

const outer = express();
outer.get('/api/e2e/sign-in/:who', async (req, res) => {
  const email = USERS[req.params.who];
  if (!email) { res.status(404).send('Unknown test user'); return; }
  const token = await withTx(db, async tx =>
    createSession(tx, (await findOrCreateUser(tx, { sub: `e2e-${req.params.who}`, email, name: '' })).id));
  setSessionCookie(res, token, cookieOptions(SITE));
  res.redirect(303, `${SITE}/`);
});
outer.use(createApp({
  db,
  google: { clientId: 'e2e', clientSecret: 'e2e', publicUrl: SITE, authUrl: `${SITE}/api/e2e/no-google` },
}));
outer.listen(3000, () => {
  console.log('E2E API on http://localhost:3000');
  for (const who of Object.keys(USERS)) console.log(`Sign in as ${who}: ${SITE}/api/e2e/sign-in/${who}`);
});
