"""WebSocket message handlers.

One async function per ``data["type"]`` handled by the live WS connection. Each
takes the live Mycelium instance as ``self`` plus the raw ``websocket`` and the
decoded ``data`` dict. ``server.py``'s ``_handle_messages`` loop dispatches to
these via the ``HANDLERS`` table at the bottom of this module.

These were extracted verbatim from the original ``_handle_messages`` switch; the
only change is that top-level ``continue`` (skip this message) became ``return``.
"""
import json

from message_helpers import _lookupMessagePlace


async def register(self, websocket, data):
    self.waiting_clients[self.currentWaiting] = {"connection": websocket, "uid": data["uid"]}
    self.currentWaiting += 1
    answer = {"type": "register_request", "servId": self.id, "connectionId": self.currentWaiting - 1}
    await websocket.send(json.dumps(answer))


async def unregister(self, websocket, data):
    print("unregister received")
    # A socket still in its handshake has no clientID (and waiting_clients is keyed by
    # connectionId, not clientID): its pending entry is dropped by _cleanup_connection.
    if self.checkWSAuth(websocket, data.get("clientID")):
        client = self.db.getSomething("active_client", data["clientID"])
        self.db.deleteSomething("active_client", data["clientID"])
        self.db.deleteSomething("subscription", data["clientID"], selector="client")
        self.pool.pop(data["clientID"])
        await self.sendStatusUpdatesAsync(client["userid"])


async def typing(self, websocket, data):
    if not self.checkWSAuth(websocket, data.get("clientID")):
        return

    sender = self.db.getSomething("active_client", data["clientID"])
    sender_uid = sender["userid"]
    # A text channel, a forum post or a vocal chat: viewers of that channel
    channel, channel_type = _lookupMessagePlace(self, data["conv"])
    if channel:
        # Sender must be able to view the channel.
        if not self.checkChannelAccess(sender_uid, channel["id"], channel_type, "view"):
            return
        rights = self.channelMembersRights(channel, channel_type)
        members = [{"account": a} for a, r in rights.items() if "view-channels" in r]
    else:
        # Sender must be a member of the conversation.
        if not self.db.getFilters("accessconversation", ["conversation", "=", data["conv"], "and", "account", "=", sender_uid]):
            return
        members = self.db.getAll("accessconversation", data["conv"], "conversation")

    payload = {"type": "typing", "conv": data["conv"], "uid": sender_uid}
    for user in members:
        if user["account"] != sender_uid:
            await self.sendNotificationAsync(user["account"], payload)


async def change_activity(self, websocket, data):
    if self.checkWSAuth(websocket, data["clientID"]):
        self.db.edit("active_client", data["clientID"], "idle", data["idle"])
        client = self.db.getSomething("active_client", data["clientID"])
        await self.sendStatusUpdatesAsync(client["userid"])


async def call_start(self, websocket, data):
    if self.checkWSAuth(websocket, data["clientID"]):
        client = self.db.getSomething("active_client", data["clientID"])
        conv_id = data.get("conversation_id")
        call_type = data.get("call_type", "audio")

        access = self.db.getFilters("accessconversation",
            ["conversation", "=", conv_id, "and", "account", "=", client["userid"]])

        # A block either way: no call in a DM (as send_message refuses its messages)
        if access:
            peer = self.dm_peer(conv_id, client["userid"])
            if peer is not None and self.is_blocked(client["userid"], peer):
                return

        if access:
            call = self.callManager.create_call(conv_id, client["userid"], call_type)
            if client["userid"] in call.participants:
                call.sockets[client["userid"]] = websocket   # see Mycelium._cleanup_user_calls

            members = self.db.getAll("accessconversation", conv_id, "conversation")

            print(f"🔔 [call_started] Conv {conv_id}: {len(members)} members, initiated by user {client['userid']}")

            # Group members who blocked the caller aren't rung
            blockers = self.blockers_of(client["userid"])
            for member in members:
                member_id = member["account"]
                if member_id == client["userid"] or member_id in blockers:
                    continue

                print(f"Sending call_started to user {member_id}")

                try:
                    await self.sendNotificationAsync(member_id, {
                        "type": "call_started",
                        "content": call.to_dict()
                    })

                    # Send Push Notification for Incoming Call
                    self.sendPushNotification(member_id, {
                        "title": "Incoming Call",
                        "body": "Incoming call...",
                        "data": {
                            "type": "call",
                            "callId": str(call.id),
                            "convId": str(conv_id)
                        }
                    })

                    print(f"Sent call_started to user {member_id}")
                except Exception as e:
                    print(f"Error sending to user {member_id}: {e}")


