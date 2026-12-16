import {} from "/static/framework/release.mjs"; // X-Vesta-Release on every request: before any of them
import {} from "/static/attachment-url.mjs"; // attachmentUrl(): before anything renders a template
import {} from "/static/dialogs.mjs"; // uiAlert / uiConfirm / uiPrompt (in-app alert(), confirm(), prompt())
import {initNavigation, printWatermark, goTo} from "/static/framework/navigation.mjs"
import {handleHashRoute} from "/static/navigation.mjs"
import {initWebSockets} from "./framework/websockets.mjs";
import {loadServers, loadUser, loadConvs, loadUsers, refreshUsers, handleMessageGroup, sendTyping, lookFor, orderServDirs, bumpConvActivity, bootServers, bootConvs} from "/static/crud.mjs"
import global from "/static/framework/global.mjs"
import {MDToHTML} from "/static/markdown/utils.mjs"; // DO NOT REMOVE
import {} from "/static/admin.mjs"; // DO NOT REMOVE
import {} from "/static/access.mjs"; // DO NOT REMOVE
import {} from "/static/avatar.mjs"; // DO NOT REMOVE
// Before the boot below: profile-info.html (mounted once at startup) calls getFactionBadgeHtml.
// Its own <script> tag in main.html may run after this module's first await, and the
// profile card was then never mounted (no profile on any avatar click until a reload).
import {} from "/static/misc.mjs";
import {} from "/static/imageEditor.mjs"; // Image crop/resize editor
import {} from "/static/search.mjs"; // Ctrl+K global search palette
import { initDrag } from "./drag.mjs";
import emojis from "/static/emojis.mjs";
import {addElement, deleteElement, pushElement, setElement, updateElement} from "/static/framework/vesta.mjs";
import {xhr, escapeHTML, loadTemplates} from "./framework/templating.mjs";
import {initTranslations} from "./translations/translation.mjs";
import {initConnectivity} from "/static/framework/connectivity.mjs";
import {loadSnapshot, saveSnapshot, configurePersistence, armSnapshots} from "/static/framework/persistence.mjs";
import {clearNotesCache} from "/static/workspaces/noteSync.mjs";
import CallManager from "/static/webrtc.mjs";
import {} from "/static/voiceSettings.mjs"; // Settings › Voix & Vidéo (devices, volumes, voice detection)
import {} from "/static/constants.mjs"; // Expose and parseJsonArray globally
import {} from "/static/mentions.mjs"; // Mention autocomplete system
import {} from "/static/poll.mjs"; // Poll creation and voting
import {} from "/static/conv-blocks.mjs"; // Conversation block insertion
import {} from "/static/gifs.mjs"; // GIF library: the GIF board of the composer
import {resolveSlashCommand, showSlashError, closeSlashMenu} from "/static/slash-commands.mjs"; // "/" commands in the composer
import {} from "/static/system-messages.mjs"; // System notices (dice rolls…) in conversations
import {} from "/static/forum.mjs"; // Forum channels: posts, tags, layouts
import {} from "/static/moderation.mjs"; // Kick/ban/timeout, reports, Moderation tab, op panel
import {} from "/static/roles.mjs"; // Server settings › Roles (list, editor, hierarchy)
import {channelTypeOf} from "/static/channel-permissions.mjs"; // Channel settings › Permissions (overwrites)
import {} from "/static/mailIdentities.mjs"; // Server settings › Adresses d'envoi (notes mail blocks)
import {} from "/static/channel-menu.mjs"; // Right-click menu of a sidebar channel
import {} from "/static/rail.mjs"; // Server rail: order, folders, the folder menu
import {} from "/static/rail-drag.mjs"; // Server rail drag & drop (pointer events: mouse and touch)
import {} from "/static/accounts.mjs"; // Profile menu › Switch Accounts (several accounts on one device)
// Capacitor bridge — only activates when running inside a native shell
import { hideSplash, registerPushNotifications, appEventsReady, isNative, pushActive } from "/static/capacitor-bridge.mjs";
import {initUpdates} from "/static/sw-update.mjs"; // "Une nouvelle version est disponible" toast (service worker updates)


global.state.currentTab = document.getElementById("logo")
const notifElt = document.getElementById("notif")
global.state.pendingConvMembers = {}
global.state.customEmojiCache = {} // keyed by emoji_id → {id, name, file}
global.state._customEmojiLoading = new Set() // prevents duplicate in-flight requests
global.users = {}
global.convs = {}
global.notes = {}
global.privateConvs = {}


const onBlockedLoaded = function(){
    global.user.blocked = {}
    let usersToload = []

    for(let blockship of JSON.parse(this.responseText)){
        usersToload.push(blockship.blocked)
        global.user.blocked[blockship.id] = blockship
    }
    loadUsers(usersToload)
}

const onFriendsLoaded = function(){
    global.user.friends = JSON.parse(this.responseText)
    let usersToload = []
    for (let friendship of global.user.friends){
        usersToload.push(getRelevantUser(friendship))
    }
    loadUsers(usersToload)
}

const onInvitationsLoaded = function(){
    global.user.invitations = JSON.parse(this.responseText)
    let usersToload = []
    for (let friendship of global.user.invitations){
        usersToload.push(getRelevantUser(friendship))
    }
    loadUsers(usersToload)
}

const ROUTE_WAIT = 5000     // ms a deep link waits for the servers / DMs it may name
const READY_FALLBACK = 10000   // ms before the UI is shown anyway (no socket, no snapshot)

// markReady reveals the UI. It is safe to call WITHOUT a websocket (offline
// boot), and is idempotent — postWS and the offline path both call it.
export function markReady(){
    if (global.state._ready) return
    global.state._ready = true

    console.log("UI ready", global)

    // URL routing: the view of the URL's hash is opened behind the loading screen, once the
    // servers and DMs it may name are loaded, and only then is the UI revealed: nothing the
    // user opens can be replaced by it (it used to run 300 ms after the reveal).
    // Offline, nothing more will come: the route opens what the snapshot has, right away.
    const initialHash = window.location.hash.slice(1)
    const unreachable = bootServers.then(reached => reached ? new Promise(() => {}) : undefined)
    const loaded = initialHash && !global.state.offline
        ? Promise.race([Promise.all([bootServers, bootConvs]), unreachable,
                        new Promise(resolve => setTimeout(resolve, ROUTE_WAIT))])
        : Promise.resolve()
    loaded.then(() => {
        if (window.location.hash.slice(1) === initialHash && initialHash) handleHashRoute(initialHash)
    }).finally(() => {
        hideLoadingScreen()
        hideSplash()   // the native splash screen too
    })
    window.addEventListener('popstate', () => handleHashRoute(window.location.hash.slice(1)))
}
window.markReady = markReady
setTimeout(markReady, READY_FALLBACK)

