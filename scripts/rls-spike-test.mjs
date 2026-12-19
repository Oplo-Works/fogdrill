#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClient } from '@aws-amplifygen3/backend-client-js'
import { createServerAdmin } from '@aws-amplifygen3/auth-js/server'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let localConfig = null
try {
  localConfig = JSON.parse(fs.readFileSync(path.join(root, 'amplify.local.json'), 'utf8'))
} catch {}

const url = process.env.AMPLIFY_BACKEND_URL || localConfig?.local?.endpoint
const localMode = Boolean(url && /^http:\/\/(localhost|127\.0\.0\.1)(?::|\/|$)/.test(url))
const key = process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY || (localMode ? 'hpk_v1.local' : undefined)

if (!url || !key) {
  console.error('Set AMPLIFY_BACKEND_URL and AMPLIFY_BACKEND_PUBLISHABLE_KEY (local mode uses amplify.local.json and hpk_v1.local).')
  process.exit(2)
}
if (!localMode && !process.env.AWS_REGION && !process.env.AWS_DEFAULT_REGION) {
  console.error('For a deployed backend, set AWS_REGION to the backend region so service_role SigV4 signing works.')
  process.exit(2)
}

const credentials = fromNodeProviderChain()
const admin = createClient(url, { awsCredentialsProvider: credentials })
const adminAuth = createServerAdmin({ baseUrl: `${url}/auth`, awsCredentialsProvider: credentials })
const anon = createClient(url, key)

const rows = (data) => (Array.isArray(data) ? data : data == null ? [] : [data])
const row = (data) => rows(data)[0] ?? null
const errText = (error) => `${error?.code ?? error?.status ?? 'error'}: ${error?.message ?? String(error)}`

async function ok(promise, label) {
  const res = await promise
  if (res?.error) throw new Error(`${label} failed -> ${errText(res.error)}`)
  return res?.data
}

async function expectError(promise, label) {
  const res = await promise
  if (!res?.error) throw new Error(`${label} -> expected an error, got ${JSON.stringify(res?.data)}`)
  return res.error
}

function expectSet(actual, expected, label) {
  const a = [...actual].sort()
  const e = [...expected].sort()
  if (JSON.stringify(a) !== JSON.stringify(e)) {
    throw new Error(`${label} -> expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`)
  }
}

const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const password = `Fogdrill-${suffix}-Aa1!`

const userClients = {}
const userIds = []
const roomIds = []
let keyCounter = 0
const commandKey = (label) => `${label}-${++keyCounter}-${suffix}`

function commandRpc(user, roomId, type, payload = {}, idempotencyKey = commandKey(type)) {
  return user.client.rpc('submit_drill_command', {
    p_room_id: roomId,
    p_type: type,
    p_idempotency_key: idempotencyKey,
    p_payload: payload,
  })
}

async function createTestUser(label) {
  const email = `fogdrill-rls-${label}-${suffix}@example.com`
  const client = createClient(url, key)
  const signUp = await client.auth.signUp.email({ email, password, name: `RLS ${label}` })
  if (signUp.error) throw new Error(`signUp ${label} -> ${errText(signUp.error)}`)
  let session = await client.auth.getSession()
  if (session.error) throw new Error(`getSession ${label} -> ${errText(session.error)}`)
  if (!session.data?.session) {
    const signIn = await client.auth.signIn.email({ email, password })
    if (signIn.error) throw new Error(`signIn ${label} -> ${errText(signIn.error)}`)
    session = await client.auth.getSession()
    if (session.error) throw new Error(`getSession after signIn ${label} -> ${errText(session.error)}`)
  }
  const id = session.data?.session?.user?.id
  if (!id) throw new Error(`no signed-in user id for ${label}`)
  userClients[label] = { client, email, id }
  userIds.push(id)
  return userClients[label]
}

const clue = {}
const cases = []

function testCase(kind, name, run) {
  cases.push({ kind, name, run })
}

async function visibleClueTitles(user, roomId) {
  const data = await ok(
    user.client.from('clues').select('id,title,role,shared_at,revealed_at').eq('room_id', roomId),
    `${user.email} clues select`,
  )
  return rows(data).map((c) => c.title)
}

async function eventSeqList(client, roomId) {
  const data = await ok(
    client.from('events').select('id,room_id,seq,type,actor_role,payload,idempotency_key,created_at').eq('room_id', roomId).order('seq'),
    'events select',
  )
  return rows(data)
}

async function playerRole(userId) {
  const data = await ok(
    admin.from('players').select('role').eq('room_id', clue.roomId).eq('user_id', userId),
    'admin player role select',
  )
  return row(data)?.role
}

async function roomStateVersion(roomId) {
  const data = await ok(
    admin.from('rooms').select('state_version').eq('id', roomId),
    'admin room state_version select',
  )
  return Number(row(data)?.state_version)
}

let pendingSharedAt = null

testCase('positive', 'rooms: a member sees their own room', async () => {
  const data = await ok(userClients.a.client.from('rooms').select('id,code'), 'A rooms select')
  const ids = rows(data).map((r) => Number(r.id))
  if (!ids.includes(clue.roomId) || ids.includes(clue.otherRoomId)) {
    throw new Error(`A room ids -> ${JSON.stringify(ids)}`)
  }
  const dRooms = rows(await ok(userClients.d.client.from('rooms').select('id'), 'D rooms select')).map((r) => Number(r.id))
  expectSet(dRooms, [clue.otherRoomId], 'D rooms')
})

testCase('negative', 'rooms: an outsider cannot read another room', async () => {
  const data = await ok(userClients.d.client.from('rooms').select('id').eq('id', clue.roomId), 'D outsider room select')
  expectSet(rows(data).map((r) => Number(r.id)), [], 'D outsider rooms')
})

testCase('positive', 'players: same-room members are visible', async () => {
  const data = await ok(
    userClients.a.client.from('players').select('user_id,role').eq('room_id', clue.roomId),
    'A players select',
  )
  const ids = rows(data).map((p) => p.user_id)
  expectSet(ids, [userClients.a.id, userClients.b.id, userClients.c.id], 'A players')
})

testCase('negative', 'players: an outsider cannot read another room players', async () => {
  const data = await ok(
    userClients.d.client.from('players').select('user_id').eq('room_id', clue.roomId),
    'D outsider players select',
  )
  expectSet(rows(data).map((p) => p.user_id), [], 'D outsider players')
})

