import {getRelevantUser} from "./main.mjs"
import {
    addElement,
    deleteElement,
    deleteElementDict,
    setElement,
    difference,
    pushElement,
    deleteVal,
    updateElement
} from "./framework/vesta.mjs"
import {initWebSockets} from "./framework/websockets.mjs"
import global from "./framework/global.mjs"
import {xhr} from "./framework/templating.mjs";
import {goTo, closeFM} from "./framework/navigation.mjs";
import {initActivity} from "./activity.mjs";
import {isSystemMessage} from "./system-messages.mjs";
import {getForumViewPrefs} from "./forumPrefs.mjs";
import {applyRail} from "./rail.mjs";


// The boot's first answers (or their failure): the initial route waits for them before the
// loading screen goes (main.mjs markReady). Settled first thing in the handler: the route runs
// in a later microtask, once the data is in global. bootServers resolves with false when the
// server can't be reached (offline): main.mjs then shows the UI at once.
let serversAnswered, convsAnswered
export const bootServers = new Promise(resolve => serversAnswered = resolve)
export const bootConvs = new Promise(resolve => convsAnswered = resolve)

export function loadServers(){
    const onload = function() {
        serversAnswered(true)
        const response = JSON.parse(this.responseText)
        // global.servers is a dict keyed by server id (every writer uses
        // global.servers[id] = ...). get_user_servers returns an array, so
        // re-key it here — keeping it as an array makes id-indexed writes
        // create phantom duplicate entries.
        const servers = {}
        for (const s of response) servers[s.id] = s
        global.servers = servers
        setElement(`global.servers`, servers)
    };
    xhr("get_user_servers",onload).onerror = () => serversAnswered(false)
    // The rail's folders and order (rail.mjs)
    xhr("get_server_rail", function () { if (this.status === 200) applyRail(JSON.parse(this.responseText)) })
}

export function loadConvs(renderOnly = false){
    // Paint the DM sidebar from whatever is in global.convs/privateConvs.
    const render = function() {
        updateElement("global.convs")
        // Don't clobber sec-column when the user is browsing a server — the
        // server selector is already there and this async callback would race it.
        // Same for the discover page, which owns sec-selector while it is open.
        if (global.state.isServer || document.getElementById('discover-nav')) return
        // Synchronous to the end: an async privateMessage would land after a navigation made
        // meanwhile (a server, the discover page) and replace it
        goTo('sec-column',"column-perso",undefined, true,()=>{goTo('sec-selector',"privateMessage", undefined, false)})
    }

    // Offline (or an explicit local-first paint from a snapshot): the convs are
    // already in global — just render them, never fetch. Without this the list
    // never paints offline, since the network onload below never fires.
    if (global.state.offline || renderOnly) {
        render()
        convsAnswered()
        return
    }

    const onload = function() {
        convsAnswered()
        const keys = JSON.parse(this.responseText)
        const liveIds = new Set(keys.map(k => k.id.toString()))
        for(let key of keys){
            // Merge into the existing object instead of replacing it: this response
            // lands asynchronously at boot, possibly after the conv was already opened
            // (hash route, click on the snapshot paint) — replacing it would drop its
            // loaded messages/messageGroups and the next send would crash.
            // (ids are unique across convs and channels: their tables share one sequence)
            const conv = global.convs[key.id] ? Object.assign(global.convs[key.id], key) : key
            global.privateConvs[key.id] = conv // HACK
            global.convs[key.id] = conv
            // The open conv's call state comes from loadCallState(); the others' may be a stale snapshot
            if (String(key.id) !== String(global.state.activeConv)) conv.ongoingCall = null
            addElement("global.privateConvs", conv);
            loadUsers(conv.members)
        }

        // Prune ghosts: a DM left/deleted on another client lingers in the
        // snapshot otherwise — we overwrite returned ids but never drop the ones
        // the server stopped returning. Key off privateConvs (DMs only); channel
        // content also lives in global.convs under channel ids, and a channel may
        // share a conv's numeric id, so only clear the convs mirror when it's the
        // very object we set for this DM.
        for (const id of Object.keys(global.privateConvs)) {
            if (liveIds.has(id.toString())) continue
            const ghost = global.privateConvs[id]
            deleteElementDict("global.privateConvs", id)
            if (global.convs[id] === ghost) deleteElementDict("global.convs", id)
        }

        render()
    };
    xhr("get_user_convs",onload).onerror = () => convsAnswered()
}