// postWS runs once the websocket handshake has completed (online) — again after
// every reconnection.
let postWSDone = false
export function postWS(){
    // Per connection: the presence subscriptions belong to the new clientID
    const userList = JSON.stringify(Object.keys(global.users).map(cle => parseInt(cle)))
    xhr("subscribe?client_id="+global.state.clientID+"&cat=user&items="+userList,undefined)
    // The open note follows the new socket, and what was typed meanwhile is sent (notes CRDT)
    window.onNotesSocketReady?.()

    // Once per page. A reconnection (network drop, laptop waking up) used to
    // replace the CallManager with a blank one: the call in progress was lost to
    // the UI while its media kept running, and every listener below piled up.
    if (postWSDone) return
    postWSDone = true

    global.state.callManager = new CallManager();

    markReady();

    // Register for push notifications now that the user is authenticated
    // (requires google-services.json / Firebase to be configured)
    registerPushNotifications();

    // ── Capacitor deep-link / notification navigation hooks ──
    // A DM notification (mycelium://conv/<id>: a string id): its route, like a back/forward
    window.addEventListener('cap:navigateToConv', (e) => {
        const convId = parseInt(e.detail?.convId);
        if (isNaN(convId)) return;
        handleHashRoute('@me/' + convId);
        window.pushRoute?.('@me/' + convId);   // handleHashRoute never pushes
    });

    window.addEventListener('cap:deepLinkInvite', (e) => {
        const { token } = e.detail;
        if (token) window.location.href = `/static/invitation.html?token=${token}`;
    });

    // A channel's route (mycelium://channel/<route>, a channel notification)
    window.addEventListener('cap:deepLinkChannel', (e) => {
        const { route } = e.detail;
        if (!route) return;
        handleHashRoute(route);
        window.pushRoute?.(route);   // handleHashRoute never pushes
    });

    // Quick reply from notification action
    window.addEventListener('cap:quickReply', (e) => {
        const { convId, message } = e.detail;
        if (!convId || !message) return;
        // Notification payloads carry convId as a string; the server expects the
        // same numeric id the in-app send uses.
        const convIdNum = Number(convId);
        const id = Number.isNaN(convIdNum) ? convId : convIdNum;
        const savedConv = global.state.activeConv;
        global.state.activeConv = id;
        const xhr2 = new XMLHttpRequest();
        xhr2.open('GET', `send_message?conv=${encodeURI(JSON.stringify({id}))}&content=${encodeURIComponent(message)}&reply=&client_id=`, true);
        xhr2.withCredentials = true;
        xhr2.send();
        global.state.activeConv = savedConv;
    });

    // "Mark as read" from a notification (iOS; Android does it natively, NotificationReplyReceiver)
    window.addEventListener('cap:markRead', (e) => {
        const id = Number(e.detail?.convId)
        if (!id) return
        // A channel's notification carries its server (message_helpers push payload)
        if (e.detail.serverId) window.markChannelRead?.(id, e.detail.serverId)
        else markConvRead(id, true)
    });

    // Answer/Decline calls from notification actions
    window.addEventListener('cap:answerCall', (e) => {
        const { callId, callType } = e.detail;
        if (callId && window.joinCall) window.joinCall(callId, callType === 'video');
    });

    window.addEventListener('cap:declineCall', () => {
        const ringtone = document.getElementById('call-ringtone');
        if (ringtone) { ringtone.pause(); ringtone.currentTime = 0; }
        const notif = document.querySelector('.incoming-call-notification');
        if (notif) notif.remove();
    });

    // Taps/actions that came before these listeners (cold start from a notification)
    appEventsReady();
}

const CUSTOM_EMOJIS = {
    'bzh': '/static/images/bzh.png',
    ':bzh:': '<img class="custom-emoji" src="/static/images/bzh.png" alt=":bzh:">'
}
window.CUSTOM_EMOJIS = CUSTOM_EMOJIS

function renderEmoji(text) {
    for (const [code, html] of Object.entries(CUSTOM_EMOJIS)) {
        text = text.split(code).join(html)
    }
    return text
}
window.renderEmoji = renderEmoji

function statusText(){
    if(global.user?.status?.text){

        const default_msg = ["Online","Idle","Do not Disturb","Offline"]
        if(default_msg.includes(global.user.status.text)){
            global.user.status.text = _t(global.user.status.text)
        }

        if(global.user?.status?.emoji){
            return renderEmoji(global.user.status.emoji).concat(" ",global.user.status.text)
        }else{
            return global.user.status.text
        }
    }else{
        return _t("Online")
    }
}
window.statusText = statusText

function getSlug(name){
    // Skip empty words (double spaces) so they don't yield "undefined"
    const words = name.split(' ').filter(Boolean)
    let i = 0
    let slug= ''
    while (i < words.length && i<2){
        slug= slug + words[i][0]
        i++
    }
    return slug
}
window.getSlug = getSlug

function isImageAttachment(attachment) {
    // Optimistic (pre-upload) attachments carry a mime but no filepath yet.
    if (attachment.mime) return attachment.mime.startsWith("image/");
    if (!attachment.filepath) return true;
    return false;
}
window.isImageAttachment = isImageAttachment

/**
 * Download a file on native Capacitor (Android/iOS).
 * The `download` attribute is silently ignored by both WebViews, so we fetch
 * the file as a Blob and trigger the save via a temporary blob URL instead.
 * On plain browsers the onclick is a no-op and the default <a download> runs.
 */
