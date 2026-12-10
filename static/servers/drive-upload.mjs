import global from "../framework/global.mjs";
import {xhr} from "../framework/templating.mjs";
import {updateElement} from "../framework/vesta.mjs";
import {canUploadToDrive, findDriveItem, formatFileSize} from "./drive-files.mjs";
import {reloadDrive} from "./drive.mjs";

// Drive channels: uploads (files, folders, OS drops) and downloads
// (static/servers/drive.mjs).

// ── Uploads ───────────────────────────────────────────────────────────────────

export function uploadDriveFile() {
    document.getElementById('drive-file-input')?.click()
}
window.uploadDriveFile = uploadDriveFile

export function uploadDriveFolder() {
    document.getElementById('drive-folder-input')?.click()
}
window.uploadDriveFolder = uploadDriveFolder

/**
 * POST a file as a data URI in a JSON body ({file: "data:…"}). Resolves with the answer's
 * JSON ({} without one); rejects with Error("quota") when the storage is full (after its own
 * message, handleQuotaError), else with an Error. The notes' images
 * (static/workspaces/notes.mjs upload_note_image); drive files go by chunks
 * (uploadSingleDriveFile).
 */
export function postFileAsDataUrl(url, file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = function(e) {
            const onload = function() {
                if (this.status === 413) {
                    handleQuotaError(this)
                    reject(new Error("quota"))
                    return
                }
                if (this.status >= 400) {
                    reject(new Error("upload failed: " + this.status))
                    return
                }
                try {
                    resolve(JSON.parse(this.responseText))
                } catch (e) {
                    resolve({})
                }
            }
            // Send file content in the body, not in the URL
            const request = xhr(url, onload, "POST", true, {"file": e.target.result})
            request.onerror = () => reject(new Error("network error"))
        }
        reader.onerror = () => reject(reader.error || new Error("read error"))
        reader.readAsDataURL(file)
    })
}

// ── Chunked, resumable uploads (driveManager.py upload_start…) ────────────────

const CHUNK_MIN = 1024 * 1024           // the first chunk, and the smallest
const CHUNK_MAX = 8 * 1024 * 1024       // server cap: 16 MB; Cloudflare's: 100 MB
const CHUNK_TARGET_S = 8                // chunks sized to take about this long
const CHUNK_RETRIES = 6                 // per chunk, then the upload fails
const STALL_MS = 20000                  // no byte sent for this long → abort the request
const SLOWEST_RATE = 16 * 1024          // bytes/s assumed before a rate is measured
const FINISH_POLL_MS = 2000             // a finish placing a big file: asked again
const FINISH_WAIT_MS = 30 * 60000       // …for at most this long

class UploadError extends Error {
    constructor(message, status, body) {
        super(message)
        this.status = status
        this.body = body
    }
}

// The JSON in a vesta answer ("409 Conflict {...}" for errors), or null.
function answerJson(text) {
    const at = (text || "").indexOf("{")
    if (at === -1) return null
    try { return JSON.parse(text.slice(at)) } catch (e) { return null }
}

/**
 * One request of the upload protocol. Rejects with UploadError(status) — status 0
 * for a network error, a stall or a timeout. With a body: a stall = no upload
 * progress for STALL_MS, then no answer within `answerMs` once it is all handed to
 * the network (the OS may still hold megabytes of it in its send buffer: on a slow
 * link they take a while to leave). onSent(bytes) follows the body being sent.
 */
