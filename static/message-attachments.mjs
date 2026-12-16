// Files attached to the message being written (#imageBox of the composer, the forum's too):
// drop, paste, previews, and what the server answers when the storage is full (413).
import global from "./framework/global.mjs"

// Max file size: 50MB
const MAX_FILE_SIZE = 50 * 1024 * 1024

function dropFileMessage(event) {
    event.preventDefault()
    document.querySelector('.dragging').classList.remove('dragging')

    const files = event.dataTransfer.files;
    for (let i = 0; i < files.length; i++) {
        displayMessageAttachment(files[i])
    }
}
window.dropFileMessage = dropFileMessage

function pasteFileMessage(event) {
    const items = event.clipboardData?.items;
    if (!items) return;

    // Iterate through clipboard items and handle files (images and others)
    for (let i = 0; i < items.length; i++) {
        const item = items[i];

        // Handle images
        if (item.type.indexOf('image') !== -1) {
            const file = item.getAsFile();
            if (file) {
                displayMessageAttachment(file);
            }
        }
        // Handle other files (kind === 'file' but not image)
        else if (item.kind === 'file') {
            const file = item.getAsFile();
            if (file) {
                displayMessageAttachment(file);
            }
        }
    }
}
window.pasteFileMessage = pasteFileMessage


/**
 * Show storage quota exceeded alert
 */
function showQuotaExceeded(targetType) {
    if (targetType === 'user') {
        return uiAlert(_t("Your personal storage is full (15 GB). Please delete some files or upgrade your plan to upload more."), {title: _t("Storage full")})
    } else {
        return uiAlert(_t("This server's storage is full (5 GB). Please delete some files or upgrade the server's storage plan."), {title: _t("Storage full")})
    }
}
window.showQuotaExceeded = showQuotaExceeded

/**
 * Handle a 413 answer: a full storage (_checkQuota's JSON) or a request too large for a
 * proxy or the server (nginx's HTML page, Vesta's "Payload Too Large"), which is no quota.
 * @param {XMLHttpRequest} response
 * @returns {boolean} true if it was a 413 (its message is shown)
 */
export function handleQuotaError(response) {
    if (response.status !== 413) return false
    // Vesta prefixes plain-text errors with their status line: "413 Payload Too Large {...}"
    const text = response.responseText || ""
    let err = null
    try { err = JSON.parse(text.slice(text.indexOf("{"))) } catch(e) {}
    if (err?.error === "storage_quota_exceeded") showQuotaExceeded(err.target_type)
    else uiAlert(_t("This file is too large to be sent."), {title: _t("File too large")})
    return true
}
window.handleQuotaError = handleQuotaError

/**
 * Display attachment preview (image or file) in the message box
 * @param {File} file - File to display
 */
function displayMessageAttachment(file) {
    // Check file size
    if (file.size > MAX_FILE_SIZE) {
        uiAlert(_t('File "{name}" is too large. Maximum size is 50MB.').replace("{name}", file.name))
        return
    }

    pendingAttachments() // drop leftovers from a view that is gone
    const reader = new FileReader();
    const box = document.getElementById("imageBox")
    global.state.attachmentsBox = box
    box.style.display = "block"

    const isImage = file.type.startsWith('image/')

    reader.onload = function(e) {
        // Initialize array if needed
        if (!global.state.currentMessageAttachments) {
            global.state.currentMessageAttachments = []
        }

        // Store attachment metadata
        const attachment = {
            dataUrl: reader.result,
            name: file.name,
            type: file.type,
            isImage: isImage
        }
        global.state.currentMessageAttachments.push(attachment)

        // Render preview
        renderAttachmentPreviews()
    }
    reader.readAsDataURL(file);
}
window.displayMessageAttachment = displayMessageAttachment

/**
 * Render all attachment previews in the imageBox
 */
function renderAttachmentPreviews() {
    const box = document.getElementById("imageBox")
    const container = box.querySelector('.attachments-container')
    if (!container) return
    if (window.updateSendButton) updateSendButton()

    container.innerHTML = ''

    const attachments = global.state.currentMessageAttachments || []
    attachments.forEach((attachment, index) => {
        const wrapper = document.createElement('div')
        wrapper.className = 'attachment-preview'

        if (attachment.isImage) {
            // Image preview - square canvas like original displayMessageImage
            const canvas = document.createElement('canvas')
            canvas.className = 'imageCanvas'
            const ctx = canvas.getContext('2d')
            const img = new Image()
            img.onload = function() {
                // Square canvas based on the larger dimension
                const size = Math.max(img.width, img.height)
                canvas.width = size
                canvas.height = size
                // Center the image
                const x = (size - img.width) / 2
                const y = (size - img.height) / 2
                ctx.drawImage(img, x, y, img.width, img.height)
            }
            img.src = attachment.dataUrl
            wrapper.appendChild(canvas)
        } else {
            // File preview
            const filePreview = document.createElement('div')
            filePreview.className = 'file-preview'

            const icon = document.createElement('img')
            icon.className = 'icon'
            icon.src = '/static/icons/material/paperclip.svg'

            const fileName = document.createElement('span')
            fileName.className = 'file-name'
            fileName.textContent = attachment.name.length > 20
                ? attachment.name.substring(0, 17) + '...'
                : attachment.name

            filePreview.appendChild(icon)
            filePreview.appendChild(fileName)
            wrapper.appendChild(filePreview)
        }

        // Delete button
        const menu = document.createElement('div')
        menu.className = 'imageMenu'
        menu.innerHTML = `
            <div class="icon-wrapper" onclick="removeAttachment(${index})">
                <img class="icon" src="/static/icons/material/trash.svg"/>
            </div>
        `
        wrapper.appendChild(menu)

        container.appendChild(wrapper)
    })
}
window.renderAttachmentPreviews = renderAttachmentPreviews

/**
 * Remove a specific attachment by index
 * @param {number} index - Index of attachment to remove
 */
function removeAttachment(index) {
    if (!global.state.currentMessageAttachments) return

    global.state.currentMessageAttachments.splice(index, 1)

    if (global.state.currentMessageAttachments.length === 0) {
        removeAllAttachments()
    } else {
        renderAttachmentPreviews()
    }
}
window.removeAttachment = removeAttachment

/**
 * Attachments waiting to be sent. They belong to the #imageBox they were added in: once that
 * box has left the DOM (the user switched channel / closed the forum composer's view) they are
 * stale and dropped, instead of riding along with the next message sent elsewhere.
 */
export function pendingAttachments() {
    if (global.state.attachmentsBox && !global.state.attachmentsBox.isConnected) {
        global.state.currentMessageAttachments = []
        global.state.attachmentsBox = undefined
    }
    return global.state.currentMessageAttachments || []
}
window.pendingAttachments = pendingAttachments

/**
 * Remove all attachments and hide the box
 */
function removeAllAttachments() {
    const box = document.getElementById("imageBox")
    box.style.display = "none"
    global.state.currentMessageAttachments = []
    if (window.updateSendButton) updateSendButton()
}
window.removeAllAttachments = removeAllAttachments
