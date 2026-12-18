"use client";

import { type FormEvent, useCallback, useEffect, useState } from "react";
import { createClient } from "@aws-amplifygen3/backend-client-js";

type Phase = "landing" | "waiting" | "drill" | "result";
type DrillMode = "solo" | "team";
type Role = "infra" | "app" | "support";
type CommandType = "rollback" | "restart" | "scale";

type SessionUser = {
  id: string;
  email?: string | null;
  name?: string | null;
};

type RoomRow = {
  id: number | string;
  code: string;
  scenario_id: string;
  status: string;
  time_scale: number | string;
  started_at: string | null;
  ended_at: string | null;
  state_version: number | string;
  scenario_state: string;
  manual_command: boolean;
  scale_due_at: string | null;
  rollback_due_at: string | null;
  restart_due_at: string | null;
  restart_prev_state: string | null;
  ended_reason: string | null;
};

type Room = Omit<RoomRow, "id" | "time_scale" | "state_version"> & {
  id: number;
  time_scale: number;
  state_version: number;
};

type Player = {
  role: Role;
  display_name: string;
  user_id: string | null;
};

type ClueRow = {
  id: number | string;
  room_id: number | string;
  role: Role;
  title: string;
  body: string;
  reveal_offset_seconds: number;
  revealed_at: string | null;
  shared_at: string | null;
  shared_by: string | null;
  card: { lines?: Array<{ label: string; value: string }> } | null;
};

type Clue = Omit<ClueRow, "id" | "room_id"> & {
  id: number;
  room_id: number;
};

type EventRow = {
  seq: number | string;
  type: string;
  actor_role: Role;
  payload: {
    clue_id?: number | string;
    text?: string;
    rows?: number;
    clue_key?: string;
    state?: string;
    execute_at_seconds?: number;
  } | null;
  created_at: string;
};

type EventLog = Omit<EventRow, "seq"> & { seq: number };

type ProofState = {
  count: number;
  checkedAt: string;
  rows: Array<{ id: number | string; role: string; title: string }>;
};

type LastCommand = {
  type: CommandType;
  key: string;
};

const SOLO_DRILL_SECONDS = 60;
const TEAM_DRILL_SECONDS = 480;
const POLL_INTERVAL_MS = 1500;
const ROLES: Role[] = ["infra", "app", "support"];
const ROLE_ORDER: Record<Role, number> = { infra: 0, app: 1, support: 2 };

const cardClass =
  "rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6";
const primaryButtonClass =
  "inline-flex min-h-11 items-center justify-center rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40";
const secondaryButtonClass =
  "inline-flex min-h-10 items-center justify-center rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40";
const inputClass =
  "w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 outline-none transition focus:border-slate-900";

let backendClient: ReturnType<typeof createClient> | null = null;

function getBackend() {
  if (!backendClient) {
    const url = process.env.AMPLIFY_BACKEND_URL;
    const key = process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY;
    if (!url || !key) {
      throw new Error(
        "백엔드 환경변수가 없습니다. `aws amplifygen3 local run`으로 로컬 스택을 시작하세요.",
      );
    }
    backendClient = createClient(url, key);
  }
  return backendClient;
}

function asRows<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  return data == null ? [] : [data as T];
}

function firstRow<T>(data: unknown): T | null {
  return asRows<T>(data)[0] ?? null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return String(error);
}

function normalizeRoom(row: RoomRow): Room {
  return {
    ...row,
    id: Number(row.id),
    time_scale: Number(row.time_scale),
    state_version: Number(row.state_version),
  };
}

function normalizeClue(row: ClueRow): Clue {
  return { ...row, id: Number(row.id), room_id: Number(row.room_id) };
}