export function bumpConvActivity(convId){
    const conv = global.privateConvs[convId]
    if (!conv) return
    let max = ''
    for (const c of Object.values(global.privateConvs)) {
        const v = String(c.last_activity || '')
        if (v > max) max = v
    }
    conv.last_activity = max + '~'
    updateElement('global.privateConvs')
}
window.bumpConvActivity = bumpConvActivity

export function loadUsers(keys, force = false){
    // Offline: the cached / snapshotted profiles are all we have. Never hit the
    // network (the sync XHR below would just fail and stall the boot).
    if (global.state.offline) return


    const toLoad = force
        ? Array.from(new Set(keys.map(k => k.toString())))
        : difference(keys, global.users)

    if (toLoad.length === 0){
        return
    }

    const onload = function() {
        const users = JSON.parse(this.responseText)
        for(let user of users){
            global.users[user.id] = user
        }
    };
    // Kept synchronous: callers such as getConvName() read global.users[...] on
    // the very next line and rely on the value being present.
    xhr("get_users_info?users="+JSON.stringify(toLoad), onload, "GET",false)
    // Their status changes reach this socket too (postWS subscribes the users known when it connects)
    if (global.state.clientID && global.state.websocket?.readyState === WebSocket.OPEN) {
        xhr("subscribe?client_id="+global.state.clientID+"&cat=user&items="+JSON.stringify(toLoad.map(Number)), undefined)
    }
}
window.loadUsers = loadUsers

export function refreshUsers(){
    if (global.state.offline) return
    const selfId = String(global.user?.id)
    const ids = Object.keys(global.users).filter(id => id !== selfId)
    if (ids.length === 0) return
    loadUsers(ids, true)
    // Re-paint the surfaces that read display names out of the now-fresh cache.
    updateElement('global.user.friends')
    updateElement('global.convs')
}
window.refreshUsers = refreshUsers

export function loadConv(key){
    // Offline: the snapshot already holds this conv's processed messageGroups.
    // Skip the (synchronous) fetch so it can't throw or overwrite cached state.
    if (global.state.offline) return

    const onload = function() {
    };

    const request = xhr("get_conv_content?conv_id="+JSON.stringify(key), onload, "GET",false)
    if (!request.responseText) return
    const elements = JSON.parse(request.responseText)
    elements.attachments = elements.attachments ? JSON.parse(elements.attachments) : []
    for(let element in elements){
        global.convs[key][element] = elements[element]
    }

    let prev = null
    global.convs[key].messageGroups = []

    const messagesArray = global.convs[key].messages || []
    global.convs[key].messages = {}  // Source of truth: all messages by ID

    for(let message of messagesArray){
        if (isBlockedUser(message.sender)) continue   // hide blocked users' history
        message.body = message.body.replace(/</g, "&lt;")
        if (typeof message.attachments === 'string') {
            try { message.attachments = JSON.parse(message.attachments) } catch(e) { message.attachments = [] }
        }
        if (!message.attachments) message.attachments = []

        // si ça fait moins de 3 minutes de différence, que c'est la même personne et que la date n'a pas changée et que le message n'est pas une réponse
        global.convs[key].messages[message.id] = message

        // Group consecutive messages from same sender
        if(canGroupWith(prev, message)){
            global.convs[key].messageGroups[global.convs[key].messageGroups.length-1].messages.push(message)
        }else{
            newMessageGroup(key, message)
        }
        prev = message
    }
}

