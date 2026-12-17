import {} from "/static/framework/release.mjs"; // X-Vesta-Release on every request: before any of them
import {} from "/static/attachment-url.mjs"; // attachmentUrl(): before anything renders a template
import {} from "/static/dialogs.mjs"; // uiAlert / uiConfirm / uiPrompt (in-app alert(), confirm(), prompt())
import {initNavigation, printWatermark, goTo} from "/static/framework/navigation.mjs"
import {handleHashRoute} from "/static/navigation.mjs"
import {initWebSockets} from "./framework/websockets.mjs";
import {loadServers, loadUser, loadConvs, loadUsers, refreshUsers, orderServDirs, bootServers, bootConvs} from "/static/crud.mjs"
import global from "/static/framework/global.mjs"
import {} from "/static/message-attachments.mjs"; // Composer attachments (drop, paste, previews, 413)
import {} from "/static/image-upload.mjs"; // Profile/banner/server pictures, custom emojis
import {} from "/static/account-settings.mjs"; // Username, status, privacy, API keys, e-mails
import {} from "/static/server-settings.mjs"; // Server creation, channels, categories, community settings
import {MDToHTML} from "/static/markdown/utils.mjs"; // DO NOT REMOVE
import {} from "/static/access.mjs"; // DO NOT REMOVE
import {} from "/static/member-list.mjs"; // The member list beside server channels
import {} from "/static/avatar.mjs"; // DO NOT REMOVE
// Before the boot below: profile-info.html (mounted once at startup) calls getFactionBadgeHtml.
// Its own <script> tag in main.html may run after this module's first await, and the
// profile card was then never mounted (no profile on any avatar click until a reload).
import {} from "/static/misc.mjs";
import {} from "/static/imageEditor.mjs"; // Image crop/resize editor
import {} from "/static/search.mjs"; // Ctrl+K global search palette
import { initDrag } from "./drag.mjs";
import {setElement} from "/static/framework/vesta.mjs";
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
import {} from "/static/slash-commands.mjs"; // "/" commands in the composer
import {loadEmojis, renderEmoji} from "/static/search-items.mjs"; // Emojis and friends the pickers and autocomplete search
import {} from "/static/emoji-reactions.mjs"; // Emoji boards and message reactions
import {} from "/static/message-send.mjs"; // Sending a message (optimistic, retry), new messages pill
import {markConvRead} from "/static/conv-notifs.mjs"; // In-app notifs and the DM bubbles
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
import { hideSplash, registerPushNotifications, appEventsReady } from "/static/capacitor-bridge.mjs";
import {startWebPush} from "/static/webpush.mjs"; // Browser notifications (Web Push), installed app
import {initTitlebar} from "/static/titlebar.mjs"; // The installed app's own title bar
import {initUpdates} from "/static/sw-update.mjs"; // "Une nouvelle version est disponible" toast (service worker updates)


global.state.currentTab = document.getElementById("logo")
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
    startWebPush();   // the browsers' (not in the native app)
    initTitlebar();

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

    window.addEventListener('cap:declineCall', (e) => window.declineCallSection?.(e.detail?.callId));

    // Taps/actions that came before these listeners (cold start from a notification)
    appEventsReady();
}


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

export function getSlug(name){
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


export function resizeHeight(event, target = undefined){
    if (!target){
        target = event.currentTarget
    }
    target.style.height = 'auto';
    target.style.height = target.scrollHeight + 'px';
}
window.resizeHeight = resizeHeight

export function getConvName(conv,inputable = false){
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


export function notMe(userList, loadUser=false){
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