async function nativeBlobDownload(url, filename) {
    const absoluteUrl = new URL(url, location.href).href;

    // Android: delegate to the native DownloadManager plugin.
    // The plugin reads session cookies from the WebView's own CookieManager
    // (including HttpOnly cookies) and passes them to DownloadManager, which
    // downloads in the background and shows an OS notification — same UX as Discord.
    if (window.Capacitor?.getPlatform() === 'android') {
        try {
            await window.Capacitor.Plugins.Download.downloadFile({ url: absoluteUrl, filename });
        } catch (e) {
            console.error('[nativeBlobDownload] Android plugin failed:', e);
            window.open(absoluteUrl, '_blank');
        }
        return;
    }

    // iOS: fetch the blob in JS and hand it to the native share sheet (Files, AirDrop, …).
    try {
        const response = await fetch(url, { credentials: 'include' });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const blob = await response.blob();
        const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
        if (navigator.canShare?.({ files: [file] })) {
            await navigator.share({ files: [file] });
            return;
        }
        // Fallback for very old WebView versions that predate Web Share Level 2
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
    } catch (e) {
        if (e.name === 'AbortError') return; // user dismissed share sheet — not an error
        console.error('[nativeBlobDownload] iOS failed:', e);
        window.open(absoluteUrl, '_blank');
    }
}
window.nativeBlobDownload = nativeBlobDownload

async function downloadAttachment(url, filename, event) {
    if (!window.Capacitor?.isNativePlatform?.()) return;
    event.preventDefault();
    await nativeBlobDownload(url, filename);
}
window.downloadAttachment = downloadAttachment

/** Item data for emoji-item.html — `ref` is what a reaction stores, `text` what an input receives. */
function stdEmojiItem(emoji) {
    return emoji.img
        ? {ref: `standard:${emoji.char}`, text: emoji.char, name: emoji.name, img: emoji.img}
        : {ref: emoji.char, text: emoji.char, name: emoji.name}
}

function serverEmojiItem(serverId, e) {
    return {ref: `custom:${serverId}:${e.id}`, text: `:${e.name}:`, name: e.name, img: attachmentUrl(e.file), server: true}
}
window.serverEmojiItem = serverEmojiItem

function loadEmojis(){
    global.state.emojis = []
    global.state.allEmojis = [] // Flat list for search

    // Rendered once: every board (input, reaction, status…) shares the same markup,
    // pickEmoji() reads the destination from the board's data-target.
    for (let category of emojis) {
        global.state.emojis.push({name: category.name, icon: category.icon, content: fillWith('emoji-item', category.content.map(stdEmojiItem))})
        for (let emoji of category.content) global.state.allEmojis.push(emoji)
    }
}

/**
 * Fuzzy search score - higher is better match
 * @param {string} query - Search query
 * @param {string} text - Text to search in
 * @returns {number} Score (0 = no match, higher = better)
 */
function fuzzyScore(query, text) {
    query = query.toLowerCase()
    text = text.toLowerCase()

    // Exact match gets highest score
    if (text === query) return 1000

    // Starts with query gets high score
    if (text.startsWith(query)) return 500 + (query.length / text.length) * 100

    // Contains query as substring
    if (text.includes(query)) return 200 + (query.length / text.length) * 100

    // Fuzzy character matching
    let score = 0
    let queryIndex = 0
    let consecutiveBonus = 0

    for (let i = 0; i < text.length && queryIndex < query.length; i++) {
        if (text[i] === query[queryIndex]) {
            score += 10 + consecutiveBonus
            consecutiveBonus += 5 // Reward consecutive matches
            queryIndex++
        } else {
            consecutiveBonus = 0
        }
    }

    // Only return score if all query characters were found
    return queryIndex === query.length ? score : 0
}
window.fuzzyScore = fuzzyScore // shared with the Ctrl+K palette (search.mjs)
/**
 * Search emojis and update the emoji board
 * @param {Event} event - Input event
 */
function searchEmojis(event) {
    const query = event.target.value.trim()
    const emojiBoard = event.target.closest('.emoji-board')
    const scrollable = emojiBoard.querySelector('.selector .scrollable')
    // A status only shows standard emojis (renderEmoji can't draw a server's ones)
    const withServerEmojis = emojiBoard.dataset.target !== 'status'

    if (!query) {
        scrollable.innerHTML = fillWith('emoji-cat', global.state.emojis)
            + (withServerEmojis ? fillWith('emoji-server-cat', emojiServers()) : '')
        return
    }

    const results = global.state.allEmojis
        .map(emoji => ({emoji, score: fuzzyScore(query, emoji.name)}))
        .filter(r => r.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 50)
        .map(r => stdEmojiItem(r.emoji))

    const customResults = []
    if (withServerEmojis) {
        for (const server of emojiServers()) {
            for (const e of server.customEmojis) {
                const score = fuzzyScore(query, e.name)
                if (score > 0) customResults.push({score, item: serverEmojiItem(server.id, e)})
            }
        }
        customResults.sort((a, b) => b.score - a.score)
    }

    if (results.length === 0 && customResults.length === 0) {
        scrollable.innerHTML = `<div class="no-results">${_t('Aucun émoji trouvé')}</div>`
        return
    }

    const items = results.concat(customResults.map(r => r.item))
    scrollable.innerHTML = `<div class="search-results"><div class="cat">${fillWith('emoji-item', items)}</div></div>`
}
window.searchEmojis = searchEmojis

/** Returns friends whose status is not offline (grey/spymode/undefined count as offline). */
function getOnlineFriends() {
    const offlineIcons = new Set(['grey', 'spymode'])
    return (global.user.friends || []).filter(f => {
        const icon = global.users[getRelevantUser(f)]?.status?.icon
        return icon && !offlineIcons.has(icon)
    })
}
window.getOnlineFriends = getOnlineFriends

/** Shared fuzzy search over a given friends pool. */
function _searchFriendsInPool(event, pool) {
    const query = event.target.value.trim()
    const scrollable = document.querySelector('#friends-block .scrollable')
    if (!scrollable) return

    if (!query) {
        scrollable.innerHTML = fillWith('friendCard', pool, 'column')
        return
    }

    const results = pool
        .map(f => ({ friendship: f, score: fuzzyScore(query, global.users[getRelevantUser(f)]?.display ?? '') }))
        .filter(r => r.score > 0)
        .sort((a, b) => b.score - a.score)
        .map(r => r.friendship)

    scrollable.innerHTML = results.length
        ? fillWith('friendCard', results, 'column')
        : `<div style="padding:1rem;color:var(--text2)">${_t('Aucun ami trouvé')}</div>`
}

