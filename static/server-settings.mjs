// Servers: creation, invitations, channels and categories, role attribution, community
// (Discover) settings, notification preferences, leaving.
import global from "./framework/global.mjs"
import {deleteElementDict, setElement} from "./framework/vesta.mjs"
import {xhr} from "./framework/templating.mjs"
import {goTo, closeFM} from "./framework/navigation.mjs"
import {lookFor, loadServer, loadServers, orderServDirs} from "./crud.mjs"

function openCreateServer(){
    // The modal lives in main.html (static, no templating): reset the name
    // field and translate its placeholder on every opening.
    const input = document.getElementById('create-server-name')
    input.value = ''
    input.placeholder = _t('nom du serveur')
    openMenu('create-server')
}
window.openCreateServer = openCreateServer

function newServer(){
    // Empty name → the backend falls back to "New Server".
    const name = document.getElementById('create-server-name').value.trim()
    let request = new XMLHttpRequest();
    request.open('POST', "create_server?name=" + encodeURIComponent(name), true);
    request.onload = function() {
        // Refresh the whole list from get_user_servers so the new server
        // arrives fully populated (name, owner, customEmojis, …). Building a
        // partial object client-side leaves `owner` unset, which makes
        // checkServRights() deny every admin action, and a missing `name`
        // crashes the icon renderer (getSlug).
        loadServers()
    };

    request.onerror = function() {
        console.log("request failed")
    };
    request.send();
    closeMenu('#create-server')
}
window.newServer = newServer

