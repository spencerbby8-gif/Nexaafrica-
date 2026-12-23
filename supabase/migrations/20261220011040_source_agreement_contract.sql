-- Existing production column, absent on staging despite its historical ledger.
-- Keep the original measurement contract and refuse conflicting definitions.
set local lock_timeout = '3s';
alter table public.source_intelligence add column if not exists ai_agreement real not null default 0;
do $contract$
begin
  if not exists (select from information_schema.columns where table_schema='public'
    and table_name='source_intelligence' and column_name='ai_agreement'
    and data_type='real' and is_nullable='NO' and column_default='0') then
    raise exception 'Unexpected source_intelligence.ai_agreement contract';
  end if;
end
$contract$;
notify pgrst, 'reload schema';
