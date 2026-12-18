-- FogDrill RLS spike: rooms, players, role-scoped clues, append-only events,
-- and the share_clue / submit_command RPCs.

create schema private;

revoke all on schema private from public;
grant usage on schema private to authenticated;

create table public.rooms (
  id           bigint generated always as identity primary key,
  code         text not null unique check (length(btrim(code)) > 0),
  scenario_id  text not null,
  status       text not null default 'lobby',
  time_scale   numeric not null default 1 check (time_scale > 0),
  started_at   timestamptz,
  ended_at     timestamptz,
  state_version bigint not null default 0 check (state_version >= 0),
  constraint rooms_time_order check (ended_at is null or started_at is null or ended_at >= started_at)
);

create table public.players (
  id           bigint generated always as identity primary key,
  room_id      bigint not null references public.rooms(id) on delete cascade,
  user_id      text not null default auth.uid() references auth."user"(id) on delete cascade,
  role         text not null check (role in ('infra', 'app', 'support')),
  display_name text not null default coalesce(auth.jwt() ->> 'name', ''),
  unique (room_id, user_id)
);

create index players_user_idx on public.players (user_id);

create table public.clues (
  id                    bigint generated always as identity primary key,
  room_id               bigint not null references public.rooms(id) on delete cascade,
  role                  text not null check (role in ('infra', 'app', 'support')),
  title                 text not null,
  body                  text not null,
  reveal_offset_seconds integer not null check (reveal_offset_seconds >= 0),
  revealed_at           timestamptz,
  shared_at             timestamptz,
  shared_by             text
);

create index clues_room_reveal_idx on public.clues (room_id, revealed_at);
create index clues_shared_by_idx on public.clues (shared_by) where shared_by is not null;

create table public.events (
  id         bigint generated always as identity primary key,
  room_id    bigint not null references public.rooms(id) on delete cascade,
  seq        bigint not null check (seq > 0),
  type       text not null,
  actor_role text not null check (actor_role in ('infra', 'app', 'support')),
  payload    jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object'),
  created_at timestamptz not null default now(),
  unique (room_id, seq)
);

alter table public.rooms enable row level security;
alter table public.players enable row level security;
alter table public.clues enable row level security;
alter table public.events enable row level security;

create function private.is_room_member(p_room_id bigint)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.players p
    where p.room_id = p_room_id
      and p.user_id = (select auth.uid())
  );
$$;

create function private.current_player_role(p_room_id bigint)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select p.role
  from public.players p
  where p.room_id = p_room_id
    and p.user_id = (select auth.uid())
  limit 1;
$$;

revoke all on function private.is_room_member(bigint) from public, anon, authenticated;
revoke all on function private.current_player_role(bigint) from public, anon, authenticated;
grant execute on function private.is_room_member(bigint) to authenticated;
grant execute on function private.current_player_role(bigint) to authenticated;

create function private.guard_player_immutable_fields()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.id is distinct from old.id
     or new.room_id is distinct from old.room_id
     or new.user_id is distinct from old.user_id
     or new.role is distinct from old.role then
    raise exception 'players.id, room_id, user_id and role are immutable'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function private.guard_player_immutable_fields() from public, anon, authenticated;

create trigger players_guard_immutable_fields
before update on public.players
for each row execute function private.guard_player_immutable_fields();

create function private.guard_clue_share_fields()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (new.shared_at is distinct from old.shared_at or new.shared_by is distinct from old.shared_by)
     and coalesce(current_setting('app.share_clue', true), '') <> 'on' then
    raise exception 'clues.shared_at and clues.shared_by can only be changed by share_clue'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function private.guard_clue_share_fields() from public, anon, authenticated;

create trigger clues_guard_share_fields
before update on public.clues
for each row execute function private.guard_clue_share_fields();

create function private.guard_event_append_only()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'events is append-only: UPDATE is not allowed' using errcode = '42501';
  end if;
  if tg_op = 'DELETE' and current_user in ('anon', 'authenticated') then
    raise exception 'events is append-only: DELETE is not allowed' using errcode = '42501';
  end if;
  return old;
end;
$$;

revoke all on function private.guard_event_append_only() from public, anon, authenticated;

create trigger events_guard_append_only
before update or delete on public.events
for each row execute function private.guard_event_append_only();

-- Only the room's own players can see the room.
create policy rooms_select_member on public.rooms
for select to authenticated
using (private.is_room_member(id));

