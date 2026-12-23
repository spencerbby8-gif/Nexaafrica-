-- No caller-supplied owner. The profile upsert acquires the lock before allocating versions.
create function public.save_manual_profile(doc jsonb) returns void
language plpgsql security invoker set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  next_version integer;
begin
  if owner_id is null or doc is null or octet_length(doc::text)>100000 or
    jsonb_typeof(doc->'skills') is distinct from 'array' or jsonb_typeof(doc->'experience') is distinct from 'array' or
    jsonb_array_length(doc->'skills')>30 or jsonb_array_length(doc->'experience')>12 then
    raise exception 'invalid profile';
  end if;
  insert into public.profiles(id,country,headline,summary,status,completed_at,share_token)
  values(owner_id,doc->>'country',doc->>'headline',doc->>'summary','ready',now(),replace(gen_random_uuid()::text,'-',''))
  on conflict (id) do update set country=excluded.country,headline=excluded.headline,summary=excluded.summary,
    status='ready',completed_at=now(),share_token=coalesce(public.profiles.share_token,excluded.share_token);
  delete from public.profile_skills where profile_id=owner_id;
  insert into public.profile_skills(profile_id,name) select distinct owner_id,btrim(skill)
    from jsonb_array_elements_text(doc->'skills') as skill where btrim(skill)<>'';
  delete from public.profile_experience where profile_id=owner_id;
  insert into public.profile_experience(profile_id,title,company,start_date,end_date,description,position)
    select owner_id,x->>'title',x->>'company',x->>'start_date',x->>'end_date',x->>'description',n-1
    from jsonb_array_elements(doc->'experience') with ordinality as e(x,n);
  select coalesce(max(version_number),0)+1 into next_version from public.profile_versions where profile_id=owner_id;
  update public.profile_versions set is_selected=false where profile_id=owner_id and is_selected;
  insert into public.profile_versions(profile_id,version_number,prompt_version,model,headline,summary,skills,experience,ats_score,ats_breakdown,improvements,is_selected)
  values(owner_id,next_version,'manual','manual',doc->>'headline',doc->>'summary',doc->'skills',doc->'experience',
    (doc->>'score')::integer,doc->'breakdown',doc->'improvements',true);
end $$;
revoke all on function public.save_manual_profile(jsonb) from public,anon,authenticated;
grant execute on function public.save_manual_profile(jsonb) to authenticated;
