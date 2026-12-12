-- ============================================================================
-- Minimal Supabase stand-ins, so a dump can be restored into a plain Postgres.
-- ============================================================================
-- Supabase provides roles (authenticated, service_role) and the auth and
-- storage schemas. A bare postgres:17 container has none of them, so restoring
-- a TRS schema there fails on the first policy that mentions `authenticated`.
--
-- This file creates just enough of that surface for a restore drill to run.
-- It is NOT a replacement for Supabase and must never be used in production.
-- ============================================================================

create role anon           nologin noinherit;
create role authenticated  nologin noinherit;
create role service_role   nologin noinherit bypassrls;

create schema if not exists auth;

create table if not exists auth.users (
  id                 uuid primary key default gen_random_uuid(),
  email              text unique,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  created_at         timestamptz not null default now()
);

create or replace function auth.uid() returns uuid
  language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

create or replace function auth.role() returns text
  language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon')
$$;

create schema if not exists storage;

create table if not exists storage.buckets (
  id                 text primary key,
  name               text not null,
  public             boolean not null default false,
  file_size_limit    bigint,
  allowed_mime_types text[]
);

create table if not exists storage.objects (
  id         uuid primary key default gen_random_uuid(),
  bucket_id  text references storage.buckets(id),
  name       text not null,
  owner      uuid,
  created_at timestamptz not null default now()
);

alter table storage.objects enable row level security;

create or replace function storage.foldername(name text) returns text[]
  language sql immutable as $$
  select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1]
$$;

grant usage on schema auth    to authenticated, service_role;
grant select on auth.users    to authenticated, service_role;
grant insert, update on auth.users to service_role;

grant usage on schema storage to authenticated, service_role;
grant select, insert, update, delete on storage.buckets to service_role;
grant select, insert, update, delete on storage.objects to authenticated, service_role;