begin;
alter table public.truth2_items add column editorial jsonb;
create function public.truth2_review() returns jsonb language sql stable security definer set search_path='' as $$
 with latest as (select * from public.truth2_runs where stats->>'ready'='true' order by started desc limit 1)
 select jsonb_build_object('asOf',r.started,'run',r.id,'sources',(select jsonb_object_agg(seq,jsonb_build_object('url',split_part(evidence->>'url','?',1),'at',evidence->>'at','status',evidence->>'status','published',evidence->>'published')) from public.truth2_sources where run=r.id),
 'items',(select jsonb_agg(jsonb_build_object('slot',slot,'title',packet#>>'{snapshot,title}','company',packet#>>'{snapshot,company}','channel',packet->'channel','origin',packet->'origin','geography',packet->'geography','version',packet->'version','refs',packet->'refs','scores',packet->'scores','status',result->'status','editorial',editorial,'current',j.is_active and j.content_hash=i.fingerprint and j.apply_url=i.packet->>'origin' and r.started>now()-interval '24 hours') order by slot) from public.truth2_items i join public.jobs j on j.id=i.job where i.run=r.id)) from latest r;
$$;
revoke all on function public.truth2_review() from public,anon,authenticated;
grant execute on function public.truth2_review() to service_role;
commit;