testCase('positive', 'players: a member can update only their own display_name', async () => {
  const data = await ok(
    userClients.a.client
      .from('players')
      .update({ display_name: `RLS A ${suffix}` })
      .eq('room_id', clue.roomId)
      .eq('user_id', userClients.a.id)
      .select('display_name'),
    'A display_name update',
  )
  const updated = row(data)
  if (updated?.display_name !== `RLS A ${suffix}`) throw new Error(`display_name -> ${JSON.stringify(updated)}`)
})

testCase('negative', 'players: a member cannot change their role', async () => {
  await expectError(
    userClients.a.client
      .from('players')
      .update({ role: 'app' })
      .eq('room_id', clue.roomId)
      .eq('user_id', userClients.a.id)
      .select('role'),
    'A role update',
  )
  if ((await playerRole(userClients.a.id)) !== 'infra') throw new Error('A role changed')
})

testCase('negative', 'players: an outsider cannot insert a player into another room', async () => {
  await expectError(
    userClients.d.client
      .from('players')
      .insert({ room_id: clue.roomId, user_id: userClients.d.id, role: 'infra', display_name: 'intruder' })
      .select(),
    'D cross-room player insert',
  )
  const data = await ok(
    admin.from('players').select('user_id').eq('room_id', clue.roomId).eq('user_id', userClients.d.id),
    'admin forged player check',
  )
  expectSet(rows(data), [], 'forged player rows')
})

testCase('positive', 'clues: a member sees own role only after reveal time', async () => {
  expectSet(await visibleClueTitles(userClients.a, clue.roomId), ['infra-now'], 'A visible clues')
  expectSet(await visibleClueTitles(userClients.b, clue.roomId), ['app-for-share', 'app-private'], 'B visible clues')
  expectSet(await visibleClueTitles(userClients.c, clue.roomId), ['support-now'], 'C visible clues')
})

testCase('negative', 'clues: an outsider sees no clues in another room', async () => {
  expectSet(await visibleClueTitles(userClients.d, clue.roomId), [], 'D visible clues')
})

testCase('positive', 'clues: share_clue shares a revealed own-role clue', async () => {
  const data = await ok(
    userClients.b.client.rpc('share_clue', { p_clue_id: clue.appForShare }),
    'B share_clue app-for-share',
  )
  const shared = row(data)
  if (!shared?.shared_at || shared.shared_by !== userClients.b.id) {
    throw new Error(`shared row -> ${JSON.stringify(shared)}`)
  }
  pendingSharedAt = shared.shared_at
})

testCase('negative', 'clues: share_clue rejects another role unshared clue', async () => {
  await expectError(
    userClients.b.client.rpc('share_clue', { p_clue_id: clue.infraNow }),
    'B share_clue infra-now',
  )
  const data = await ok(admin.from('clues').select('shared_at,shared_by').eq('id', clue.infraNow), 'admin infra-now select')
  const c = row(data)
  if (c?.shared_at !== null || c?.shared_by !== null) throw new Error(`infra-now changed -> ${JSON.stringify(c)}`)
})

testCase('negative', 'clues: share_clue rejects an unrevealed own-role clue', async () => {
  await expectError(
    userClients.b.client.rpc('share_clue', { p_clue_id: clue.appFuture }),
    'B share_clue app-future',
  )
  const data = await ok(admin.from('clues').select('shared_at').eq('id', clue.appFuture), 'admin app-future select')
  if (row(data)?.shared_at !== null) throw new Error('app-future was shared')
})

testCase('positive', 'clues: share_clue is idempotent for shared_at/shared_by', async () => {
  const data = await ok(
    userClients.b.client.rpc('share_clue', { p_clue_id: clue.appForShare }),
    'B share_clue app-for-share again',
  )
  const shared = row(data)
  if (shared?.shared_at !== pendingSharedAt || shared?.shared_by !== userClients.b.id) {
    throw new Error(`idempotent share -> ${JSON.stringify(shared)}`)
  }
})

testCase('positive', 'clues: share_clue emits clue_shared event without the clue body', async () => {
  const events = await eventSeqList(admin, clue.roomId)
  if (events.length !== 1) throw new Error(`clue_shared event count -> ${events.length}`)
  const ev = events[0]
  if (Number(ev.seq) !== 1 || ev.type !== 'clue_shared' || ev.actor_role !== 'app') {
    throw new Error(`clue_shared event -> ${JSON.stringify(ev)}`)
  }
  const payload = ev.payload ?? {}
  expectSet(Object.keys(payload), ['clue_id'], 'clue_shared payload keys')
  if (Number(payload.clue_id) !== clue.appForShare) throw new Error(`clue_shared payload -> ${JSON.stringify(payload)}`)
  if ('body' in payload || 'title' in payload) throw new Error('clue body leaked into event payload')
})

testCase('positive', 'clues: shared clues become visible to other roles', async () => {
  expectSet(await visibleClueTitles(userClients.a, clue.roomId), ['app-for-share', 'infra-now'], 'A after share')
  expectSet(await visibleClueTitles(userClients.c, clue.roomId), ['app-for-share', 'support-now'], 'C after share')
  expectSet(await visibleClueTitles(userClients.d, clue.roomId), [], 'D after share')
})

testCase('negative', 'clues: direct shared_at/shared_by update is refused', async () => {
  await expectError(
    userClients.a.client
      .from('clues')
      .update({ shared_at: new Date().toISOString(), shared_by: userClients.a.id })
      .eq('id', clue.appPrivate)
      .select(),
    'A forge clue share',
  )
  const data = await ok(admin.from('clues').select('shared_at,shared_by').eq('id', clue.appPrivate), 'admin app-private select')
  const c = row(data)
  if (c?.shared_at !== null || c?.shared_by !== null) throw new Error(`app-private forged -> ${JSON.stringify(c)}`)
})

testCase('negative', 'clues: share_clue requires rooms.status = running', async () => {
  await ok(admin.from('rooms').update({ status: 'lobby' }).eq('id', clue.roomId).select('id'), 'admin room pause for share')
  try {
    await expectError(
      userClients.a.client.rpc('share_clue', { p_clue_id: clue.infraNow }),
      'A share_clue while lobby',
    )
  } finally {
    await ok(admin.from('rooms').update({ status: 'running' }).eq('id', clue.roomId).select('id'), 'admin room resume after share')
  }
  const data = await ok(admin.from('clues').select('shared_at,shared_by').eq('id', clue.infraNow), 'admin infra-now after lobby share')
  const c = row(data)
  if (c?.shared_at !== null || c?.shared_by !== null) throw new Error(`infra-now shared while lobby -> ${JSON.stringify(c)}`)
})