def _can_join_call(self, uid, call_id):
    """Access control for joining an existing call over the WebSocket, mirroring
    the REST /join_call (conversation membership) and /join_vocal_channel (server
    membership + channel view right) checks. Returns True iff `uid` may join
    `call_id`. Without this, any authenticated client could join an arbitrary
    call id and enter its WebRTC signaling mesh (private-call eavesdropping)."""
    if call_id is None:
        return False
    call = self.callManager.active_calls.get(int(call_id))
    if call:
        conv_id, vocal_id = call.conversation_id, call.vocal_channel_id
    else:
        row = self.db.getSomething("call_session", int(call_id))
        if not row or not row.get("active"):
            return False
        conv_id, vocal_id = row.get("conversation_id"), row.get("vocal_channel_id")

    if vocal_id:
        chan = self.db.getSomething("vocal_channel", vocal_id)
        if not chan:
            return False
        if not self.db.getFilters("accessserver", ["server", "=", chan["server"], "and", "account", "=", uid]):
            return False
        return bool(self.checkChannelAccess(uid, int(vocal_id), "vocal", "view"))
    if conv_id:
        return bool(self.db.getFilters("accessconversation",
                    ["conversation", "=", conv_id, "and", "account", "=", uid]))
    return False


async def call_join(self, websocket, data):
    # Rejoindre un appel existant
    if self.checkWSAuth(websocket, data["clientID"]):
        client = self.db.getSomething("active_client", data["clientID"])
        call_id = data.get("call_id")

        # Authz: a stranger must not be able to join an arbitrary call id and
        # receive its WebRTC signaling (REST join_call/join_vocal_channel check
        # this; the WS path used to skip it).
        if not _can_join_call(self, client["userid"], call_id):
            return

        result = self.callManager.join_call(call_id, client["userid"])

        if result:
            call = result['call']
            call.sockets[client["userid"]] = websocket   # see Mycelium._cleanup_user_calls
            # Notifier tous les participants
            for participant_id in call.participants:
                await self.sendNotificationAsync(participant_id, {
                    "type": "call_participant_joined",
                    "content": {
                        "call": call.to_dict(),
                        "user_id": client["userid"],
                        "mode_changed": result['mode_changed']
                    }
                })

            # Si changement de mode, notifier le switch P2P->SFU
            if result['mode_changed']:
                for participant_id in call.participants:
                    await self.sendNotificationAsync(participant_id, {
                        "type": "call_mode_switch",
                        "content": {
                            "call_id": call_id,
                            "old_mode": result['old_mode'],
                            "new_mode": result['new_mode']
                        }
                    })


async def call_leave(self, websocket, data):
    # Quitter un appel (DM/group calls only; vocal channels use vocalLeave)
    if self.checkWSAuth(websocket, data["clientID"]):
        client = self.db.getSomething("active_client", data["clientID"])
        call_id = data.get("call_id")

        result = self.callManager.leave_call(call_id, client["userid"])

        if result:
            call = result['call']
            if call.vocal_channel_id:
                # Vocal channel — handled by vocalLeave, but clean up just in case
                await _broadcast_vocal_leave(self, call, client["userid"])
                return

            if result['ended']:
                members = self.db.getAll("accessconversation", call.conversation_id, "conversation")
                for member in members:
                    await self.sendNotificationAsync(member["account"], {
                        "type": "call_ended",
                        "content": {
                            "call_id": call_id,
                            "conversation_id": call.conversation_id
                        }
                    })
            else:
                for participant_id in call.participants:
                    await self.sendNotificationAsync(participant_id, {
                        "type": "call_participant_left",
                        "content": {
                            "call": call.to_dict(),
                            "user_id": client["userid"],
                            "mode_changed": result['mode_changed']
                        }
                    })

                if result['mode_changed']:
                    for participant_id in call.participants:
                        await self.sendNotificationAsync(participant_id, {
                            "type": "call_mode_switch",
                            "content": {
                                "call_id": call_id,
                                "old_mode": result['old_mode'],
                                "new_mode": result['new_mode']
                            }
                        })


async def call_signal(self, websocket, data):
    # Signaling WebRTC - routage selon le mode (callOffer | callAnswer | callIce)
    if self.checkWSAuth(websocket, data["clientID"]):
        client = self.db.getSomething("active_client", data["clientID"])
        call_id = data.get("call_id")
        target_user = data.get("target_user")

        call = self.callManager.active_calls.get(call_id)

        # Only a participant of the call may relay signaling.
        if call and client["userid"] in call.participants:
            if call.mode == 'p2p':
                # Mode P2P: relay direct vers le destinataire (participant only)
                if target_user and target_user in call.participants:
                    await self.sendNotificationAsync(target_user, {
                        "type": data["type"],
                        "content": {
                            "call_id": call_id,
                            "from_user": client["userid"],
                            "signal": data.get("signal")
                        }
                    })
            else:
                # Mode SFU: broadcaster à tous les autres participants
                for participant_id in call.participants:
                    if participant_id != client["userid"]:
                        await self.sendNotificationAsync(participant_id, {
                            "type": data["type"],
                            "content": {
                                "call_id": call_id,
                                "from_user": client["userid"],
                                "signal": data.get("signal")
                            }
                        })