function searchFriends(event) { _searchFriendsInPool(event, global.user.friends) }
window.searchFriends = searchFriends

function searchFriendsOnline(event) { _searchFriendsInPool(event, getOnlineFriends()) }
window.searchFriendsOnline = searchFriendsOnline

/** Deduplicated servers that have at least one custom emoji (emoji-server-cat.html groups). */
function emojiServers() {
    const seen = new Set()
    return Object.values(global.servers || {}).filter(s => {
        if (!s || !s.id || seen.has(s.id)) return false
        seen.add(s.id)
        return s.customEmojis && s.customEmojis.length > 0
    })
}
window.emojiServers = emojiServers



function repaintConv(sub, value){
    console.log("repainting conv", sub, value)
    const conv = global.convs[global.state.activeConv]
    if (!conv?.messageGroups?.length) return

    // Broad updates (e.g. updateElement('global.convs') when the conv list loads) also
    // land here: only paint the last message if it isn't on screen yet, or it'd be duplicated
    const lastGroup = conv.messageGroups[conv.messageGroups.length-1]
    const lastMsg = lastGroup.messages[lastGroup.messages.length-1]
    if (sub.querySelector('#message-' + CSS.escape(String(lastMsg.id)))) return

    if(lastGroup.messages.length > 1){
        sub.lastChild.remove()
        if (sub.children[sub.children.length-1].classList.contains("separator")){
            sub.children[sub.children.length-1].remove()
        }
    }
    sub.insertAdjacentHTML("beforeend", fillWith('messageGroup',[conv.messageGroups[conv.messageGroups.length-1]]))
    requestAnimationFrame(() => mountAllConvSpreadsheets(sub))


    // au lieu de fillWith on prends l'élément modifié et on l'handle
    // pour un nouveau message on l'append au groupe
    // pour un nouveau groupe on l'ajoute a la conv active
}
window.repaintConv = repaintConv

/** Savers for the channel Overview fields other than the name, by input id. */
const CHANNEL_FIELD_SAVERS = {
    "forum-guidelines-input": (channelId, value) => saveForumGuidelines(channelId, value),
}

function Save(endpoint="change_profile"){
    console.log("saving",global.state["currentForm"])
    for (let key in global.state["currentForm"]){
        if (key !== "modified" && global.state["currentForm"][key].modified){
            const target = key.split("-")[0]
            console.log("target is ",target)
            if (endpoint === "edit_server_property") {
                const req = xhr(endpoint + "?server_id=".concat(global.state.currentServer.id, "&property=", target, "&value=", encodeURIComponent(global.state["currentForm"][key].value)), undefined, "POST", false)
                if (req.status === 200) setElement("global.state.currentServer.".concat(target), global.state["currentForm"][key].value)
                else uiAlert(_t("Impossible d'enregistrer ce changement."))
            }else if (endpoint === "editChannel" && key !== "name-input") {
                // Other Overview fields each have their own saver (never fall through to the name)
                const saver = CHANNEL_FIELD_SAVERS[key]
                if (saver) saver(parseInt(global.state.modaltarget.dataset.id), global.state["currentForm"][key].value)
                else console.warn("Save: no saver for channel field", key)
            }else if (endpoint === "editChannel") {
                const id = global.state.modaltarget.dataset.id
                // The server's type ("textual"), not the sidebar's data-type ("conv")
                const type = channelTypeOf(global.state.modaltarget)
                const newValue = global.state["currentForm"][key].value

                const channelId = parseInt(id)
                let channelArray = null
                let channelIndex = -1


                if (type === "vocal") {
                    channelArray = global.state.currentServer.dirs.vocals
                }else if (type === "textual") {
                    channelArray = global.state.currentServer.dirs.channels
                }else if (type === "note") {
                    channelArray = global.state.currentServer.dirs.notes
                }else if (type === "drive") {
                    channelArray = global.state.currentServer.dirs.drives
                }else if (type === "forum") {
                    channelArray = global.state.currentServer.dirs.forums
                    if (global.forums?.[channelId]) setElement("global.forums["+channelId+"].name", newValue)
                }

                if (channelArray) {
                    channelIndex =  channelArray.findIndex(ch => ch.id === channelId)
                    channelArray[channelIndex].name = newValue
                    orderServDirs(global.state.currentServer)
                }

                // Envoyer la requête en arrière-plan (si ça échoue, on pourrait rollback)
                xhr("edit_server_channel?server_id=".concat(global.state.currentServer.id, "&value=", encodeURIComponent(newValue), "&field=name&targetId=", id, "&channel_type=", type), undefined, "POST", false)
            }else if (endpoint === "editRole") {
                saveRoleName(global.state["currentForm"][key].value)   // static/roles.mjs
            }else{
                xhr(endpoint+"?element=".concat(target,"&value=",encodeURIComponent(global.state["currentForm"][key].value)), undefined,"POST",false)
                setElement("global.user.".concat(target), global.state["currentForm"][key].value)
            }
        }
    }
    // The bar of this form: several .save-settings can be in the DOM (user + server settings)
    const save_menu = document.getElementById(global.state["currentForm"]?.id) || document.querySelector(".save-settings")
    delete global.state["currentForm"]
    save_menu.style.display="none"
}
window.Save = Save

export function getRelevantUser(element){
    if (global.user.id === element["kopinprincipal"]){
        return element["kopinsecondaire"]
    }else{
        return element["kopinprincipal"]
    }
}
window.getRelevantUser = getRelevantUser

