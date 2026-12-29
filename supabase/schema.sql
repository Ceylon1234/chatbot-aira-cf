-- Skema Supabase lengkap untuk Aira (Supabase Auth + RLS ketat + Memori Jangka Panjang)
-- Aman dijalankan berulang kali (idempotent) pada project baru maupun lama.
-- Untuk database lama yang sudah berisi data, jalankan supabase/migration_auth_memories.sql agar data lama aman.

create extension if not exists pgcrypto;

-- 1. Tabel pesan percakapan
create table if not exists public.messages (
  id bigint generated always as identity primary key,
  session_id text not null,
  user_id uuid references auth.users(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  created_at timestamptz not null default now()
);

-- Pastikan kolom user_id ada bila tabel sebelumnya sudah terbuat tanpa kolom tersebut
alter table public.messages
  add column if not exists user_id uuid references auth.users(id) on delete cascade;

create index if not exists messages_session_created_idx
  on public.messages (session_id, created_at);

create index if not exists messages_user_created_idx
  on public.messages (user_id, created_at);

-- 2. Tabel cadangan memori jangka panjang & ringkasan percakapan lama per user
create table if not exists public.user_memories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  summary text not null default '',
  facts jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists user_memories_user_idx
  on public.user_memories (user_id);

-- Auto-update kolom updated_at pada user_memories
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_user_memories_updated_at on public.user_memories;
create trigger trg_user_memories_updated_at
  before update on public.user_memories
  for each row execute function public.set_updated_at();

-- 3. Row Level Security (RLS) ketat per akun (auth.uid() = user_id)
alter table public.messages enable row level security;
alter table public.user_memories enable row level security;

-- Hapus policy anon lama yang terbuka agar data antar user tidak bisa saling dibaca
drop policy if exists "anon can read messages" on public.messages;
drop policy if exists "anon can insert messages" on public.messages;

drop policy if exists "users can read own messages" on public.messages;
create policy "users can read own messages"
  on public.messages for select to authenticated
  using (auth.uid() = user_id);

drop policy if exists "users can insert own messages" on public.messages;
create policy "users can insert own messages"
  on public.messages for insert to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "users can read own memories" on public.user_memories;
create policy "users can read own memories"
  on public.user_memories for select to authenticated
  using (auth.uid() = user_id);

drop policy if exists "users can insert own memories" on public.user_memories;
create policy "users can insert own memories"
  on public.user_memories for insert to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "users can update own memories" on public.user_memories;
create policy "users can update own memories"
  on public.user_memories for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- 4. Hak akses tabel (cabut akses anon, berikan hanya ke authenticated)
revoke select, insert, update, delete on public.messages from anon;
revoke select, insert, update, delete on public.user_memories from anon;

grant usage on schema public to authenticated;
grant select, insert on public.messages to authenticated;
grant select, insert, update on public.user_memories to authenticated;
grant usage, select on all sequences in schema public to authenticated;

-- 5. Muat ulang schema cache PostgREST
notify pgrst, 'reload schema';

-- 6. Verifikasi: harus menampilkan authenticated (SELECT/INSERT pada messages, SELECT/INSERT/UPDATE pada user_memories)
select table_name, grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public'
  and table_name in ('messages', 'user_memories')
  and grantee in ('anon', 'authenticated')
order by table_name, grantee, privilege_type;