async def call_hangup(self, websocket, data):
    # Raccrocher (alias de callLeave)
    if self.checkWSAuth(websocket, data["clientID"]):
        client = self.db.getSomething("active_client", data["clientID"])
        call_id = data.get("call_id")

        result = self.callManager.leave_call(call_id, client["userid"])

        if result and result.get('call'):
            call = result['call']
            # Notifier le départ
            for participant_id in call.participants:
                await self.sendNotificationAsync(participant_id, {
                    "type": "call_participant_left",
                    "content": {
                        "call": call.to_dict(),
                        "user_id": client["userid"]
                    }
                })


async def call_join_legacy(self, websocket, data):
    # Ancien système - conservé pour compatibilité
    room = self.calls.get(data["room"])
    if room:
        self.calls["room"] = set()


def _vocal_audience(self, chan):
    """Connected server members allowed to see this vocal channel — who gets its
    presence and voice-state broadcasts (a private channel must not leak who's
    inside). Offline members are skipped (nothing to send them) and the rights
    are computed from one set of server-wide reads (channelContexts)."""
    online = {c["userid"] for c in self.db.getAll("active_client", self.id, "server") or [] if c["id"] in self.pool}
    members = [m["account"] for m in self.db.getAll("accessserver", chan["server"], "server") or []
               if m["account"] in online]
    if not members:
        return []
    contexts = self.channelContexts(chan["server"], members)
    return [uid for uid in members if "view-channels" in self.channelRights(contexts[uid], chan, "vocal")]


async def _broadcast_vocal_leave(self, call, user_id):
    """Broadcast vocal_channel_left to the members who can see the channel."""
    chan = self.db.getSomething("vocal_channel", call.vocal_channel_id)
    if not chan:
        return
    for account in _vocal_audience(self, chan):
        await self.sendNotificationAsync(account, {
            "type": "vocal_channel_left",
            "content": {
                "call_id": call.id,   # a rejoin may already be in the channel's next call
                "channel_id": call.vocal_channel_id,
                "server_id": chan["server"],
                "user_id": user_id,
                "participants": call.participants
            }
        })


async def vocal_join(self, websocket, data):
    """Client just joined a vocal channel — broadcast presence to server members."""
    if not self.checkWSAuth(websocket, data["clientID"]):
        return

    client = self.db.getSomething("active_client", data["clientID"])
    channel_id = data.get("channel_id")
    call_id = data.get("call_id")

    chan = self.db.getSomething("vocal_channel", channel_id)
    if not chan:
        return

    # Presence is only broadcast for a call the sender really is in (joined
    # through /join_vocal_channel, which checks the channel rights).
    call = self.callManager.active_calls.get(int(call_id)) if call_id else None
    if not call or call.vocal_channel_id != chan["id"] or client["userid"] not in call.participants:
        return
    call.sockets[client["userid"]] = websocket   # see Mycelium._cleanup_user_calls

    for account in _vocal_audience(self, chan):
        await self.sendNotificationAsync(account, {
            "type": "vocal_channel_joined",
            "content": {
                "channel_id": chan["id"],
                "server_id": chan["server"],
                "user_id": client["userid"],
                "participants": call.participants,
                "voice_states": call.voice_states,
                "started_at_ms": call.to_dict()["started_at_ms"]
            }
        })

    # Also notify existing call participants for WebRTC signaling (same as callJoin)
    if call:
        for participant_id in call.participants:
            await self.sendNotificationAsync(participant_id, {
                "type": "call_participant_joined",
                "content": {
                    "call": call.to_dict(),
                    "user_id": client["userid"],
                    "mode_changed": False
                }
            })


