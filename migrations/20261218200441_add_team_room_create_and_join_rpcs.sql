-- Three-player rooms: create/join RPCs and role uniqueness per room.

alter table public.players
  add constraint players_room_id_role_key unique (room_id, role);

create function public.create_room(
  p_user_id text,
  p_role text
)
returns setof public.rooms
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_code text;
  v_display_name text;
  v_room public.rooms%rowtype;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  if p_user_id is null or p_user_id <> v_uid then
    raise exception 'p_user_id must match the authenticated user' using errcode = '42501';
  end if;

  if p_role is null or p_role not in ('infra', 'app', 'support') then
    raise exception 'invalid role: %', coalesce(p_role, '<null>') using errcode = '22023';
  end if;

  if not exists (select 1 from auth."user" u where u.id = v_uid) then
    raise exception 'authenticated user not found' using errcode = '42501';
  end if;

  v_display_name := coalesce(nullif((select auth.jwt() ->> 'name'), ''), 'Player');

  loop
    v_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    begin
      insert into public.rooms (
        code,
        scenario_id,
        status,
        time_scale,
        started_at,
        ended_at,
        state_version
      )
      values (
        v_code,
        'team',
        'waiting',
        1,
        null,
        null,
        0
      )
      returning * into v_room;
      exit;
    exception when unique_violation then
      null;
    end;
  end loop;

  insert into public.players (room_id, user_id, role, display_name)
  values (v_room.id, p_user_id, p_role, v_display_name);

  insert into public.clues (
    room_id,
    role,
    title,
    body,
    reveal_offset_seconds,
    revealed_at
  )
  select
    v_room.id,
    c.role,
    c.title,
    c.body,
    c.reveal_offset_seconds,
    null
  from (values
    ('infra', 'Solo Infra 1', 'Immediate infrastructure clue for the solo room.', 0),
    ('infra', 'Solo Infra 2', 'Delayed infrastructure clue for the solo room.', 480),
    ('app', 'Solo App 1', 'Immediate application clue for the solo room.', 0),
    ('app', 'Solo App 2', 'Delayed application clue for the solo room.', 800),
    ('support', 'Solo Support 1', 'Immediate support clue for the solo room.', 0),
    ('support', 'Solo Support 2', 'Delayed support clue for the solo room.', 1600)
  ) as c(role, title, body, reveal_offset_seconds);

  return next v_room;
  return;
end;
$$;

revoke all on function public.create_room(text, text)
  from public, anon, authenticated;
grant execute on function public.create_room(text, text)
  to authenticated;

create function public.join_room(
  p_code text,
  p_user_id text,
  p_role text
)
returns setof public.rooms
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_code text;
  v_display_name text;
  v_room public.rooms%rowtype;
  v_started_at timestamptz;
  v_player_count integer;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  if p_user_id is null or p_user_id <> v_uid then
    raise exception 'p_user_id must match the authenticated user' using errcode = '42501';
  end if;

  if p_role is null or p_role not in ('infra', 'app', 'support') then
    raise exception 'invalid role: %', coalesce(p_role, '<null>') using errcode = '22023';
  end if;

  if not exists (select 1 from auth."user" u where u.id = v_uid) then
    raise exception 'authenticated user not found' using errcode = '42501';
  end if;

  v_code := upper(btrim(coalesce(p_code, '')));

  if length(v_code) = 0 then
    raise exception 'room code is required' using errcode = '22023';
  end if;

  select * into v_room
  from public.rooms r
  where r.code = v_code
  for update;

  if not found then
    raise exception 'room not found' using errcode = 'P0002';
  end if;

  if v_room.scenario_id <> 'team' then
    raise exception 'room is not a team room' using errcode = '42501';
  end if;

  if v_room.status <> 'waiting' then
    raise exception 'room is not accepting players' using errcode = '55000';
  end if;

  if exists (
    select 1
    from public.players p
    where p.room_id = v_room.id
      and p.user_id = v_uid
  ) then
    raise exception 'already joined this room' using errcode = '23505';
  end if;

  if exists (
    select 1
    from public.players p
    where p.room_id = v_room.id
      and p.role = p_role
  ) then
    raise exception 'role already taken: %', p_role using errcode = '23505';
  end if;

  v_display_name := coalesce(nullif((select auth.jwt() ->> 'name'), ''), 'Player');

  insert into public.players (room_id, user_id, role, display_name)
  values (v_room.id, p_user_id, p_role, v_display_name);

  select count(*) into v_player_count
  from public.players p
  where p.room_id = v_room.id;

  if v_player_count >= 3 then
    v_started_at := now();

    update public.rooms r
    set status = 'running', started_at = v_started_at
    where r.id = v_room.id
    returning * into v_room;

    update public.clues c
    set revealed_at = v_started_at + make_interval(
      secs => c.reveal_offset_seconds::double precision / v_room.time_scale::double precision
    )
    where c.room_id = v_room.id
      and c.revealed_at is null;
  end if;

  return next v_room;
  return;
end;
$$;

revoke all on function public.join_room(text, text, text)
  from public, anon, authenticated;
grant execute on function public.join_room(text, text, text)
  to authenticated;