function sendCurrentMessage(target){
    let body = target.value
    const hasAttachments = pendingAttachments().length > 0
    if (body.trim() === '' && !hasAttachments) return

    // "/shrug" is expanded here; "/d 6" is sent as typed with a `command` the server runs
    const slash = resolveSlashCommand(body)
    if (slash?.error){ showSlashError(target); return }
    if (slash?.block){
        // "/todo" and "/sheet" post a block, not a message: it answers the reply in progress
        // (insertConvBlock); attached files stay in the composer, shown, for the next message
        closeSlashMenu()
        target.value = ''
        resizeHeight(undefined, target)
        updateSendButton(target)
        window.insertConvBlock(slash.block.type, slash.block.template)
        return
    }
    if (slash?.text !== undefined) body = slash.text
    closeSlashMenu()

    // Send attachment objects with metadata for the backend.
    const attachmentData = pendingAttachments().map(a => ({
        dataUrl: a.dataUrl,
        filename: a.name,
        mimeType: a.type
    }))

    const conv = global.state.activeConv
    // Optimistic message: render it immediately with a sentinel id and a
    // "pending" state, then reconcile against the server response (real id +
    // stored attachment paths). The sentinel can't collide with a real DB id.
    const tempId = 'tmp_' + (global.state._tmpSeq = (global.state._tmpSeq || 0) + 1)
    const message = {
        "id": tempId,
        "sender": global.user.id,
        "place": conv,
        "body": body,
        "timestamp": Date.now(),
        "reply": global.convs[conv].reply,
        // local preview objects; swapped for server paths on reconcile
        "attachments": attachmentData.map(a => ({dataUrl: a.dataUrl, filename: a.filename, mime: a.mimeType})),
        "sendState": "pending",
        // everything deliverMessage() needs to (re)send, kept for retry
        "_payload": {content: body, reply: global.convs[conv].reply, attachments: attachmentData, command: slash?.command}
    }
    handleMessageGroup(message)
    addElement('global.convs['.concat(conv,'].messages'), message)
    bumpConvActivity(conv, message.timestamp)
    scrollConvToBottom()

    // Clear the composer right away so it feels instant.
    target.value = ''
    resizeHeight(undefined, target)
    updateSendButton(target)
    cancelReply()
    removeAllAttachments()

    deliverMessage(message)
}
window.sendCurrentMessage = sendCurrentMessage

// Fire (or re-fire) the actual send for an optimistic message and wire up
// success/failure. Reused by retrySend().
function deliverMessage(message){
    setMessageSendState(message, 'pending')
    const p = message._payload
    const onload = function(){
        if (this.status >= 200 && this.status < 300){
            reconcileSentMessage(message, this.responseText)
        }else{
            // Server responded with an error (5xx / 413 quota / …). onload fires
            // for any completed response, so failure is detected by status.
            handleQuotaError(this)   // shows the quota dialog when it's a 413
            window.handleTimeoutError?.(this)   // 403 timed_out: lock the composer
            markMessageFailed(message)
        }
    }
    const req = xhr(
        "send_message?conv=".concat(encodeURI(JSON.stringify({'id':message.place})), "&content=", encodeURIComponent(p.content), "&reply=", p.reply) + '&client_id=' + encodeURIComponent(global.state.clientID ?? ''),
        onload, "POST", true, {"attachments": p.attachments, "command": p.command}
    )
    // Network-level failures: offline / unreachable fire onerror; a hung
    // connection fires ontimeout (there is no default timeout otherwise).
    req.timeout = 15000
    req.onerror = () => markMessageFailed(message)
    req.ontimeout = () => markMessageFailed(message)
}
window.deliverMessage = deliverMessage

// Swap the optimistic placeholder for the server's saved message: re-key it
// under the real DB id (so reactions/edits/replies target the right row) and
// adopt the stored attachment paths.
function reconcileSentMessage(message, responseText){
    let realId, serverAttachments, notice
    try {
        const data = JSON.parse(responseText)
        const m = data.message || data
        realId = m.id
        serverAttachments = m.attachments   // JSON string: [{mime,filename,filepath}]
        notice = data.notice                // system notice posted by a slash command (dice roll)
    } catch(e){ /* keep the temp id if the body isn't what we expect */ }

    const conv = global.convs[message.place]
    const tempId = message.id
    if (conv && realId !== undefined && realId !== null && String(realId) !== String(tempId)){
        delete conv.messages[tempId]
        message.id = realId
        conv.messages[realId] = message
    }
    if (typeof serverAttachments === 'string'){
        try { message.attachments = JSON.parse(serverAttachments) } catch(e){}
    }
    message.sendState = 'sent'
    delete message._payload
    rerenderMessage(message, tempId)

    if (notice){
        notice.timestamp = Date.now()
        handleMessageGroup(notice)
        addElement('global.convs['.concat(notice.place,'].messages'), notice)
        scrollConvToBottom()
    }
}

function markMessageFailed(message){
    setMessageSendState(message, 'failed')
}

function setMessageSendState(message, state){
    message.sendState = state
    rerenderMessage(message)
}

// Replace a single message's DOM node in place (its .group wrapper), so the
// pending/failed/sent visuals and the real id-keyed reactive bindings refresh
// without repainting the whole conversation.
function rerenderMessage(message, oldId = message.id){
    const el = document.getElementById('message-' + oldId)
    const group = el?.closest('.group')
    if (group){
        group.outerHTML = fillWith('message', [message])
    }
}

// Drop a deleted message (own delete, message_deleted WS notif, moderation) from
// its conv's data and from the screen. Each message only has its own .group
// wrapper, but the first one of a messageGroup sits inside the group header
// (pfp, name, time): the whole messageGroup is redrawn, or removed with its date
// separator when it was the last message, and the next one redrawn since its
// separator depends on the previous group. Idempotent: the deleter's tab gets
// both the HTTP answer and the WS notif.
function removeMessageLocally(msgId){
    const key = String(msgId)
    const cid = Object.keys(global.convs || {}).find(c => global.convs[c]?.messages?.[key] !== undefined)
    if (cid === undefined) return
    const conv = global.convs[cid]
    const message = conv.messages[key]
    delete conv.messages[key]

    const groups = conv.messageGroups || []
    const g = groups.findIndex(group => group.messages.includes(message))
    if (g === -1) return
    const group = groups[g]
    group.messages.splice(group.messages.indexOf(message), 1)
    if (!group.messages.length){
        groups.splice(g, 1)
        groups.forEach((gr, i) => gr.id = i)   // getSeparator reads messageGroups[id-1]
    }

    // getSeparator/getAnswerBlock render against the active conv only
    const groupEl = document.getElementById('message-' + key)?.closest('.message-group')
    if (!groupEl || String(global.state.activeConv) !== String(cid)) return
    let nextEl = groupEl.nextElementSibling
    while (nextEl && !nextEl.classList.contains('message-group')) nextEl = nextEl.nextElementSibling

    const container = groupEl.parentElement
    if (group.messages.length){
        replaceGroupDom(groupEl, group)
    }else{
        replaceGroupDom(groupEl, null)
        if (nextEl && groups[g]) replaceGroupDom(nextEl, groups[g])
    }
    requestAnimationFrame(() => window.mountAllConvSpreadsheets?.(container))
}
window.removeMessageLocally = removeMessageLocally

