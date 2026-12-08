import global from "./framework/global.mjs";

// Server settings › Adresses d'envoi (routes/mail.py): the server's mailboxes used by
// the notes mail blocks. Add = log into the mailbox + a code it sends to itself.
// Logging in runs as a server job: the endpoint answers {job}, get_mail_job is polled.

const ERRORS = {
    auth: ["Connexion refusée par {host}", "Le mot de passe ne correspond pas. Avec Gmail ou Outlook, il faut un mot de passe d'application."],
    connect: ["Impossible de joindre {host}", "Vérifie le serveur et le port, ou réessaie dans un moment."],
    tls: ["{host} ne propose pas de connexion chiffrée", "Essaie le port 465, ou un autre serveur de ce fournisseur."],
    blocked: ["Ce serveur n'est pas autorisé", "Seuls les serveurs publics sont acceptés, sur les ports 465, 587 ou 2525."],
    send: ["Le code n'a pas pu partir", "La boîte a accepté la connexion mais refusé l'envoi. Vérifie l'identifiant."],
    invalid: ["Adresse ou champs invalides", ""],
    exists: ["Cette adresse est déjà ajoutée", ""],
    max: ["10 adresses au maximum par serveur", ""],
    code: ["Ce code ne correspond pas", ""],
    expired: ["Ce code a expiré", "Renvoie un code."],
    tries: ["Trop d'essais", "Renvoie un code."],
    wait: ["Un code vient de partir", "Attends une minute avant d'en demander un autre."],
    limit: ["Trop de codes envoyés à cette adresse", "Réessaie demain."],
    busy: ["Une connexion est déjà en cours", "Attends qu'elle se termine."],
    password: ["Retape le mot de passe de la boîte", "Il est demandé pour un nouveau serveur ou identifiant : le mot de passe enregistré n'est envoyé qu'au serveur pour lequel il a été saisi."],
    network: ["Le serveur ne répond pas", "Vérifie ta connexion, puis réessaie."],
}
const POLL_MS = 400

let identities = []
let guess = null          // {provider, host, port} proposed for the typed address
let guessTimer = null
let busy = false
let editingId = null      // the address the form edits (null: adding one)
let dialogSeq = 0         // bumped whenever the dialog changes: late answers are dropped

const serverId = () => global.state.currentServer?.id
const $ = (id) => document.getElementById(id)

/**
 * POST (JSON body) and, when the server answers {job}, poll get_mail_job until it's
 * done. done(status, payload): payload is the parsed JSON on 200, else the error code
 * ("network" when the request itself failed). Never throws, always calls done once.
 */
export async function request(endpoint, body, done) {
    const call = async (url, init) => {
        const r = await fetch(url, {credentials: 'include', ...init})
        const text = await r.text()
        if (r.status !== 200) return [r.status, text.trim().split(/\s+/).pop()]
        return [200, JSON.parse(text)]
    }
    let result
    try {
        let [status, payload] = await call(endpoint, {
            method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body || {}),
        })
        if (status === 200 && payload?.job) {
            const job = payload.job
            do {
                await new Promise(resolve => setTimeout(resolve, POLL_MS));
                [status, payload] = await call(`get_mail_job?job=${encodeURIComponent(job)}`, {method: 'POST'})
            } while (status === 200 && payload?.pending)
        }
        result = [status, payload]
    } catch (e) {
        result = [0, 'network']
    }
    done(...result)
}

/**
 * One action at a time. The button shows `loading` until the answer; `then(payload)`
 * runs on success, the error box otherwise — both dropped if the dialog changed meanwhile.
 */
function action(endpoint, body, then, {host, button} = {}) {
    if (busy) return
    busy = true
    const seq = dialogSeq
    hideError()
    $(button)?.classList.add("loading")
    request(endpoint, body, (status, payload) => {
        busy = false
        if (seq !== dialogSeq) return
        $(button)?.classList.remove("loading")
        if (status !== 200) showError(payload, host)
        else then(payload)
    })
}

function showError(code, host) {
    const box = $("mail-error")
    if (!box) return
    const [title, hint] = ERRORS[code] || ["Impossible d'enregistrer ce changement.", ""]
    const fill = (text) => text ? _t(text).replace("{host}", host || "") : ""
    box.innerHTML = fillWith("mail-identity-error", [{title: fill(title), hint: fill(hint)}])
    box.style.display = ""
}

function hideError() {
    const box = $("mail-error")
    if (box) box.style.display = "none"
}

function openMailSettings(event) {
    const selected = event ? {'category': 'currentSettingTab', 'event': event} : undefined
    window.goTo('setting-server-content', 'server-mail-settings', selected, true, renderMailIdentities)
}
window.openMailSettings = openMailSettings

function renderMailIdentities() {
    if (!$("mail-identity-list") || !serverId()) return
    fetch(`get_mail_identities?server_id=${serverId()}`, {credentials: 'include'})
        .then(r => r.ok ? r.json() : null)
        .then(rows => {
            const box = $("mail-identity-list")
            if (!rows || !box) return
            identities = rows
            box.innerHTML = rows.length ? fillWith("mail-identity-row", rows) : fillWith("mail-identity-empty", [{}])
        })
        .catch(() => {})
}
window.renderMailIdentities = renderMailIdentities

function closeMailIdentityDialog() {
    dialogSeq++
    clearTimeout(guessTimer)
    editingId = null
    const dialog = $("mail-identity-dialog")
    if (dialog) dialog.innerHTML = ""
    const add = $("mail-identity-add")
    if (add) add.style.display = ""
}
window.closeMailIdentityDialog = closeMailIdentityDialog