export function loadChan(key){
    // Offline: keep the snapshotted channel state; the fetch+reset below would
    // wipe it and throw on a synchronous network error.
    if (global.state.offline) return

    const onload = function() {
    };

    const request = xhr("get_chan_content?channel_id="+JSON.stringify(key), onload, "GET",false)
    const elements = JSON.parse(request.responseText)
    elements.attachments = elements.attachments ? JSON.parse(elements.attachments) : []

    global.convs[key] = {}
    for(let element in elements){
        global.convs[key][element] = elements[element]
    }
    ingestConvMessages(key)
}

/**
 * Text chat of a vocal channel: fills global.convs[place] like a text channel and
 * returns its place id (the conv the composer posts to), or null when refused.
 */
export function loadVocalChat(vocalId){
    if (global.state.offline) {
        const place = Object.values(global.convs || {}).find(c => c?.vocal === vocalId)?.id
        return place ?? null
    }
    const request = xhr("get_vocal_chat?channel_id="+JSON.stringify(vocalId), function(){}, "GET", false)
    if (request.status !== 200) return null
    const elements = JSON.parse(request.responseText)
    global.convs[elements.id] = elements
    ingestConvMessages(elements.id)
    return elements.id
}

// global.convs[key].messages (array from the server) → dict by id + messageGroups
function ingestConvMessages(key){
    let prev = null
    global.convs[key].messageGroups = []

    // Convert messages array to dict
    const messagesArray = global.convs[key].messages || []
    global.convs[key].messages = {}  // Source of truth: all messages by ID

    for(let message of messagesArray){
        if (isBlockedUser(message.sender)) continue   // hide blocked users' history
        message.body = message.body.replace(/</g, "&lt;")
        if (typeof message.attachments === 'string') {
            try { message.attachments = JSON.parse(message.attachments) } catch(e) { message.attachments = [] }
        }
        if (!message.attachments) message.attachments = []

        global.convs[key].messages[message.id] = message

        // Group consecutive messages - messageGroups contain REFERENCES to messages dict objects
        if(canGroupWith(prev, message)){
            global.convs[key].messageGroups[global.convs[key].messageGroups.length-1].messages.push(message)
        }else{
            newMessageGroup(key, message)
        }
        prev = message
    }
}

export function loadNote(key){
    // A note is a CRDT kept in this tab and in IndexedDB (workspaces/noteSync.mjs): offline,
    // its cached copy opens; online, it catches up with the server first.
    import("./workspaces/notes.mjs").then(module => module.openNote(key))
}

/** Fetches a forum's metadata + posts into global.forums (no navigation). */
export function fetchForum(key){
    const request = xhr("get_forum_content?channel_id="+JSON.stringify(key), function(){}, "GET", false)
    if (request.status !== 200) return null
    const elements = JSON.parse(request.responseText)

    if (!global.forums) global.forums = {}
    const prev = global.forums[key] || {}
    const prefs = getForumViewPrefs(key)
    global.forums[key] = {
        id: key,
        name: elements.name,
        available_tags: elements.available_tags || [],
        guidelines: elements.guidelines,
        require_tag: !!elements.require_tag,
        is_private: elements.is_private,
        posts: elements.posts || [],
        default_layout: elements.default_layout || "list",
        default_sort: elements.default_sort || "activity",
        layout: prefs.layout || elements.default_layout || "list",
        sort: prefs.sort || elements.default_sort || "activity",
        tagFilter: prev.tagFilter ?? null,
        search: "",
        guidelinesClosed: prev.guidelinesClosed || false,
    }
    return global.forums[key]
}

export function loadForum(key){
    // Offline: show the snapshotted forum (if any) without fetching.
    if (global.state.offline) {
        if (global.forums?.[key]) goTo('content','server-forum-content',undefined,false)
        return
    }

    if (!fetchForum(key)) return
    setElement("global.forums["+key+"]", global.forums[key])
    goTo('content','server-forum-content',undefined,false)
}

