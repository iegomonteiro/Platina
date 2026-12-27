-- beaten: diário de jogos por conta (mesmo projeto Supabase do CENA/chorus, tabelas próprias)
-- Sem conexão com qualquer plataforma: tudo manual, catálogo só para capa/ano/gêneros.
create extension if not exists pgcrypto;

create table if not exists public.beaten_entries (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  game_key text not null,
  title text not null default '',
  cover_url text not null default '',
  backdrop_url text not null default '',
  release_year int,
  genres text[] not null default '{}',
  platforms text[] not null default '{}',
  developer text not null default '',
  description text not null default '',
  status text not null default 'backlog'
    check (status in ('jogando','backlog','quero','zerado','abandonado')),
  rating numeric(3,1) check (rating is null or (rating >= 0.5 and rating <= 10)),
  review text not null default '',
  played_where text not null default '',
  hours numeric(8,1) check (hours is null or hours >= 0),
  diary_date date,
  date_precision text not null default 'dia'
    check (date_precision in ('dia','mes','ano')),
  favorite boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, game_key)
);

create table if not exists public.beaten_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  entry_id uuid not null references public.beaten_entries(id) on delete cascade,
  session_date date,
  date_precision text not null default 'dia'
    check (date_precision in ('dia','mes','ano')),
  hours numeric(8,1) check (hours is null or hours >= 0),
  note text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists public.beaten_lists (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null default '',
  description text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists public.beaten_list_items (
  user_id uuid not null references auth.users(id) on delete cascade,
  list_id uuid not null references public.beaten_lists(id) on delete cascade,
  game_key text not null,
  title text not null default '',
  cover_url text not null default '',
  release_year int,
  position int not null default 0,
  created_at timestamptz not null default now(),
  primary key (list_id, game_key)
);

create table if not exists public.beaten_profile (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '',
  username text not null default '',
  bio text not null default '',
  avatar_url text not null default '',
  banner_url text not null default '',
  accent text not null default '',
  updated_at timestamptz not null default now()
);

create table if not exists public.beaten_profile_favorites (
  user_id uuid not null references auth.users(id) on delete cascade,
  slot int not null check (slot >= 0 and slot <= 3),
  game_key text not null,
  title text not null default '',
  cover_url text not null default '',
  primary key (user_id, slot)
);

create table if not exists public.beaten_dismissed (
  user_id uuid not null references auth.users(id) on delete cascade,
  game_key text not null,
  title text not null default '',
  created_at timestamptz not null default now(),
  primary key (user_id, game_key)
);

create index if not exists beaten_entries_user_status on public.beaten_entries(user_id, status);
create index if not exists beaten_sessions_entry on public.beaten_sessions(entry_id);
create index if not exists beaten_list_items_list on public.beaten_list_items(list_id, position);

do $$
declare t text;
begin
  foreach t in array array['beaten_entries','beaten_sessions','beaten_lists','beaten_list_items','beaten_profile','beaten_profile_favorites','beaten_dismissed'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I on public.%I', t||'_dono', t);
    execute format('create policy %I on public.%I for all to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id)', t||'_dono', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;

-- 27/12/2026: conteúdo extra (DLCs, modos, estimativa manual de horas)
create table if not exists public.beaten_extras (
  user_id uuid not null references auth.users(id) on delete cascade,
  game_key text not null,
  kind text not null check (kind in ('dlc','modo','estimativa')),
  name text not null default '',
  status text not null default 'quero' check (status in ('quero','tenho','zerei','nao')),
  hours_main numeric(8,1), hours_extra numeric(8,1), hours_comp numeric(8,1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, game_key, kind, name)
);
alter table public.beaten_extras enable row level security;
drop policy if exists beaten_extras_dono on public.beaten_extras;
create policy beaten_extras_dono on public.beaten_extras for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
revoke all on public.beaten_extras from anon;
grant select, insert, update, delete on public.beaten_extras to authenticated;

-- 27/12/2026: plataformas do perfil (símbolos abaixo da bio)
alter table public.beaten_profile add column if not exists plataformas text[] not null default '{}';
alter table public.beaten_profile add column if not exists pc_config jsonb not null default '{}'::jsonb;