testCase('positive', 'events: a member submits a command and actor_role comes from players', async () => {
  const data = await ok(
    commandRpc(userClients.a, clue.roomId, 'restart', {}, commandKey('restart-a')),
    'A submit_drill_command restart',
  )
  const ev = row(data)
  if (Number(ev?.seq) !== 2 || ev?.type !== 'restart' || ev?.actor_role !== 'infra') {
    throw new Error(`first command event -> ${JSON.stringify(ev)}`)
  }
  if (JSON.stringify(ev?.payload) !== '{}') {
    throw new Error(`empty payload not preserved -> ${JSON.stringify(ev?.payload)}`)
  }
  clue.firstEventId = ev.id
})

testCase('positive', 'events: seq increases across different actor roles', async () => {
  const b = row(await ok(
    commandRpc(userClients.b, clue.roomId, 'rollback', {}, commandKey('rollback-b')),
    'B submit_drill_command rollback',
  ))
  const c = row(await ok(
    commandRpc(userClients.c, clue.roomId, 'scale', { replicas: 2 }, commandKey('scale-c')),
    'C submit_drill_command scale',
  ))
  if (Number(b?.seq) !== 3 || b?.actor_role !== 'app') throw new Error(`B event -> ${JSON.stringify(b)}`)
  if (Number(c?.seq) !== 4 || c?.actor_role !== 'support') throw new Error(`C event -> ${JSON.stringify(c)}`)
  if (Number(c?.payload?.replicas) !== 2) throw new Error(`scale payload -> ${JSON.stringify(c?.payload)}`)
})

testCase('positive', 'events: reusing an idempotency key returns the existing event', async () => {
  const idemKey = `idem-${suffix}`
  const first = row(await ok(
    commandRpc(userClients.a, clue.roomId, 'restart', {}, idemKey),
    'A idempotent first',
  ))
  const second = row(await ok(
    commandRpc(userClients.a, clue.roomId, 'restart', {}, idemKey),
    'A idempotent replay',
  ))
  if (Number(first?.seq) !== 5 || first?.idempotency_key !== idemKey) {
    throw new Error(`idempotent first -> ${JSON.stringify(first)}`)
  }
  if (second?.id !== first?.id || Number(second?.seq) !== Number(first?.seq)) {
    throw new Error(`idempotent replay -> ${JSON.stringify(second)} vs ${JSON.stringify(first)}`)
  }
  if ((await eventSeqList(admin, clue.roomId)).length !== 5) throw new Error('idempotent replay inserted an event')
  if (await roomStateVersion(clue.roomId) !== 4) throw new Error('idempotent replay incremented state_version')
})

testCase('positive', 'events: concurrent commands are serialized by the room lock', async () => {
  const calls = [
    [userClients.a, 'scale'],
    [userClients.b, 'restart'],
    [userClients.c, 'rollback'],
    [userClients.a, 'rollback'],
    [userClients.b, 'scale'],
    [userClients.c, 'restart'],
  ]
  const results = await Promise.all(calls.map(([u, type]) =>
    ok(commandRpc(u, clue.roomId, type, {}, commandKey(`concurrent-${type}`))),
  ))
  const seqs = results.map((r) => Number(row(r)?.seq)).sort((x, y) => x - y)
  expectSet(seqs, [6, 7, 8, 9, 10, 11], 'concurrent seqs')
  if (await roomStateVersion(clue.roomId) !== 10) {
    throw new Error(`state_version -> ${await roomStateVersion(clue.roomId)}`)
  }
})

testCase('negative', 'events: submit_drill_command requires rooms.status = running', async () => {
  await ok(admin.from('rooms').update({ status: 'lobby' }).eq('id', clue.roomId).select('id'), 'admin room pause')
  try {
    await expectError(
      commandRpc(userClients.a, clue.roomId, 'restart', {}, commandKey('not-running')),
      'A command while lobby',
    )
  } finally {
    await ok(admin.from('rooms').update({ status: 'running' }).eq('id', clue.roomId).select('id'), 'admin room resume')
  }
  if ((await eventSeqList(admin, clue.roomId)).length !== 11) throw new Error('event was inserted while not running')
  if (await roomStateVersion(clue.roomId) !== 10) throw new Error('state_version changed while not running')
})

testCase('negative', 'events: invalid command type is refused', async () => {
  await expectError(
    commandRpc(userClients.a, clue.roomId, 'deploy', {}, commandKey('invalid-type')),
    'A invalid command',
  )
  if ((await eventSeqList(admin, clue.roomId)).length !== 11) throw new Error('event was inserted')
})

testCase('negative', 'events: non-member and anon submit_drill_command are refused', async () => {
  await expectError(
    commandRpc(userClients.d, clue.roomId, 'restart', {}, commandKey('nonmember')),
    'D submit_drill_command',
  )
  await expectError(
    anon.rpc('submit_drill_command', {
      p_room_id: clue.roomId,
      p_type: 'restart',
      p_idempotency_key: commandKey('anon'),
      p_payload: {},
    }),
    'anon submit_drill_command',
  )
  if ((await eventSeqList(admin, clue.roomId)).length !== 11) throw new Error('event was inserted')
})

testCase('negative', 'events: non-object payload is refused', async () => {
  await expectError(
    commandRpc(userClients.a, clue.roomId, 'scale', [], commandKey('array-payload')),
    'A array payload',
  )
  if ((await eventSeqList(admin, clue.roomId)).length !== 11) throw new Error('event was inserted')
})

testCase('negative', 'events: payload keys are restricted per command', async () => {
  await expectError(
    commandRpc(userClients.a, clue.roomId, 'scale', { replicas: 2, extra: true }, commandKey('scale-extra')),
    'A scale extra key',
  )
  await expectError(
    commandRpc(userClients.a, clue.roomId, 'restart', { reason: 'nope' }, commandKey('restart-key')),
    'A restart key',
  )
  await expectError(
    commandRpc(userClients.a, clue.roomId, 'rollback', { steps: 1 }, commandKey('rollback-key')),
    'A rollback key',
  )
  await expectError(
    commandRpc(userClients.a, clue.roomId, 'restart', { actor_role: 'support' }, commandKey('actor-spoof')),
    'A actor_role spoof',
  )
  if ((await eventSeqList(admin, clue.roomId)).length !== 11) throw new Error('event was inserted')
  if (await roomStateVersion(clue.roomId) !== 10) throw new Error('state_version changed')
})

