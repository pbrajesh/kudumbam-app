-- 004: Google sign-in handled by this server (replaces Supabase Auth).
-- `users` holds one row per Google account. Its `id` is the user ID stored in tree_members.user_id, trees.created_by
-- and tree_members.invited_by. On a Google account's first sign-in, a user ID that Supabase gave the same email address
-- is reused, so people who signed in before keep their trees and roles (see findOrCreateUser in src/auth.ts).
-- `sessions` holds a SHA-256 hash of each browser's session cookie, never the cookie itself.

create table users (
  id              uuid primary key default gen_random_uuid(),
  google_sub      text not null unique,                     -- Google's stable account ID ("sub" in the ID token)
  email           text not null check (email = lower(email)),
  name            text not null default '',
  created_at      timestamptz not null default now(),
  last_sign_in_at timestamptz not null default now()
);
create index users_email_idx on users (email);

create table sessions (
  token_hash text primary key,
  user_id    uuid not null references users(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index sessions_user_idx on sessions (user_id);
create index sessions_expires_idx on sessions (expires_at);
