import global from "../framework/global.mjs";
import {xhr} from "../framework/templating.mjs";
import {postWS} from "../main.mjs";
import {displayNotif, placeOnScreen, playNotifSound} from "../conv-notifs.mjs";
import {setElement, pushElement, deleteElement, addElement} from "../framework/vesta.mjs";
import {handleMessageGroup, bumpConvActivity, isBlockedUser} from "../crud.mjs";
import { notifyMessage, setBadge, callStarted, callEnded, isNative, pushActive } from "../capacitor-bridge.mjs";
import {isPlaceSilenced} from "../notif-overrides.mjs";
import {checkForUpdate} from "../sw-update.mjs";
import * as config from "/config";   // a namespace: an older cached /config without RELEASE still links

// Occupant list of a vocal channel, on the server it belongs to (the event can
// concern a server other than the one on screen).
function setVocalOccupants(serverId, channelId, participants) {
    const serv = global.servers?.[serverId]
        || Object.values(global.servers || {}).find(s => s?.dirs?.vocals?.some(c => c.id === channelId));
    if (!serv) return;
    if (!serv.vocalOccupants) serv.vocalOccupants = {};
    serv.vocalOccupants[channelId] = participants;
    if (global.state.currentServer?.id === serv.id) {
        setElement(`global.state.currentServer.vocalOccupants[${channelId}]`, participants);
    }
}


