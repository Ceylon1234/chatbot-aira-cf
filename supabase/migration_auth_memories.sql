-- Migrasi Aman Aira: Upgrade dari mode session_id publik ke Supabase Auth + user_memories
-- Tidak menghapus data lama pada public.messages (baris lama tetap tersimpan dengan user_id = null).
-- Aman dijalankan berulang kali (idempotent) di SQL Editor Supabase.

begin;

create extension if not exists pgcrypto;

-- 1. Tambahkan kolom user_id ke tabel messages yang sudah ada
alter table public.messages
  add column if not exists user_id uuid references auth.users(id) on delete cascade;

create index if not exists messages_user_created_idx
  on public.messages (user_id, created_at);

create index if not exists messages_session_created_idx
  on public.messages (session_id, created_at);

-- 2. Buat tabel cadangan memori jangka panjang & ringkasan percakapan lama per user
create table if not exists public.user_memories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  summary text not null default '',
  facts jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists user_memories_user_idx
  on public.user_memories (user_id);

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

-- 3. Aktifkan RLS ketat berbasis auth.uid() = user_id
alter table public.messages enable row level security;
alter table public.user_memories enable row level security;

-- Cabut policy lama yang terbuka untuk role anon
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

-- 4. Perbarui hak akses tabel
revoke select, insert, update, delete on public.messages from anon;
revoke select, insert, update, delete on public.user_memories from anon;

grant usage on schema public to authenticated;
grant select, insert on public.messages to authenticated;
grant select, insert, update on public.user_memories to authenticated;
grant usage, select on all sequences in schema public to authenticated;

commit;

notify pgrst, 'reload schema';

-- (OPSIONAL) Klaim riwayat lama (user_id is null) ke akunmu sendiri setelah Daftar/Login.
-- Ganti 'email-kamu@contoh.com' lalu jalankan baris ini secara manual bila ingin mengaitkan data lama:
--
-- update public.messages
-- set user_id = (select id from auth.users where email = 'email-kamu@contoh.com' limit 1)
-- where user_id is null;

-- Cek ringkasan data lama & baru:
select
  count(*) filter (where user_id is null) as legacy_rows_without_owner,
  count(*) filter (where user_id is not null) as authenticated_rows
from public.messages;