// Swap a rendered messageGroup (its .message-group and own date separator) for
// a fresh render of `group`, or just remove it when `group` is null.
function replaceGroupDom(groupEl, group){
    const prev = groupEl.previousElementSibling
    if (prev?.classList.contains('separator')) prev.remove()
    if (group) groupEl.insertAdjacentHTML('beforebegin', fillWith('messageGroup', [group]))
    groupEl.remove()
}

// Retry a message that failed to send, from the red retry icon.
function retrySend(tempId){
    const conv = global.convs[global.state.activeConv]
    const message = conv?.messages?.[tempId]
    if (!message || !message._payload) return
    deliverMessage(message)
}
window.retrySend = retrySend

// The message list is flex column-reverse, so the bottom (newest) sits at
// scrollTop 0; scrolling up yields negative offsets.
function getConvScrollable(){
    return document.querySelector('#content .scrollable.bottom-margin')
        || document.querySelector('#content .scrollable')
}
window.getConvScrollable = getConvScrollable

function scrollConvToBottom(smooth = true){
    const sc = getConvScrollable()
    if (sc) sc.scrollTo({top: 0, behavior: smooth ? 'smooth' : 'auto'})
}
window.scrollConvToBottom = scrollConvToBottom

// Called when a message arrives for the active conv. If the user is at the
// bottom we keep them pinned; if they've scrolled up we surface a pill instead
// of yanking the viewport.
function onConvMessageArrived(){
    const sc = getConvScrollable()
    if (!sc) return
    if (sc.scrollTop > -150){
        scrollConvToBottom()
    }else{
        showNewMessagesPill(sc)
    }
}
window.onConvMessageArrived = onConvMessageArrived

function showNewMessagesPill(scrollable){
    const host = scrollable.parentElement || scrollable
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative'
    let pill = host.querySelector('.new-msg-pill')
    if (!pill){
        pill = document.createElement('div')
        pill.className = 'new-msg-pill'
        pill.innerHTML = `<img class="icon" src="/static/icons/material/down.svg"/><span>${_t('Nouveaux messages')}</span>`
        pill.onclick = () => { scrollConvToBottom(); pill.remove() }
        host.appendChild(pill)
        // Drop the pill once the user reaches the bottom on their own.
        const onScroll = () => {
            if (scrollable.scrollTop > -50){
                pill.remove()
                scrollable.removeEventListener('scroll', onScroll)
            }
        }
        scrollable.addEventListener('scroll', onScroll)
    }
}
window.showNewMessagesPill = showNewMessagesPill

function sendMessage(event){
    // On mobile, Enter inserts a newline; the send button is used to send instead
    if (event.key === "Enter" && !event.shiftKey && !global.state.isMobile){
        sendCurrentMessage(event.currentTarget)
        event.preventDefault()
    }else{
        sendTyping()
    }
}
window.sendMessage = sendMessage

// Grey the mobile send button when there's nothing to send, accent it otherwise
function updateSendButton(textarea){
    if (!textarea){
        // called from attachment handlers without a reference to the textarea
        textarea = document.querySelector('.chat-input textarea')
    }
    const btn = textarea?.closest('.chat-input')?.querySelector('.send-btn')
    if (!btn) return
    const hasContent = textarea.value.trim() !== '' || pendingAttachments().length>0
    btn.classList.toggle('active', hasContent)
}
window.updateSendButton = updateSendButton

function sendButtonClick(event){
    const textarea = event.currentTarget.closest('.chat-input').querySelector('textarea')
    sendCurrentMessage(textarea)
}
window.sendButtonClick = sendButtonClick

function resizeHeight(event, target = undefined){
    if (!target){
        target = event.currentTarget
    }
    target.style.height = 'auto';
    target.style.height = target.scrollHeight + 'px';
}
window.resizeHeight = resizeHeight

function getConvName(conv,inputable = false){
    // Conv/group names and member display names are untrusted; this is rendered
    // raw by callers (innerHTML / attributes), so getConvName returns an
    // HTML-safe string. The raw value is still cached on conv.name for logic.
    if (conv.private || !inputable){
        if(conv.name){
            return escapeHTML(conv.name)
        }

        let name = ""
        loadUsers(conv.members)

        for (let member in conv.members){
            member = conv.members[member]
            if(member != global.user.id){
                name = name.concat(global.users[member].display)
            }
        }
        conv.name=name
        return escapeHTML(name)
    }else{
        return `<input value="${conv.name ? escapeHTML(conv.name) : ''}" onblur="renameConv(event,${conv.id})" onkeydown="checkEnter(event, ()=>{renameConv(event,${conv.id})})")>`
    }
}
window.getConvName = getConvName

// A shared template piece inlined in another template (the chat composer's
// reply box, pickers…). getTemplate refetches it synchronously on every render;
// fillWith caches templates, so go through it with a one-item list.
function includeTemplate(name){
    return fillWith(name, [null])
}
window.includeTemplate = includeTemplate

function getSeparator(element){
    let date

    if(element.id>0){
        date = global.convs[global.state.activeConv].messageGroups[element.id-1].date
    }else{
        date = undefined
    }
    if(date !== element.date){
        return `<div class="separator"><p>${element.date}</p><div class="hr"></div></div>`
    }else{
        return ""
    }
}
window.getSeparator = getSeparator

function getAnswerBlock(element){
    if(element.messages[0].reply){
        const og = global.convs[global.state.activeConv].messages?.[element.messages[0].reply]

        if (!og){ // FIXME when sending a message you dont get the id of your message back so the reply block is broken if the users responds
            return ""
        }

        // og.body: "<" stored as "&lt;" when loaded from history, raw when received live
        // (drive-links.mjs): back to the text, then escaped once.
        return `<div class="inline reply">
<div class="replyLineBox">
    <div class="replyLine">
    </div>
</div>
<div class="circle red small" style="background-image:url(${escapeHTML(attachmentUrl(global.users[og.sender]?.pfp))});background-size:cover;"></div>
<b>@${escapeHTML(global.users[og.sender].display)}</b>
<a href="#message-${og.id}" class="ellipsis">${escapeHTML(String(og.body ?? '').replace(/&lt;/g, '<'))}</a>
</div>`
    }else{
        return ""
    }
}
window.getAnswerBlock = getAnswerBlock

