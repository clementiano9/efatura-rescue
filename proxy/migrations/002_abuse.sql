alter table daily_spend add column pool text not null default 'open' check (pool in ('open', 'known'));
alter table daily_spend drop constraint daily_spend_pkey;
alter table daily_spend add primary key (day, pool);

alter table nif_queue add column lane text not null default 'known' check (lane in ('known', 'new'));
create index nif_queue_lane_order on nif_queue (lane, enqueued_at, nif);
