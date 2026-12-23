\set ON_ERROR_STOP on
begin;
create role anon;
create role authenticated;
create schema auth;
create function auth.uid() returns uuid language sql as $$select '11111111-1111-1111-1111-111111111111'::uuid$$;
create table public.profiles(id uuid primary key,country text,headline text,summary text,status text,completed_at timestamptz,share_token text,raw_cv_text text);
create table public.profile_skills(profile_id uuid,name text check(name<>'FAIL'));
create table public.profile_experience(profile_id uuid,title text,company text,start_date text,end_date text,description text,position int);
create table public.profile_versions(profile_id uuid, version_number int, prompt_version text,model text,headline text,summary text,skills jsonb,experience jsonb,ats_score int,ats_breakdown jsonb,improvements jsonb,is_selected boolean);
\ir ../../supabase/migrations/20261220030000_manual_profile.sql
insert into public.profiles(id,raw_cv_text) values(auth.uid(),'preserve');
select public.save_manual_profile('{"headline":"first","skills":["SQL"],"experience":[]}');
do $$begin
 begin
 perform public.save_manual_profile('{"headline":"second","skills":["FAIL"],"experience":[]}');
 raise exception 'expected failure';
 exception when check_violation then null; end;
 if not exists(select from public.profiles where raw_cv_text='preserve' and headline='first') or not exists(select from public.profile_skills where name='SQL') or (select count(*) from public.profile_versions)<>1 then raise exception 'not atomic';end if;
end$$;
rollback;