export function displayNotif(notif){
    // First-column notif bubbles are exclusively for DMs/group convs. A notif whose
    // "place" isn't a known conversation (e.g. a server channel that slipped through,
    // or a conv not yet loaded) must not render — it would produce a broken bubble
    // with no avatar/name. Channel messages are surfaced via the server badge instead.
    if (notif.content.place && !global.convs?.[notif.content.place]) {
        return
    }
    playNotifSound()
    if(notif.content.place){
        bumpConvNotif(notif.content.place)
    }else{
        for(let bubble of document.getElementsByClassName("notifIndicator")){
            bubble.style.display="flex"
        }
    }
}

// The in-app ping, unless in "do not disturb" — or the app is in the phone's background,
// where the push's own notification rings (once is enough).
export function playNotifSound(){
    if (global.user?.status?.mode === 2) return
    if (isNative && document.visibilityState === 'hidden' && pushActive()) return
    new Audio('static/sounds/notification.mp3').play().catch(() => {})
}

// Is the open place (global.state.activeConv) in front of the user? Not when the tab is
// hidden, nor on a phone back on the list pane (the conv stays "active" there).
export function placeOnScreen(){
    if (document.visibilityState !== 'visible') return false
    return !global.state.isMobile || document.body.dataset.pane !== 'selectors'
}
window.placeOnScreen = placeOnScreen

// First-column bubbles: one per DM/group conv with unread messages, in
// global.user.notifs ({conversation, number}). Seeded at boot from offline_notifs
// (get_user_info), bumped live like the server does (notifyConvMessage), cleared by
// markConvRead here or a "conv_read" notif from another of our tabs/devices.
function bumpConvNotif(convId){
    if (!global.user.notifs) global.user.notifs = []
    const entry = global.user.notifs.find(n => n.conversation == convId)
    if (entry) entry.number = (entry.number || 0) + 1
    else global.user.notifs.unshift({conversation: Number(convId), number: 1})
    setElement('global.user.notifs', global.user.notifs)
    document.getElementById('conv' + convId)?.classList.add('unread')   // the DM list's row
}

export function clearConvNotif(convId){
    document.getElementById('conv' + convId)?.classList.remove('unread')
    if (!global.user?.notifs?.some(n => n.conversation == convId)) return false
    setElement('global.user.notifs', global.user.notifs.filter(n => n.conversation != convId))
    return true
}
window.clearConvNotif = clearConvNotif

// Reading a conv: drop its bubble now, and its offline_notifs row (debounced: a busy
// open conv doesn't fire a request per message). `force`: ask the server even without
// a local bubble — a message read live still bumped the row server-side.
const _convReadTimers = {}
export function markConvRead(convId, force = false){
    if (!convId || global.state.offline) return
    if (!clearConvNotif(convId) && !force) return
    clearTimeout(_convReadTimers[convId])
    _convReadTimers[convId] = setTimeout(() => {
        xhr(`mark_conv_read?conv_id=${convId}&client_id=${global.state.clientID ?? ''}`, () => {}, "POST")
    }, 600)
}
window.markConvRead = markConvRead

// Face of a conv bubble: the other member's avatar in a DM (or a group of two), else
// the group's picture, else its initials — same rule as conversation_element.html.
function convBubbleFace(convId){
    const conv = global.convs?.[convId]
    if (!conv?.members) return ''
    const others = conv.members.filter(id => id != global.user.id).length
    const pfp = (conv.private || others <= 1) ? global.users[notMe(conv.members, true)]?.pfp : conv.pfp
    if (pfp) return `<img src="${escapeHTML(attachmentUrl(pfp))}" alt="">`
    getConvName(conv)   // fills conv.name for unnamed groups
    return escapeHTML(getSlug(conv.name || '?'))
}
window.convBubbleFace = convBubbleFace

function convBubbleName(convId){
    const conv = global.convs?.[convId]
    return conv?.members ? getConvName(conv) : ''
}
window.convBubbleName = convBubbleName

function notMe(userList, loadUser=false){
    if (userList == undefined) {
        return undefined
    }

    for (let i in userList){
        if (userList[i] != global.user.id){
            if(loadUser){
                loadUsers([userList[i]])
            }
            return userList[i]
        }
    }
    return userList[0]
}
window.notMe = notMe

function getUserStatus(id, customOnly=false){
    if(global.users[id]?.status?.text){

        const default_msg = ["Online","Idle","Do not Disturb","Offline"]
        if(default_msg.includes(global.users[id].status.text)){
            if (customOnly){
                return ""
            }
            global.users[id].status.text = _t(global.users[id].status.text)
        }

        if(global.users[id]?.status?.emoji){
            return escapeHTML(global.users[id].status.emoji.concat(" ",global.users[id].status.text))
        }else{
            return escapeHTML(global.users[id].status.text)
        }
    }else{
        return _t("Online")
    }
}
window.getUserStatus = getUserStatus


async function deleteServer(){
    const serverId = global.state.currentServer.id
    if (await uiConfirm(_t('Voulez-vous vraiment supprimer votre serveur et tous ses contenus associés ? Cette action est irréversible.'), {danger: true, confirmLabel: _t("Delete")})) {

        const onload = function() { // request successful
            console.log("server deleted")
            window.location.href = ("/channels")
        };
        xhr("delete_server?server_id=".concat(serverId), onload, "POST", true)

    } else {
        console.log("ouf 😖")
    }
}
window.deleteServer = deleteServer

initNavigation()
printWatermark("Mycelium@carbonlab.dev", "https://github.com/Louciole/mycelium")

