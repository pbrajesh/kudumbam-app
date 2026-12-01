# Kudumbam — API server

The API behind **Kudumbam**, a family tree that relatives build together. Each family's tree is private to the
people invited to it. Express 5 + PostgreSQL, written in TypeScript that Node runs directly (no build step).
People sign in with **Google**, handled by this server itself (OpenID Connect with PKCE); the browser gets an HttpOnly
session cookie and never sees a Google token.

The web app (Angular + D3) is a separate project that talks to this API under `/api`.

## Architecture

This repository is the **API server** box below. The web app, the Raspberry Pi set-up and the backup scripts live in
[kudumbam-web](https://github.com/pbrajesh/kudumbam-web).

```mermaid
flowchart LR
    Browser["Relative's browser<br/>Angular 20 + D3.js app"]
    Google["Google sign-in"]
    CF["Cloudflare Tunnel<br/>(or port forwarding)"]

    subgraph Pi["Raspberry Pi"]
        direction TB
        Apache["Apache :80"]
        Static["/opt/family-tree/app<br/>built Angular app"]
        API["API server :3000<br/>Node + Express 5<br/>systemd: family-tree-api"]
        PG[("PostgreSQL<br/>database familytree")]
        Dumps[("/var/backups/family-tree<br/>pg_dump, 14 days kept")]
    end

    subgraph Supabase["Supabase"]
        Copy[("Supabase Postgres<br/>schema familytree_backup")]
    end

    Browser -- "HTTPS" --> CF --> Apache
    Apache -- "everything else" --> Static
    Apache -- "/api/*" --> API
    API -- "SQL" --> PG
    Browser -. "choose account" .-> Google
    API -. "code → ID token<br/>(checked against Google's keys)" .-> Google
    PG -- "nightly 03:30<br/>family-tree-backup.timer" --> Dumps
    PG -- "daily 16:00 IST<br/>family-tree-supabase.timer" --> Copy
```

- Sign-in (`src/google.ts`): "Continue with Google" opens `/api/auth/google`, which sends the person to Google. Google
  sends them back to `/api/auth/google/callback` with a one-time code; the server swaps it (with the client secret and
  a PKCE verifier) for an ID token, checks its signature, issuer, audience, nonce and verified email, and starts a
  30-day session: a random token in an HttpOnly, SameSite=Lax cookie limited to `/api`. Only its SHA-256 hash is
  stored (`sessions`). Writes with another site's `Origin` header are refused.
- Users (`users`, migration 004): one per Google account. On a Google account's first sign-in, a user ID that the
  earlier Supabase sign-in linked to the same email address is reused, so existing members keep their trees, roles and
  "This is me" links; pending invitations to that address are picked up as before.
- On the Pi, Apache serves the built web app and passes `/api/*` to this server on `127.0.0.1:3000`
  (systemd service `family-tree-api`). The server talks to the local PostgreSQL, and to Google only during sign-in;
  family data never goes to Supabase except the backup copy.
- Backups (kudumbam-web, `deploy/raspberry-pi/`): a nightly `pg_dump` at 03:30 kept for 14 days on the Pi, and a daily
  16:00 IST copy into the private `familytree_backup` schema of the Supabase Postgres.

## Requirements

- Node **22.18+** (runs the `.ts` files directly)
- PostgreSQL **15+** — or, for development, the embedded PGlite (`npm run db:dev`, nothing to install)
- A Google OAuth client (see below)

## Run it locally

```bash
npm install
cp .env.example .env        # set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, PUBLIC_URL
npm run db:dev              # terminal 1: local PostgreSQL (PGlite) on port 54329, data in .pgdata/
npm start                   # terminal 2: API on http://localhost:3000
```

Tables are created and updated on start from the numbered files in `migrations/` (never edit one that has been
applied; add a new file). Check: `curl http://localhost:3000/api/health` → `{"ok":true}`.

## Settings (`.env`)

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `PG_POOL_MAX` | Connection pool size. `1` with `db:dev` (PGlite is a single session); leave unset for real PostgreSQL |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | The Google OAuth client (keep the secret out of git) |
| `PUBLIC_URL` | The site as visitors see it, e.g. `https://family.example.com` (`http://localhost:4200` in development). Google redirects back to `<PUBLIC_URL>/api/auth/google/callback`; with `https` cookies are Secure |
| `CORS_ORIGINS` | Comma-separated extra web app origins if the app is served from another domain; empty when same-origin |
| `TRUST_PROXY` | Proxies in front of the API (e.g. `1` behind Apache/nginx, `2` behind Cloudflare Tunnel + Apache), so rate limits see each visitor's IP |
| `PORT` | Default 3000 |
| `MAX_TREES_PER_USER`, `MAX_MEMBERS_PER_TREE`, `MAX_PEOPLE_PER_TREE` | Limits (defaults 5, 200, 20000) |

## Google OAuth client

In [Google Cloud Console](https://console.cloud.google.com/):

1. Create (or pick) a project. **APIs & Services → OAuth consent screen**: user type *External*, app name, support
   email, scopes `openid`, `email`, `profile`. Publish the app ("In production") so any Google account can sign in;
   with only these scopes Google does not require a review.
2. **APIs & Services → Credentials → Create credentials → OAuth client ID**, type *Web application*.
3. **Authorized redirect URIs**: `https://<your domain>/api/auth/google/callback` and, for development,
   `http://localhost:4200/api/auth/google/callback`. (No JavaScript origins are needed.)
4. Put the client ID and secret in `.env` as `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, and set `PUBLIC_URL`.

## API

All routes except `/api/health` and `/api/auth/*` need a signed-in session (the `kudumbam_session` cookie).

| Route | Who |
|---|---|
| `GET /api/health` | anyone |
| `GET /api/auth/google` → `GET /api/auth/google/callback` | anyone: sign in with Google; back to `PUBLIC_URL/` (`?signin=failed` or `cancelled` on failure) |
| `GET /api/auth/session` · `POST /api/auth/logout` | anyone: `{ user }` or `{ user: null }` · sign out |
| `GET /api/me` · `DELETE /api/me?confirm=<email>` | signed in: your trees · delete everything stored about you (signs you out) |
| `POST /api/trees` | signed in: start a tree (you become its owner) |
| `GET` · `PATCH` · `DELETE /api/trees/:treeId` | viewer · editor (name: owner) · owner (`?confirm=<exact name>`) |
| `GET /api/trees/:treeId/tree` | viewer: the whole tree with record versions |
| `POST /api/trees/:treeId/changes` | editor: one edit, any number of records, one transaction |
| `POST /api/trees/:treeId/import` | editor: replace the tree with an imported file |
| `…/people`, `…/families`, `…/families/:id/children`, `…/families/:id/spouses` | editor: per-record REST routes |
| `GET` · `POST` · `PATCH` · `DELETE /api/trees/:treeId/members…` | viewer · owner · owner · owner; `DELETE …/members/me` = leave |
| `PUT` · `DELETE …/members/me/claim` · `DELETE …/members/me/person` | viewer: "This is me" on a person (owners are linked at once) · take the claim back · unlink yourself |
| `PUT` · `DELETE …/members/:email/person` · `DELETE …/members/:email/claim` | owner: link a member to a person (approves their claim) · unlink · turn a claim down |

- **Isolation:** every query is limited to the tree in the URL; a tree you are not a member of answers **404**, like
  one that does not exist. Composite foreign keys stop records linking across trees.
- **Concurrency:** every person and family carries a `version`; a stale write answers **409** and changes nothing.
- **Roles:** viewer < editor < owner. A tree always keeps at least one owner.
- **Who you are:** each membership can be linked to one person in that tree, and each person to one member.
  `GET …/tree` and `GET /api/trees/:treeId` include `you: { personId, claimedPersonId }` and, for owners,
  `pendingClaims`. Deleting the person or importing a new file clears the link.
- **Rate limits** (429): per IP for all requests, per user for changes, new trees and added members (`src/limits.ts`).

## Command-line tools

```bash
npm run member -- trees
npm run member -- create-tree "The Example family" owner@example.com
npm run member -- add someone@example.com editor [--tree <id or name>]
npm run member -- remove someone@example.com [--tree <id or name>]
npm run member -- list [--tree <id or name>]
npm run backup                 # every table to ../data/backup-<time>.json
```

## Package for the Raspberry Pi

```bash
bash deploy/package.sh
```

Packs the API code into `deploy/out/kudumbam-app-<date>.zip` (`server/`: `src`, `migrations`,
`scripts`, `package.json`, the lock file). No `.env` files, `node_modules`, local database, tests or data. There is
no build step (run `npm run typecheck` yourself first if you like), and it zips with `zip`, or Python when `zip` is
missing. Install it
on the Pi with `install-server.sh` from the web app's guide (kudumbam-web, `deploy/raspberry-pi/README.md`).

## Tests

```bash
npm test          # 59 end-to-end API tests against a real (in-memory) PostgreSQL, incl. the Google flow against a fake Google
npm run typecheck
```

`test/e2e-server.ts` runs the API on :3000 against an in-memory database with a test-only sign-in shortcut, for trying
the web app without a Google client (`node test/e2e-server.ts`, then open
`http://localhost:4200/api/e2e/sign-in/editor`, `…/viewer` or `…/stranger`).

## Code map

| File | What it does |
|---|---|
| `src/index.ts` | Reads settings, migrates, starts the server |
| `src/app.ts` | Routes and error handling |
| `src/google.ts` | Google sign-in routes (`/api/auth/*`) |
| `src/auth.ts` | Sessions, users (incl. carrying over earlier sign-ins), invitation claiming, tree membership and roles |
| `src/tree-repo.ts` | Reading and writing one tree, with version checks |
| `src/members-repo.ts` | Members, with the last-owner rule |
| `src/account-repo.ts` | Deleting everything stored about a user |
| `src/limits.ts` | Rate limits |
| `src/validation.ts` | Request schemas (zod, strict) |
| `src/models.ts` | Data shapes shared with the web app |
| `migrations/` | Database structure, applied in order |
| `scripts/` | `db:dev`, `member`, `backup` |
