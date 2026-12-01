import { createHash, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import type { Db, Tx } from './db.ts';

export interface AuthUser { id: string; email: string }
export type Role = 'viewer' | 'editor' | 'owner';
const RANK: Record<Role, number> = { viewer: 0, editor: 1, owner: 2 };
/** The signed-in user and their role in the tree named in the URL. */
export interface Member extends AuthUser { treeId: string; role: Role }

/* ---- sessions: a random token in an HttpOnly cookie; only its SHA-256 hash is stored ---- */

export const SESSION_COOKIE = 'kudumbam_session';
const SESSION_DAYS = 30;
const DAY_MS = 24 * 3600 * 1000;

export interface CookieOptions {
  /** Send cookies over HTTPS only. True whenever the site is served over https. */
  secure: boolean;
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** The value of one cookie from the request, or ''. */
export function readCookie(req: Request, name: string): string {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
    }
  }
  return '';
}

/** Set (maxAgeSeconds > 0) or clear (0) a cookie that only the API under `path` receives and scripts cannot read. */
export function setCookie(res: Response, name: string, value: string, maxAgeSeconds: number, path: string,
  { secure }: CookieOptions) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `Max-Age=${maxAgeSeconds}`, 'HttpOnly',
    'SameSite=Lax'];
  if (secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

/** Start a session for a user; returns the token for the cookie. */
export async function createSession(db: Db | Tx, userId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.query(`insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + make_interval(days => $3))`,
    [hashToken(token), userId, SESSION_DAYS]);
  // Housekeeping: drop expired sessions now and then.
  if (Math.random() < 0.05) await db.query('delete from sessions where expires_at < now()');
  return token;
}

export async function endSession(db: Db, token: string): Promise<void> {
  if (token) await db.query('delete from sessions where token_hash = $1', [hashToken(token)]);
}

/** The user a session token belongs to, or null. `renewed` is true when the session was extended just now. */
export async function sessionUser(db: Db, token: string): Promise<{ user: AuthUser; renewed: boolean } | null> {
  if (!token || token.length > 100) return null;
  const r = await db.query(
    `select u.id, u.email, s.expires_at from sessions s join users u on u.id = s.user_id
     where s.token_hash = $1 and s.expires_at > now()`, [hashToken(token)]);
  if (!r.rowCount) return null;
  const { id, email, expires_at } = r.rows[0];
  // Sliding expiry: someone who uses the site at least once a month stays signed in. Extended at most once a day.
  const renewed = new Date(expires_at).getTime() - Date.now() < (SESSION_DAYS - 1) * DAY_MS;
  if (renewed) {
    await db.query(`update sessions set expires_at = now() + make_interval(days => $2) where token_hash = $1`,
      [hashToken(token), SESSION_DAYS]);
  }
  return { user: { id, email }, renewed };
}

export function setSessionCookie(res: Response, token: string, opts: CookieOptions) {
  setCookie(res, SESSION_COOKIE, token, SESSION_DAYS * 24 * 3600, '/api', opts);
}
export function clearSessionCookie(res: Response, opts: CookieOptions) {
  setCookie(res, SESSION_COOKIE, '', 0, '/api', opts);
}

/** 401 without a valid session cookie. Sets res.locals.user. Anyone who signs in may use the site (open sign-up). */
export function authenticate(db: Db, cookies: CookieOptions) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const s = await sessionUser(db, readCookie(req, SESSION_COOKIE));
    if (!s) {
      res.status(401).json({ error: 'Please sign in again.' });
      return;
    }
    if (s.renewed) setSessionCookie(res, readCookie(req, SESSION_COOKIE), cookies);
    res.locals.user = s.user;
    next();
  };
}

/* ---- users ---- */

export interface GoogleAccount { sub: string; email: string; name: string }

/**
 * The user for a Google account, created on its first sign-in. A new user takes over the user ID that an earlier
 * sign-in (Supabase) linked to the same email address in tree_members, so existing members keep their trees, roles and
 * "This is me" links. Otherwise the user gets a new ID. Email and name follow the Google account on every sign-in.
 */
export async function findOrCreateUser(tx: Tx, g: GoogleAccount): Promise<AuthUser> {
  const email = g.email.toLowerCase();
  const known = await tx.query(
    `update users set email = $2, name = $3, last_sign_in_at = now() where google_sub = $1 returning id`,
    [g.sub, email, g.name]);
  if (known.rowCount) return { id: known.rows[0].id, email };
  const earlier = await tx.query(
    `select m.user_id from tree_members m
     where m.email = $1 and m.user_id is not null and not exists (select 1 from users u where u.id = m.user_id)
     group by m.user_id order by count(*) desc limit 1`, [email]);
  const r = await tx.query(
    `insert into users (id, google_sub, email, name) values (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4)
     on conflict (google_sub) do update set email = excluded.email, name = excluded.name, last_sign_in_at = now()
     returning id`,
    [earlier.rows[0]?.user_id ?? null, g.sub, email, g.name]);
  return { id: r.rows[0].id, email };
}

/**
 * People are invited by email. The first time they sign in, every pending invitation for that address is linked to
 * their user ID, which is used from then on (so a later email change does not lock them out).
 */
export async function claimInvitations(db: Db, user: AuthUser): Promise<void> {
  await db.query(
    `update tree_members m set user_id = $1
     where m.email = $2 and m.user_id is null
       and not exists (select 1 from tree_members o where o.tree_id = m.tree_id and o.user_id = $1)`,
    [user.id, user.email]);
}

const TreeIdParam = z.uuid();
const NOT_FOUND = 'This family tree was not found, or you are not a member of it.';

/** The user's role in a tree, or null. Claims a pending invitation first if there is no linked membership yet. */
async function roleIn(db: Db, user: AuthUser, treeId: string): Promise<Role | null> {
  const find = () => db.query('select role from tree_members where tree_id = $1 and user_id = $2', [treeId, user.id]);
  let r = await find();
  if (!r.rowCount) {
    await claimInvitations(db, user);
    r = await find();
  }
  return r.rowCount ? r.rows[0].role : null;
}

/**
 * For routes under /api/trees/:treeId. A tree the user is not in answers 404, exactly like a tree that does not exist,
 * so tree IDs reveal nothing. Sets res.locals.member.
 */
export function requireTreeMember(db: Db) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const user = res.locals.user as AuthUser;
    const id = TreeIdParam.safeParse(req.params.treeId);
    const role = id.success ? await roleIn(db, user, id.data) : null;
    if (!id.success || !role) {
      res.status(404).json({ error: NOT_FOUND });
      return;
    }
    const member: Member = { ...user, treeId: id.data, role };
    res.locals.member = member;
    next();
  };
}

/** 403 unless the member's role is at least `min` (viewer < editor < owner). */
export function requireRole(min: Role) {
  return (_req: Request, res: Response, next: NextFunction) => {
    if (RANK[(res.locals.member as Member).role] < RANK[min]) {
      res.status(403).json({
        error: min === 'owner'
          ? "Only the tree's owners can do that."
          : 'You can view this tree but not change it. Ask an editor for edit access.',
      });
      return;
    }
    next();
  };
}