export function loadForumPost(postId){
    // Offline: reopen the snapshotted post (if any) without fetching.
    if (global.state.offline) {
        if (global.convs?.[postId]?.messageGroups) {
            global.state.activeConv = postId
            goTo('content','server-forum-post',undefined,false)
        }
        return
    }

    const request = xhr("get_forum_post?post_id="+JSON.stringify(postId), function(){}, "GET", false)
    const elements = JSON.parse(request.responseText)

    global.state.activeConv = postId
    global.convs[postId] = {
        id: postId,
        name: elements.title,
        forum: elements.forum,
        title: elements.title,
        tags: elements.tags || [],
        author: elements.author,
        pinned: elements.pinned,
        locked: elements.locked,
        created_at: elements.created_at,
    }

    let prev = null
    global.convs[postId].messageGroups = []

    const messagesArray = elements.messages || []
    global.convs[postId].messages = {}  // Source of truth: all messages by ID

    for(let message of messagesArray){
        if (isBlockedUser(message.sender)) continue   // hide blocked users' history
        message.body = message.body.replace(/</g, "&lt;")
        if (typeof message.attachments === 'string') {
            try { message.attachments = JSON.parse(message.attachments) } catch(e) { message.attachments = [] }
        }
        if (!message.attachments) message.attachments = []

        global.convs[postId].messages[message.id] = message

        if(canGroupWith(prev, message)){
            global.convs[postId].messageGroups[global.convs[postId].messageGroups.length-1].messages.push(message)
        }else{
            newMessageGroup(postId, message)
        }
        prev = message
    }

    goTo('content','server-forum-post',undefined,false)
    window.updateComposerLock?.()   // timeout / read-only forum (moderation.mjs)
}

export function createForumPost(forumId, title, content, tags=[], attachments=[]){
    const body = {title, content, tags, attachments}
    const request = xhr("create_forum_post?forum_id="+JSON.stringify(forumId), function(){}, "POST", false, body)
    // Errors (tag required, timeout, quota...) come back as plain text: surface them to the caller
    if (request.status !== 200) throw new Error(request.responseText || String(request.status))
    const resp = JSON.parse(request.responseText)
    const post = resp.post
    if (global.forums && global.forums[forumId]) {
        global.forums[forumId].posts.unshift(post)
        setElement("global.forums["+forumId+"].posts", global.forums[forumId].posts)
    }
    return post
}

export function editForumPost(postId, action, value){
    let url = "edit_forum_post?post_id="+JSON.stringify(postId)+"&action="+action
    if (value !== undefined) url += "&value="+encodeURIComponent(typeof value === "string" ? value : JSON.stringify(value))
    const request = xhr(url, function(){}, "POST", false)
    return JSON.parse(request.responseText)
}

export function editForumTags(forumId, action, tag=null, tagId=null){
    let url = "edit_forum_tags?forum_id="+JSON.stringify(forumId)+"&action="+action
    if (tag !== null) url += "&tag="+encodeURIComponent(JSON.stringify(tag))
    // Tag ids are uuids: send them raw (JSON.stringify quoted them, so edit/remove matched nothing)
    if (tagId !== null) url += "&tagId="+encodeURIComponent(tagId)
    const request = xhr(url, function(){}, "POST", false)
    const resp = JSON.parse(request.responseText)
    if (global.forums && global.forums[forumId]) {
        global.forums[forumId].available_tags = resp.available_tags
        setElement("global.forums["+forumId+"].available_tags", resp.available_tags)
    }
    return resp
}

export function editForumSettings(forumId, field, value){
    const url = "edit_forum_settings?forum_id="+JSON.stringify(forumId)+"&field="+field+"&value="+encodeURIComponent(value)
    const request = xhr(url, function(){}, "POST", false)
    return JSON.parse(request.responseText)
}

export function loadUser(){
    let request = new XMLHttpRequest();
    request.open('POST', "/get_user_info", true);
    request.onload = function() { // request successful

        const response = JSON.parse(request.responseText)
        for (let key in response){
            global.user[key] = response[key]
        }
        updateElement('global.user', global.user)

        global.users[global.user.id] = global.user
        loadConvs()
        initWebSockets()
        initActivity()
    };

    request.onerror = function() {
        console.log("request failed")
    };

    request.send();
}