async def vocal_leave(self, websocket, data):
    """Client left a vocal channel — update call and broadcast to server members."""
    if not self.checkWSAuth(websocket, data["clientID"]):
        return

    client = self.db.getSomething("active_client", data["clientID"])
    try:
        call_id = int(data.get("call_id"))
        channel_id = int(data["channel_id"]) if data.get("channel_id") else None
    except (TypeError, ValueError):
        return

    live = self.callManager.active_calls.get(call_id)
    if live and (client["userid"] not in live.participants or not live.vocal_channel_id):
        return  # not in that call, or a DM call (callLeave): nothing to do here

    result = self.callManager.leave_call(call_id, client["userid"])
    if not result:
        # Call was already ended elsewhere (e.g. a WS drop via on_disconnect).
        # Still broadcast an empty participants list so sidebars update — only
        # when the channel really has no call anymore.
        if channel_id and not self.callManager.get_call_by_vocal_channel(channel_id):
            chan = self.db.getSomething("vocal_channel", channel_id)
            if chan:
                for account in _vocal_audience(self, chan):
                    await self.sendNotificationAsync(account, {
                        "type": "vocal_channel_left",
                        "content": {
                            "call_id": call_id,
                            "channel_id": int(channel_id),
                            "server_id": chan["server"],
                            "user_id": client["userid"],
                            "participants": []
                        }
                    })
        return

    call = result["call"]

    # Notify remaining call participants of the departure (WebRTC cleanup)
    if not result["ended"]:
        for participant_id in call.participants:
            await self.sendNotificationAsync(participant_id, {
                "type": "call_participant_left",
                "content": {
                    "call": call.to_dict(),
                    "user_id": client["userid"],
                    "mode_changed": result.get("mode_changed", False)
                }
            })

    # Broadcast presence update to all server members
    await _broadcast_vocal_leave(self, call, client["userid"])


async def voice_state(self, websocket, data):
    """A participant toggled mic / headset / camera / screen share: remember it on
    the call and relay it — to the channel's audience for a vocal channel (sidebar
    icons), to the other participants for a DM call (tile icons)."""
    if not self.checkWSAuth(websocket, data["clientID"]):
        return

    client = self.db.getSomething("active_client", data["clientID"])
    try:
        call = self.callManager.active_calls.get(int(data.get("call_id")))
    except (TypeError, ValueError):
        return
    uid = client["userid"]
    if not call or uid not in call.participants:
        return

    state = {key: bool(data.get(key)) for key in ("muted", "deafened", "video", "screen", "screen_audio")}
    if call.voice_states.get(uid) == state:
        return  # nothing changed: no fan-out (also blunts a client spamming it)
    call.voice_states[uid] = state

    if call.vocal_channel_id:
        chan = self.db.getSomething("vocal_channel", call.vocal_channel_id)
        recipients = _vocal_audience(self, chan) if chan else call.participants
    else:
        recipients = call.participants
    for account in recipients:
        await self.sendNotificationAsync(account, {
            "type": "voice_state",
            "content": {
                "call_id": call.id,
                "vocal_channel_id": call.vocal_channel_id,
                "user_id": uid,
                "state": state
            }
        })


async def call_rebind(self, websocket, data):
    """The client reconnected its WebSocket while in a call: carry on from this
    socket (it's the one a later drop hangs up). Answers whether the server still
    has the user in that call — if not (the grace ran out), the client rejoins
    or drops the call (webrtc.mjs resyncAfterReconnect)."""
    if not self.checkWSAuth(websocket, data["clientID"]):
        return
    client = self.db.getSomething("active_client", data["clientID"])
    uid = client["userid"]
    try:
        call_id = int(data.get("call_id"))
    except (TypeError, ValueError):
        return
    call = self.callManager.active_calls.get(call_id)
    in_call = bool(call and uid in call.participants)
    if in_call:
        call.sockets[uid] = websocket
        call.missing_since.pop(uid, None)
    # Only to this tab (same envelope as sendNotificationAsync)
    await websocket.send(json.dumps({"type": "notif", "content": {
        "type": "call_rebound",
        "content": {"call_id": call_id, "in_call": in_call, "call": call.to_dict() if in_call else None}
    }}, default=str))


async def call_peer_stuck(self, websocket, data):
    """The sender has had no media from `user_id` for 30 s (their tile still
    says "Connecting…"). Mycelium.report_stuck_peer decides whether to kick."""
    if not self.checkWSAuth(websocket, data["clientID"]):
        return
    client = self.db.getSomething("active_client", data["clientID"])
    try:
        call = self.callManager.active_calls.get(int(data.get("call_id")))
        target = int(data.get("user_id"))
    except (TypeError, ValueError):
        return
    reporter = client["userid"]
    if not call or reporter == target or reporter not in call.participants or target not in call.participants:
        return
    await self.report_stuck_peer(call, reporter, target)


# Maps an incoming ``data["type"]`` to its handler. Several signaling types share
# one handler. Unknown types fall through to the default branch in the dispatch loop.
HANDLERS = {
    "register": register,
    "unregister": unregister,
    "typing": typing,
    "changeActivity": change_activity,
    "callStart": call_start,
    "callJoin": call_join,
    "callLeave": call_leave,
    "callOffer": call_signal,
    "callAnswer": call_signal,
    "callIce": call_signal,
    "callHangup": call_hangup,
    "callJoin_legacy": call_join_legacy,
    "vocalJoin": vocal_join,
    "vocalLeave": vocal_leave,
    "voiceState": voice_state,
    "callPeerStuck": call_peer_stuck,
    "callRebind": call_rebind,
}
