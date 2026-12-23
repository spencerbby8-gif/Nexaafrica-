-- Fail on unexpected existing objects. No import from shared guest storage.
create table public.applicant_boards (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  revision integer not null default 1 check (revision > 0),
  board jsonb not null check (
    jsonb_typeof(board) = 'object' and board ?& array['roles','searches'] and
    jsonb_typeof(board->'roles') = 'array' and jsonb_typeof(board->'searches') = 'array' and
    jsonb_array_length(board->'roles') <= 500 and jsonb_array_length(board->'searches') <= 200 and
    octet_length(board::text) <= 1048576
  )
);
alter table public.applicant_boards enable row level security;
alter table public.applicant_boards force row level security;
revoke all on public.applicant_boards from public, anon, authenticated;
grant select, insert, update(board, revision) on public.applicant_boards to authenticated;
create policy own_board on public.applicant_boards to authenticated
  using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id);
