-- Server-side bot sharing for solo drills. Bots have no auth session, so the
-- human room member calls this RPC while polling; the server enforces the
-- 15s/30s schedule and writes the real clue_shared rows/events.

create function public.run_solo_bot_shares(p_room_id bigint)
returns setof public.clues
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_room public.rooms%rowtype;
  v_due record;
  v_clue public.clues%rowtype;
  v_seq bigint;
  v_shared_at timestamptz;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  select * into v_room
  from public.rooms r
  where r.id = p_room_id
  for update;

  if not found then
    raise exception 'room not found' using errcode = 'P0002';
  end if;

  if v_room.scenario_id <> 'solo' then
    raise exception 'bot sharing is only available for solo rooms' using errcode = '42501';
  end if;

  if not exists (
    select 1
    from public.players p
    where p.room_id = p_room_id
      and p.user_id = v_uid
  ) then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;

  if v_room.status <> 'running' or v_room.started_at is null then
    return;
  end if;

  perform set_config('app.share_clue', 'on', true);

  for v_due in
    select c.id, c.role
    from public.clues c
    where c.room_id = p_room_id
      and c.role in ('app', 'support')
      and c.shared_at is null
      and c.revealed_at is not null
      and c.revealed_at <= now()
      and (
        (c.role = 'app' and now() >= v_room.started_at + interval '15 seconds')
        or
        (c.role = 'support' and now() >= v_room.started_at + interval '30 seconds')
      )
    order by c.id
  loop
    v_shared_at := now();

    update public.clues c
    set shared_at = v_shared_at, shared_by = 'bot:' || v_due.role
    where c.id = v_due.id
    returning * into v_clue;

    select e.seq into v_seq
    from public.events e
    where e.room_id = p_room_id
    order by e.seq desc
    limit 1;

    v_seq := coalesce(v_seq, 0) + 1;

    insert into public.events (room_id, seq, type, actor_role, payload)
    values (
      p_room_id,
      v_seq,
      'clue_shared',
      v_due.role,
      jsonb_build_object('clue_id', v_due.id)
    );

    return next v_clue;
  end loop;

  perform set_config('app.share_clue', 'off', true);
  return;
end;
$$;

revoke all on function public.run_solo_bot_shares(bigint)
  from public, anon, authenticated;
grant execute on function public.run_solo_bot_shares(bigint)
  to authenticated;