async function friend(action, element, event = undefined){
    //element is the id of the invitation for an accept or the username for an add

    const effect = function() {
        if (action !== "add"){
            return
        }

        const status = document.querySelector(".add .status")
        const search= document.querySelector(".add .search")

        const res = JSON.parse(this.responseText)
        if(res.status === "ok"){
            status.classList.add("succeed")
            status.classList.remove("failed")
            search.classList.add("succeed")
            search.classList.remove("failed")
            status.innerHTML = "Well done ! Your friend request has been sent !"
        }else{
            status.classList.remove("succeed")
            status.classList.add("failed")
            search.classList.remove("succeed")
            search.classList.add("failed")
            status.innerHTML = res.error
        }
    };

    if(action === "add"){
        const domElt= document.getElementById(element)
        xhr("add_friend?username=".concat(encodeURIComponent(domElt.value)),effect)
    }else if(action === "accept"){
        const invitationId = element
        const onAccept = function() {
            let res
            try { res = JSON.parse(this.responseText) } catch(e){ return }
            if (res.status !== "ok") return

            const idx = global.user.invitations.findIndex(inv => inv.id === invitationId)
            if (idx === -1) return

            const accepted = global.user.invitations[idx]
            accepted.accepted = true
            accepted.private = true
            accepted.conv = res.conv
            pushElement("global.user.friends", accepted)
            deleteElement("global.user.invitations", idx)
        }
        xhr("accept_friend?invitation_id=".concat(invitationId), onAccept)
    }else if(action === "remove"){
        element = lookFor(element.getAttribute("data-id"),global.user.friends)
        if (await uiConfirm(_t("Do you really want to remove {name} from your friends?").replace("{name}", global.users[getRelevantUser(element)].display), {danger: true, confirmLabel: _t("Remove")})){
            const remEffect = function(){
                if (this.status !== 200) return   // xhr onload fires on 4xx too
                const idx = global.user.friends.indexOf(element)
                if (idx !== -1) deleteElement("global.user.friends", idx)   // by index (splice)
            }
            xhr("remove_friend?friendship_id=".concat(element.id),remEffect)
            closeFM()
        }
    }else if(action === "removeYES"){
        if (element.confirm){
            if (! await uiConfirm(_t("Do you really want to remove {name} from your friends?").replace("{name}", global.users[element.id].display), {danger: true, confirmLabel: _t("Remove")})){
                return
            }
        }

        // block_user already deleted the friendship on the server: only the list is left
        const idx = (global.user.friends || []).findIndex(f => getRelevantUser(f) == element.id)
        if (idx !== -1) deleteElement("global.user.friends", idx)   // by index (splice)
    }
    else{
        // Map old action names to new endpoints
        const endpointMap = {"get": "get_friends", "getBlocked": "get_blocked", "invitations": "get_friend_invitations"};
        const endpoint = endpointMap[action] || action;
        xhr(endpoint,effect)
    }
}
window.friend = friend

// this function should be used only in non performance critical cases
export function lookFor(element, array){
    for(let i in array){
        if(array[i].id.toString() == element){
            return array[i]
        }
    }
}

function getLastMessage(convId) {
    const groups = global.convs[convId]?.messageGroups
    if (!groups || groups.length === 0) return null
    const lastGroup = groups[groups.length - 1]
    if (!lastGroup.messages || lastGroup.messages.length === 0) return null
    return lastGroup.messages[lastGroup.messages.length - 1]
}

/**
 * Create a new message group
 * @param {number} conv - Conversation ID
 * @param {object} message - Message object (reference will be stored, not a copy)
 */
function newMessageGroup(conv, message){
    global.convs[conv].messageGroups.push({
        "date": getTimeStr(message.timestamp, { locale: "fr-FR",hour: undefined, minute: undefined}),
        "messages":[message],  // Array of REFERENCES to message objects
        "id":global.convs[conv].messageGroups.length
    })
}

