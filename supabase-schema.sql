-- Run this ONCE in Supabase: SQL Editor -> New query -> paste -> Run
create table if not exists settings (
  id int primary key default 1,
  data jsonb not null default '{}'::jsonb
);
create table if not exists products (
  id text primary key,
  position int not null default 0,
  data jsonb not null
);
create table if not exists orders (
  id text primary key,
  status text not null default 'PENDING',
  created_at timestamptz not null default now(),
  data jsonb not null
);
create table if not exists notifications (
  id text primary key,
  created_at timestamptz not null default now(),
  data jsonb not null
);
-- Lock tables from the public API; only the server (service key) can use them
alter table settings enable row level security;
alter table products enable row level security;
alter table orders enable row level security;
alter table notifications enable row level security;