function openDialog(template, element) {
    const dialog = $("mail-identity-dialog")
    if (!dialog) return false
    dialogSeq++
    clearTimeout(guessTimer)
    dialog.innerHTML = fillWith(template, [element])
    $("mail-identity-add").style.display = "none"
    return true
}

/** The add form, or the edit form of one address. */
function openMailIdentityForm(id) {
    const identity = id === undefined ? null : identities.find(i => i.id === id)
    if (!openDialog("mail-identity-form", {identity})) return
    editingId = identity?.id ?? null
    guess = identity ? {provider: null, host: identity.smtp_host, port: identity.smtp_port} : null
    if (identity) {
        $("mail-smtp-host").value = identity.smtp_host
        $("mail-smtp-port").value = String(identity.smtp_port)
        $("mail-smtp-user").value = identity.smtp_user === identity.address ? "" : identity.smtp_user
        renderServerLine()
    }
    $(identity ? "mail-password" : "mail-address").focus()
}
window.openMailIdentityForm = openMailIdentityForm

/** "OVH · ssl0.ovh.net:587  Changer" under the fields, once the address is known. */
function renderServerLine() {
    const line = $("mail-server-line")
    if (!line) return
    const custom = $("mail-server-fields").style.display !== "none"
    line.innerHTML = guess && !custom ? fillWith("mail-server-line", [guess]) : ""
}

function showMailServerFields() {
    if (guess) {
        if (!$("mail-smtp-host").value) $("mail-smtp-host").value = guess.host
        $("mail-smtp-port").value = String(guess.port)
    }
    $("mail-server-fields").style.display = ""
    renderServerLine()
    $("mail-smtp-host").focus()
}
window.showMailServerFields = showMailServerFields

function guessMailServer() {
    clearTimeout(guessTimer)
    const address = $("mail-address").value.trim()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) { guess = null; renderServerLine(); return }
    const seq = dialogSeq
    guessTimer = setTimeout(() => {
        // Not through action(): a guess must never block the form's buttons
        request(`detect_mail_server?server_id=${serverId()}`, {address}, (status, payload) => {
            if (status !== 200 || seq !== dialogSeq || $("mail-address")?.value.trim() !== address) return
            guess = payload
            renderServerLine()
        })
    }, 300)
}
window.guessMailServer = guessMailServer

function submitMailIdentity() {
    const identity = editingId === null ? null : identities.find(i => i.id === editingId)
    const custom = $("mail-server-fields").style.display !== "none"
    const body = {display_name: $("mail-display-name").value}
    const password = $("mail-password").value
    if (custom) {
        body.smtp_host = $("mail-smtp-host").value.trim()
        body.smtp_port = Number($("mail-smtp-port").value)
        body.smtp_user = $("mail-smtp-user").value.trim() || (identity?.address ?? $("mail-address").value.trim())
    }
    let endpoint
    if (identity) {
        // Another server or login: the stored password is never sent there (edit_mail_identity)
        const moved = custom && (body.smtp_host !== identity.smtp_host || body.smtp_port !== identity.smtp_port
            || body.smtp_user !== identity.smtp_user)
        if (moved && !password) { showError("password"); $("mail-password").focus(); return }
        if (password) body.password = password
        endpoint = `edit_mail_identity?identity_id=${identity.id}`
    } else {
        body.address = $("mail-address").value.trim()
        body.password = password
        if (!body.address || !password) { showError("invalid"); return }
        endpoint = `add_mail_identity?server_id=${serverId()}`
    }
    const host = body.smtp_host || guess?.host || identity?.smtp_host
    // The password travels in the JSON body, never in the URL
    action(endpoint, body, (saved) => {
        renderMailIdentities()
        if (saved.verified) closeMailIdentityDialog()
        else if (openDialog("mail-identity-code", saved)) $("mail-code").focus()
    }, {host, button: "mail-submit"})
}
window.submitMailIdentity = submitMailIdentity

function openMailIdentityCode(id) {
    const identity = identities.find(i => i.id === id)
    if (identity && openDialog("mail-identity-code", identity)) $("mail-code").focus()
}
window.openMailIdentityCode = openMailIdentityCode

function verifyMailIdentity(id) {
    action(`verify_mail_identity?identity_id=${id}`, {code: $("mail-code").value}, () => {
        closeMailIdentityDialog()
        renderMailIdentities()
    }, {button: "mail-verify"})
}
window.verifyMailIdentity = verifyMailIdentity

function resendMailIdentityCode(id) {
    const identity = identities.find(i => i.id === id)
    action(`resend_mail_identity_code?identity_id=${id}`, {}, () => {
        const input = $("mail-code")
        if (!input) return
        input.value = ""
        input.focus()
    }, {host: identity?.smtp_host})
}
window.resendMailIdentityCode = resendMailIdentityCode

async function deleteMailIdentity(id) {
    const identity = identities.find(i => i.id === id)
    if (!identity) return
    const message = _t("Retirer {address} ? Les blocs mail qui l'utilisent ne pourront plus envoyer.").replace("{address}", identity.address)
    if (!(await uiConfirm(message, {danger: true, confirmLabel: _t("Retirer")}))) return
    action(`delete_mail_identity?identity_id=${id}`, {}, () => {
        closeMailIdentityDialog()
        renderMailIdentities()
    })
}
window.deleteMailIdentity = deleteMailIdentity