/**
 * Whether `message` joins the group `prev` belongs to: same sender, < 3 min
 * apart, same day, not a reply. System notices always stand alone.
 */
function canGroupWith(prev, message){
    if (!prev || isSystemMessage(prev) || isSystemMessage(message)) return false
    const day = ts => getTimeStr(ts, { locale: "fr-FR",hour: undefined, minute: undefined})
    return message.sender === prev.sender
        && (new Date(message.timestamp)-new Date(prev.timestamp))/60000<3
        && day(message.timestamp) === day(prev.timestamp)
        && !message.reply
}

/**
 * Handle grouping of a new message
 * Groups consecutive messages from the same sender within 3 minutes
 * @param {object} message - Message object to group
 */
export function handleMessageGroup(message){
    console.log("handleMessageGroup",message)
    // Consume global.user.blocked: drop live messages from blocked users (any place).
    if (isBlockedUser(message.sender)) return
    if (typeof message.attachments === 'string') {
        try { message.attachments = JSON.parse(message.attachments) } catch(e) { message.attachments = [] }
    }
    if (!message.attachments) message.attachments = []

    if(canGroupWith(getLastMessage(message.place), message)){
        // Add reference to existing group
        global.convs[message.place].messageGroups[global.convs[message.place].messageGroups.length-1].messages.push(message)
    }else{
        newMessageGroup(message.place, message)
    }
}

export function sendTyping(){
    if(global.settings.silent_typing === undefined){
        global.settings.silent_typing = false
    }

    console.log("send typing",global.state.lastTyping)
    if( !global.settings.silent_typing && (!global.state.lastTyping || global.state.lastTyping+5000 < new Date().valueOf())){
        const message = {"type" : 'typing', "clientID": global.state.clientID, "conv": global.state.activeConv};
        global.state.lastTyping = new Date().valueOf()
        global.state.websocket.send(JSON.stringify(message))
    }
}


function blockUser(id){
    const effect = function() {
        if (this.status !== 200) return   // xhr onload fires on 4xx too
        const response = JSON.parse(this.responseText)
        if(response.status === "ok" || response.status === "already_blocked"){
            friend('removeYES', {"id":id})
            if (response.id !== undefined) addElement("global.user.blocked",{"id":response.id, "blocked":id})
        }
    };

    xhr("block_user?user_id=".concat(id),effect)
}
window.blockUser = blockUser

// blockship id of the row where I block `id`, or undefined. global.user.blocked is
// keyed by blockship id → {id, blocked}.
export function blockshipIdFor(id){
    const blocked = global.user?.blocked || {}
    for (const bid in blocked){
        if (blocked[bid].blocked === id) return blocked[bid].id
    }
    return undefined
}
window.blockshipIdFor = blockshipIdFor

// Do I block this user? (consumes global.user.blocked — used to hide their messages)
export function isBlockedUser(id){
    return blockshipIdFor(id) !== undefined
}
window.isBlockedUser = isBlockedUser

function unblockUser(id, blockshipId){
    if (blockshipId === undefined) blockshipId = blockshipIdFor(id)
    const effect = function() {
        if (this.status !== 200) return   // fail-closed: 404 when not actually blocked
        const response = JSON.parse(this.responseText)
        const bid = response.id !== undefined ? response.id : blockshipId
        if (bid !== undefined) deleteElementDict("global.user.blocked", bid)
    };
    xhr("unblock_user?user_id=".concat(id), effect)
}
window.unblockUser = unblockUser


function initPendingMembers(){
    if (!global.state.pendingConvMembers[global.state.activeConv]){
        global.state.pendingConvMembers[global.state.activeConv] = global.convs[global.state.activeConv].members
    }
    return ""
}
window.initPendingMembers = initPendingMembers

