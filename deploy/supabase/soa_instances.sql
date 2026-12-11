-- soa_instances — one row per SoA-Web install, owned by the account that
-- signed in on that desktop. Run once in the Supabase SQL editor of YOUR
-- project (Dashboard → SQL → New query → paste → Run). See docs/cloud-account.md.
--
-- Lifted from an earlier app's per-user state table: one row per identity, Row-Level Security
-- as the boundary. The anon key is public; these four policies are the wall.

create table if not exists public.soa_instances (
    install_id        text primary key,
    user_id           uuid not null references auth.users (id) on delete cascade,
    host              text,
    agent             text not null default 'soa-web',
    version           text,
    public_url        text,
    lan_urls          jsonb not null default '[]'::jsonb,
    pair_token        text,
    password_required boolean not null default false,
    state             jsonb not null default '{}'::jsonb,
    updated_at        timestamptz not null default now()
);

create index if not exists soa_instances_user_id_idx on public.soa_instances (user_id, updated_at desc);

alter table public.soa_instances enable row level security;

-- A signed-in client sees only its own account's installs.
drop policy if exists "own rows select" on public.soa_instances;
create policy "own rows select" on public.soa_instances
    for select using (auth.uid() = user_id);

-- A row can only be created against the caller's own id.
drop policy if exists "own rows insert" on public.soa_instances;
create policy "own rows insert" on public.soa_instances
    for insert with check (auth.uid() = user_id);

-- Both USING and WITH CHECK: one without the other lets a row be moved to
-- another user.
drop policy if exists "own rows update" on public.soa_instances;
create policy "own rows update" on public.soa_instances
    for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Sign-out on the desktop deletes its own row.
drop policy if exists "own rows delete" on public.soa_instances;
create policy "own rows delete" on public.soa_instances
    for delete using (auth.uid() = user_id);

-- No anonymous / public policy exists on purpose: nothing in this table is
-- ever shared beyond the account that wrote it.

-- Optional hygiene: drop installs nobody has heard from in 90 days.
-- select cron.schedule('soa-instances-reap', '0 4 * * *',
--   $$delete from public.soa_instances where updated_at < now() - interval '90 days'$$);
