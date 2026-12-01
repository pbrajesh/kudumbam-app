import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import {
  clearSessionCookie, createSession, endSession, findOrCreateUser, readCookie, sessionUser, setCookie,
  setSessionCookie, SESSION_COOKIE, type CookieOptions,
} from './auth.ts';
import { withTx, type Db } from './db.ts';

/**
 * Google sign-in (OpenID Connect, authorization code flow with PKCE), handled entirely by this server:
 *
 *   GET  /api/auth/google           → redirect to Google's account chooser
 *   GET  /api/auth/google/callback  ← Google sends the person back with a one-time code; we swap it for an ID token,
 *                                     check its signature, issuer, audience, nonce and verified email, then start a
 *                                     session (HttpOnly cookie) and redirect to the site's front page
 *   GET  /api/auth/session          → { user: { id, email } } or { user: null }
 *   POST /api/auth/logout           → ends the session
 *
 * The browser never sees a Google token. Set up the OAuth client in Google Cloud Console with the redirect URI
 * `<publicUrl>/api/auth/google/callback`.
 */
export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  /** The site's address as visitors see it, e.g. https://family.example.com (http://localhost:4200 in development). */
  publicUrl: string;
  /** Overridable for tests. */
  authUrl?: string;
  tokenUrl?: string;
  keys?: JWTVerifyGetKey;
}

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GOOGLE_CERTS = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
/** Holds state, PKCE verifier and nonce between the redirect to Google and the callback. */
const FLOW_COOKIE = 'kudumbam_google_flow';
const FLOW_PATH = '/api/auth/google';
const FLOW_SECONDS = 600;

const b64url = (b: Buffer) => b.toString('base64url');
const sameText = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function cookieOptions(publicUrl: string): CookieOptions {
  return { secure: publicUrl.startsWith('https:') };
}

export function authRoutes(db: Db, cfg: GoogleConfig) {
  const site = cfg.publicUrl.replace(/\/+$/, '');
  const redirectUri = `${site}/api/auth/google/callback`;
  const keys = cfg.keys ?? createRemoteJWKSet(new URL(GOOGLE_CERTS));
  const cookies = cookieOptions(site);
  const router = express.Router();

  /** Back to the app. A failed sign-in adds ?signin=failed (or cancelled) so the sign-in screen can say so. */
  const backToSite = (res: Response, problem?: 'failed' | 'cancelled') => {
    setCookie(res, FLOW_COOKIE, '', 0, FLOW_PATH, cookies);
    res.redirect(303, problem ? `${site}/?signin=${problem}` : `${site}/`);
  };

  router.get('/google', (_req, res) => {
    const state = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(48));
    const nonce = b64url(randomBytes(24));
    setCookie(res, FLOW_COOKIE, JSON.stringify({ state, verifier, nonce }), FLOW_SECONDS, FLOW_PATH, cookies);
    const url = new URL(cfg.authUrl ?? GOOGLE_AUTH);
    url.search = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: b64url(createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    res.redirect(302, url.toString());
  });

  router.get('/google/callback', async (req: Request, res: Response) => {
    const q = req.query as Record<string, unknown>;
    if (q.error === 'access_denied') return backToSite(res, 'cancelled');
    let flow: { state?: unknown; verifier?: unknown; nonce?: unknown };
    try { flow = JSON.parse(readCookie(req, FLOW_COOKIE) || '{}'); } catch { flow = {}; }
    const { state, verifier, nonce } = flow;
    if (typeof q.code !== 'string' || typeof q.state !== 'string' || typeof state !== 'string'
      || typeof verifier !== 'string' || typeof nonce !== 'string' || !sameText(q.state, state)) {
      return backToSite(res, 'failed');
    }
    try {
      const tokenRes = await fetch(cfg.tokenUrl ?? GOOGLE_TOKEN, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: q.code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: redirectUri,
          grant_type: 'authorization_code', code_verifier: verifier,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const body = await tokenRes.json().catch(() => ({})) as { id_token?: unknown };
      if (!tokenRes.ok || typeof body.id_token !== 'string') throw new Error(`Google token exchange: ${tokenRes.status}`);
      const { payload } = await jwtVerify(body.id_token, keys, { issuer: GOOGLE_ISSUERS, audience: cfg.clientId });
      if (payload.nonce !== nonce) throw new Error('nonce mismatch');
      if (payload.email_verified !== true || typeof payload.email !== 'string' || !payload.email || !payload.sub) {
        throw new Error('Google account has no verified email');
      }
      const account = {
        sub: payload.sub, email: payload.email,
        name: typeof payload.name === 'string' ? payload.name.slice(0, 200) : '',
      };
      const token = await withTx(db, async tx => createSession(tx, (await findOrCreateUser(tx, account)).id));
      setSessionCookie(res, token, cookies);
      backToSite(res);
    } catch (e) {
      // Never log tokens or codes; the message is enough to tell a misconfigured client from a bad request.
      console.warn('Google sign-in failed:', (e as Error).message);
      backToSite(res, 'failed');
    }
  });

  /** Who is signed in (never 401, so the app can ask before showing the sign-in screen). */
  router.get('/session', async (req, res) => {
    const s = await sessionUser(db, readCookie(req, SESSION_COOKIE));
    if (s?.renewed) setSessionCookie(res, readCookie(req, SESSION_COOKIE), cookies);
    res.json({ user: s?.user ?? null });
  });

  router.post('/logout', async (req, res) => {
    await endSession(db, readCookie(req, SESSION_COOKIE));
    clearSessionCookie(res, cookies);
    res.status(204).end();
  });

  return router;
}