function addPendingUser(event, id){
    console.log("addPendingUser",global.state.pendingConvMembers[global.state.activeConv])
    if (event.currentTarget.checked) {
        if (global.state.pendingConvMembers[global.state.activeConv].length >= 10){
            event.currentTarget.checked = false
            return
        }
        pushElement("global.state.pendingConvMembers[" + global.state.activeConv + "]", id)
        if (global.state.pendingConvMembers[global.state.activeConv].length > 2){
            const btn = document.getElementById("createConvBtn")
            btn.classList.remove("disabled")
        }
    }else {
        deleteVal("global.state.pendingConvMembers[" + global.state.activeConv + "]", id)
        if (global.state.pendingConvMembers[global.state.activeConv].length <= 2){
            const btn = document.getElementById("createConvBtn")
            btn.classList.add("disabled")
        }
    }
    console.log(global.state.pendingConvMembers[global.state.activeConv])
}
window.addPendingUser = addPendingUser

function filterFriendList(event) {
    const query = event.target.value.toLowerCase()
    document.querySelectorAll('#add-users .scrollable .space-between').forEach(row => {
        const username = row.querySelector('.username')?.textContent?.toLowerCase() || ''
        const name = row.querySelector('.name')?.textContent?.toLowerCase() || ''
        row.style.display = (username.includes(query) || name.includes(query)) ? '' : 'none'
    })
}
window.filterFriendList = filterFriendList

function createConv(event){
    if (event.currentTarget.classList.contains("disabled")){
        return
    }

    let selfId
    for(let i in global.state.pendingConvMembers[global.state.activeConv]){
        if(global.state.pendingConvMembers[global.state.activeConv][i] === global.user.id){
            selfId = i
            break
        }
    }

    global.state.pendingConvMembers[global.state.activeConv].splice(selfId,1)
    const members = global.state.pendingConvMembers[global.state.activeConv]
    const conv = {"name":"New Conversation","members":members,"messageGroups":[],"messages":{},"private":false}

    const onload = function() {
        const res = JSON.parse(this.responseText)
        conv.id = res.id
        global.convs[conv.id] = conv
        global.privateConvs[conv.id] = conv
        addElement("global.privateConvs", conv)
        closeMenu("#add-users")
    };
    xhr("create_conv?name=".concat(conv.name,"&members=",JSON.stringify(conv.members)),onload)
}
window.createConv = createConv

function renameConv(event,id){
    if (event.currentTarget.value.length < 1 || event.currentTarget.value.trim() === global.convs[id].name){
        return
    }

    const name = event.currentTarget.value.trim()
    console.log("renameConv",id,event.currentTarget)
    const onload = function() { // request successful
        setElement('global.convs['+id+'].name', name)
    };
    xhr("/edit_conv?element=name&value=".concat(name,"&conv_id=",id),onload,"POST")
}
window.renameConv = renameConv