testCase('positive', 'events: room members read the event log', async () => {
  const events = await eventSeqList(userClients.a.client, clue.roomId)
  expectSet(events.map((e) => Number(e.seq)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 'A event seqs')
  if (events[0]?.type !== 'clue_shared') throw new Error(`first event type -> ${events[0]?.type}`)
})

testCase('negative', 'events: an outsider cannot read the room event log', async () => {
  const events = await eventSeqList(userClients.d.client, clue.roomId)
  expectSet(events, [], 'D event rows')
})

testCase('negative', 'events: direct client insert/update/delete are refused', async () => {
  await expectError(
    userClients.a.client.from('events').insert({
      room_id: clue.roomId,
      seq: 1000,
      type: 'restart',
      actor_role: 'infra',
      payload: {},
    }).select(),
    'A direct event insert',
  )
  await expectError(
    userClients.a.client.from('events').update({ type: 'scale' }).eq('id', clue.firstEventId).select(),
    'A direct event update',
  )
  await expectError(
    userClients.a.client.from('events').delete().eq('id', clue.firstEventId).select(),
    'A direct event delete',
  )
  const events = await eventSeqList(admin, clue.roomId)
  if (events.length !== 11) throw new Error(`event count changed -> ${events.length}`)
  if (events.find((e) => e.id === clue.firstEventId)?.type !== 'restart') throw new Error('first event mutated')
})

testCase('negative', 'defense in depth: admin triggers still block role/share/event mutations', async () => {
  await expectError(
    admin.from('players').update({ role: 'app' }).eq('room_id', clue.roomId).eq('user_id', userClients.a.id).select(),
    'admin role update',
  )
  if ((await playerRole(userClients.a.id)) !== 'infra') throw new Error('admin role update changed A')

  await expectError(
    admin.from('clues').update({ shared_at: new Date().toISOString(), shared_by: userClients.b.id }).eq('id', clue.appPrivate).select(),
    'admin forge clue share',
  )
  const clueRow = row(await ok(admin.from('clues').select('shared_at').eq('id', clue.appPrivate), 'admin clue select'))
  if (clueRow?.shared_at !== null) throw new Error('admin forged shared_at')

  await expectError(
    admin.from('events').update({ type: 'scale' }).eq('id', clue.firstEventId).select(),
    'admin event update',
  )
  const first = (await eventSeqList(admin, clue.roomId)).find((e) => e.id === clue.firstEventId)
  if (first?.type !== 'restart') throw new Error('admin event update mutated event')
})

testCase('negative', 'solo room: create_solo_room rejects a different or signed-out caller', async () => {
  await expectError(
    userClients.e.client.rpc('create_solo_room', { p_user_id: userClients.a.id }),
    'E create_solo_room for A',
  )
  await expectError(
    anon.rpc('create_solo_room', { p_user_id: userClients.e.id }),
    'anon create_solo_room',
  )
})

testCase('positive', 'solo room: create_solo_room seeds players, clues, and scaled reveal times', async () => {
  const roomData = await ok(
    userClients.e.client.rpc('create_solo_room', { p_user_id: userClients.e.id }),
    'E create_solo_room',
  )
  const soloRoom = row(roomData)
  if (!soloRoom?.id) throw new Error(`solo room -> ${JSON.stringify(soloRoom)}`)
  roomIds.push(soloRoom.id)
  clue.soloRoomId = Number(soloRoom.id)
  if (soloRoom.scenario_id !== 'solo' || soloRoom.status !== 'running' || Number(soloRoom.time_scale) !== 8 || Number(soloRoom.state_version) !== 0) {
    throw new Error(`solo room fields -> ${JSON.stringify(soloRoom)}`)
  }

  const playerData = await ok(
    admin.from('players').select('user_id,role,display_name').eq('room_id', soloRoom.id),
    'admin solo players select',
  )
  const players = rows(playerData)
  if (players.length !== 3) throw new Error(`solo player count -> ${players.length}`)
  const human = players.find((p) => p.user_id === userClients.e.id)
  const bots = players.filter((p) => p.user_id === null)
  if (human?.role !== 'support' || !human.display_name) throw new Error(`solo human -> ${JSON.stringify(human)}`)
  expectSet(bots.map((b) => b.role), ['infra', 'app'], 'solo bot roles')
  if (bots.some((b) => !b.display_name)) throw new Error(`solo bot display names -> ${JSON.stringify(bots)}`)

  const clueData = await ok(
    admin.from('clues').select('role,title,reveal_offset_seconds,revealed_at,card').eq('room_id', soloRoom.id),
    'admin solo clues select',
  )
  const soloClues = rows(clueData)
  if (soloClues.length !== 8) throw new Error(`solo clue count -> ${soloClues.length}`)
  expectSet(soloClues.map((c) => c.title), ['I1', 'I2', 'I3', 'A1', 'A2', 'A3', 'S1', 'S2'], 'solo clue keys')
  expectSet(soloClues.map((c) => Number(c.reveal_offset_seconds)), [0, 80, 176, 0, 112, 144, 48, 112], 'solo clue offsets')
  const s1 = soloClues.find((c) => c.title === 'S1')
  if (!s1?.card?.lines || s1.card.lines.length !== 2) throw new Error(`S1 card -> ${JSON.stringify(s1?.card)}`)
  const startedMs = new Date(soloRoom.started_at).getTime()
  for (const c of soloClues) {
    const actual = new Date(c.revealed_at).getTime()
    const expected = startedMs + (Number(c.reveal_offset_seconds) / 8) * 1000
    if (Math.abs(actual - expected) > 5) {
      throw new Error(`revealed_at mismatch -> ${JSON.stringify(c)}, expected ${new Date(expected).toISOString()}`)
    }
  }
  expectSet(await visibleClueTitles(userClients.e, clue.soloRoomId), [], 'E solo visible clues at start')
})

testCase('positive', 'solo room: run_solo_bot_script shares A1/I1 and is idempotent', async () => {
  await ok(
    admin.from('rooms').update({ started_at: new Date(Date.now() - 5_000).toISOString() }).eq('id', clue.soloRoomId).select('id'),
    'admin solo room rewind 5s',
  )

  await ok(
    userClients.e.client.rpc('run_solo_bot_script', { p_room_id: clue.soloRoomId }),
    'E run_solo_bot_script first',
  )
  const firstEvents = await eventSeqList(admin, clue.soloRoomId)
  expectSet(firstEvents.map((e) => e.type), ['clue_shared', 'clue_shared'], 'bot early event types')
  const sharedKeys = new Set()
  for (const ev of firstEvents) {
    if (Number(ev.payload?.clue_id) > 0) sharedKeys.add(Number(ev.payload.clue_id))
  }
  if (sharedKeys.size !== 2) throw new Error(`bot early shared clue ids -> ${[...sharedKeys]}`)

  const sharedRows = rows(await ok(
    admin.from('clues').select('title,shared_by,shared_at').eq('room_id', clue.soloRoomId).not('shared_at', 'is', null),
    'admin solo early shared clues',
  ))
  const byTitle = Object.fromEntries(sharedRows.map((c) => [c.title, c]))
  if (byTitle.A1?.shared_by !== 'bot:app' || byTitle.I1?.shared_by !== 'bot:infra') {
    throw new Error(`bot early shared_by -> ${JSON.stringify(sharedRows)}`)
  }

  await ok(
    userClients.e.client.rpc('run_solo_bot_script', { p_room_id: clue.soloRoomId }),
    'E run_solo_bot_script replay',
  )
  if ((await eventSeqList(admin, clue.soloRoomId)).length !== 2) throw new Error('bot script replay inserted an event')

  expectSet(await visibleClueTitles(userClients.e, clue.soloRoomId), ['I1', 'A1'], 'E after early bot shares')
})

testCase('negative', 'solo room: run_solo_bot_script rejects outsiders and anon', async () => {
  await expectError(
    userClients.d.client.rpc('run_solo_bot_script', { p_room_id: clue.soloRoomId }),
    'D run_solo_bot_script',
  )
  await expectError(
    anon.rpc('run_solo_bot_script', { p_room_id: clue.soloRoomId }),
    'anon run_solo_bot_script',
  )
})

testCase('negative', 'solo room: run_solo_bot_script rejects non-solo rooms', async () => {
  await expectError(
    userClients.a.client.rpc('run_solo_bot_script', { p_room_id: clue.roomId }),
    'A run_solo_bot_script non-solo',
  )
})

testCase('positive', 'team room: create_room creates a waiting room with code, role, and hidden clues', async () => {
  const roomData = await ok(
    userClients.a.client.rpc('create_room', { p_user_id: userClients.a.id, p_role: 'infra' }),
    'A create_room infra',
  )
  const teamRoom = row(roomData)
  if (!teamRoom?.id) throw new Error(`team room -> ${JSON.stringify(teamRoom)}`)
  roomIds.push(teamRoom.id)
  clue.teamRoomId = Number(teamRoom.id)
  clue.teamCode = teamRoom.code
  if (!/^[A-Z0-9]{6}$/.test(teamRoom.code)) throw new Error(`team code -> ${teamRoom.code}`)
  if (teamRoom.scenario_id !== 'team' || teamRoom.status !== 'waiting' || Number(teamRoom.time_scale) !== 1 || teamRoom.started_at !== null) {
    throw new Error(`team room fields -> ${JSON.stringify(teamRoom)}`)
  }

  const players = rows(await ok(
    admin.from('players').select('user_id,role,display_name').eq('room_id', teamRoom.id),
    'admin team players select',
  ))
  if (players.length !== 1) throw new Error(`team player count -> ${players.length}`)
  if (players[0].user_id !== userClients.a.id || players[0].role !== 'infra') {
    throw new Error(`team creator player -> ${JSON.stringify(players[0])}`)
  }

  const teamClues = rows(await ok(
    admin.from('clues').select('role,title,reveal_offset_seconds,revealed_at').eq('room_id', teamRoom.id),
    'admin team clues select',
  ))
  if (teamClues.length !== 8) throw new Error(`team clue count -> ${teamClues.length}`)
  if (teamClues.some((c) => c.revealed_at !== null)) throw new Error('waiting room clues have revealed_at')
  expectSet(teamClues.map((c) => c.title), ['I1', 'I2', 'I3', 'A1', 'A2', 'A3', 'S1', 'S2'], 'team clue keys')
  expectSet(teamClues.map((c) => Number(c.reveal_offset_seconds)), [0, 80, 176, 0, 112, 144, 48, 112], 'team clue offsets')
  expectSet(await visibleClueTitles(userClients.a, clue.teamRoomId), [], 'A waiting clues')
})

testCase('negative', 'team room: join_room rejects duplicate roles and invalid codes', async () => {
  await expectError(
    userClients.b.client.rpc('join_room', {
      p_code: clue.teamCode,
      p_user_id: userClients.b.id,
      p_role: 'infra',
    }),
    'B duplicate role join',
  )
  const playersAfterDuplicate = rows(await ok(
    admin.from('players').select('user_id,role').eq('room_id', clue.teamRoomId),
    'admin team players after duplicate',
  ))
  if (playersAfterDuplicate.length !== 1) throw new Error(`duplicate role inserted player -> ${playersAfterDuplicate.length}`)

  await expectError(
    userClients.d.client.rpc('join_room', {
      p_code: 'ZZZZZZ',
      p_user_id: userClients.d.id,
      p_role: 'app',
    }),
    'D invalid code join',
  )
})

testCase('negative', 'team room: waiting room clues return zero rows to members', async () => {
  expectSet(await visibleClueTitles(userClients.a, clue.teamRoomId), [], 'A waiting clues')
})

testCase('positive', 'team room: third player starts room and computes reveal times', async () => {
  const joinedB = row(await ok(
    userClients.b.client.rpc('join_room', {
      p_code: clue.teamCode,
      p_user_id: userClients.b.id,
      p_role: 'app',
    }),
    'B join_room app',
  ))
  if (joinedB?.status !== 'waiting' || joinedB?.started_at !== null) {
    throw new Error(`team room after B join -> ${JSON.stringify(joinedB)}`)
  }
  expectSet(await visibleClueTitles(userClients.b, clue.teamRoomId), [], 'B waiting clues')

  const joinedC = row(await ok(
    userClients.c.client.rpc('join_room', {
      p_code: clue.teamCode.toLowerCase(),
      p_user_id: userClients.c.id,
      p_role: 'support',
    }),
    'C join_room support',
  ))
  if (joinedC?.status !== 'running' || !joinedC?.started_at) {
    throw new Error(`team room after C join -> ${JSON.stringify(joinedC)}`)
  }

  const players = rows(await ok(
    admin.from('players').select('user_id,role').eq('room_id', clue.teamRoomId),
    'admin team players after start',
  ))
  expectSet(players.map((p) => p.role), ['infra', 'app', 'support'], 'team roles')

  const teamClues = rows(await ok(
    admin.from('clues').select('role,reveal_offset_seconds,revealed_at').eq('room_id', clue.teamRoomId),
    'admin team clues after start',
  ))
  if (teamClues.some((c) => c.revealed_at === null)) throw new Error('running room has unrevealed_at null clue')
  const startedMs = new Date(joinedC.started_at).getTime()
  for (const c of teamClues) {
    const actual = new Date(c.revealed_at).getTime()
    const expected = startedMs + Number(c.reveal_offset_seconds) * 1000
    if (Math.abs(actual - expected) > 5) {
      throw new Error(`team revealed_at mismatch -> ${JSON.stringify(c)}`)
    }
  }

  expectSet(await visibleClueTitles(userClients.a, clue.teamRoomId), ['I1'], 'A started clues')
  expectSet(await visibleClueTitles(userClients.b, clue.teamRoomId), ['A1'], 'B started clues')
  expectSet(await visibleClueTitles(userClients.c, clue.teamRoomId), [], 'C started clues')
})

testCase('negative', 'team room: join_room rejects a full/running room', async () => {
  await expectError(
    userClients.d.client.rpc('join_room', {
      p_code: clue.teamCode,
      p_user_id: userClients.d.id,
      p_role: 'infra',
    }),
    'D join running team room',
  )
})

testCase('positive', 'scenario v3: server isolation proof counts I2=0 and S1=1, finish rejects early, timeout event is recorded', async () => {
  await ok(
    admin.from('rooms').update({
      started_at: new Date(Date.now() - 13_000).toISOString(),
      manual_command: true,
    }).eq('id', clue.soloRoomId).select('id'),
    'admin solo room rewind 13s manual',
  )
  await ok(
    admin.from('clues').update({ revealed_at: new Date(Date.now() - 1_000).toISOString() }).eq('room_id', clue.soloRoomId).in('title', ['I2', 'S1']).select('id'),
    'admin I2 and S1 reveal',
  )

  const recorded = row(await ok(
    userClients.e.client.rpc('record_solo_isolation_proof', { p_room_id: clue.soloRoomId }),
    'E record_solo_isolation_proof',
  ))
  if (recorded?.type !== 'isolation_proof') throw new Error(`isolation proof event -> ${JSON.stringify(recorded)}`)
  if (Number(recorded.payload?.rows) !== 0 || Number(recorded.payload?.positive_control_rows) !== 1) {
    throw new Error(`isolation proof payload -> ${JSON.stringify(recorded.payload)}`)
  }
  if (recorded.payload?.positive_control_clue_key !== 'S1') {
    throw new Error(`isolation positive control key -> ${JSON.stringify(recorded.payload)}`)
  }

  await expectError(
    userClients.e.client.rpc('finish_drill', { p_room_id: clue.soloRoomId }),
    'E finish_drill before 60s',
  )

  await ok(
    admin.from('rooms').update({ started_at: new Date(Date.now() - 61_000).toISOString() }).eq('id', clue.soloRoomId).select('id'),
    'admin solo room rewind 61s',
  )

  const finished = row(await ok(
    userClients.e.client.rpc('finish_drill', { p_room_id: clue.soloRoomId }),
    'E finish_drill',
  ))
  if (finished?.status !== 'ended' || !finished?.ended_at) {
    throw new Error(`finished solo room -> ${JSON.stringify(finished)}`)
  }
  const timeoutEvents = (await eventSeqList(admin, clue.soloRoomId)).filter((e) => e.type === 'timeout')
  if (timeoutEvents.length !== 1) throw new Error(`timeout event count -> ${timeoutEvents.length}`)

  const debriefTitles = await visibleClueTitles(userClients.e, clue.soloRoomId)
  expectSet(debriefTitles, ['I1', 'I2', 'I3', 'A1', 'A2', 'A3', 'S1', 'S2'], 'E debrief clues')
  expectSet(await visibleClueTitles(userClients.d, clue.soloRoomId), [], 'D outsider debrief clues')
})

testCase('negative', 'scenario v3: finish_drill rejects team before 480s', async () => {
  await expectError(
    userClients.a.client.rpc('finish_drill', { p_room_id: clue.teamRoomId }),
    'A finish_drill team before 480s',
  )
  const room = row(await ok(
    admin.from('rooms').select('status').eq('id', clue.teamRoomId),
    'admin team status after early finish',
  ))
  if (room?.status !== 'running') throw new Error(`team room status -> ${JSON.stringify(room)}`)
})

testCase('negative', 'scenario v3: legacy run_solo_bot_shares and submit_command RPCs are dropped', async () => {
  await expectError(
    userClients.e.client.rpc('run_solo_bot_shares', { p_room_id: clue.soloRoomId }),
    'legacy run_solo_bot_shares',
  )
  await expectError(
    userClients.e.client.rpc('submit_command', {
      p_room_id: clue.soloRoomId,
      p_type: 'restart',
      p_idempotency_key: `legacy-${suffix}`,
      p_payload: {},
    }),
    'legacy submit_command',
  )
})

testCase('positive', 'scenario v3: late S2 share cancels scale, schedules rollback in 5s, auto rollback actor is app', async () => {
  const room = row(await ok(
    userClients.e.client.rpc('create_solo_room', { p_user_id: userClients.e.id }),
    'E create_solo_room for late S2',
  ))
  if (!room?.id) throw new Error(`late S2 room -> ${JSON.stringify(room)}`)
  roomIds.push(room.id)
  const roomId = Number(room.id)

  await ok(
    admin.from('rooms').update({ started_at: new Date(Date.now() - 19_000).toISOString() }).eq('id', room.id).select('id'),
    'admin late S2 room rewind',
  )
  const s2 = row(await ok(
    admin.from('clues').select('id').eq('room_id', room.id).eq('title', 'S2'),
    'admin late S2 clue select',
  ))
  await ok(
    admin.from('clues').update({ revealed_at: new Date(Date.now() - 1_000).toISOString() }).eq('id', s2.id).select('id'),
    'admin late S2 reveal',
  )
  await ok(
    userClients.e.client.rpc('share_clue', { p_clue_id: s2.id }),
    'E late S2 share',
  )
  await ok(
    userClients.e.client.rpc('run_solo_bot_script', { p_room_id: roomId }),
    'E late S2 bot script',
  )

  const state = row(await ok(
    admin.from('rooms').select('scale_due_at,rollback_due_at,status,scenario_state').eq('id', room.id),
    'admin late S2 state',
  ))
  if (state?.scale_due_at !== null) throw new Error(`late S2 scale_due_at -> ${JSON.stringify(state)}`)
  const dueMs = new Date(state.rollback_due_at).getTime() - Date.now()
  if (!(dueMs > 3000 && dueMs <= 6000)) throw new Error(`late S2 rollback_due_ms -> ${dueMs}`)
  if (!(await eventSeqList(admin, roomId)).some((e) => e.type === 'scale_canceled')) {
    throw new Error('late S2 did not record scale_canceled')
  }

  await ok(
    admin.from('rooms').update({ rollback_due_at: new Date(Date.now() - 1_000).toISOString() }).eq('id', room.id).select('id'),
    'admin late S2 force rollback due',
  )
  await ok(
    userClients.e.client.rpc('run_solo_bot_script', { p_room_id: roomId }),
    'E late S2 auto rollback',
  )
  const rollback = (await eventSeqList(admin, roomId)).find((e) => e.type === 'rollback')
  if (rollback?.actor_role !== 'app') throw new Error(`auto rollback actor -> ${JSON.stringify(rollback)}`)
  const ended = row(await ok(
    admin.from('rooms').select('status,scenario_state').eq('id', room.id),
    'admin late S2 ended',
  ))
  if (ended?.status !== 'ended' || ended?.scenario_state !== 'RESOLVED') {
    throw new Error(`late S2 ended -> ${JSON.stringify(ended)}`)
  }
})

testCase('positive', 'scenario v3: manual_command keeps bot shares/reactions/proof and manual restart recurrences use unique keys', async () => {
  const room = row(await ok(
    userClients.e.client.rpc('create_solo_room', { p_user_id: userClients.e.id }),
    'E create_solo_room for manual path',
  ))
  if (!room?.id) throw new Error(`manual room -> ${JSON.stringify(room)}`)
  roomIds.push(room.id)
  const roomId = Number(room.id)

  await ok(
    admin.from('rooms').update({
      started_at: new Date(Date.now() - 5_000).toISOString(),
      manual_command: true,
    }).eq('id', room.id).select('id'),
    'admin manual room rewind',
  )
  await ok(
    userClients.e.client.rpc('run_solo_bot_script', { p_room_id: roomId }),
    'E manual bot shares',
  )
  const sharedTitles = rows(await ok(
    admin.from('clues').select('title,shared_at').eq('room_id', room.id).not('shared_at', 'is', null),
    'admin manual shared clues',
  )).map((c) => c.title)
  expectSet(sharedTitles, ['A1', 'I1'], 'manual early bot shares')

  const s1 = row(await ok(
    admin.from('clues').select('id').eq('room_id', room.id).eq('title', 'S1'),
    'admin manual S1 select',
  ))
  await ok(
    admin.from('clues').update({ revealed_at: new Date(Date.now() - 1_000).toISOString() }).eq('id', s1.id).select('id'),
    'admin manual S1 reveal',
  )
  await ok(
    userClients.e.client.rpc('share_clue', { p_clue_id: s1.id }),
    'E manual S1 share',
  )
  await new Promise((resolve) => setTimeout(resolve, 1200))
  await ok(
    admin.from('rooms').update({ started_at: new Date(Date.now() - 27_000).toISOString() }).eq('id', room.id).select('id'),
    'admin manual room rewind 27s',
  )
  await ok(
    userClients.e.client.rpc('run_solo_bot_script', { p_room_id: roomId }),
    'E manual S1 reaction',
  )
  const reactionEvents = await eventSeqList(admin, roomId)
  if (!reactionEvents.some((e) => e.type === 'bot_message' && String(e.payload?.text ?? '').includes('That connects the checkout failures'))) {
    throw new Error('manual S1 reaction message missing')
  }
  if (!reactionEvents.some((e) => e.type === 'bot_message' && String(e.payload?.text ?? '').includes('Rollback recommended'))) {
    throw new Error('manual A3 reaction message missing')
  }
  const stateAfterReaction = row(await ok(
    admin.from('rooms').select('rollback_due_at').eq('id', room.id),
    'admin manual rollback_due_at',
  ))
  if (stateAfterReaction?.rollback_due_at !== null) throw new Error('manual command scheduled auto rollback')

  const proof = row(await ok(
    userClients.e.client.rpc('record_solo_isolation_proof', { p_room_id: roomId }),
    'E manual isolation proof',
  ))
  if (proof?.type !== 'isolation_proof' || Number(proof.payload?.rows) !== 0 || Number(proof.payload?.positive_control_rows) !== 1) {
    throw new Error(`manual isolation proof -> ${JSON.stringify(proof)}`)
  }

  for (const index of [1, 2]) {
    await ok(
      userClients.e.client.rpc('submit_drill_command', {
        p_room_id: roomId,
        p_type: 'restart',
        p_idempotency_key: `manual-restart-${index}-${suffix}`,
        p_payload: {},
      }),
      `E manual restart ${index}`,
    )
    await ok(
      admin.from('rooms').update({ restart_due_at: new Date(Date.now() - 1_000).toISOString() }).eq('id', room.id).select('id'),
      `admin force restart recurrence ${index}`,
    )
    await ok(
      userClients.e.client.rpc('run_solo_bot_script', { p_room_id: roomId }),
      `E manual restart recurrence ${index}`,
    )
  }
  const restartEvents = await eventSeqList(admin, roomId)
  const recurrences = restartEvents.filter((e) => e.type === 'recurrence')
  const restartMessages = restartEvents.filter((e) => e.type === 'bot_message' && String(e.payload?.text ?? '').startsWith('Errors back.'))
  if (recurrences.length !== 2 || restartMessages.length !== 2) {
    throw new Error(`manual restart recurrence counts -> ${recurrences.length}/${restartMessages.length}`)
  }
  expectSet(recurrences.map((e) => e.idempotency_key), [`script:restart_recurrence:1`, `script:restart_recurrence:2`], 'manual recurrence keys')
})

testCase('positive', 'scenario v3: team restart recurrence is processed twice with unique keys', async () => {
  for (const index of [1, 2]) {
    await ok(
      userClients.a.client.rpc('submit_drill_command', {
        p_room_id: clue.teamRoomId,
        p_type: 'restart',
        p_idempotency_key: `team-restart-${index}-${suffix}`,
        p_payload: {},
      }),
      `A team restart ${index}`,
    )
    await ok(
      admin.from('rooms').update({ restart_due_at: new Date(Date.now() - 1_000).toISOString() }).eq('id', clue.teamRoomId).select('id'),
      `admin force team recurrence ${index}`,
    )
    await ok(
      userClients.a.client.rpc('run_team_drill_timers', { p_room_id: clue.teamRoomId }),
      `A team timer recurrence ${index}`,
    )
  }
  const events = await eventSeqList(admin, clue.teamRoomId)
  const recurrences = events.filter((e) => e.type === 'recurrence')
  if (recurrences.length !== 2) throw new Error(`team recurrence count -> ${recurrences.length}`)
  expectSet(recurrences.map((e) => e.idempotency_key), ['script:restart_recurrence:1', 'script:restart_recurrence:2'], 'team recurrence keys')
})

testCase('positive', 'scenario v3: submit_drill_command records rollback and ends the room', async () => {
  const event = row(await ok(
    userClients.a.client.rpc('submit_drill_command', {
      p_room_id: clue.teamRoomId,
      p_type: 'rollback',
      p_idempotency_key: `drill-rollback-${suffix}`,
      p_payload: {},
    }),
    'A submit_drill_command rollback',
  ))
  if (event?.type !== 'rollback' || event?.actor_role !== 'infra') {
    throw new Error(`drill rollback event -> ${JSON.stringify(event)}`)
  }
  const room = row(await ok(
    admin.from('rooms').select('status,scenario_state,ended_at').eq('id', clue.teamRoomId),
    'admin team room after rollback',
  ))
  if (room?.status !== 'ended' || room?.scenario_state !== 'RESOLVED' || !room?.ended_at) {
    throw new Error(`team room after rollback -> ${JSON.stringify(room)}`)
  }
  await expectError(
    userClients.b.client.rpc('submit_drill_command', {
      p_room_id: clue.teamRoomId,
      p_type: 'restart',
      p_idempotency_key: `drill-after-end-${suffix}`,
      p_payload: {},
    }),
    'B command after end',
  )
})

console.log(`Backend: ${url} (${localMode ? 'local' : 'deployed'})`)
console.log(`Case manifest: ${cases.filter((c) => c.kind === 'positive').length} positive, ${cases.filter((c) => c.kind === 'negative').length} negative`)
for (const c of cases) console.log(`  [${c.kind}] ${c.name}`)

const results = []
let setupError = null

try {
  await createTestUser('a')
  await createTestUser('b')
  await createTestUser('c')
  await createTestUser('d')
  await createTestUser('e')

  const roomRows = await ok(
    admin.from('rooms').insert([
      { code: `RLS-${suffix}-MAIN`, scenario_id: 'rls-spike', status: 'running' },
      { code: `RLS-${suffix}-OTHER`, scenario_id: 'rls-spike-other', status: 'running' },
    ]).select('id'),
    'admin rooms insert',
  )
  const [mainRoom, otherRoom] = rows(roomRows)
  if (!mainRoom?.id || !otherRoom?.id) throw new Error('room insert returned no ids')
  roomIds.push(mainRoom.id, otherRoom.id)
  clue.roomId = Number(mainRoom.id)
  clue.otherRoomId = Number(otherRoom.id)

  await ok(
    admin.from('players').insert([
      { room_id: clue.roomId, user_id: userClients.a.id, role: 'infra', display_name: 'A' },
      { room_id: clue.roomId, user_id: userClients.b.id, role: 'app', display_name: 'B' },
      { room_id: clue.roomId, user_id: userClients.c.id, role: 'support', display_name: 'C' },
      { room_id: clue.otherRoomId, user_id: userClients.d.id, role: 'infra', display_name: 'D' },
    ]).select('id'),
    'admin players insert',
  )

  const past = new Date(Date.now() - 60_000).toISOString()
  const future = new Date(Date.now() + 3_600_000).toISOString()
  const clueSpecs = [
    ['infraNow', 'infra', 'infra-now', true],
    ['infraFuture', 'infra', 'infra-future', false],
    ['appForShare', 'app', 'app-for-share', true],
    ['appPrivate', 'app', 'app-private', true],
    ['appFuture', 'app', 'app-future', false],
    ['supportNow', 'support', 'support-now', true],
    ['supportFuture', 'support', 'support-future', false],
  ]
  const specIndex = new Map(clueSpecs.map(([k, role, title, revealed]) => [title, { k, role, revealed }]))
  const insertedClues = await ok(
    admin.from('clues').insert(clueSpecs.map(([, role, title, revealed]) => ({
      room_id: clue.roomId,
      role,
      title,
      body: `${title} body`,
      reveal_offset_seconds: revealed ? 0 : 3600,
      revealed_at: revealed ? past : future,
    }))).select('id,title'),
    'admin clues insert',
  )
  for (const c of rows(insertedClues)) {
    const spec = specIndex.get(c.title)
    if (spec) clue[spec.k] = Number(c.id)
  }
  if (Object.keys(clue).some((k) => k !== 'roomId' && k !== 'otherRoomId' && clue[k] == null)) {
    throw new Error(`clue fixture ids missing -> ${JSON.stringify(clue)}`)
  }
} catch (error) {
  setupError = error
  console.error(`SETUP FAILED: ${error.stack || error.message}`)
} finally {
  if (!setupError) {
    for (const c of cases) {
      try {
        await c.run()
        results.push({ ...c, status: 'PASS' })
        console.log(`PASS [${c.kind}] ${c.name}`)
      } catch (error) {
        results.push({ ...c, status: 'FAIL', error: error.message })
        console.error(`FAIL [${c.kind}] ${c.name}: ${error.message}`)
      }
    }
  }

  for (const roomId of roomIds) {
    const res = await admin.from('rooms').delete().eq('id', roomId).select('id')
    if (res?.error) console.error(`CLEANUP room ${roomId} failed -> ${errText(res.error)}`)
  }
  for (const userId of userIds) {
    const res = await adminAuth.deleteUser({ userId })
    if (res?.error) console.error(`CLEANUP user ${userId} failed -> ${errText(res.error)}`)
  }
}

const failed = results.filter((r) => r.status === 'FAIL')
console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  for (const f of failed) console.error(`  FAIL [${f.kind}] ${f.name}: ${f.error}`)
}
process.exit(setupError || failed.length ? 1 : 0)
