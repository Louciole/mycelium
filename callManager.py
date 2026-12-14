"""
Call Manager - Gestion hybride des appels P2P/SFU
Gère automatiquement le passage de P2P (<4 participants) à SFU (≥4 participants)

The call_session row is the only state: every web instance (and the worker's liveness sweep) reads
it, and every change runs in a transaction that locks the row (SELECT … FOR UPDATE), so two
instances changing one call never lose each other's change. Nothing is kept in memory.
"""
import json
from datetime import datetime

from psycopg.types.json import Jsonb


def _int_keys(d):
    return {int(k): v for k, v in (d or {}).items()}


class CallManager:

    # SFU not yet implemented — keep P2P for all call sizes for now
    SFU_THRESHOLD = 999

    def __init__(self, db):
        self.db = db

    # ------------------------------------------------------------------ reads
    def get(self, call_id):
        """The active call `call_id`, or None."""
        if call_id is None:
            return None
        row = self.db._do(lambda c: c.execute(
            "SELECT * FROM call_session WHERE id = %s AND active", (int(call_id),)).fetchone())
        return CallSession.from_row(row) if row else None

    def all_active(self):
        rows = self.db._do(lambda c: c.execute("SELECT * FROM call_session WHERE active ORDER BY id").fetchall())
        return [CallSession.from_row(r) for r in rows]

    def get_active_call_ids_for_user(self, user_id):
        """Active calls this user is a participant of."""
        rows = self.db._do(lambda c: c.execute(
            "SELECT id FROM call_session WHERE active AND participants @> %s", (Jsonb([int(user_id)]),)).fetchall())
        return [r["id"] for r in rows]

    def get_call_by_conversation(self, conv_id):
        row = self.db._do(lambda c: c.execute(
            "SELECT * FROM call_session WHERE conversation_id = %s AND active ORDER BY id LIMIT 1",
            (conv_id,)).fetchone())
        return CallSession.from_row(row) if row else None

    def get_call_by_vocal_channel(self, vocal_channel_id):
        row = self.db._do(lambda c: c.execute(
            "SELECT * FROM call_session WHERE vocal_channel_id = %s AND active ORDER BY id LIMIT 1",
            (vocal_channel_id,)).fetchone())
        return CallSession.from_row(row) if row else None

    def get_call_state(self, conv_id):
        call = self.get_call_by_conversation(conv_id)
        if call:
            return call.to_dict()
        return None

    # ---------------------------------------------------------------- changes
    def _locked(self, call_id, fn):
        """fn(call) on the row locked for this transaction; fn returns the result. The call's
        state is written back after fn (fn may also end it: call.active = False)."""
        def run(conn):
            with conn.transaction():
                row = conn.execute("SELECT * FROM call_session WHERE id = %s AND active FOR UPDATE",
                                   (int(call_id),)).fetchone()
                if not row:
                    return None
                call = CallSession.from_row(row)
                result = fn(call)
                conn.execute(
                    "UPDATE call_session SET participants = %s, mode = %s, clients = %s, voice_states = %s, "
                    "missing_since = %s, stuck_reports = %s, active = %s, "
                    "ended_at = CASE WHEN %s THEN ended_at ELSE now() END WHERE id = %s",
                    (Jsonb(call.participants), call.mode, Jsonb(call.clients), Jsonb(call.voice_states),
                     Jsonb(call.missing_since), Jsonb(call.stuck_reports), call.active, call.active, call.id))
                return result
        return self.db._do(run)

    def update(self, call_id, fn):
        """Applies fn(call) to the call's state (voice states, client, liveness…). Returns fn's result,
        or None if the call is over."""
        return self._locked(call_id, fn)

    def create_call_for_vocal_channel(self, vocal_channel_id, initiator_id, call_type='audio'):
        existing = self.get_call_by_vocal_channel(vocal_channel_id)
        if existing:
            return self.join_call(existing.id, initiator_id)

        started_at = datetime.now()
        # A partial unique index (idx_call_session_active_vocal) guarantees at most
        # one active call per vocal channel. If two users join an empty channel at
        # the same instant, the loser's insert hits ON CONFLICT DO NOTHING and gets
        # no id back — we then just join the call the winner created.
        try:
            call_id = self.db.insertDict('call_session', {
                'vocal_channel_id': vocal_channel_id,
                'participants': json.dumps([initiator_id]),
                'started_at': started_at,
                'call_type': call_type,
                'mode': 'p2p',
                'active': True
            }, getId=True)
        except Exception:
            call_id = None

        if not call_id:
            existing = self.get_call_by_vocal_channel(vocal_channel_id)
            if existing:
                return self.join_call(existing.id, initiator_id)
            return None

        call = CallSession(call_id, None, [initiator_id], call_type, vocal_channel_id=vocal_channel_id,
                           started_at=started_at)
        return {'call': call, 'mode_changed': False, 'created': True}

    def create_call(self, conv_id, initiator_id, call_type='audio'):
        """The conversation's active call, created if there is none. A partial unique index
        (idx_call_session_active_conversation) keeps it to one: two people calling each other at
        once, on two instances, both end up in the same call."""
        existing_call = self.get_call_by_conversation(conv_id)
        if existing_call:
            return existing_call

        started_at = datetime.now()
        row = self.db._do(lambda c: c.execute(
            "INSERT INTO call_session (conversation_id, participants, started_at, call_type, mode, active) "
            "VALUES (%s, %s, %s, %s, 'p2p', true) "
            "ON CONFLICT (conversation_id) WHERE active AND conversation_id IS NOT NULL DO NOTHING RETURNING id",
            (conv_id, json.dumps([initiator_id]), started_at, call_type)).fetchone())
        if row is None:   # the other caller's insert won: theirs is the call
            return self.get_call_by_conversation(conv_id)
        return CallSession(row["id"], conv_id, [initiator_id], call_type, started_at=started_at)

    def join_call(self, call_id, user_id):
        def join(call):
            if user_id in call.participants:
                return {'call': call, 'mode_changed': False}
            call.participants.append(user_id)
            old_mode = call.mode
            if len(call.participants) >= self.SFU_THRESHOLD:
                call.mode = 'sfu'
            return {'call': call, 'mode_changed': old_mode != call.mode, 'old_mode': old_mode, 'new_mode': call.mode}
        return self._locked(call_id, join)

    def leave_call(self, call_id, user_id):
        def leave(call):
            if user_id not in call.participants:
                return {'call': call, 'mode_changed': False, 'ended': False}
            call.forget(user_id)
            if not call.participants:
                call.active = False
                return {'call': call, 'ended': True}
            old_mode = call.mode
            if len(call.participants) < self.SFU_THRESHOLD:
                call.mode = 'p2p'
            return {'call': call, 'mode_changed': old_mode != call.mode, 'old_mode': old_mode,
                    'new_mode': call.mode, 'ended': False}
        return self._locked(call_id, leave)

    def end_call(self, call_id):
        def end(call):
            call.active = False
            return {'call': call, 'ended': True}
        return self._locked(call_id, end)


