-- Command idempotency, payload whitelist, clue_shared events, and solo seed.
-- Adds a new migration rather than editing the already-applied RLS spike file.

alter table public.players alter column user_id drop not null;

alter table public.events add column idempotency_key text;

alter table public.events
  add constraint events_idempotency_key_not_blank
  check (idempotency_key is null or length(btrim(idempotency_key)) > 0);

alter table public.events
  add constraint events_room_idempotency_key_key
  unique (room_id, idempotency_key);

create or replace function public.share_clue(p_clue_id bigint)
returns setof public.clues
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_room_id bigint;
  v_role text;
  v_seq bigint;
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

    select e.seq into v_seq
    from public.events e
    where e.room_id = v_room_id
    order by e.seq desc
    limit 1;

    v_seq := coalesce(v_seq, 0) + 1;

    insert into public.events (room_id, seq, type, actor_role, payload)
    values (
      v_room_id,
      v_seq,
      'clue_shared',
      v_role,
      jsonb_build_object('clue_id', p_clue_id)
    );
  end if;

  return next v_clue;
  return;
end;
$$;

revoke all on function public.share_clue(bigint) from public, anon, authenticated;
grant execute on function public.share_clue(bigint) to authenticated;

drop function public.submit_command(bigint, text, jsonb);

create function public.submit_command(
  p_room_id bigint,
  p_type text,
  p_idempotency_key text,
  p_payload jsonb default '{}'::jsonb
)
returns setof public.events
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_room public.rooms%rowtype;
  v_role text;
  v_allowed_keys text[];
  v_seq bigint;
  v_event public.events%rowtype;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  if p_idempotency_key is null or length(btrim(p_idempotency_key)) = 0 then
    raise exception 'idempotency key is required' using errcode = '22023';
  end if;

  if p_type is null or p_type not in ('rollback', 'restart', 'scale') then
    raise exception 'unsupported command type: %', coalesce(p_type, '<null>')
      using errcode = '22023';
  end if;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'payload must be a JSON object' using errcode = '22023';
  end if;

  if p_type = 'scale' then
    v_allowed_keys := array['replicas']::text[];
  else
    v_allowed_keys := array[]::text[];
  end if;

  if exists (
    select 1
    from jsonb_object_keys(p_payload) as k(key)
    where not (k.key = any (v_allowed_keys))
  ) then
    raise exception 'payload contains keys not allowed for %', p_type
      using errcode = '22023';
  end if;

  select * into v_room
  from public.rooms r
  where r.id = p_room_id
  for update;

  if not found then
    raise exception 'room not found' using errcode = 'P0002';
  end if;

  if v_room.status <> 'running' then
    raise exception 'room is not running (status=%)', v_room.status
      using errcode = '55000';
  end if;

  select p.role into v_role
  from public.players p
  where p.room_id = p_room_id
    and p.user_id = v_uid;

  if v_role is null then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;

  select * into v_event
  from public.events e
  where e.room_id = p_room_id
    and e.idempotency_key = p_idempotency_key;

  if found then
    return next v_event;
    return;
  end if;

  select e.seq into v_seq
  from public.events e
  where e.room_id = p_room_id
  order by e.seq desc
  limit 1;

  v_seq := coalesce(v_seq, 0) + 1;

  insert into public.events (room_id, seq, type, actor_role, payload, idempotency_key)
  values (p_room_id, v_seq, p_type, v_role, p_payload, p_idempotency_key)
  returning * into v_event;

  update public.rooms r
  set state_version = r.state_version + 1
  where r.id = p_room_id;

  return next v_event;
  return;
end;
$$;

revoke all on function public.submit_command(bigint, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.submit_command(bigint, text, text, jsonb)
  to authenticated;

create function public.create_solo_room(p_user_id text)
returns setof public.rooms
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_started_at timestamptz := now();
  v_time_scale numeric := 8;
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

  if not exists (select 1 from auth."user" u where u.id = v_uid) then
    raise exception 'authenticated user not found' using errcode = '42501';
  end if;

  v_display_name := coalesce(nullif((select auth.jwt() ->> 'name'), ''), 'Solo Player');

  loop
    v_code := 'SOLO-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));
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
        'solo',
        'running',
        v_time_scale,
        v_started_at,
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
  values (v_room.id, p_user_id, 'infra', v_display_name);

  insert into public.players (room_id, user_id, role, display_name)
  values
    (v_room.id, null, 'app', 'Bot App'),
    (v_room.id, null, 'support', 'Bot Support');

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
    v_started_at + make_interval(
      secs => c.reveal_offset_seconds::double precision / v_time_scale::double precision
    )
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

revoke all on function public.create_solo_room(text)
  from public, anon, authenticated;
grant execute on function public.create_solo_room(text)
  to authenticated;