// ── Connectivity + persistence ──
// One way of working for online and offline: render whatever was cached, then
// always attempt the network refresh. Online, the refresh overwrites the cache
// paint; offline, those requests fail harmlessly and the cached state stands.
// Must run AFTER initNavigation() (which sets window.global).
// App-specific config for the generic framework persistence engine: which
// global subtrees to snapshot, and the IndexedDB name.
// Notes have their own cache (workspaces/noteSync.mjs: the op log, appended, per account)
configurePersistence({
    keys: ['user', 'users', 'servers', 'serverFolders', 'convs', 'privateConvs', 'forums'],
    dbName: 'mycelium',
    version: 1,   // bump when the shape of one of these subtrees changes (older snapshots are then dropped)
})
// Logout wipes the account's snapshot (account deletion: every snapshot): its notes' cache
// goes with it, the other accounts of the device keep theirs (noteSync.mjs)
const clearFrameworkSnapshot = window.clearSnapshot
window.clearSnapshot = async (account) => {
    await clearNotesCache(account).catch(() => {})
    return clearFrameworkSnapshot?.(account)
}
initConnectivity({ bannerText: 'Hors-ligne — données enregistrées' })
// Snapshot the navigable state when the app is hidden/closed (covers mobile
// backgrounding). Bounded: one record, overwritten.
document.addEventListener('visibilitychange', () => { if (document.hidden) saveSnapshot() })
window.addEventListener('pagehide', saveSnapshot)

// A boot step that needs the network or the offline cache (language pack, templates) must never stop the
// boot: what follows (reading the snapshot, painting from it) is exactly what makes the app usable offline.
async function bootStep(label, step) {
    try { return await step() }
    catch (e) { console.error(`[boot] ${label} failed`, e) }
}

// Every template at once (framework/templating.mjs), fetched while the snapshot is read: the boot's template
// loads below are synchronous, and must come from memory (offline, the service worker's copy of the bundle).
const _templatesLoaded = loadTemplates()   // never throws

// Local-first: read the last snapshot FIRST, before anything that can fail offline, and put it in global.
const _snapshot = await loadSnapshot()
if (_snapshot) {
    for (const k in _snapshot) global[k] = _snapshot[k]
    if (global.user?.id) global.users[global.user.id] = global.user
    armSnapshots()   // global now holds real data: leaving the page may save it again
}
global.state.snapshotHydrated = !!_snapshot
await _templatesLoaded

await bootStep('translations', initTranslations)
initUpdates()   // its toast is a template, translated: after both
// Static markup in main.html isn't a template: translate the elements marked data-i18n.
await bootStep('data-i18n', () => document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = _t(el.textContent.trim()) }))
await bootStep('friends page', () => goTo('content',"friends",undefined,true,()=>{goTo('friends-block','main-friend')}))
for (const template of ["profile-info.html", "create-poll.html", "create-block.html", "poll-voters.html"]) {
    await bootStep(template, () => loadTemplate(template))
}

// Paint from the snapshot so a cold start (notably offline) shows servers/convs immediately, before any network call.
if (_snapshot) {
    await bootStep('snapshot paint', () => {
        setElement('global.servers', global.servers || {})
        loadConvs(true)    // local-first paint of the DM sidebar from the snapshot (no fetch)
    })
    markReady()
    initWebSockets()   // idempotent; reconnects when the network returns
}
// Offline (the browser says so, or the server can't be reached): no socket will come to reveal
// the UI, it shows at once (with a snapshot, it already does)
if (global.state.offline) markReady()
bootServers.then(reached => {
    if (!reached) markReady()
    else armSnapshots()   // fresh data is in global (first login on this device: no snapshot to read)
})

// Network bootstrap (always): refreshes the cache paint when online, fails
// silently when offline.
refreshUsers()
loadUser()
xhr("get_blocked", onBlockedLoaded)
xhr("get_friends", onFriendsLoaded)
xhr("get_friend_invitations", onInvitationsLoaded)


loadServers()

// low priority
loadEmojis()
initDrag()


function hideLoadingScreen() {
    const loadingScreen = document.getElementById('loading-screen');

    // Fade out the loading screen
    loadingScreen.classList.add('fade-out');

    // Optional: wait until the transition ends before removing or showing content
    loadingScreen.addEventListener('transitionend', () => {
        loadingScreen.style.display = 'none';
    });
}


function showIncomingCallNotification(callData) {
    // TODO USE A TEMPLATE INSTEAD OF CREATING ELEMENTS LIKE A SAVAGE
    const isVideo = callData.call_type === 'video';
    const callTypeText = isVideo ? _t("appel vidéo") : _t("appel vocal");

    const initiator = callData.participants[0];
    const initiatorName = global.users[initiator]?.display || 'Un utilisateur';

    const notification = document.createElement('div');
    notification.className = 'incoming-call-notification';
    notification.innerHTML = `
        <div class="incoming-call-content">
            <img class="icon large" src="/static/icons/material/${isVideo ? 'videocam' : 'call'}.svg"/>
            <h3>${initiatorName}</h3>
            <p>${callTypeText} ${_t("entrant")}</p>
            <div class="incoming-call-actions">
                <button class="btn-accept" onclick="acceptCall(${callData.id}, ${isVideo})">
                    <img class="icon" src="/static/icons/material/call.svg"/>
                    ${_t("Accepter")}
                </button>
                <button class="btn-decline" onclick="declineCall(${callData.id})">
                    <img class="icon" src="/static/icons/material/call_end.svg"/>
                    ${_t("Refuser")}
                </button>
            </div>
        </div>
    `;

    document.body.appendChild(notification);

    const notifSound = document.getElementById('call-ringtone');
    if (notifSound) {
        notifSound.play().catch(e => console.log('Cannot play ringtone:', e));
    }
}
window.showIncomingCallNotification = showIncomingCallNotification;

window.acceptCall = async function(callId, hasVideo) {
    const notification = document.querySelector('.incoming-call-notification');
    if (notification) {
        notification.remove();
    }

    const ringtone = document.getElementById('call-ringtone');
    if (ringtone) {
        ringtone.pause();
        ringtone.currentTime = 0;
    }

    await joinCall(callId, hasVideo);
};

window.declineCall = function(callId) {
    // Supprimer la notification
    const notification = document.querySelector('.incoming-call-notification');
    if (notification) {
        notification.remove();
    }

    // Arrêter la sonnerie
    const ringtone = document.getElementById('call-ringtone');
    if (ringtone) {
        ringtone.pause();
        ringtone.currentTime = 0;
    }
};
