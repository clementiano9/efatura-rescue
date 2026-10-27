create table merchants (
  nif text primary key check (nif ~ '^[0-9]{9}$'),
  name text not null default '',
  caes text[] not null default '{}',
  activity text not null default '',
  fetched_at timestamptz not null
);

create table nif_queue (
  nif text primary key check (nif ~ '^[0-9]{9}$'),
  enqueued_at timestamptz not null,
  attempts int not null default 0,
  next_attempt_at timestamptz not null
);
create index nif_queue_order on nif_queue (enqueued_at, nif);

create table nif_calls (
  at timestamptz primary key
);

create table jev_cache (
  request_hash text primary key check (request_hash ~ '^[0-9a-f]{64}$'),
  answers jsonb not null,
  created_at timestamptz not null
);

create table daily_salt (
  day date primary key,
  salt text not null
);

create table install_usage (
  day date not null,
  install_key text not null,
  count int not null default 0,
  primary key (day, install_key)
);

create table daily_spend (
  day date primary key,
  calls int not null default 0,
  cost_eur numeric(12, 6) not null default 0
);

create table flags (
  id smallint primary key default 1 check (id = 1),
  decide boolean not null default true,
  autofill boolean not null default true,
  message jsonb
);
insert into flags (id) values (1);

create table event_totals (
  day date not null,
  metric text not null,
  count bigint not null default 0,
  primary key (day, metric)
);

alter table merchants enable row level security;
alter table nif_queue enable row level security;
alter table nif_calls enable row level security;
alter table jev_cache enable row level security;
alter table daily_salt enable row level security;
alter table install_usage enable row level security;
alter table daily_spend enable row level security;
alter table flags enable row level security;
alter table event_totals enable row level security;