function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `cmd-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function roleBadgeClass(role: Role): string {
  if (role === "infra") return "bg-emerald-100 text-emerald-800";
  if (role === "app") return "bg-sky-100 text-sky-800";
  return "bg-amber-100 text-amber-800";
}

function actorLabel(
  role: Role,
  players: Player[],
  sharedBy: string | null | undefined,
  currentUserId: string | undefined,
): string {
  if (sharedBy?.startsWith("bot:")) {
    return players.find((player) => player.role === role)?.display_name ?? `Bot ${role}`;
  }
  if (sharedBy && currentUserId && sharedBy === currentUserId) return "You";
  return players.find((player) => player.role === role)?.display_name ?? role;
}

function formatRemaining(seconds: number, mode: DrillMode): string {
  if (mode !== "team") return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

function eventLabel(event: EventLog): string {
  if (event.type === "clue_shared") return "단서 공유";
  if (event.type === "bot_message") return "메시지";
  if (event.type === "scale_preview") return "SCALE 예고";
  if (event.type === "scale_canceled") return "SCALE 취소";
  if (event.type === "isolation_proof") return "격리 증명";
  if (event.type === "recurrence") return "장애 재발";
  if (event.type === "timeout") return "TIMEOUT";
  return `${event.type} 명령`;
}

function clueShareStatus(
  clue: Clue | undefined,
  endedAt: string | null,
): string {
  if (!clue || !clue.revealed_at) return "Not yet available";
  const revealMs = new Date(clue.revealed_at).getTime();
  const endMs = endedAt ? new Date(endedAt).getTime() : Date.now();
  if (Number.isNaN(revealMs) || revealMs > endMs) return "Not yet available";
  if (!clue.shared_at) return "Not shared before the drill ended.";
  const delay = Math.max(
    0,
    (new Date(clue.shared_at).getTime() - revealMs) / 1000,
  );
  if (delay < 0.05) return "0s — Shared immediately";
  if (delay <= 2) return "Shared within 2 seconds. The scale-up never ran.";
  return `${delay.toFixed(1)}s — Information-sharing delay`;
}

function outcomeMessage(state: string): string | null {
  if (state === "RESOLVED") {
    return "Previous version restored. New PDF requests have stopped. Database connections are becoming available again.";
  }
  if (state === "SCALED_WORSE") {
    return "The 2 new servers requested 40 more connections, exceeding the database's 100-connection limit. New connections are being rejected.";
  }
  if (state === "RESTART_DIP") {
    return "Errors back. Restart bought you a few seconds, then database connections filled up again. Restart didn't fix the cause. What changed today?";
  }
  return null;
}

function eventDescription(
  event: EventLog,
  clues: Clue[],
  players: Player[],
  currentUserId: string | undefined,
  myRole: Role | null,
): string {
  const actor = actorLabel(
    event.actor_role,
    players,
    event.actor_role === myRole ? currentUserId : null,
    currentUserId,
  );
  if (event.type === "clue_shared") {
    const clue = clues.find(
      (item) => item.id === Number(event.payload?.clue_id),
    );
    return `${actor} shared ${clue?.title ?? `clue #${event.payload?.clue_id}`}`;
  }
  if (event.type === "bot_message") {
    return event.payload?.text ?? "메시지";
  }
  if (event.type === "scale_preview") {
    return `${actor}: SCALE 예고 (${event.payload?.execute_at_seconds ?? 25}초 실행 예정)`;
  }
  if (event.type === "scale_canceled") {
    return `${actor}: SCALE 취소`;
  }
  if (event.type === "scale") {
    return `${actor}: Scale · add servers`;
  }
  if (event.type === "restart") {
    return `${actor}: Restart · reboot servers`;
  }
  if (event.type === "rollback") {
    return `${actor}: Rollback · revert latest release`;
  }
  if (event.type === "recurrence") {
    return `${actor}: 장애 재발 (${event.payload?.state ?? "SCALED_WORSE"})`;
  }
  if (event.type === "isolation_proof") {
    return `Support: ${event.payload?.clue_key ?? "I2"} 격리 증명 — ${event.payload?.rows ?? 0} rows`;
  }
  if (event.type === "timeout") return "TIMEOUT";
  return `${actor}: ${event.type}`;
}

export default function SoloDrill() {
  const [phase, setPhase] = useState<Phase>("landing");
  const [drillMode, setDrillMode] = useState<DrillMode>("solo");
  const [user, setUser] = useState<SessionUser | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authMode, setAuthMode] = useState<"signin" | "signup">("signup");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [busyStart, setBusyStart] = useState(false);
  const [teamBusy, setTeamBusy] = useState<"create" | "join" | null>(null);
  const [teamCreateRole, setTeamCreateRole] = useState<Role>("infra");
  const [teamJoinCode, setTeamJoinCode] = useState("");
  const [teamJoinRole, setTeamJoinRole] = useState<Role>("app");
  const [room, setRoom] = useState<Room | null>(null);
  const [players, setPlayers] = useState<Player[]>([]);
  const [clues, setClues] = useState<Clue[]>([]);
  const [events, setEvents] = useState<EventLog[]>([]);
  const [remaining, setRemaining] = useState(SOLO_DRILL_SECONDS);
  const [nowMs, setNowMs] = useState(0);
  const [sharingId, setSharingId] = useState<number | null>(null);
  const [commandBusy, setCommandBusy] = useState<CommandType | null>(null);
  const [lastCommand, setLastCommand] = useState<LastCommand | null>(null);
  const [proof, setProof] = useState<ProofState | null>(null);
  const [proofBusy, setProofBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const activeRoomId = room ? Number(room.id) : null;
  const startedAt = room?.started_at ?? null;
  const drillSeconds =
    drillMode === "team" ? TEAM_DRILL_SECONDS : SOLO_DRILL_SECONDS;
  const myRole =
    players.find((player) => player.user_id === user?.id)?.role ??
    (drillMode === "solo" ? "support" : null);
  const durationLabel = drillMode === "team" ? "8분" : "60초";

  useEffect(() => {
    let cancelled = false;

    async function restoreSession() {
      try {
        const backend = getBackend();
        const result = await backend.auth.getSession();
        if (result.error) throw new Error(errorMessage(result.error));
        if (!cancelled) {
          setUser((result.data?.session?.user as SessionUser | undefined) ?? null);
        }
      } catch (sessionError) {
        if (!cancelled) setError(errorMessage(sessionError));
      } finally {
        if (!cancelled) setAuthLoading(false);
      }
    }

    void restoreSession();
    return () => {
      cancelled = true;
    };
  }, []);

  const loadRoomData = useCallback(async (roomId: number, runBots: boolean) => {
    const backend = getBackend();

    if (runBots) {
      const botResult = await backend.rpc("run_solo_bot_script", {
        p_room_id: roomId,
      });
      if (botResult.error) throw new Error(errorMessage(botResult.error));
    }

    const [roomResult, playersResult, cluesResult, eventsResult] =
      await Promise.all([
        backend
          .from("rooms")
          .select(
            "id,code,scenario_id,status,time_scale,started_at,ended_at,state_version,scenario_state,manual_command,scale_due_at,rollback_due_at,restart_due_at,restart_prev_state,ended_reason",
          )
          .eq("id", roomId)
          .maybeSingle(),
        backend
          .from("players")
          .select("role,display_name,user_id")
          .eq("room_id", roomId),
        backend
          .from("clues")
          .select(
            "id,room_id,role,title,body,reveal_offset_seconds,revealed_at,shared_at,shared_by,card",
          )
          .eq("room_id", roomId)
          .order("id"),
        backend
          .from("events")
          .select("seq,type,actor_role,payload,created_at")
          .eq("room_id", roomId)
          .order("seq", { ascending: true })
          .limit(100),
      ]);

    if (roomResult.error) throw new Error(errorMessage(roomResult.error));
    if (playersResult.error) throw new Error(errorMessage(playersResult.error));
    if (cluesResult.error) throw new Error(errorMessage(cluesResult.error));
    if (eventsResult.error) throw new Error(errorMessage(eventsResult.error));

    const nextRoom = firstRow<RoomRow>(roomResult.data);
    const normalizedRoom = nextRoom ? normalizeRoom(nextRoom) : null;
    let eventRows = asRows<EventRow>(eventsResult.data).map((event) => ({
      ...event,
      seq: Number(event.seq),
    }));

    if (
      runBots &&
      normalizedRoom?.scenario_id === "solo" &&
      normalizedRoom.status === "running" &&
      normalizedRoom.started_at &&
      !normalizedRoom.manual_command &&
      normalizedRoom.scenario_state !== "RESOLVED" &&
      normalizedRoom.scenario_state !== "TIMEOUT" &&
      Date.now() - new Date(normalizedRoom.started_at).getTime() >= 12_200 &&
      !eventRows.some((event) => event.type === "isolation_proof")
    ) {
      const proofResult = await backend.rpc("solo_isolation_proof", {
        p_room_id: roomId,
      });
      if (proofResult.error) throw new Error(errorMessage(proofResult.error));
      const rows = Number(proofResult.data ?? 0);
      const recordResult = await backend.rpc("record_solo_isolation_proof", {
        p_room_id: roomId,
        p_rows: rows,
      });
      if (recordResult.error) throw new Error(errorMessage(recordResult.error));
      const refreshedEvents = await backend
        .from("events")
        .select("seq,type,actor_role,payload,created_at")
        .eq("room_id", roomId)
        .order("seq", { ascending: true })
        .limit(100);
      if (refreshedEvents.error) {
        throw new Error(errorMessage(refreshedEvents.error));
      }
      eventRows = asRows<EventRow>(refreshedEvents.data).map((event) => ({
        ...event,
        seq: Number(event.seq),
      }));
    }

    if (normalizedRoom) setRoom(normalizedRoom);
    setPlayers(asRows<Player>(playersResult.data));
    setClues(asRows<ClueRow>(cluesResult.data).map(normalizeClue));
    setEvents(eventRows);
    setError(null);
    return normalizedRoom;
  }, []);

  useEffect(() => {
    if (
      (phase !== "drill" && phase !== "waiting") ||
      activeRoomId === null
    ) {
      return;
    }

    const roomId = activeRoomId;
    let cancelled = false;

    async function poll() {
      try {
        const latestRoom = await loadRoomData(
          roomId,
          phase === "drill" && drillMode === "solo",
        );
        if (
          !cancelled &&
          phase === "waiting" &&
          latestRoom?.status === "running"
        ) {
          setRemaining(drillSeconds);
          setPhase("drill");
        }
        if (
          !cancelled &&
          phase === "drill" &&
          latestRoom?.status === "ended"
        ) {
          setPhase("result");
        }
      } catch (pollError) {
        if (!cancelled) setError(errorMessage(pollError));
      }
    }

    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [phase, activeRoomId, drillMode, drillSeconds, loadRoomData]);

  useEffect(() => {
    if (phase !== "drill" || !startedAt) return;

    const endAt = new Date(startedAt).getTime() + drillSeconds * 1000;
    if (Number.isNaN(endAt)) return;

    const tick = () => {
      const current = Date.now();
      const left = Math.max(0, Math.ceil((endAt - current) / 1000));
      setNowMs(current);
      setRemaining(left);
      if (left <= 0) setPhase("result");
    };

    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [phase, startedAt, drillSeconds]);

  useEffect(() => {
    if (phase !== "result" || activeRoomId === null) return;

    const roomId = activeRoomId;
    let cancelled = false;

    async function refreshResult() {
      if (cancelled) return;
      try {
        const backend = getBackend();
        if (drillMode === "solo") {
          const botResult = await backend.rpc("run_solo_bot_script", {
            p_room_id: roomId,
          });
          if (botResult.error) throw new Error(errorMessage(botResult.error));
        }
        const finishResult = await backend.rpc("finish_drill", {
          p_room_id: roomId,
        });
        if (finishResult.error) {
          throw new Error(errorMessage(finishResult.error));
        }
        await loadRoomData(roomId, false);
      } catch (resultError) {
        if (!cancelled) setError(errorMessage(resultError));
      }
    }

    void refreshResult();
    const timer = window.setTimeout(() => {
      void refreshResult();
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [phase, activeRoomId, drillMode, loadRoomData]);

  async function handleAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthBusy(true);
    setError(null);
    setNotice(null);

    try {
      const backend = getBackend();
      const trimmedEmail = email.trim();
      const result =
        authMode === "signup"
          ? await backend.auth.signUp.email({
              email: trimmedEmail,
              password,
              name: name.trim() || trimmedEmail.split("@")[0],
            })
          : await backend.auth.signIn.email({
              email: trimmedEmail,
              password,
            });

      if (result.error) throw new Error(errorMessage(result.error));

      const sessionResult = await backend.auth.getSession();
      if (sessionResult.error) {
        throw new Error(errorMessage(sessionResult.error));
      }

      const sessionUser =
        (sessionResult.data?.session?.user as SessionUser | undefined) ?? null;

      if (!sessionUser) {
        setAuthMode("signin");
        setNotice("가입 요청이 완료되었습니다. 이메일 인증 후 로그인하세요.");
        return;
      }

      setUser(sessionUser);
      setPassword("");
      setNotice(authMode === "signup" ? "가입 및 로그인 완료" : "로그인 완료");
    } catch (authError) {
      setError(errorMessage(authError));
    } finally {
      setAuthBusy(false);
    }
  }

  async function resolveCurrentUser(): Promise<SessionUser> {
    const backend = getBackend();
    let currentUser = user;

    if (!currentUser) {
      const sessionResult = await backend.auth.getSession();
      if (sessionResult.error) {
        throw new Error(errorMessage(sessionResult.error));
      }
      currentUser =
        (sessionResult.data?.session?.user as SessionUser | undefined) ?? null;
      setUser(currentUser);
    }

    if (!currentUser) throw new Error("로그인 후 드릴을 시작할 수 있습니다.");
    return currentUser;
  }

  async function startSolo() {
    setBusyStart(true);
    setError(null);
    setNotice(null);

    try {
      const backend = getBackend();
      const currentUser = await resolveCurrentUser();

      const result = await backend.rpc("create_solo_room", {
        p_user_id: currentUser.id,
      });
      if (result.error) throw new Error(errorMessage(result.error));

      const createdRoom = firstRow<RoomRow>(result.data);
      if (!createdRoom) throw new Error("솔로 방을 만들지 못했습니다.");

      const nextRoom = normalizeRoom(createdRoom);
      setDrillMode("solo");
      setRoom(nextRoom);
      setPlayers([]);
      setClues([]);
      setEvents([]);
      setProof(null);
      setLastCommand(null);
      setRemaining(SOLO_DRILL_SECONDS);
      setPhase("drill");
      await loadRoomData(nextRoom.id, false);
    } catch (startError) {
      setError(errorMessage(startError));
    } finally {
      setBusyStart(false);
    }
  }

  async function createTeamRoom() {
    setTeamBusy("create");
    setError(null);
    setNotice(null);

    try {
      const backend = getBackend();
      const currentUser = await resolveCurrentUser();
      const result = await backend.rpc("create_room", {
        p_user_id: currentUser.id,
        p_role: teamCreateRole,
      });
      if (result.error) throw new Error(errorMessage(result.error));

      const createdRoom = firstRow<RoomRow>(result.data);
      if (!createdRoom) throw new Error("3인 방을 만들지 못했습니다.");

      const nextRoom = normalizeRoom(createdRoom);
      setDrillMode("team");
      setRoom(nextRoom);
      setPlayers([]);
      setClues([]);
      setEvents([]);
      setProof(null);
      setLastCommand(null);
      setRemaining(TEAM_DRILL_SECONDS);
      setPhase(nextRoom.status === "running" ? "drill" : "waiting");
      await loadRoomData(nextRoom.id, false);
    } catch (teamError) {
      setError(errorMessage(teamError));
    } finally {
      setTeamBusy(null);
    }
  }

  async function joinTeamRoom() {
    setTeamBusy("join");
    setError(null);
    setNotice(null);

    try {
      const backend = getBackend();
      const currentUser = await resolveCurrentUser();
      const result = await backend.rpc("join_room", {
        p_code: teamJoinCode.trim().toUpperCase(),
        p_user_id: currentUser.id,
        p_role: teamJoinRole,
      });
      if (result.error) throw new Error(errorMessage(result.error));

      const joinedRoom = firstRow<RoomRow>(result.data);
      if (!joinedRoom) throw new Error("3인 방에 참가하지 못했습니다.");

      const nextRoom = normalizeRoom(joinedRoom);
      setDrillMode("team");
      setRoom(nextRoom);
      setPlayers([]);
      setClues([]);
      setEvents([]);
      setProof(null);
      setLastCommand(null);
      setRemaining(TEAM_DRILL_SECONDS);
      setPhase(nextRoom.status === "running" ? "drill" : "waiting");
      await loadRoomData(nextRoom.id, false);
    } catch (joinError) {
      setError(errorMessage(joinError));
    } finally {
      setTeamBusy(null);
    }
  }

  async function signOut() {
    try {
      await getBackend().auth.signOut();
    } catch (signOutError) {
      setError(errorMessage(signOutError));
    } finally {
      setUser(null);
      resetToLanding();
    }
  }

  function resetToLanding() {
    setPhase("landing");
    setDrillMode("solo");
    setRoom(null);
    setPlayers([]);
    setClues([]);
    setEvents([]);
    setRemaining(SOLO_DRILL_SECONDS);
    setProof(null);
    setLastCommand(null);
    setError(null);
    setNotice(null);
  }

  async function shareClue(clueId: number) {
    if (activeRoomId === null) return;
    setSharingId(clueId);
    setError(null);

    try {
      const backend = getBackend();
      const result = await backend.rpc("share_clue", { p_clue_id: clueId });
      if (result.error) throw new Error(errorMessage(result.error));
      await loadRoomData(activeRoomId, drillMode === "solo");
    } catch (shareError) {
      setError(errorMessage(shareError));
    } finally {
      setSharingId(null);
    }
  }

  async function sendCommand(type: CommandType) {
    if (activeRoomId === null) return;

    setCommandBusy(type);
    setError(null);

    try {
      const backend = getBackend();
      const idempotencyKey = newIdempotencyKey();
      const payload = type === "scale" ? { replicas: 2 } : {};
      const result = await backend.rpc("submit_drill_command", {
        p_room_id: activeRoomId,
        p_type: type,
        p_idempotency_key: idempotencyKey,
        p_payload: payload,
      });
      if (result.error) throw new Error(errorMessage(result.error));
      setLastCommand({ type, key: idempotencyKey });
      const latestRoom = await loadRoomData(activeRoomId, drillMode === "solo");
      if (latestRoom?.status === "ended") setPhase("result");
    } catch (commandError) {
      setError(errorMessage(commandError));
    } finally {
      setCommandBusy(null);
    }
  }

  async function checkRlsProof() {
    if (activeRoomId === null) return;
    setProofBusy(true);
    setError(null);

    try {
      const backend = getBackend();
      const result = await backend
        .from("clues")
        .select("id,role,title")
        .eq("room_id", activeRoomId)
        .neq("role", myRole ?? "support")
        .is("shared_at", null);
      if (result.error) throw new Error(errorMessage(result.error));

      const rows = asRows<{ id: number | string; role: string; title: string }>(
        result.data,
      );
      setProof({
        count: rows.length,
        checkedAt: new Date().toLocaleTimeString("ko-KR"),
        rows,
      });
    } catch (proofError) {
      setError(errorMessage(proofError));
    } finally {
      setProofBusy(false);
    }
  }

  const ownClues = clues
    .filter((clue) => clue.role === myRole)
    .sort((a, b) => a.id - b.id);
  const botClues = clues
    .filter((clue) => clue.role !== myRole && clue.shared_at)
    .sort(
      (a, b) =>
        ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.id - b.id,
    );
  const resultClues = [...clues].sort(
    (a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.id - b.id,
  );
  const waitingPlayers = [...players].sort(
    (a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role],
  );
  const s1Clue = clues.find((clue) => clue.title === "S1");
  const rollbackExecuted = events.some((event) => event.type === "rollback");
  const scaleExecuted = events.some((event) => event.type === "scale");
  const isolationEvent = events.find(
    (event) => event.type === "isolation_proof",
  );

  return (
    <main className="min-h-screen bg-slate-50 px-4 py-6 text-slate-900 sm:px-6 sm:py-10">
      <div className="mx-auto w-full max-w-5xl space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.24em] text-slate-500">
              FogDrill
            </p>
            <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">
              Incident drill
            </h1>
          </div>
          {user ? (
            <div className="flex max-w-full flex-wrap items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600">
              <span className="max-w-[220px] truncate">{user.email ?? user.id}</span>
              <button
                type="button"
                onClick={() => void signOut()}
                className="rounded-full px-2 py-1 font-semibold text-slate-900 hover:bg-slate-100"
              >
                로그아웃
              </button>
            </div>
          ) : null}
        </header>

        {error ? (
          <div
            role="alert"
            className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
          >
            {error}
          </div>
        ) : null}

        {notice ? (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
            {notice}
          </div>
        ) : null}

        {phase === "landing" ? (
          <section className={cardClass}>
            <div className="grid gap-8 md:grid-cols-[1.15fr_0.85fr]">
              <div className="flex flex-col justify-center">
                <span className="w-fit rounded-full bg-slate-900 px-3 py-1 text-xs font-semibold uppercase tracking-[0.18em] text-white">
                  60s solo · 8m team · RLS
                </span>
                <h2 className="mt-4 text-3xl font-bold tracking-tight sm:text-4xl">
                  Friday Checkout Crisis
                </h2>
                <p className="mt-3 max-w-xl text-base leading-7 text-slate-600">
                  One in three checkouts is failing. Your team has 60 seconds to
                  find out why.
                </p>
                <p className="mt-3 max-w-xl text-sm leading-6 text-slate-600">
                  You&apos;re Support. Share what matters and guide your
                  team&apos;s response. Your clues are visible only to you.
                </p>
                <p className="mt-2 text-xs font-semibold uppercase tracking-[0.14em] text-slate-500">
                  Checkout failure rate 34% · First report 2:06 PM
                </p>
                <ul className="mt-5 space-y-2 text-sm text-slate-600">
                  <li>모든 데이터는 RLS가 적용된 Data API로만 읽고 씁니다.</li>
                  <li>솔로에서는 Support 역할로 단서를 공유하고 봇 스크립트를 지켜봅니다.</li>
                  <li>rollback, restart, scale 명령은 idempotency key와 함께 제출됩니다.</li>
                </ul>
                <button
                  type="button"
                  onClick={() => void startSolo()}
                  disabled={!user || busyStart || authLoading}
                  className={`${primaryButtonClass} mt-6 w-full sm:w-fit`}
                >
                  {busyStart ? "솔로 방 생성 중..." : "60초 솔로 드릴 시작"}
                </button>
                {!user && !authLoading ? (
                  <p className="mt-3 text-sm text-slate-500">
                    로그인 또는 회원가입 후 시작할 수 있습니다.
                  </p>
                ) : null}
              </div>

              <div className="rounded-2xl bg-slate-100 p-4 sm:p-5">
                {authLoading ? (
                  <p className="text-sm text-slate-600">세션 확인 중...</p>
                ) : user ? (
                  <div className="space-y-3">
                    <p className="text-sm font-semibold text-slate-900">
                      로그인됨
                    </p>
                    <p className="break-all text-sm text-slate-600">
                      {user.email ?? user.id}
                    </p>
                    <p className="text-sm text-slate-600">
                      솔로 역할:{" "}
                      <span className="font-semibold text-slate-900">support</span>
                    </p>
                    <button
                      type="button"
                      onClick={() => void startSolo()}
                      disabled={busyStart}
                      className={`${secondaryButtonClass} w-full`}
                    >
                      새 솔로 방 만들기
                    </button>
                  </div>
                ) : (
                  <form onSubmit={handleAuth} className="space-y-3">
                    <div className="grid grid-cols-2 rounded-xl bg-white p-1 text-sm font-semibold">
                      <button
                        type="button"
                        onClick={() => setAuthMode("signin")}
                        className={`rounded-lg px-3 py-2 ${
                          authMode === "signin"
                            ? "bg-slate-900 text-white"
                            : "text-slate-600"
                        }`}
                      >
                        로그인
                      </button>
                      <button
                        type="button"
                        onClick={() => setAuthMode("signup")}
                        className={`rounded-lg px-3 py-2 ${
                          authMode === "signup"
                            ? "bg-slate-900 text-white"
                            : "text-slate-600"
                        }`}
                      >
                        회원가입
                      </button>
                    </div>

                    {authMode === "signup" ? (
                      <label className="block text-sm font-medium text-slate-700">
                        이름
                        <input
                          type="text"
                          value={name}
                          onChange={(event) => setName(event.target.value)}
                          autoComplete="name"
                          placeholder="Solo Player"
                          className={`${inputClass} mt-1`}
                        />
                      </label>
                    ) : null}

                    <label className="block text-sm font-medium text-slate-700">
                      이메일
                      <input
                        type="email"
                        required
                        value={email}
                        onChange={(event) => setEmail(event.target.value)}
                        autoComplete="email"
                        placeholder="you@example.com"
                        className={`${inputClass} mt-1`}
                      />
                    </label>

                    <label className="block text-sm font-medium text-slate-700">
                      비밀번호
                      <input
                        type="password"
                        required
                        minLength={8}
                        value={password}
                        onChange={(event) => setPassword(event.target.value)}
                        autoComplete={
                          authMode === "signup"
                            ? "new-password"
                            : "current-password"
                        }
                        placeholder="8자 이상"
                        className={`${inputClass} mt-1`}
                      />
                    </label>

                    <button
                      type="submit"
                      disabled={authBusy}
                      className={`${primaryButtonClass} w-full`}
                    >
                      {authBusy
                        ? "처리 중..."
                        : authMode === "signup"
                          ? "회원가입"
                          : "로그인"}
                    </button>
                  </form>
                )}
              </div>
            </div>

            <div className="mt-8 border-t border-slate-200 pt-6">
              <div className="mb-4">
                <h2 className="text-2xl font-bold tracking-tight">3인 드릴</h2>
                <p className="mt-1 text-sm text-slate-600">
                  역할을 골라 방을 만들거나, 6자리 코드로 친구의 방에
                  참가하세요. 3명이 모이면 8분 드릴이 자동으로 시작됩니다.
                </p>
              </div>
              <div className="grid gap-4 md:grid-cols-2">
                <div className="rounded-2xl bg-slate-100 p-4 sm:p-5">
                  <h3 className="text-base font-semibold">3인 드릴 만들기</h3>
                  <label className="mt-3 block text-sm font-medium text-slate-700">
                    내 역할
                    <select
                      value={teamCreateRole}
                      onChange={(event) =>
                        setTeamCreateRole(event.target.value as Role)
                      }
                      className={`${inputClass} mt-1`}
                    >
                      {ROLES.map((role) => (
                        <option key={role} value={role}>
                          {role}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    onClick={() => void createTeamRoom()}
                    disabled={!user || authLoading || teamBusy !== null}
                    className={`${primaryButtonClass} mt-4 w-full`}
                  >
                    {teamBusy === "create"
                      ? "방 만드는 중..."
                      : "3인 드릴 만들기"}
                  </button>
                </div>

                <div className="rounded-2xl bg-slate-100 p-4 sm:p-5">
                  <h3 className="text-base font-semibold">방 코드로 참가</h3>
                  <label className="mt-3 block text-sm font-medium text-slate-700">
                    방 코드
                    <input
                      type="text"
                      value={teamJoinCode}
                      onChange={(event) =>
                        setTeamJoinCode(
                          event.target.value.toUpperCase().replace(/\s/g, ""),
                        )
                      }
                      maxLength={6}
                      autoCapitalize="characters"
                      placeholder="ABC123"
                      className={`${inputClass} mt-1 font-mono uppercase tracking-[0.18em]`}
                    />
                  </label>
                  <label className="mt-3 block text-sm font-medium text-slate-700">
                    내 역할
                    <select
                      value={teamJoinRole}
                      onChange={(event) =>
                        setTeamJoinRole(event.target.value as Role)
                      }
                      className={`${inputClass} mt-1`}
                    >
                      {ROLES.map((role) => (
                        <option key={role} value={role}>
                          {role}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    onClick={() => void joinTeamRoom()}
                    disabled={!user || authLoading || teamBusy !== null}
                    className={`${secondaryButtonClass} mt-4 w-full`}
                  >
                    {teamBusy === "join" ? "참가 중..." : "방 코드로 참가"}
                  </button>
                </div>
              </div>
              {!user && !authLoading ? (
                <p className="mt-3 text-sm text-slate-500">
                  3인 드릴도 로그인 또는 회원가입 후 시작할 수 있습니다.
                </p>
              ) : null}
            </div>
          </section>
        ) : null}

        {phase === "waiting" && room ? (
          <section className={cardClass}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-xs font-semibold uppercase tracking-[0.2em] text-slate-500">
                  Team lobby
                </p>
                <h2 className="mt-1 text-2xl font-bold sm:text-3xl">
                  3인 드릴 대기 중
                </h2>
                <p className="mt-2 text-sm text-slate-600">
                  친구에게 아래 6자리 방 코드를 알려주세요. 3명이 모이면 자동으로
                  드릴이 시작됩니다.
                </p>
              </div>
              <button
                type="button"
                onClick={resetToLanding}
                className={secondaryButtonClass}
              >
                나가기
              </button>
            </div>

            <div className="mt-5 flex flex-wrap items-center gap-3">
              <div className="rounded-2xl bg-slate-900 px-5 py-3 font-mono text-2xl font-bold tracking-[0.2em] text-white sm:text-3xl">
                {room.code}
              </div>
              <div className="rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-700">
                {waitingPlayers.length}/3 참가
              </div>
              <div className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-semibold text-emerald-800">
                내 역할 · {myRole ?? "..."}
              </div>
            </div>

            <div className="mt-5 grid gap-3 sm:grid-cols-3">
              {waitingPlayers.length === 0 ? (
                <p className="text-sm text-slate-500 sm:col-span-3">
                  참가자 불러오는 중...
                </p>
              ) : (
                waitingPlayers.map((player) => (
                  <div
                    key={`${player.role}-${player.user_id ?? "bot"}`}
                    className="rounded-2xl border border-slate-200 p-4"
                  >
                    <span
                      className={`rounded-full px-2.5 py-1 text-xs font-semibold ${roleBadgeClass(
                        player.role,
                      )}`}
                    >
                      {player.role}
                    </span>
                    <p className="mt-3 font-semibold">
                      {player.display_name || player.role}
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      {player.user_id === user?.id ? "You" : "참가자"}
                    </p>
                  </div>
                ))
              )}
            </div>
          </section>
        ) : null}

        {phase === "drill" && room ? (
          <section className="space-y-4">
            <div className="grid gap-4 md:grid-cols-[1.15fr_0.85fr]">
              <div className="rounded-3xl bg-slate-900 p-5 text-white shadow-sm sm:p-6">
                <p className="text-sm font-medium text-slate-300">남은 시간</p>
                <div
                  aria-live="polite"
                  className="mt-1 text-6xl font-bold tabular-nums tracking-tight sm:text-7xl"
                >
                  {formatRemaining(remaining, drillMode)}
                </div>
                <div className="mt-4 flex flex-wrap gap-2 text-xs font-semibold">
                  <span className="rounded-full bg-emerald-400/20 px-3 py-1 text-emerald-200">
                    내 역할 · {myRole ?? "..."}
                  </span>
                  <span className="rounded-full bg-white/10 px-3 py-1 text-slate-200">
                    {room.code}
                  </span>
                  <span className="rounded-full bg-white/10 px-3 py-1 text-slate-200">
                    {room.status}
                  </span>
                  <span className="rounded-full bg-white/10 px-3 py-1 text-slate-200">
                    {room.time_scale}x clue clock
                  </span>
                </div>
                {room.scenario_state === "SCALED_WORSE" ? (
                  <p className="mt-4 rounded-2xl bg-rose-500/20 px-4 py-3 text-sm text-rose-100">
                    {outcomeMessage(room.scenario_state)}
                  </p>
                ) : null}
                {nowMs > 0 &&
                room.rollback_due_at &&
                new Date(room.rollback_due_at).getTime() > nowMs ? (
                  <p className="mt-3 text-sm font-semibold text-amber-200">
                    자동 Rollback까지{" "}
                    {Math.max(
                      0,
                      Math.ceil(
                        (new Date(room.rollback_due_at).getTime() - nowMs) /
                          1000,
                      ),
                    )}
                    초
                  </p>
                ) : null}
                {nowMs > 0 &&
                room.scale_due_at &&
                new Date(room.scale_due_at).getTime() > nowMs ? (
                  <p className="mt-2 text-xs text-slate-300">
                    SCALE 실행까지{" "}
                    {Math.max(
                      0,
                      Math.ceil(
                        (new Date(room.scale_due_at).getTime() - nowMs) / 1000,
                      ),
                    )}
                    초
                  </p>
                ) : null}
              </div>

              <div className={cardClass}>
                <h3 className="text-base font-semibold">명령 제출</h3>
                <p className="mt-1 text-sm text-slate-600">
                  각 제출마다 새 idempotency key를 생성합니다.
                </p>
                <p className="mt-3 text-xs font-semibold text-slate-700">
                  As Support, you approve the team&apos;s action.
                </p>
                <div className="mt-3 grid gap-2 sm:grid-cols-3 md:grid-cols-1">
                  <button
                    type="button"
                    onClick={() => void sendCommand("rollback")}
                    disabled={commandBusy !== null}
                    className={secondaryButtonClass}
                  >
                    {commandBusy === "rollback"
                      ? "제출 중..."
                      : "Rollback · revert latest release"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void sendCommand("restart")}
                    disabled={commandBusy !== null}
                    className={secondaryButtonClass}
                  >
                    {commandBusy === "restart"
                      ? "제출 중..."
                      : "Restart · reboot servers"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void sendCommand("scale")}
                    disabled={commandBusy !== null}
                    className={secondaryButtonClass}
                  >
                    {commandBusy === "scale"
                      ? "제출 중..."
                      : "Scale · add servers"}
                  </button>
                </div>
                {lastCommand ? (
                  <p className="mt-3 break-all rounded-xl bg-slate-50 px-3 py-2 text-xs text-slate-500">
                    마지막 {lastCommand.type} key: {lastCommand.key}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-[1.2fr_0.8fr]">
              <section className={cardClass}>
                <div className="flex items-end justify-between gap-3">
                  <div>
                    <h3 className="text-base font-semibold">내 단서</h3>
                    <p className="mt-1 text-sm text-slate-600">
                      {myRole ?? "내"} 역할로 공개된 단서만 표시됩니다.
                    </p>
                  </div>
                  <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-semibold text-emerald-800">
                    {ownClues.length}개 공개
                  </span>
                </div>

                <div className="mt-4 space-y-3">
                  {ownClues.length === 0 ? (
                    <p className="rounded-2xl border border-dashed border-slate-300 p-4 text-sm text-slate-500">
                      아직 공개된 내 단서가 없습니다.
                    </p>
                  ) : (
                    ownClues.map((clue) => (
                      <article
                        key={clue.id}
                        className="rounded-2xl border border-slate-200 p-4"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span
                            className={`rounded-full px-2.5 py-1 text-xs font-semibold ${roleBadgeClass(
                              clue.role,
                            )}`}
                          >
                            {clue.role}
                          </span>
                          <span className="text-xs text-slate-500">
                            공개 {clue.revealed_at ? new Date(clue.revealed_at).toLocaleTimeString("ko-KR") : "-"}
                          </span>
                        </div>
                        <h4 className="mt-3 font-semibold">{clue.title}</h4>
                        <p className="mt-1 text-sm leading-6 text-slate-600">
                          {clue.body}
                        </p>
                        {clue.card?.lines?.length ? (
                          <div className="mt-3 grid gap-2 rounded-xl bg-slate-50 p-3 text-sm">
                            {clue.card.lines.map((line) => (
                              <div
                                key={line.label}
                                className="flex flex-wrap justify-between gap-2"
                              >
                                <span className="text-slate-600">{line.label}</span>
                                <span className="font-semibold text-slate-900">
                                  {line.value}
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs text-slate-500">
                            {clue.shared_at
                              ? `공유됨 · ${actorLabel(
                                  clue.role,
                                  players,
                                  clue.shared_by,
                                  user?.id,
                                )}`
                              : "아직 공유되지 않음"}
                          </span>
                          <button
                            type="button"
                            onClick={() => void shareClue(clue.id)}
                            disabled={sharingId !== null || clue.shared_at !== null}
                            className={secondaryButtonClass}
                          >
                            {sharingId === clue.id
                              ? "공유 중..."
                              : clue.shared_at
                                ? "공유 완료"
                                : "팀에 공유"}
                          </button>
                        </div>
                      </article>
                    ))
                  )}
                </div>
              </section>

              <div className="space-y-4">
                <section className={cardClass}>
                  <h3 className="text-base font-semibold">
                    {drillMode === "solo"
                      ? "공유된 봇 단서"
                      : "공유된 팀원 단서"}
                  </h3>
                  <p className="mt-1 text-sm text-slate-600">
                    {drillMode === "solo"
                      ? "서버 RPC가 실제로 공유한 단서만 보입니다."
                      : "팀원이 실제로 공유한 단서만 보입니다."}
                  </p>
                  <div className="mt-4 space-y-3">
                    {botClues.length === 0 ? (
                      <div className="rounded-2xl border border-dashed border-slate-300 p-4 text-sm text-slate-500">
                        <p>
                          {drillMode === "solo"
                            ? "아직 공유된 봇 단서가 없습니다."
                            : "아직 공유된 팀원 단서가 없습니다."}
                        </p>
                        {drillMode === "solo" ? (
                          <p className="mt-2 text-xs">
                            봇 공유와 명령은 서버 RPC가 기록합니다.
                          </p>
                        ) : null}
                      </div>
                    ) : (
                      botClues.map((clue) => (
                        <article
                          key={clue.id}
                          className="rounded-2xl border border-slate-200 p-4"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span
                              className={`rounded-full px-2.5 py-1 text-xs font-semibold ${roleBadgeClass(
                                clue.role,
                              )}`}
                            >
                              {clue.role}
                            </span>
                            <span className="text-xs text-slate-500">
                              {actorLabel(
                                clue.role,
                                players,
                                clue.shared_by,
                                user?.id,
                              )}
                            </span>
                          </div>
                          <h4 className="mt-3 font-semibold">{clue.title}</h4>
                          <p className="mt-1 text-sm leading-6 text-slate-600">
                            {clue.body}
                          </p>
                        </article>
                      ))
                    )}
                  </div>
                </section>

                <section className={cardClass}>
                  <h3 className="text-base font-semibold">이벤트</h3>
                  <div className="mt-3 space-y-2">
                    {events.length === 0 ? (
                      <p className="text-sm text-slate-500">
                        아직 이벤트가 없습니다.
                      </p>
                    ) : (
                      [...events]
                        .slice(-8)
                        .reverse()
                        .map((event) => (
                          <div
                            key={event.seq}
                            className="flex items-start justify-between gap-3 rounded-xl bg-slate-50 px-3 py-2 text-xs"
                          >
                            <div>
                              <p className="font-semibold text-slate-800">
                                #{event.seq} {eventLabel(event)}
                              </p>
                              <p className="mt-0.5 text-slate-500">
                                {eventDescription(
                                  event,
                                  clues,
                                  players,
                                  user?.id,
                                  myRole,
                                )}
                              </p>
                            </div>
                            <time className="shrink-0 text-slate-500">
                              {new Date(event.created_at).toLocaleTimeString("ko-KR")}
                            </time>
                          </div>
                        ))
                    )}
                  </div>
                </section>
              </div>
            </div>
          </section>
        ) : null}

        {phase === "result" && room ? (
          <section className="space-y-4">
            <div className={cardClass}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-[0.2em] text-slate-500">
                    Drill complete · {durationLabel}
                  </p>
                  <h2 className="mt-1 text-2xl font-bold sm:text-3xl">
                    The PDF That Broke Checkout
                  </h2>
                  <p className="mt-3 max-w-3xl text-sm leading-6 text-slate-600">
                    PDF downloads were holding the same database connections that
                    checkout needed. Each server&apos;s 20 lines were full, even
                    though the database still had 20 free.
                  </p>
                  {outcomeMessage(room.scenario_state) ? (
                    <p className="mt-3 rounded-2xl bg-slate-900 px-4 py-3 text-sm leading-6 text-white">
                      {outcomeMessage(room.scenario_state)}
                    </p>
                  ) : null}
                </div>
                <button
                  type="button"
                  onClick={resetToLanding}
                  className={primaryButtonClass}
                >
                  다시 시작
                </button>
              </div>

              <div className="mt-6 rounded-2xl border border-slate-200 bg-slate-50 p-4 sm:p-5">
                <p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">
                  Information-sharing delay
                </p>
                <p className="mt-2 text-2xl font-bold tracking-tight sm:text-3xl">
                  {clueShareStatus(s1Clue, room.ended_at)}
                </p>
                <p className="mt-2 text-xs text-slate-500">
                  Critical Support clue S1 · {room.code}
                </p>
              </div>

              <div className="mt-6">
                <h3 className="text-base font-semibold">Timeline</h3>
                <div className="mt-3 space-y-2">
                  {events.length === 0 ? (
                    <p className="text-sm text-slate-500">
                      기록된 이벤트가 없습니다.
                    </p>
                  ) : (
                    events.map((event) => (
                      <div
                        key={event.seq}
                        className="flex items-start justify-between gap-3 rounded-xl border border-slate-200 px-3 py-2 text-xs"
                      >
                        <div>
                          <p className="font-semibold text-slate-800">
                            #{event.seq} {eventLabel(event)}
                          </p>
                          <p className="mt-0.5 text-slate-600">
                            {eventDescription(
                              event,
                              clues,
                              players,
                              user?.id,
                              myRole,
                            )}
                          </p>
                        </div>
                        <time className="shrink-0 text-slate-500">
                          {new Date(event.created_at).toLocaleTimeString("ko-KR")}
                        </time>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="mt-6 rounded-2xl bg-slate-100 p-4 text-sm leading-6 text-slate-700">
                <p>
                  Imagine 80 phone lines shared by two departments. PDF requests
                  stayed on hold for 30–40 seconds, leaving checkout callers
                  waiting.
                </p>
                {scaleExecuted ? (
                  <p className="mt-2 font-semibold text-slate-900">
                    Adding more phones didn&apos;t increase the switchboard&apos;s
                    100-line limit.
                  </p>
                ) : null}
              </div>

              {rollbackExecuted && !s1Clue?.shared_at ? (
                <div className="mt-4 inline-flex rounded-full border border-amber-300 bg-amber-50 px-4 py-2 text-xs font-semibold text-amber-900">
                  Rollback executed before the customer reports were shared.
                </div>
              ) : null}
            </div>

            <details className={cardClass}>
              <summary className="cursor-pointer text-base font-semibold">
                단서 표 · 격리 증명 자세히 보기
              </summary>

              <div className="mt-5 overflow-x-auto">
                <table className="w-full min-w-[640px] border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500">
                      <th className="py-2 pr-3">Clue</th>
                      <th className="py-2 pr-3">Role</th>
                      <th className="py-2 pr-3">Text</th>
                      <th className="py-2">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {resultClues.map((clue) => (
                      <tr key={clue.id} className="border-b border-slate-100 align-top">
                        <td className="py-3 pr-3 font-semibold">{clue.title}</td>
                        <td className="py-3 pr-3">
                          <span
                            className={`rounded-full px-2.5 py-1 text-xs font-semibold ${roleBadgeClass(
                              clue.role,
                            )}`}
                          >
                            {clue.role}
                          </span>
                        </td>
                        <td className="py-3 pr-3 leading-6 text-slate-600">
                          <p>{clue.body}</p>
                          {clue.card?.lines?.map((line) => (
                            <p key={line.label} className="mt-1 text-xs font-semibold text-slate-800">
                              {line.label}: {line.value}
                            </p>
                          ))}
                        </td>
                        <td className="py-3 text-xs font-medium text-slate-700">
                          {clueShareStatus(clue, room.ended_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <p className="mt-5 rounded-xl bg-slate-50 px-4 py-3 text-sm font-semibold text-slate-800">
                Database CPU was only 8%, even as connections filled up.
              </p>

              <div className="mt-4">
                <h3 className="text-base font-semibold">Database isolation test</h3>
                {isolationEvent ? (
                  <div className="mt-3 overflow-x-auto">
                    <table className="w-full min-w-[520px] border-collapse text-left text-sm">
                      <thead>
                        <tr className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500">
                          <th className="py-2 pr-3">Session</th>
                          <th className="py-2 pr-3">Clue</th>
                          <th className="py-2 pr-3">Rows returned</th>
                          <th className="py-2">Event</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td className="py-3 pr-3">Support</td>
                          <td className="py-3 pr-3">I2</td>
                          <td className="py-3 pr-3 font-semibold">
                            {isolationEvent.payload?.rows ?? 0}
                          </td>
                          <td className="py-3 text-xs text-slate-500">
                            #{isolationEvent.seq} ·{" "}
                            {new Date(isolationEvent.created_at).toLocaleTimeString("ko-KR")}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                    <p className="mt-2 break-all rounded-xl bg-slate-50 px-3 py-2 text-xs text-slate-500">
                      events: {JSON.stringify(isolationEvent.payload)}
                    </p>
                  </div>
                ) : (
                  <p className="mt-2 text-sm text-slate-500">
                    격리 증명은 드릴 종료 전에 실행되지 않았습니다.
                  </p>
                )}
              </div>

              <div className="mt-5">
                <h3 className="text-base font-semibold">RLS 증명 패널</h3>
                <p className="mt-1 text-sm leading-6 text-slate-600">
                  같은 방의 다른 역할이 아직 공유하지 않은 단서를 Data API로
                  조회합니다. RLS가 숨기면 0행이어야 합니다.
                </p>
                <button
                  type="button"
                  onClick={() => void checkRlsProof()}
                  disabled={proofBusy}
                  className={`${primaryButtonClass} mt-3 w-full sm:w-auto`}
                >
                  {proofBusy ? "조회 중..." : "다른 역할 미공유 단서 조회"}
                </button>
                {proof ? (
                  <div
                    className={`mt-3 rounded-2xl border px-4 py-3 text-sm ${
                      proof.count === 0
                        ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                        : "border-rose-200 bg-rose-50 text-rose-800"
                    }`}
                  >
                    <p className="font-semibold">
                      {proof.count} rows · {proof.checkedAt}
                    </p>
                    <p className="mt-1 text-xs opacity-80">
                      query: role != {myRole ?? "support"} AND shared_at IS NULL
                    </p>
                  </div>
                ) : null}
              </div>
            </details>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-900">
              A feature switch could let the team disable PDF downloads without
              rolling back the entire release.
            </div>
          </section>
        ) : null}
      </div>
    </main>
  );
}
