-- Skema Supabase untuk Aira. Aman dijalankan berulang kali (idempotent).
-- Jalankan seluruhnya di SQL Editor project yang sama dengan SUPABASE_URL.

-- 1. Tabel
create table if not exists public.messages (
  id bigint generated always as identity primary key,
  session_id text not null,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  created_at timestamptz not null default now()
);

create index if not exists messages_session_created_idx
  on public.messages (session_id, created_at);

-- 2. Row Level Security + policy untuk role anon
alter table public.messages enable row level security;

drop policy if exists "anon can read messages" on public.messages;
create policy "anon can read messages"
  on public.messages for select to anon using (true);

drop policy if exists "anon can insert messages" on public.messages;
create policy "anon can insert messages"
  on public.messages for insert to anon with check (true);

-- 3. Hak akses tabel (RLS policy saja tidak cukup)
grant usage on schema public to anon;
grant select, insert on public.messages to anon;
grant usage, select on all sequences in schema public to anon;

-- 4. Muat ulang schema cache PostgREST
notify pgrst, 'reload schema';

-- 5. Verifikasi: hasilnya harus memuat anon dengan INSERT dan SELECT
select grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public' and table_name = 'messages' and grantee = 'anon'
order by privilege_type;