export async function onMessage(event) {
    const message = JSON.parse(event.data)
    if (message.type !== "note_presence") console.log("Received message from Python server:", event.data);   // cursors: many
    switch (message.type){
        // Collaborative notes (routes/notes_sync.py → workspaces/notes.mjs): the note's
        // operations in order, live cursors, its sheets' changes, and access taken away
        case "note_ops":
            window.onNoteOps?.(message)
            break
        case "note_sheet":
            window.onNoteSheet?.(message)
            break
        case "note_presence":
            window.onNotePresence?.(message)
            break
        case "note_error":
            window.onNoteError?.(message)
            break
        case "hello":
            // The socket is registered (framework/websockets.mjs set global.state.clientID)
            postWS()
            // A reconnection in the middle of a call: carry the call over to this socket
            global.state.callManager?.resyncAfterReconnect()
            // Served by another release than this page's code: a deploy happened, look for the update
            if (message.release && config.RELEASE && message.release !== config.RELEASE) checkForUpdate()
            break
        case "notif":
            switch (message.content.type){
                case "message":
                    // Blocked sender: not stored, no notification nor unread (the server
                    // already skips them; this covers a block made since the page loaded)
                    if (isBlockedUser(message.content.content.sender)) break
                    const currentDate = new Date()
                    const timestamp = currentDate.getTime()
                    message.content.content["timestamp"] = timestamp
                    bumpConvActivity(message.content.content.place, timestamp)
                    const content = message.content.content
                    const isChannel = content.server !== undefined && content.server !== null
                    // Sent from another of our tabs/devices (Mycelium.notifyOwnDevices)
                    const own = content.sender === global.user?.id
                    // Already here: our own send whose socket the server couldn't leave out
                    if (global.convs?.[content.place]?.messages?.[content.id] !== undefined) break
                    const active = content.place === global.state.activeConv
                    if (active) {
                        handleMessageGroup(content)
                        addElement('global.convs['.concat(content.place,'].messages'), content)
                        // Keep the user pinned to the bottom, or surface a pill if
                        // they've scrolled up, instead of yanking the viewport.
                        window.onConvMessageArrived?.()
                    }
                    if (own) {
                        // Ours, from another of our devices: nothing to flag
                    } else if (active && placeOnScreen()) {
                        // Reading live: keep the server-side read state in sync so the place
                        // doesn't re-appear unread on the next reload (a DM's row was counted)
                        if (isChannel) window.markChannelRead?.(content.place, content.server)
                        else window.markConvRead?.(content.place, true)
                    } else {
                        // Not in front of the user (another place, tab hidden, or the phone back
                        // on the list with this conv still "active"): unread + notification
                        if (content.vocal !== undefined) {
                            // Vocal channel chat: no unread marker in the sidebar yet
                            // (its @mentions still ping through the "mention" event).
                        } else if (isChannel) {
                            // Server channel: mark unread (the ping sound fires only on a
                            // targeted "mention" event), unless muted or set to "nothing".
                            if (!isPlaceSilenced(content.place, content.server)) {
                                document.getElementById('channel-conv-' + content.place)?.classList.add('unread')
                                if (!global.user.channel_unreads) global.user.channel_unreads = []
                                if (!global.user.channel_unreads.some(u => u.channel === content.place)) {
                                    global.user.channel_unreads.push({ channel: content.place })
                                    // Light up the server's small unread dot.
                                    const sid = String(content.server)
                                    if (!global.user.server_unread) global.user.server_unread = {}
                                    global.user.server_unread[sid] = (global.user.server_unread[sid] || 0) + 1
                                    setElement('global.user.server_unread', global.user.server_unread)
                                }
                            }
                        } else {
                            // DM/group conv: every message is a notification
                            displayNotif(message.content)
                        }
                        // In the background, the phone's notification is the push's
                        // (MyceliumMessagingService, also when the socket is still up): no local
                        // one too, it showed every message twice. Without pushes (no token, a
                        // server without FCM) the app shows its own.
                        if (isNative && document.visibilityState === 'hidden' && !(isChannel && isPlaceSilenced(content.place, content.server))) {
                            if (!pushActive()) {
                                const sender = global.users?.[content.sender];
                                const convName = global.convs?.[content.place]?.name || 'Mycelium';
                                notifyMessage({
                                    title: sender?.display ? `${sender.display} — ${convName}` : convName,
                                    body: content.body || '📎 Attachment',
                                    extra: { convId: content.place, ...(isChannel ? { serverId: content.server } : {}) },
                                });
                            }
                            window.__badgeCount = (window.__badgeCount || 0) + 1;
                            setBadge(window.__badgeCount);
                        }
                    }
                    break;
                case "conv_read":
                    // Read on another of our tabs/devices (routes/messaging.py mark_conv_read)
                    window.clearConvNotif?.(message.content.content.conversation)
                    break;
                case "reaction_updated":
                    const reactionData = message.content.content;
                    const msgId = reactionData.messageId;
                    const conversationId = reactionData.place;
                    const reactionsDict = reactionData.reactions;

                    if (global.convs[conversationId]?.messages?.[msgId]) {
                        setElement(`global.convs[${conversationId}].messages[${msgId}].reactions`, reactionsDict);
                    }
                    break;
                case "mention": {
                    // Server-channel notification: play sound, and (for real @mentions,
                    // badge=true) bump the server's red mention badge.
                    const mention = message.content.content
                    const viewing = mention.channel_id === global.state.activeConv && placeOnScreen()
                    if (viewing) {
                        // Already reading this channel — just clear the server-side state.
                        window.markChannelRead?.(mention.channel_id, mention.server_id)
                        break
                    }
                    playNotifSound()
                    // badge !== false: real @mentions set badge=true; "All Messages"
                    // sets badge=false. Default to badging when the field is absent so
                    // an older backend payload still updates the count.
                    if (mention.badge !== false) {
                        const sid = String(mention.server_id)
                        if (!global.user.server_mention_counts) global.user.server_mention_counts = {}
                        global.user.server_mention_counts[sid] = (global.user.server_mention_counts[sid] || 0) + 1
                        setElement('global.user.server_mention_counts', global.user.server_mention_counts)
                    }
                    break;
                }
                case "friend_request":
                    loadUsers([message.content.content["kopinprincipal"]])
                    pushElement('global.user.invitations', message.content.content)
                    displayNotif(message.content, false)   // no push for it: the app rings even out of focus
                    if (isNative && document.visibilityState === 'hidden') {
                        notifyMessage({ title: 'Mycelium', body: 'New friend request', extra: {} });
                    }
                    break;
                case "accepted_request":
                    loadUsers([message.content.content["kopinsecondaire"]])
                    pushElement('global.user.friends', message.content.content)
                    for(let i in global.user.invitations){
                        const request = global.user.invitations[i]
                        if (request.id === message.content.content.id){
                            deleteElement("global.user.invitations", i)
                            break
                        }
                    }
                    break;
                case "added_conv":
                    const newConv = message.content.content
                    newConv.ongoingCall = null
                    if (newConv.private === undefined) newConv.private = true
                    if (!newConv.messages) newConv.messages = {}
                    loadUsers(newConv.members)
                    global.convs[newConv.id] = newConv
                    addElement('global.privateConvs', newConv)
                    break;
                case "update_status":
                    if (message.content.content.id === global.user.id){
                        setElement('global.user.status', message.content.content.status)
                    }
                    setElement('global.users['.concat(message.content.content.id,"].status"), message.content.content.status)
                    window.onMemberStatus(message.content.content.id)
                    // Re-render online friends list when any friend's status changes
                    setElement('global.user.friends', global.user.friends)
                    break;
                case "typing":
                    if(global.state.activeConv === message.content.conv){
                        const box = document.getElementById("typing-name")
                        box.parentElement.style.display="flex";
                        // todo handle multiple names
                        box.textContent = global.users[message.content.uid]?.display ?? ""
                        setTimeout(() => box.parentElement.style.display="none", 5000)
                    }
                    break
                case "edit_conv":
                    if (message.content.item === "name"){
                        setElement('global.convs['+message.content.id+'].name', message.content.content)
                    } else if (message.content.item === "pfp") {
                        setElement('global.convs['+message.content.id+'].pfp', message.content.content)
                        setElement('global.privateConvs['+message.content.id+'].pfp', message.content.content)
                    }
                    break;

                case "message_edited":
                    const editData = message.content.content;
                    const messageId = editData.id.id; // Backend sends message object with id property
                    const newContent = editData.content;
                    const conversationId2 = editData.id.place;

                    const conv2 = global.convs[conversationId2];
                    if (conv2 && conv2.messages && conv2.messages[messageId]) {
                        setElement(`global.convs[${conversationId2}].messages[${messageId}].body`, newContent);
                        setElement(`global.convs[${conversationId2}].messages[${messageId}].edited`, true);
                        // If message has a poll, also update the poll question in the DOM directly
                        if (conv2.messages[messageId].poll) {
                            conv2.messages[messageId].poll.question = newContent;
                            const pollTitle = document.querySelector(`#message-${messageId} .poll-message h3`);
                            if (pollTitle) pollTitle.textContent = newContent;
                        }
                    }
                    break;

                case "conv_block_changed": {
                    // A tricount / checklist changed (routes/conv_blocks.py): the whole new state
                    const blockData = message.content.content
                    window.applyConvBlockState?.(blockData.block, blockData.place)
                    break
                }

                case "poll_voted":
                    const pollVoteData = message.content.content;
                    const pvConv = global.convs[pollVoteData.place];
                    if (pvConv && pvConv.messages) {
                        const pvMsg = pvConv.messages[pollVoteData.messageId];
                        if (pvMsg && pvMsg.poll) {
                            pvMsg.poll.votes = pollVoteData.votes;
                            // Update vote count in DOM directly
                            const pvContainer = document.querySelector(`#message-${pollVoteData.messageId} .poll-vote-count`);
                            if (pvContainer) {
                                const allVoters = new Set();
                                for (const optId in pollVoteData.votes) {
                                    for (const v of pollVoteData.votes[optId]) allVoters.add(v);
                                }
                                pvContainer.textContent = `${allVoters.size} ${_t('votes')}`;
                            }
                        }
                    }
                    break;

                case "poll_option_added":
                    const pollOptData = message.content.content;
                    const poConv = global.convs[pollOptData.place];
                    if (poConv && poConv.messages) {
                        const poMsg = poConv.messages[pollOptData.messageId];
                        if (poMsg && poMsg.poll) {
                            poMsg.poll.options.push(pollOptData.option);
                            // Inject new option into DOM directly
                            const poList = document.querySelector(`#message-${pollOptData.messageId} .poll-option-list`);
                            if (poList) {
                                const isMultiple = poMsg.poll.multiple_choice;
                                const div = document.createElement('div');
                                div.className = 'inline poll-option';
                                div.setAttribute('onclick',
                                    `const cb=this.querySelector('input');cb.checked=!cb.checked;${isMultiple ? '' : `uncheckOtherPollOptions(cb,${pollOptData.messageId});`}this.classList.toggle('selected',cb.checked)`);
                                div.innerHTML = `<input type="checkbox" data-option-id="${pollOptData.option.id}" onclick="event.stopPropagation()"/><span></span>`;
                                div.querySelector('span').textContent = pollOptData.option.text;
                                poList.appendChild(div);
                            }
                        }
                    }
                    break;

                case "call_started":
                    const callData = message.content.content;

                    // Update conversation with ongoing call info
                    if (callData.conversation_id) {
                        setElement(`global.convs[${callData.conversation_id}].ongoingCall`, callData);
                    }

                    // Show call section as banner when we're not the initiator
                    if (callData.participants[0] !== global.user.id) {
                        const callMgrBanner = global.state.callManager;
                        if (callMgrBanner && callMgrBanner.callState === 'none') {
                            callMgrBanner.setBannerState(callData);
                        }
                        // Native full-screen incoming call notification
                        if (isNative) {
                            const caller = global.users?.[callData.participants[0]];
                            callStarted({
                                callId: callData.id,
                                callerName: caller?.display || 'Someone',
                                callType: callData.call_type || 'audio',
                            });
                        }
                    }
                    break;

                case "call_participant_joined":
                    const callManager = global.state.callManager;
                    const joinData = message.content.content;

                    // Update conversation call state
                    if (joinData.call && joinData.call.conversation_id) {
                        setElement(`global.convs[${joinData.call.conversation_id}].ongoingCall`, joinData.call);
                    }

                    // Handle participant join for active call
                    if (callManager && callManager.currentCall) {
                        await callManager.handleParticipantJoined(
                            joinData.call,
                            joinData.user_id
                        );
                    }
                    break;

                case "call_participant_left":
                    const cm = global.state.callManager;
                    const leftData = message.content.content;

                    // Update conversation call state
                    if (leftData.call && leftData.call.conversation_id) {
                        setElement(`global.convs[${leftData.call.conversation_id}].ongoingCall`, leftData.call);
                    }

                    // Handle participant leave for active call
                    if (cm && cm.currentCall) {
                        cm.handleParticipantLeft(
                            leftData.call,
                            leftData.user_id
                        );
                    }
                    break;

                case "call_ended":
                    const callMgr = global.state.callManager;
                    const endData = message.content.content;
                    window.closeCallNotifications?.(endData.call_id)   // the browser's "incoming call" (webpush.mjs)

                    // Clear ongoing call from conversation
                    if (endData.conversation_id) {
                        setElement(`global.convs[${endData.conversation_id}].ongoingCall`, null);
                    }

                    // Only clean up if we're in *this* call (not a different one)
                    if (callMgr && (!callMgr.currentCall || callMgr.currentCall.id === endData.call_id)) {
                        callMgr.cleanup();
                        if (isNative) callEnded();
                    }
                    break;

                case "call_rebound":
                    global.state.callManager?.handleRebound(message.content.content);
                    break;

                case "call_kicked": {
                    // The server took us out: nobody in the call could get our media
                    // (Mycelium.report_stuck_peer). Drop it here too and say why.
                    const kcm = global.state.callManager;
                    const kicked = message.content.content;
                    if (kcm?.currentCall?.id === kicked.call_id) {
                        kcm.cleanup();
                        if (isNative) callEnded();
                        window.uiAlert?.(_t("Connexion à l'appel impossible : personne ne recevait ton audio. Vérifie ta connexion puis rejoins à nouveau."));
                    }
                    break;
                }

                case "call_mode_switch":
                    const modeCallManager = global.state.callManager;
                    if (modeCallManager && modeCallManager.currentCall &&
                        modeCallManager.currentCall.id === message.content.content.call_id) {
                        modeCallManager.handleModeSwitch(message.content.content.new_mode);
                    }
                    break;

                case "vocal_channel_joined": {
                    const vd = message.content.content;
                    setVocalOccupants(vd.server_id, vd.channel_id, vd.participants);
                    global.state.callManager?.mergeVoiceStates(vd.voice_states);
                    break;
                }

                case "vocal_channel_left": {
                    const vdl = message.content.content;
                    setVocalOccupants(vdl.server_id, vdl.channel_id, vdl.participants);
                    const vcm = global.state.callManager;
                    if (vdl.user_id !== global.user.id && !vcm?.remoteParticipants?.some(p => p.userId === vdl.user_id)) {
                        // Not in our call (that path goes through call_participant_left)
                        vcm?.setVoiceState(vdl.user_id, null);
                    }
                    // If we're watching the vocal channel content and the call ended, clean up
                    // (the same call: after a quick hang-up + rejoin, the old call's
                    // event can land once we're in the channel's next one)
                    if (vcm && vcm.currentCall?.vocal_channel_id === vdl.channel_id
                            && (vdl.call_id === undefined || vdl.call_id === vcm.currentCall.id)
                            && !vdl.participants.includes(global.user.id)) {
                        vcm.cleanup();
                    }
                    break;
                }

                case "voice_state": {
                    const vs = message.content.content;
                    if (vs.user_id !== global.user.id) global.state.callManager?.setVoiceState(vs.user_id, vs.state);
                    break;
                }

                case "callOffer":
                    const offerMgr = global.state.callManager;
                    if (offerMgr && offerMgr.currentCall) {
                        offerMgr.handleOffer(
                            message.content.content.from_user,
                            message.content.content.signal
                        );
                    }
                    break;

                case "callAnswer":
                    const answerMgr = global.state.callManager;
                    if (answerMgr && answerMgr.currentCall) {
                        answerMgr.handleAnswer(
                            message.content.content.from_user,
                            message.content.content.signal
                        );
                    }
                    break;

                case "callIce":
                    const iceMgr = global.state.callManager;
                    if (iceMgr && iceMgr.currentCall) {
                        iceMgr.handleIceCandidate(
                            message.content.content.from_user,
                            message.content.content.signal
                        );
                    }
                    break;

                // Moderation (static/moderation.mjs, routes/moderation.py)
                case "message_deleted":
                    window.removeMessageLocally?.(message.content.content.id);
                    break;
                case "server_member_added":
                    window.addServerMember?.(message.content.content.server_id, message.content.content.account);
                    break;
                case "server_member_removed":
                    window.removeServerMember?.(message.content.content.server_id, message.content.content.account);
                    break;
                // Roles / channel permissions changed (routes/roles.py, access.mjs)
                case "server_permissions_changed":
                    window.onServerPermissionsChanged?.(message.content.content.server_id);
                    break;
                // Drive content changed (driveManager.notify_changed, servers/drive.mjs)
                case "drive_changed":
                    window.onDriveChanged?.(message.content.content);
                    break;
                case "server_removed":
                    window.onRemovedFromServer?.(message.content.content);
                    break;
                // Another tab of the account reordered the rail / changed a folder (rail.mjs)
                case "server_rail":
                    window.onServerRailChanged?.(message.content.content);
                    break;
                case "server_timeout":
                    window.applyTimeoutState?.(message.content.content.server_id, message.content.content.expires_at);
                    break;
                case "server_timeout_removed":
                    window.applyTimeoutState?.(message.content.content.server_id, null);
                    break;
                case "account_suspended":
                    window.onAccountSuspended?.();
                    break;

                default:
                    break;
            }
            break;
        default:
            break;
    }

}