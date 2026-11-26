create table if not exists unlocks (
  code_hash text primary key check (code_hash ~ '^[0-9a-f]{64}$'),
  season text not null check (season ~ '^[0-9]{4}$'),
  activations int not null default 0,
  stripe_session_id text not null default '',
  status text not null default 'pending' check (status in ('pending', 'paid', 'revoked', 'failed')),
  created_at timestamptz not null,
  paid_at timestamptz
);
create index if not exists unlocks_paid_at on unlocks (paid_at) where paid_at is not null;

create table if not exists pay_daily (
  day date primary key,
  paid int not null default 0,
  recovery_succeeded int not null default 0,
  sales_cents bigint not null default 0,
  refunds int not null default 0,
  chargebacks int not null default 0,
  mailed boolean not null default false
);

do $$
declare c text;
begin
  for c in select conname from pg_constraint
    where conrelid = 'daily_spend'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%pool%'
  loop
    execute format('alter table daily_spend drop constraint %I', c);
  end loop;
end $$;
alter table daily_spend add constraint daily_spend_pool_check check (pool in ('open', 'known', 'paid'));

alter table unlocks enable row level security;
alter table pay_daily enable row level security;