/** An invitation link to the open server, or to one of its channels ({id, type}). */
function createInvitation(channel = null){
    const serv = global.state.currentServer
    const params = new URLSearchParams({server_id: serv.id})
    if (channel) {
        params.set('channel_id', channel.id)
        params.set('channel_type', channel.type)
    }
    xhr(`create_invitation?${params}`, function(){
        if (this.status !== 200) return
        setElement('global.state.invitation', {
            link: window.location.origin + '/' + this.responseText.replace(/"/g, ''),
            channel: channel ? findChannel(channel.id, channel.type)?.name : null,
        })
        openMenu('server-invitation')
    }, "POST")
}
window.createInvitation = createInvitation

function copyInviteLink(iconWrapper){
    const input = iconWrapper.closest('.input-wrapper')?.querySelector('input')
    if (!input) return
    navigator.clipboard.writeText(input.value).then(() => {
        const img = iconWrapper.querySelector('img')
        const prev = img.src
        img.src = '/static/icons/material/check.svg'
        setTimeout(() => { img.src = prev }, 1500)
    })
}
window.copyInviteLink = copyInviteLink

function createChan(type = 'textual'){
    const channelType = type || 'textual';

    const onChannelCreated = function() {
        try {
            const response = JSON.parse(this.responseText);
            const newChannel = response.channel;
            const channelTypeStr = response.type;

            // Ajouter le type au canal
            if (channelTypeStr === 'textual') {
                newChannel.type = 'textual';
                global.state.currentServer.dirs.channels.push(newChannel);
            } else if (channelTypeStr === 'vocal') {
                newChannel.type = 'vocal';
                newChannel.name = newChannel.name || "Salon vocal";
                global.state.currentServer.dirs.vocals.push(newChannel);
            } else if (channelTypeStr === 'drive') {
                newChannel.type = 'drive';
                global.state.currentServer.dirs.drives.push(newChannel);
            } else if (channelTypeStr === 'note') {
                newChannel.type = 'note';
                global.state.currentServer.dirs.notes.push(newChannel);
            } else if (channelTypeStr === 'forum') {
                newChannel.type = 'forum';
                if (!global.state.currentServer.dirs.forums) global.state.currentServer.dirs.forums = [];
                global.state.currentServer.dirs.forums.push(newChannel);
            }

            // Re-ordonner et mettre à jour l'affichage
            orderServDirs(global.state.currentServer);

        } catch (e) {
            console.error("Error creating channel:", e);
        }
    };

    xhr("edit_server_channel?server_id="+global.state.currentServer.id+"&action=create&channel_type="+channelType, onChannelCreated);

    const menu = document.getElementById('create-channel');
    if(menu) menu.style.display = 'none';

    // Close the server-settings flying menu if it's still open behind the dialog
    closeFM();
}
window.createChan = createChan

function createCat(){
    const onload = function() {
        try {
            const cat = JSON.parse(this.responseText)
            global.state.currentServer.dirs.cat.push(cat)
            orderServDirs(global.state.currentServer)
        } catch(e) {
            console.error("Error creating category:", e)
        }
    }
    xhr("edit_server_category?server_id="+global.state.currentServer.id+"&action=create", onload)
    // Like createChan: the server menu closes, it would hide the new category
    closeFM()
}
window.createCat = createCat

function deleteCatFromMenu(){
    const catId = global.state.editingCatId
    if (!catId) return
    // Close the modale if open
    if (global.state.activeFM) {
        global.state.activeFM.classList.remove("visible")
        global.state.activeFM = undefined
    }
    // Close settings menu if open
    const menu = document.getElementById('cat-params')
    if (menu) menu.style.display = 'none'
    deleteCat(catId)
}
window.deleteCatFromMenu = deleteCatFromMenu

function saveCatSettings(){
    const catId = global.state.editingCatId
    if (!catId) return
    const input = document.getElementById('cat-name-input')
    if (!input) return
    const newName = input.value.trim()
    if (!newName) return

    xhr("edit_server_category?server_id="+global.state.currentServer.id+"&targetId="+catId+"&field=name&value="+encodeURIComponent(newName))
    const cat = lookFor(parseInt(catId), global.state.currentServer.dirs.cat)
    if (cat) cat.name = newName
    orderServDirs(global.state.currentServer)

    // Hide save bar
    const form = document.getElementById('formCat')
    if (form) form.style.display = 'none'
    delete global.state["currentForm"]
}
window.saveCatSettings = saveCatSettings

async function deleteCat(catId){
    if (!(await uiConfirm(_t("Delete this category? Channels inside will be moved out."), {danger: true, confirmLabel: _t("Delete")}))) return
    // The server moves its channels (every type) to its spot and copies its permissions
    // onto them (routes/servers.py _detach_from_category): reload rather than guess.
    const onload = function(){
        loadServer(global.state.currentServer.id)
    }
    xhr("edit_server_category?server_id="+global.state.currentServer.id+"&targetId="+catId+"&action=delete", onload)
}
window.deleteCat = deleteCat

/**
 * Server, channel and category settings all render into #setting-server-content:
 * with two of them in the DOM, goTo() (getElementById) would fill the hidden one.
 * Keep a single settings panel, rebuilt for what is being edited.
 */
export function closeSettingsPanels(){
    for (const id of ['server-params', 'channels-params', 'cat-params']) document.getElementById(id)?.remove()
    // goTo() un-highlights this tab: it must not point into a removed panel
    delete global.state.currentSettingTab
}
window.closeSettingsPanels = closeSettingsPanels

/** Opens the settings of the category in global.state.modaltarget (rebuilt each time). */
function openCategorySettings(){
    closeSettingsPanels()
    global.state.permissionsScope = 'category'
    openMenu('cat-params', false)
    if (!canManageCategory()) openChannelPermissions()
}
window.openCategorySettings = openCategorySettings

/**
 * Opens the settings of the channel in global.state.modaltarget. #channels-params is rendered
 * for the channel it was opened on (name, type, Overview), so it is rebuilt every time.
 */
function openChannelSettings(){
    closeSettingsPanels()
    global.state.permissionsScope = 'channel'   // channel-permissions.mjs
    openMenu('channels-params', false)
    // Only channel-level "manage-roles": the overview is hidden, open the permissions
    if (!canManageChannel()) openChannelPermissions()
}
window.openChannelSettings = openChannelSettings

/** From the channel's settings (the channel they are open on) or its right-click menu. */
async function deleteChannel(id = global.state.modaltarget?.dataset?.id, type = global.state.editingChannelType || 'textual'){
    if (!id) return
    if (!(await uiConfirm(_t("Delete this channel? This action cannot be undone."), {danger: true, confirmLabel: _t("Delete")}))) return
    const onload = function(){
        if (this.status !== 200) return
        const arrMap = {textual: 'channels', vocal: 'vocals', drive: 'drives', note: 'notes', forum: 'forums'}
        const arr = global.state.currentServer.dirs[arrMap[type]]
        if (arr) {
            const idx = arr.findIndex(c => c.id == id)
            if (idx > -1) arr.splice(idx, 1)
        }
        // Not rendered when deleted from the right-click menu before any settings were opened
        if (document.getElementById('channels-params')) closeMenu('#channels-params')
        orderServDirs(global.state.currentServer)
    }
    xhr(`edit_server_channel?server_id=${global.state.currentServer.id}&action=delete&targetId=${id}&channel_type=${type}`, onload)
}
window.deleteChannel = deleteChannel

function attributeRole(roleId){
    const onload = function() {
        if (this.status !== 200) {
            return;
        }

        // Updates the state and repaints the profile card, member list, role settings
        applyMemberRole(global.state.profileInfo.id, roleId, true)
        const elt = document.getElementById("addRole")
        elt.style.display = "none"
    }

    xhr("edit_server_role?server_id="+global.state.currentServer.id+"&action=attribute&value="+global.state.profileInfo.id+"&targetId="+roleId, onload)
}
window.attributeRole = attributeRole

function removeRoleFromUser(event, roleId){
    event.stopPropagation()

    const onload = function() {
        if (this.status !== 200) {
            return;
        }

        applyMemberRole(global.state.profileInfo.id, roleId, false)
    }

    xhr("edit_server_role?server_id="+global.state.currentServer.id+"&action=unattribute&value="+global.state.profileInfo.id+"&targetId="+roleId, onload)
}
window.removeRoleFromUser = removeRoleFromUser

// ==================== Community Server Functions ====================

const MAX_SERVER_TAGS = 10

/** Shows (or clears, with no message) the inline error under a community setting. */
function showCommunityError(id, message) {
    const el = document.getElementById(id)
    if (!el) return
    el.textContent = message || ''
    el.hidden = !message
}

/**
 * Saves a JSON-list server property (tags, languages) and only then updates the
 * local state, so a refused change never shows up as saved.
 */
function saveServerList(property, list, errorId, onSaved) {
    xhr(`edit_server_property?server_id=${global.state.currentServer.id}&property=${property}&value=${encodeURIComponent(JSON.stringify(list))}`,
        function () {
            if (this.status !== 200) {
                showCommunityError(errorId, _t("Impossible d'enregistrer ce changement."))
                return
            }
            showCommunityError(errorId)
            setElement('global.state.currentServer.' + property, list)
            onSaved?.()
        },
        "POST", false)
}

function toggleCommunityServer() {
    const checkbox = document.getElementById('is-community-checkbox')
    const isCommunity = checkbox.checked

    xhr(`edit_server_property?server_id=${global.state.currentServer.id}&property=is_community&value=${isCommunity}`,
        function () {
            if (this.status !== 200) {
                checkbox.checked = !isCommunity
                showCommunityError('community-error', this.status === 403
                    ? _t("Seul le propriétaire du serveur peut changer ce réglage.")
                    : _t("Impossible d'enregistrer ce changement."))
                return
            }
            showCommunityError('community-error')
            global.state.currentServer.is_community = isCommunity
            const communitySettings = document.getElementById('community-settings')
            if (communitySettings) communitySettings.style.display = isCommunity ? '' : 'none'
        },
        "POST", false)
}
window.toggleCommunityServer = toggleCommunityServer

/**
 * Language chips plus the app's .dropdown component (as in Settings > Language)
 * offering the languages not chosen yet.
 */
function renderServerLanguages() {
    const languages = parseJsonArray(global.state.currentServer?.languages)
    const label = (code) => `${getFlagEmoji(code)} ${escapeHTML(SERVER_LANGUAGES[code] || code.toUpperCase())}`
    const chips = languages.length
        ? '<div class="community-chips">' + languages.map((code, index) =>
            `<span class="server-language-item community-chip">${label(code)}<button onclick="removeLanguage(${index})" aria-label="${_t('Retirer')}">×</button></span>`
          ).join('') + '</div>'
        : `<p class="community-empty">${_t("Aucune langue sélectionnée")}</p>`
    const available = Object.keys(SERVER_LANGUAGES).filter(code => !languages.includes(code))
    if (available.length === 0) return chips
    return chips + `<div class="dropdown" id="language-add-dropdown">
        <div class="dropdown-button" onclick="toggleDropdown(event)">
            <div class="dropdown-text">${_t("Ajouter une langue...")}</div>
            <div class="icon-wrapper">
                <img class="icon down" src="/static/icons/material/down.svg" alt=""/>
                <img class="icon up" src="/static/icons/material/up.svg" alt=""/>
            </div>
        </div>
        <ul class="dropdown-menu scrollbar">${available.map(code =>
            `<li data-lang="${code}" onclick="addLanguage(this.dataset.lang)">${label(code)}</li>`).join('')}</ul>
    </div>`
}
window.renderServerLanguages = renderServerLanguages

function addLanguage(language) {
    const dropdown = document.getElementById('language-add-dropdown')
    dropdown?.classList.remove('show')
    if (global.state.activeDropdown === dropdown) global.state.activeDropdown = undefined
    const languages = parseJsonArray(global.state.currentServer?.languages)
    if (!language || languages.includes(language)) return
    saveServerList('languages', [...languages, language], 'server-language-error')
}
window.addLanguage = addLanguage

function removeLanguage(index) {
    const languages = parseJsonArray(global.state.currentServer?.languages)
    saveServerList('languages', languages.filter((_, i) => i !== index), 'server-language-error')
}
window.removeLanguage = removeLanguage

function renderServerTags() {
    const tags = parseJsonArray(global.state.currentServer?.tags)
    if (tags.length === 0) return `<p class="community-empty">${_t("Aucun tag ajouté")}</p>`
    return '<div class="community-chips">' + tags.map((tag, index) =>
        `<span class="server-tag-item community-chip"># ${escapeHTML(tag)}<button onclick="removeServerTag(${index})" aria-label="${_t('Retirer')}">×</button></span>`
    ).join('') + '</div>'
}
window.renderServerTags = renderServerTags

function addServerTag() {
    const input = document.getElementById('new-tag-input')
    const tag = input.value.trim()
    if (!tag) return

    const tags = parseJsonArray(global.state.currentServer?.tags)
    if (tags.some(t => t.toLowerCase() === tag.toLowerCase())) {
        showCommunityError('server-tag-error', _t("Ce tag existe déjà."))
        return
    }
    if (tags.length >= MAX_SERVER_TAGS) {
        showCommunityError('server-tag-error', _t("Vous ne pouvez pas ajouter plus de 10 tags."))
        return
    }
    saveServerList('tags', [...tags, tag], 'server-tag-error', () => {
        input.value = ''
        document.getElementById('new-tag-counter').textContent = input.maxLength
    })
}
window.addServerTag = addServerTag

function removeServerTag(index) {
    const tags = parseJsonArray(global.state.currentServer?.tags)
    saveServerList('tags', tags.filter((_, i) => i !== index), 'server-tag-error')
}
window.removeServerTag = removeServerTag

async function leaveServer(){
    const serverId = global.state.currentServer?.id
    if (!serverId) return
    if (!(await uiConfirm(_t("Quitter ce serveur ?"), {danger: true, confirmLabel: _t("Quitter le serveur")}))) return
    const onload = function() {
        deleteElementDict("global.servers", serverId)
        goTo('sec-column', "column-perso", undefined, true, () => { goTo('sec-selector', "privateMessage", undefined, false) })
    }
    xhr("leave_server?server_id=".concat(serverId), onload, "POST")
}
window.leaveServer = leaveServer

function setServerNotifPref(opts){
    const serverId = global.state.currentServer?.id
    if (!serverId) return
    const params = new URLSearchParams({ server_id: serverId })
    if (opts.level !== undefined) params.set('level', opts.level)
    if (opts.suppress_everyone !== undefined) params.set('suppress_everyone', opts.suppress_everyone)
    const onload = function() {
        if (!global.user.notif_prefs) global.user.notif_prefs = {}
        if (!global.user.notif_prefs[String(serverId)]) global.user.notif_prefs[String(serverId)] = {}
        if (opts.level !== undefined) global.user.notif_prefs[String(serverId)].level = opts.level
        if (opts.suppress_everyone !== undefined) global.user.notif_prefs[String(serverId)].suppress_everyone = opts.suppress_everyone
        setElement('global.user.notif_prefs', global.user.notif_prefs)
        closeFM()
    }
    xhr(`set_server_notif_pref?${params}`, onload, "POST")
}
window.setServerNotifPref = setServerNotifPref