-- Players in the same room can see each other. Direct insert is intentionally
-- not granted: membership is provisioned by trusted server/admin code.
create policy players_select_room_member on public.players
for select to authenticated
using (private.is_room_member(room_id));

create policy players_update_own_display_name on public.players
for update to authenticated
using (user_id = (select auth.uid()))
with check (user_id = (select auth.uid()));

-- A clue is visible only after reveal time, and only to the matching role or
-- once it has been shared.
create policy clues_select_revealed_role_or_shared on public.clues
for select to authenticated
using (
  private.is_room_member(room_id)
  and revealed_at is not null
  and revealed_at <= now()
  and (
    role = private.current_player_role(room_id)
    or shared_at is not null
  )
);

-- Room members can read the append-only event log; writes go through RPCs.
create policy events_select_room_member on public.events
for select to authenticated
using (private.is_room_member(room_id));

revoke all on public.rooms from anon, authenticated;
revoke all on public.players from anon, authenticated;
revoke all on public.clues from anon, authenticated;
revoke all on public.events from anon, authenticated;

grant select on public.rooms to authenticated;
grant select on public.players to authenticated;
grant update (display_name) on public.players to authenticated;
grant select on public.clues to authenticated;
grant select on public.events to authenticated;

create function public.share_clue(p_clue_id bigint)
returns setof public.clues
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_room_id bigint;
  v_role text;
  v_clue public.clues%rowtype;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  select c.room_id into v_room_id
  from public.clues c
  where c.id = p_clue_id;

  if v_room_id is null then
    raise exception 'clue not found or not accessible' using errcode = '42501';
  end if;

  -- Same lock order as submit_command: room first, then clue.
  perform 1
  from public.rooms r
  where r.id = v_room_id
  for update;

  if not found then
    raise exception 'room not found' using errcode = 'P0002';
  end if;

  select p.role into v_role
  from public.players p
  where p.room_id = v_room_id
    and p.user_id = v_uid;

  if v_role is null then
    raise exception 'clue not found or not accessible' using errcode = '42501';
  end if;

  select * into v_clue
  from public.clues c
  where c.id = p_clue_id
  for update;

  if not found then
    raise exception 'clue not found or not accessible' using errcode = '42501';
  end if;

  if v_clue.revealed_at is null or v_clue.revealed_at > now() then
    raise exception 'clue is not revealed yet' using errcode = 'P0001';
  end if;

  if v_clue.role <> v_role and v_clue.shared_at is null then
    raise exception 'clue not found or not accessible' using errcode = '42501';
  end if;

  if v_clue.shared_at is null then
    perform set_config('app.share_clue', 'on', true);
    update public.clues c
    set shared_at = now(), shared_by = v_uid
    where c.id = p_clue_id
    returning * into v_clue;
    perform set_config('app.share_clue', 'off', true);
  end if;

  return next v_clue;
  return;
end;
$$;

revoke all on function public.share_clue(bigint) from public, anon, authenticated;
grant execute on function public.share_clue(bigint) to authenticated;

create function public.submit_command(
  p_room_id bigint,
  p_type text,
  p_payload jsonb default '{}'::jsonb
)
returns setof public.events
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_role text;
  v_seq bigint;
  v_event public.events%rowtype;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  if p_type is null or p_type not in ('rollback', 'restart', 'scale') then
    raise exception 'unsupported command type: %', coalesce(p_type, '<null>')
      using errcode = '22023';
  end if;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'payload must be a JSON object' using errcode = '22023';
  end if;

  -- Serializes every command for this room and protects seq allocation.
  perform 1
  from public.rooms r
  where r.id = p_room_id
  for update;

  if not found then
    raise exception 'room not found' using errcode = 'P0002';
  end if;

  select p.role into v_role
  from public.players p
  where p.room_id = p_room_id
    and p.user_id = v_uid;

  if v_role is null then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;

  select e.seq into v_seq
  from public.events e
  where e.room_id = p_room_id
  order by e.seq desc
  limit 1;

  v_seq := coalesce(v_seq, 0) + 1;

  insert into public.events (room_id, seq, type, actor_role, payload)
  values (p_room_id, v_seq, p_type, v_role, p_payload)
  returning * into v_event;

  update public.rooms r
  set state_version = r.state_version + 1
  where r.id = p_room_id;

  return next v_event;
  return;
end;
$$;

revoke all on function public.submit_command(bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.submit_command(bigint, text, jsonb) to authenticated;
