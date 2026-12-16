// Profile, banner, group-conv and server pictures (crop editor: imageEditor.mjs, menu #resize-image),
// and the server's custom emojis (emojiImageEditor, menu #emoji-upload).
import global from "./framework/global.mjs"
import {setElement, updateElement} from "./framework/vesta.mjs"
import {xhr} from "./framework/templating.mjs"
import imageEditor, {emojiImageEditor} from "./imageEditor.mjs"
import {handleQuotaError} from "./message-attachments.mjs"
import {lookFor} from "./crud.mjs"

function dropImage(event) {
    event.preventDefault();
    event.currentTarget.classList.remove('dragging');

    const files = event.dataTransfer.files;
    if (files.length > 0) {
        const file = files[0];
        handleImageUpload(file);
    }
}
window.dropImage = dropImage

/**
 * Open image resize menu and initialize editor
 * @param {File} file - Image file to edit
 * @param {number} cropRatio - Crop ratio (1 = square, 3 = banner)
 * @param {boolean} isCircle - Whether to use a circular crop overlay
 */
function uploadResizeFile(file, cropRatio = 1, isCircle = false) {
    openMenu("resize-image", false)

    // Reset zoom slider
    const slider = document.querySelector('#resize-image input[type="range"]')
    if (slider) slider.value = 1

    imageEditor.init(file, cropRatio, isCircle).catch(err => {
        console.error("Failed to load image:", err)
        closeMenu('#resize-image')
    })
}
window.uploadResizeImage = uploadResizeFile

/**
 * Open banner editor with file picker (opens loadImage menu directly)
 */
function openBannerEditor() {
    global.state.uploadImage = "banner" // Flag for upload target
    openMenu('loadImage', false)
}
window.openBannerEditor = openBannerEditor

/**
 * Handle image upload from loadImage menu (detects banner vs pfp)
 */
function handleImageUpload(file) {
    if (!file) return

    const isBanner = global.state.uploadImage === "banner"
    const cropRatio = isBanner ? 3 : 1 // 3:1 for banners, 1:1 for avatars
    const isCircle = !isBanner // avatars are round, banners are rectangular

    uploadResizeFile(file, cropRatio, isCircle)
}
window.handleImageUpload = handleImageUpload

function uploadConvPfp(convId) {
    global.state.uploadImage = "convPfp"
    global.state.uploadConvId = convId
    openMenu('loadImage', false)
}
window.uploadConvPfp = uploadConvPfp

function uploadProfileImage(field="pfp"){
    const isBanner = global.state.uploadImage === "banner"
    const isConvPfp = global.state.uploadImage === "convPfp"
    const outputSize = isBanner ? 600 : 256

    imageEditor.getCroppedImageData(outputSize).then(result => {
        const onload = function () {
            if (handleQuotaError(this)) return
            if (global.state.uploadImage === "serverAvatar") {
                global.state.uploadImage = ""
                try {
                    const response = JSON.parse(this.responseText)
                    if (response.pfp) {
                        setElement('global.state.currentServer.pfp', response.pfp)
                        updateElement("global.servers")
                    }
                } catch (e) {
                    console.error("Failed to parse server pfp response:", e)
                }
            } else if (isConvPfp) {
                global.state.uploadImage = ""
                try {
                    const response = JSON.parse(this.responseText)
                    if (response.pfp) {
                        setElement('global.convs[' + global.state.uploadConvId + '].pfp', response.pfp)
                        setElement('global.privateConvs[' + global.state.uploadConvId + '].pfp', response.pfp)
                    }
                } catch (e) {
                    console.error("Failed to parse conv pfp response:", e)
                }
            } else if (isBanner) {
                global.state.uploadImage = ""
                try {
                    const response = JSON.parse(this.responseText)
                    if (response.banner) {
                        setElement('global.user.banner', response.banner)
                    }
                } catch (e) {
                    console.error("Failed to parse banner response:", e)
                }
            } else {
                try {
                    const response = JSON.parse(this.responseText)
                    if (response.pfp) {
                        setElement('global.user.pfp', response.pfp)
                    }
                } catch (e) {
                    console.error("Failed to parse user pfp response:", e)
                }
            }
        }

        if (global.state.uploadImage === "serverAvatar"){
            xhr("edit_server_property?property=pfp&server_id=".concat(global.state.currentServer.id), onload,"POST",true,{"value":result})
        } else if (isConvPfp) {
            xhr("change_conv_pfp?conv_id=".concat(global.state.uploadConvId), onload,"POST",true,{"value":result})
        } else if (isBanner) {
            xhr("change_banner", onload,"POST",true,{"value":result})
        } else {
            xhr("change_pfp", onload,"POST",true,{"value":result})
        }
        closeMenu('#resize-image')
        closeMenu('#loadImage')
    }).catch(err => {
        console.error("Failed to crop image:", err)
    })
}
window.uploadProfileImage = uploadProfileImage