export function loadServer(id){
    // Offline: the snapshot already holds this server's dirs/members/roles.
    // Skip the (synchronous) fetch — it would throw on a network error and abort
    // navigation — and just re-trigger reactivity so the channel list paints from
    // the cached state. Every other loader is guarded the same way.
    if (global.state.offline) {
        const serv = lookFor(id, global.servers)
        if (serv) {
            if (serv.dirs) orderServDirs(serv)
            setElement(`global.servers[${id}]`, serv)
            if (global.state.currentServer?.id === id) {
                setElement('global.state.currentServer', serv)
            }
        }
        return
    }

    const onload = function() { // request successful
        console.log(this.responseText)
        const resp = JSON.parse(this.responseText)
        const serv = lookFor(id,global.servers)

        // Preserve community server properties (languages, tags, description, etc.)
        // These are loaded by getUserServers but not included in getServContent
        const preservedProps = {
            languages: serv.languages,
            tags: serv.tags,
            description: serv.description,
            is_community: serv.is_community,
            is_featured: serv.is_featured,
            member_count: serv.member_count,
            customEmojis: serv.customEmojis
        };

        if (resp.op) {
            serv.op = resp.op
        }
        const dashboards = resp.dashboards ? resp.dashboards : []
        const vocals = resp.vocals ? resp.vocals : []
        const drives = resp.drives ? resp.drives : []
        const notes = resp.notes ? resp.notes : []
        const forums = resp.forums ? resp.forums : []
        serv["dirs"] = {"channels" : resp.channels, "dashboards" : dashboards , "vocals" : vocals, "drives" : drives, "notes": notes, "forums": forums, "cat" : resp.cat}

        const vocalOccupants = {}
        const voiceStates = {}
        for (const chan of vocals) {
            vocalOccupants[chan.id] = chan.occupants || []
            Object.assign(voiceStates, chan.voice_states || {})
        }
        serv["vocalOccupants"] = vocalOccupants
        global.state.callManager?.mergeVoiceStates(voiceStates)

        serv["members"] = {}
        let userList = []
        for (let member of resp.members){
            serv["members"][member.id] = member
            userList.push(member.id)
        }
        serv["roles"] = {}
        for (let role of resp.roles){
            serv["roles"][role.id] = role
        }
        serv["default_permissions"] = resp.default_permissions || {}

        serv["type"]= resp.type
        serv["channel_permissions"] = resp.channel_permissions || []
        serv["storage_quota"] = resp.storage_quota || 0

        // Restore preserved properties
        Object.assign(serv, preservedProps);

        loadUsers(userList)
        orderServDirs(serv)

        // Déclencher la réactivité Vesta en mettant à jour le global state
        setElement(`global.servers[${id}]`, serv);

        // Si c'est le serveur actuel, mettre à jour currentServer pour déclencher Subscribe
        if (global.state.currentServer?.id === id) {
            setElement('global.state.currentServer', serv);
        }
        // Restore unread channel markers after DOM re-renders
        setTimeout(() => window.applyChannelUnreads?.(), 0)
    };
    xhr("get_serv_content?server_id=".concat(id.toString()),onload,"GET",false)
}
window.loadServer = loadServer;

function firstGreater(arr, target) {
    for (let i = 0; i < arr.length; i++) {
        if (arr[i].place >= target) {
            return i;
        }
    }
}

export function orderServDirs(serv){
    setElement("global.state.currentServer['displayed-dirs']", sidebarOrder(serv))
}

/** The first text channel shown in the sidebar — place is per list (top level, each
 *  category), so it isn't the lowest place of dirs.channels. */
export function firstTextChannel(serv) {
    for (const item of serv?.dirs ? sidebarOrder(serv) : []) {
        const chan = item.channels ? item.channels.find(c => c.type === "textual") : item.type === "textual" && item
        if (chan) return chan
    }
}
window.firstTextChannel = firstTextChannel

/** Sidebar order: categories and channels without category by place (a channel before a
 *  category with the same place), each category's channels by place. Fills cat.channels. */
function sidebarOrder(serv){
    serv?.dirs?.cat.sort((a, b) => a.place - b.place);

    for (let cat of serv.dirs.cat){
        cat.channels = []
    }

    // Collect all channel types with their type tag
    const allChannels = [
        ...(serv.dirs.channels || []).map(c => ({...c, type: "textual"})),
        ...(serv.dirs.vocals || []).map(c => ({...c, type: "vocal", name: c.name || "Salon vocal"})),
        ...(serv.dirs.drives || []).map(c => ({...c, type: "drive"})),
        ...(serv.dirs.notes || []).map(c => ({...c, type: "note"})),
        ...(serv.dirs.forums || []).map(c => ({...c, type: "forum"})),
    ]
    allChannels.sort((a, b) => a.place - b.place)

    let ordered = [...serv.dirs.cat]
    for (let chan of allChannels){
        if (chan.category){
            const cat = lookFor(chan.category, serv.dirs.cat)
            if (cat) {
                cat.channels.push(chan)
            } else {
                ordered.splice(firstGreater(ordered, chan.place) ?? ordered.length, 0, chan)
            }
        }else{
            ordered.splice(firstGreater(ordered, chan.place) ?? ordered.length, 0, chan)
        }
    }
    return ordered
}