class CallSession:
    @classmethod
    def from_row(cls, row):
        participants = row['participants']  # jsonb, usually already a list
        if isinstance(participants, str):
            participants = json.loads(participants)
        call = cls(row['id'], row.get('conversation_id'), participants, row['call_type'],
                   row['mode'], row.get('vocal_channel_id'), row.get('started_at'))
        call.clients = _int_keys(row.get('clients'))
        call.voice_states = _int_keys(row.get('voice_states'))
        call.missing_since = _int_keys(row.get('missing_since'))
        call.stuck_reports = {int(t): _int_keys(r) for t, r in (row.get('stuck_reports') or {}).items()}
        call.active = row.get('active', True)
        return call

    def __init__(self, call_id, conversation_id, participants, call_type='audio', mode=None, vocal_channel_id=None,
                 started_at=None):
        self.id = call_id
        self.conversation_id = conversation_id
        self.vocal_channel_id = vocal_channel_id
        self.participants = participants  # Liste d'IDs utilisateurs
        self.call_type = call_type  # 'audio' ou 'video'
        # Use provided mode or calculate based on participants
        self.mode = mode if mode is not None else ('p2p' if len(participants) < CallManager.SFU_THRESHOLD else 'sfu')
        self.started_at = started_at or datetime.now()
        self.active = True
        # {user_id: {"muted", "deafened", "video", "screen", "screen_audio"}} — what each participant
        # last announced (voiceState WS message), shown on tiles and in the sidebar.
        self.voice_states = {}
        # {user_id: client id} the participant is in the call from (vocalJoin / callStart /
        # callJoin), so a WS drop only hangs up the call of the tab that was in it
        # (Mycelium._cleanup_user_calls). Any instance can tell whether it lives (active_client).
        self.clients = {}
        # Liveness (sweep_calls / report_stuck_peer): {user_id: dbNow() first seen
        # without a live client} — the database clock (Mycelium.dbNow): stored, read by every process
        self.missing_since = {}
        # {target_id: {reporter_id: dbNow()}} — "stuck connecting to target"
        self.stuck_reports = {}

    def forget(self, user_id):
        self.participants.remove(user_id)
        for state in (self.voice_states, self.clients, self.missing_since, self.stuck_reports):
            state.pop(user_id, None)
        for reports in self.stuck_reports.values():
            reports.pop(user_id, None)

    def to_dict(self):
        return {
            'id': self.id,
            'conversation_id': self.conversation_id,
            'vocal_channel_id': self.vocal_channel_id,
            'participants': self.participants,
            'participant_count': len(self.participants),
            'call_type': self.call_type,
            'mode': self.mode,
            'active': True,
            'started_at': self.started_at.isoformat(),
            # Epoch ms so clients can run a duration timer without timezone guessing
            'started_at_ms': int(self.started_at.timestamp() * 1000),
            'voice_states': self.voice_states,
        }