// ── Custom emoji upload ────────────────────────────────────────────────────

// Expose emoji editor controls to HTML onclick handlers
window.emojiEditorStartDrag = (event) => emojiImageEditor.startDrag(event)
window.emojiEditorZoom = (value) => { emojiImageEditor.zoom(value); updateEmojiPreview() }

function openEmojiUploadMenu() {
    document.getElementById('emojiFileInput').click()
}
window.openEmojiUploadMenu = openEmojiUploadMenu

function handleEmojiImageUpload(file) {
    if (!file) return
    const defaultName = file.name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_]/g, '_').replace(/^_+|_+$/g, '') || 'emoji'

    openMenu("emoji-upload", false)

    requestAnimationFrame(() => {
        const slider = document.querySelector('#emoji-upload input[type="range"]')
        if (slider) slider.value = 1

        emojiImageEditor.onEndDrag = updateEmojiPreview
        emojiImageEditor.init(file, 1).then(() => {
            const nameInput = document.getElementById('emoji-name-input')
            if (nameInput) nameInput.value = defaultName
            updateEmojiPreview()
        }).catch(err => {
            console.error("Failed to load emoji image:", err)
            closeMenu('#emoji-upload')
        })
    })
}
window.handleEmojiImageUpload = handleEmojiImageUpload

function updateEmojiPreview() {
    emojiImageEditor.getCroppedImageData(64, 'image/png').then(dataUrl => {
        const large = document.getElementById('emojiPreviewLarge')
        const small = document.getElementById('emojiPreviewSmall')
        if (large) large.src = dataUrl
        if (small) small.src = dataUrl
    }).catch(() => {})
}
window.updateEmojiPreview = updateEmojiPreview

function finishEmojiUpload() {
    const nameInput = document.getElementById('emoji-name-input')
    const name = (nameInput?.value || 'emoji').trim().replace(/[^a-zA-Z0-9_]/g, '_').replace(/^_+|_+$/g, '') || 'emoji'
    const serverId = global.state.currentServer?.id
    if (!serverId) return

    emojiImageEditor.getCroppedImageData(128, 'image/png').then(result => {
        const onload = function() {
            if (handleQuotaError(this)) return
            try {
                const response = JSON.parse(this.responseText)
                if (response.error) { console.error("Emoji upload error:", response.error); return }
                const emojis = [...(global.state.currentServer.customEmojis || []), response]
                setElement('global.state.currentServer.customEmojis', emojis)
                const serv = lookFor(serverId, global.servers)
                if (serv) serv.customEmojis = emojis
            } catch(e) { console.error("Failed to parse emoji response:", e) }
        }
        xhr(`create_server_emoji?server_id=${serverId}&name=${encodeURIComponent(name)}`, onload, "POST", true, {"value": result})
        closeMenu('#emoji-upload')
    }).catch(err => { console.error("Failed to crop emoji:", err) })
}
window.finishEmojiUpload = finishEmojiUpload

function deleteServerEmoji(emojiId) {
    const serverId = global.state.currentServer?.id
    if (!serverId) return
    const onload = function() {
        try {
            const response = JSON.parse(this.responseText)
            if (response.status === 'ok') {
                const emojis = (global.state.currentServer.customEmojis || []).filter(e => e.id !== emojiId)
                setElement('global.state.currentServer.customEmojis', emojis)
                const serv = lookFor(serverId, global.servers)
                if (serv) serv.customEmojis = emojis
            }
        } catch(e) { console.error("Failed to parse delete response:", e) }
    }
    xhr(`delete_server_emoji?emoji_id=${emojiId}`, onload, "POST")
}
window.deleteServerEmoji = deleteServerEmoji
