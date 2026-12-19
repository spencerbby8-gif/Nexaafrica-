-- Operator DDL, NOT a deployable migration. Only via stage.py against the pinned staging ref.
begin;
create table public.truth2_runs(id uuid primary key, day date unique default (now() at time zone 'utc')::date, started timestamptz default now(), expires timestamptz default now()+interval '2 hours', closed timestamptz, stats jsonb);
create table public.truth2_profiles(run uuid references truth2_runs, identity text, packet jsonb not null, primary key(run,identity));
create table public.truth2_items(run uuid references truth2_runs, slot int check(slot between 1 and 20), job uuid references jobs, fingerprint text not null, packet jsonb not null, reserved timestamptz, result jsonb, primary key(run,slot), unique(run,job));
create table public.truth2_sources(run uuid references truth2_runs, seq int check(seq between 1 and 200), evidence jsonb not null, primary key(run,seq));
alter table truth2_runs enable row level security;
alter table truth2_profiles enable row level security;
alter table truth2_items enable row level security;
alter table truth2_sources enable row level security;
revoke all on truth2_runs,truth2_profiles,truth2_sources,truth2_items from public,anon,authenticated,service_role;
create function public.truth2_step(p_run uuid,p_slot int,p_result jsonb default null) returns jsonb language plpgsql security definer set search_path='' as $$
declare data jsonb;
begin
 perform 1 from public.truth2_runs where id=p_run and closed is null and day=(now() at time zone 'utc')::date and expires>now() and stats->>'ready'='true' for update;
 if not found then raise exception 'disabled'; end if;
 update public.truth2_items i set reserved=coalesce(reserved,now()),result=p_result from public.jobs j
 where i.run=p_run and i.slot=p_slot and j.id=i.job and j.is_active and j.duplicate_of is null and not j.is_flagged and j.content_hash=i.fingerprint and j.apply_url=i.packet->>'origin' and i.result is null and ((p_result is null and reserved is null and not exists(select from public.truth2_items where run=p_run and reserved is not null and result is null)) or (p_result is not null and reserved is not null)) returning i.packet->'brief' into data;
 if not found then raise exception 'closed, changed, concurrent or replayed'; end if;
 return case when p_result is null then data else 'true'::jsonb end;
end $$;
revoke all on function public.truth2_step(uuid,int,jsonb) from public,anon,authenticated;
grant execute on function public.truth2_step(uuid,int,jsonb) to service_role;
commit;