function uploadRequest(url, {body = null, onSent = null, answerMs = STALL_MS} = {}) {
    return new Promise((resolve, reject) => {
        const request = new XMLHttpRequest()
        let stallTimer = null
        const stall = (ms = STALL_MS) => {
            clearTimeout(stallTimer)
            stallTimer = setTimeout(() => { request.abort(); fail(0, "stalled") }, ms)
        }
        let settled = false
        const fail = (status, message) => {
            if (settled) return
            settled = true
            clearTimeout(stallTimer)
            reject(new UploadError(message, status, request.responseText))
        }
        request.open("POST", url, true)
        request.timeout = body ? 0 : STALL_MS   // a chunk has the stall detector instead
        request.onload = () => {
            if (settled) return
            if (request.status >= 400) return fail(request.status, "upload failed: " + request.status)
            settled = true
            clearTimeout(stallTimer)
            resolve(answerJson(request.responseText) || {})
        }
        request.onerror = () => fail(0, "network error")
        request.ontimeout = () => fail(0, "timeout")
        request.onabort = () => fail(0, "aborted")
        if (body) {
            request.upload.onprogress = (e) => { stall(); onSent?.(e.loaded) }
            request.upload.onload = () => stall(answerMs)
            stall()
        }
        request.send(body)
    })
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// A chunk as a multipart part. vesta decodes parts as text: "charset=latin1"
// makes that lossless (the server encodes it back, driveManager upload_chunk).
function chunkForm(blob) {
    const form = new FormData()
    form.append("chunk", new Blob([blob], {type: "application/octet-stream;charset=latin1"}), "chunk")
    return form
}

// The next chunk's size for a link moving `rate` bytes/s (null: not measured yet).
function chunkSizeFor(rate, cap) {
    if (!rate) return Math.min(CHUNK_MIN, cap)
    const size = Math.round(rate * CHUNK_TARGET_S / (256 * 1024)) * 256 * 1024
    return Math.max(CHUNK_MIN, Math.min(CHUNK_MAX, cap, size))
}

/**
 * Upload a single File object into the given folder (null = root of the drive), in
 * chunks sent in order, sized to the link (CHUNK_MIN…CHUNK_MAX, about CHUNK_TARGET_S
 * each): each is retried with backoff, the position re-read from the server after an
 * error (resume). Resolves with {file_id, filename}, rejects with Error("quota") when
 * the quota is exceeded (after handleQuotaError's message), else with an Error; an
 * upload given up is cancelled on the server (its reservation freed). Optional:
 * onProgress(sentBytes, totalBytes), and onRetry(failures) when a request failed and
 * is about to be tried again. The drive goes through uploadTracked (the uploads
 * panel); the notes' file blocks (static/workspaces/notes.mjs) call it directly.
 */
export async function uploadSingleDriveFile(file, drive_id, parent_folder, {onProgress = null, onRetry = null} = {}) {
    const quota = (e) => {
        if (e.status !== 413 || !String(e.body || "").includes("storage_quota_exceeded")) return e
        handleQuotaError({status: 413, responseText: e.body})
        return new Error("quota")
    }
    let start
    try {
        start = await uploadRequest(`drive_upload_start?drive_id=${drive_id}&filename=${encodeURIComponent(file.name)}`
            + `&size=${file.size}` + (parent_folder ? `&parent_folder=${parent_folder}` : ''))
    } catch (e) {
        throw quota(e)
    }
    const id = encodeURIComponent(start.upload_id)
    try {
        return await sendChunks(file, id, Math.min(CHUNK_MAX, start.chunk_size || CHUNK_MAX), {onProgress, onRetry})
    } catch (e) {
        uploadRequest(`drive_upload_cancel?upload_id=${id}`).catch(() => {})
        throw quota(e)
    }
}

async function sendChunks(file, id, cap, {onProgress, onRetry}) {
    let received = 0
    let failures = 0
    let rate = null   // bytes/s, measured end to end (request sent → answer)
    onProgress?.(0, file.size)
    while (received < file.size) {
        const offset = received
        const end = Math.min(offset + chunkSizeFor(rate, cap), file.size)
        const began = performance.now()
        try {
            const answer = await uploadRequest(`drive_upload_chunk?upload_id=${id}&offset=${offset}&length=${end - offset}`, {
                body: chunkForm(file.slice(offset, end)),
                onSent: (loaded) => onProgress?.(Math.min(offset + loaded, end), file.size),
                // The whole chunk may still be queued in the OS when the browser says "sent"
                answerMs: STALL_MS + (end - offset) / (rate || SLOWEST_RATE) * 1000,
            })
            const seconds = Math.max(0.05, (performance.now() - began) / 1000)
            const measured = (end - offset) / seconds
            rate = rate ? rate * 0.5 + measured * 0.5 : measured
            received = answer.received
            failures = 0
        } catch (e) {
            if ([400, 403, 404, 410, 413, 429].includes(e.status)) throw e
            if (++failures > CHUNK_RETRIES) throw new Error("upload failed: " + (e.status || e.message))
            onRetry?.(failures)
            if (e.status === 409) {
                received = answerJson(e.body)?.received ?? received
                continue
            }
            if (e.message === "stalled") rate = rate ? rate / 2 : null   // smaller chunks next
            await sleep(Math.min(30000, 1000 * 2 ** (failures - 1)))
            // Where is the server? (the chunk may have landed before the error)
            try {
                received = (await uploadRequest(`drive_upload_status?upload_id=${id}`)).received
            } catch (e) {
                if (e.status === 404 || e.status === 403) throw e
            }
        }
        onProgress?.(received, file.size)
    }

    // A finish is idempotent (the server keeps its answer): retried freely. A big
    // file may answer {pending: true} while the server places it: asked again.
    const deadline = performance.now() + FINISH_WAIT_MS
    let attempt = 0
    while (true) {
        let answer
        try {
            answer = await uploadRequest(`drive_upload_finish?upload_id=${id}`)
        } catch (e) {
            if (e.status !== 0 || ++attempt > CHUNK_RETRIES) throw e
            onRetry?.(attempt)
            await sleep(Math.min(30000, 1000 * 2 ** (attempt - 1)))
            continue
        }
        if (!answer.pending) return answer
        if (performance.now() > deadline) throw new Error("upload failed: finish timed out")
        await sleep(FINISH_POLL_MS)
    }
}

// ── Uploads panel (drive-uploads.html) ────────────────────────────────────────

// global.driveUploads: {items, collapsed} or null (panel closed). An item:
// {key, name, size, sent, state: pending|uploading|finishing|done|error|skipped,
// error, retrying, speed (bytes/s), mark: {t, sent}}. Painted by the Subscribe
// block of drive-uploads-host.html, added to <body> on the first upload: the panel
// stays when leaving the drive, the uploads go on.

const PAINT_MS = 250            // at most this often while bytes move
const AUTO_CLOSE_MS = 6000      // all sent, no error: the panel goes away
let uploadKeys = 0
let paintTimer = null
let closeTimer = null

function trackUpload(file) {
    if (!document.getElementById('drive-uploads-host')) {
        document.body.insertAdjacentHTML('beforeend', fillWith('drive-uploads-host', [{}]))
    }
    if (!global.driveUploads) global.driveUploads = {items: [], collapsed: false}
    clearTimeout(closeTimer)
    const item = {key: ++uploadKeys, name: file.name, size: file.size, sent: 0, state: 'pending',
                  error: null, retrying: false, speed: 0, mark: null}
    global.driveUploads.items.push(item)
    paintDriveUploads(true)
    return item
}

function paintDriveUploads(now = false) {
    if (now) {
        clearTimeout(paintTimer)
        paintTimer = null
        updateElement('global.driveUploads')
        return
    }
    if (paintTimer) return
    paintTimer = setTimeout(() => { paintTimer = null; updateElement('global.driveUploads') }, PAINT_MS)
}

const uploadsActive = () => !!global.driveUploads?.items.some(i => ['pending', 'uploading', 'finishing'].includes(i.state))

function onUploadProgress(item, sent) {
    const now = performance.now()
    if (!item.mark) item.mark = {t: now, sent}
    const dt = (now - item.mark.t) / 1000
    if (dt >= 1) {   // a rate over ≥ 1 s, smoothed: the bytes leave in bursts
        const rate = (sent - item.mark.sent) / dt
        item.speed = item.speed ? item.speed * 0.6 + rate * 0.4 : rate
        item.mark = {t: now, sent}
    }
    if (sent > item.sent) item.retrying = false
    item.sent = sent
    if (sent >= item.size) item.state = 'finishing'
    paintDriveUploads()
}

/** uploadSingleDriveFile, shown in the uploads panel as `item` (trackUpload). */
async function uploadTracked(file, drive_id, parent_folder, item = trackUpload(file)) {
    item.state = 'uploading'
    paintDriveUploads(true)
    try {
        const answer = await uploadSingleDriveFile(file, drive_id, parent_folder, {
            onProgress: (sent) => onUploadProgress(item, sent),
            onRetry: () => { item.retrying = true; paintDriveUploads(true) },
        })
        Object.assign(item, {state: 'done', sent: item.size})
        return answer
    } catch (e) {
        Object.assign(item, {state: 'error', error: e.message})
        throw e
    } finally {
        paintDriveUploads(true)
        if (!uploadsActive() && global.driveUploads.items.every(i => i.state === 'done')) {
            clearTimeout(closeTimer)
            closeTimer = setTimeout(() => { if (!uploadsActive()) closeDriveUploads() }, AUTO_CLOSE_MS)
        }
    }
}

// Files queued behind one that hit the quota: not sent.
function skipPending(items) {
    for (const item of items) if (item.state === 'pending') item.state = 'skipped'
    paintDriveUploads(true)
}

function formatRate(bytesPerSecond) {
    if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`
    if (bytesPerSecond < 1024 * 1024) return `${Math.round(bytesPerSecond / 1024)} KB/s`
    return `${(bytesPerSecond / 1024 / 1024).toFixed(1)} MB/s`
}

function formatDuration(seconds) {
    if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`
    if (seconds < 3600) return `${Math.round(seconds / 60)} min`
    return `${Math.floor(seconds / 3600)} h ${String(Math.round(seconds % 3600 / 60)).padStart(2, '0')}`
}

function uploadStatus(item) {
    switch (item.state) {
        case 'pending': return _t('Waiting…')
        case 'finishing': return _t('Finishing…')
        case 'done': return _t('Uploaded')
        case 'skipped': return _t('Not sent')
        case 'error': return item.error === 'quota' ? _t('Storage full') : _t('Failed')
    }
    if (item.retrying) return _t('Connection lost, retrying…')
    let text = `${formatFileSize(item.sent)} / ${formatFileSize(item.size)}`
    if (item.speed > 0) text += ` · ${formatRate(item.speed)} · ${_t('{t} left').replace('{t}', formatDuration((item.size - item.sent) / item.speed))}`
    return text
}

window.driveUploadsHtml = () => {
    const state = global.driveUploads
    if (!state) return ''
    const items = state.items
    const active = uploadsActive()
    const counted = items.filter(i => i.state !== 'error' && i.state !== 'skipped')
    const total = counted.reduce((n, i) => n + i.size, 0)
    const sent = counted.reduce((n, i) => n + i.sent, 0)
    const failed = items.length - items.filter(i => i.state === 'done').length
    const left = items.filter(i => ['pending', 'uploading', 'finishing'].includes(i.state)).length
    const percent = total ? Math.floor(sent * 100 / total) : 0
    const title = active
        ? (left === 1 ? _t('Uploading 1 file') : _t('Uploading {n} files').replace('{n}', left)) + ` · ${percent} %`
        : failed ? _t('{n} uploads failed').replace('{n}', failed)
        : items.length === 1 ? _t('1 upload complete') : _t('{n} uploads complete').replace('{n}', items.length)
    return fillWith('drive-uploads', [{
        title, active, percent, collapsed: state.collapsed,
        rows: items.map(i => ({key: i.key, name: i.name, state: i.state, status: uploadStatus(i),
                               percent: i.size ? Math.floor(i.sent * 100 / i.size) : 100})),
    }])
}

function toggleDriveUploads() {
    if (!global.driveUploads) return
    global.driveUploads.collapsed = !global.driveUploads.collapsed
    paintDriveUploads(true)
}
window.toggleDriveUploads = toggleDriveUploads

function closeDriveUploads() {
    if (uploadsActive()) return
    clearTimeout(closeTimer)
    global.driveUploads = null
    paintDriveUploads(true)
}
window.closeDriveUploads = closeDriveUploads

// Leaving the page stops the uploads: ask first.
window.addEventListener('beforeunload', (event) => {
    if (!uploadsActive()) return
    event.preventDefault()
    event.returnValue = ''
})

// Create a folder remotely and resolve with its new id.
function createDriveFolderRemote(drive_id, foldername, parent_folder) {
    return new Promise((resolve, reject) => {
        const onload = function() {
            if (this.status >= 400) {
                reject(new Error("folder creation failed: " + this.status))
                return
            }
            try {
                resolve(JSON.parse(this.responseText).folder_id)
            } catch (e) {
                reject(e)
            }
        }
        const url = parent_folder
            ? `create_drive_folder?drive_id=${drive_id}&foldername=${encodeURIComponent(foldername)}&parent_folder=${parent_folder}`
            : `create_drive_folder?drive_id=${drive_id}&foldername=${encodeURIComponent(foldername)}`
        const request = xhr(url, onload, "POST", true)
        request.onerror = () => reject(new Error("network error"))
    })
}

async function handleDriveFileSelect(event) {
    const files = Array.from(event.target.files || [])
    if (!files.length) return

    const drive_id = global.drive.id
    const parent_folder = global.drive.folder

    const items = files.map(trackUpload)
    for (const [n, file] of files.entries()) {
        try {
            await uploadTracked(file, drive_id, parent_folder, items[n])
        } catch (e) {
            console.warn("Upload failed for", file.name, e)
            if (e.message === "quota") { skipPending(items); break }
        }
    }

    reloadDrive()
    event.target.value = ''
}
window.handleDriveFileSelect = handleDriveFileSelect

async function handleDriveFolderSelect(event) {
    const files = Array.from(event.target.files || [])
    if (!files.length) return

    const fileList = files.map(file => {
        const relPath = file.webkitRelativePath || file.name
        const slashIdx = relPath.lastIndexOf('/')
        return {file, dirPath: slashIdx === -1 ? '' : relPath.slice(0, slashIdx)}
    })
    await uploadDriveFileList(fileList, global.drive.id, global.drive.folder)

    reloadDrive()
    event.target.value = ''
}
window.handleDriveFolderSelect = handleDriveFolderSelect

// ── Drop files/folders from the OS onto the drive to upload ───────────────────

// Recursively walk a dropped FileSystemEntry into a flat list of
// {file, dirPath} (dirPath = "" at root, "sub/deep" for nested folders).
function walkDriveEntry(entry, dirPath, out) {
    return new Promise((resolve) => {
        if (entry.isFile) {
            entry.file(
                (file) => { out.push({ file, dirPath }); resolve() },
                () => resolve()
            )
        } else if (entry.isDirectory) {
            const subPath = dirPath ? `${dirPath}/${entry.name}` : entry.name
            const reader = entry.createReader()
            // readEntries returns results in batches — keep reading until empty.
            const readBatch = () => {
                reader.readEntries(async (results) => {
                    if (!results.length) { resolve(); return }
                    for (const child of results) await walkDriveEntry(child, subPath, out)
                    readBatch()
                }, () => resolve())
            }
            readBatch()
        } else {
            resolve()
        }
    })
}

// Upload a flat {file, dirPath} list into targetFolder, creating any missing
// folders first. Does NOT refresh the view — the caller decides what to reload.
async function uploadDriveFileList(fileList, drive_id, targetFolder) {
    const folderMap = { '': targetFolder }

    async function ensureFolder(dirPath) {
        if (dirPath in folderMap) return folderMap[dirPath]
        const slashIdx = dirPath.lastIndexOf('/')
        const parentPath = slashIdx === -1 ? '' : dirPath.slice(0, slashIdx)
        const name = slashIdx === -1 ? dirPath : dirPath.slice(slashIdx + 1)
        const parentId = await ensureFolder(parentPath)
        const folderId = await createDriveFolderRemote(drive_id, name, parentId)
        folderMap[dirPath] = folderId
        return folderId
    }

    const items = fileList.map(({file}) => trackUpload(file))
    for (const [n, { file, dirPath }] of fileList.entries()) {
        try {
            const folderId = await ensureFolder(dirPath)
            await uploadTracked(file, drive_id, folderId, items[n])
        } catch (e) {
            console.warn("Upload failed for", file.name, e)
            if (items[n].state !== 'error') {
                Object.assign(items[n], {state: 'error', error: e.message})
                paintDriveUploads(true)
            }
            if (e.message === "quota") { skipPending(items); break }
        }
    }
}

// Upload everything in a drop's dataTransfer into targetFolder (folders walked
// recursively via the entries API; flat fallback otherwise). No view refresh.
export async function uploadDroppedItems(dataTransfer, drive_id, targetFolder) {
    const items = dataTransfer.items
    const entries = []
    if (items && items.length && items[0].webkitGetAsEntry) {
        for (const item of items) {
            const entry = item.webkitGetAsEntry?.()
            if (entry) entries.push(entry)
        }
    }

    if (entries.length) {
        const fileList = []
        for (const entry of entries) await walkDriveEntry(entry, '', fileList)
        await uploadDriveFileList(fileList, drive_id, targetFolder)
        return
    }

    // Fallback (no entries API): flat files only.
    const files = Array.from(dataTransfer.files || [])
    const tracked = files.map(trackUpload)
    for (const [n, file] of files.entries()) {
        try {
            await uploadTracked(file, drive_id, targetFolder, tracked[n])
        } catch (e) {
            if (e.message === "quota") { skipPending(tracked); break }
        }
    }
}
window.uploadDroppedItems = uploadDroppedItems

// True when the drag carries OS files (an upload) rather than an internal move.
export function isExternalFileDrag(event) {
    const types = event.dataTransfer.types
    if (!types) return false
    return types.includes('Files') && !types.includes('application/x-drive-move')
}
window.isExternalFileDrag = isExternalFileDrag

function onDriveUploadDragOver(event) {
    if (!isExternalFileDrag(event) || !canUploadToDrive()) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    event.currentTarget.classList.add('drive-upload-dragover')
}
window.onDriveUploadDragOver = onDriveUploadDragOver

function onDriveUploadDragLeave(event) {
    if (!event.currentTarget.contains(event.relatedTarget)) {
        event.currentTarget.classList.remove('drive-upload-dragover')
    }
}
window.onDriveUploadDragLeave = onDriveUploadDragLeave

// Drop on the empty drive area → upload into the folder currently being viewed.
async function handleDriveExternalDrop(event) {
    if (!isExternalFileDrag(event)) return  // internal moves are handled elsewhere
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.classList.remove('drive-upload-dragover')
    if (!canUploadToDrive()) return

    await uploadDroppedItems(event.dataTransfer, global.drive.id, global.drive.folder)
    reloadDrive()
}
window.handleDriveExternalDrop = handleDriveExternalDrop

export function downloadDriveFile(file_id, filename) {
    // filename is optional — resolve from loaded state so callers don't have to
    // pass it through inline HTML (avoids breakage on names with quotes).
    if (!filename) filename = findDriveItem('file', file_id)?.filename || 'download'
    const url = `/download_drive_file?file_id=${file_id}`
    // Capacitor WebView silently ignores the `download` attribute; use blob fetch instead.
    if (window.Capacitor?.isNativePlatform?.()) {
        nativeBlobDownload(url, filename)
        return
    }
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
}
window.downloadDriveFile = downloadDriveFile
