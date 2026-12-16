// Sending a message from the composer: optimistic placeholder, reconcile with the saved one,
// failure and retry, local removal; keeping the conversation pinned at the bottom (new messages pill).
import global from "./framework/global.mjs"
import {addElement} from "./framework/vesta.mjs"
import {xhr} from "./framework/templating.mjs"
import {handleMessageGroup, sendTyping, bumpConvActivity} from "./crud.mjs"
import {resolveSlashCommand, showSlashError, closeSlashMenu} from "./slash-commands.mjs"
import {pendingAttachments, handleQuotaError} from "./message-attachments.mjs"
import {resizeHeight} from "./main.mjs"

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
