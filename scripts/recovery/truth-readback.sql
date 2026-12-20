-- Staging truth2 only. Never grant the Worker access to private table contents.
begin;
create or replace function public.rc_closed_citations(p_run uuid,p_slot integer)
returns integer language sql stable security definer set search_path='' as $$
 select jsonb_array_length(i.result->'claims')
 from public.truth2_items i join public.truth2_runs r on r.id=i.run
 where r.closed is not null and r.id=p_run and i.slot=p_slot and p_slot between 1 and 20
 and i.reserved is not null and i.result->>'status'='private_draft'
 and jsonb_array_length(i.result->'claims') between 2 and 9
 and not exists (
   select from jsonb_array_elements(i.result->'claims') claim
   where coalesce(length(claim->>'text'),0) not between 8 and 420
    or coalesce(jsonb_array_length(claim->'refs'),0)=0
    or exists (select from jsonb_array_elements(claim->'refs') ref
       where not exists (select from jsonb_array_elements(i.packet->'brief') fact
         where fact->0=ref and jsonb_typeof(ref)='number' and length(fact->>1)>0))
 );
$$;
revoke all on function public.rc_closed_citations(uuid,integer) from public,anon,authenticated;
grant execute on function public.rc_closed_citations(uuid,integer) to service_role;
notify pgrst,'reload schema';
commit;
