// Settings of the account: username, status, contact privacy, API keys, e-mail addresses.
import global from "./framework/global.mjs"
import {addElement, deleteElement, setElement, pushElement, deleteVal} from "./framework/vesta.mjs"
import {xhr} from "./framework/templating.mjs"

function changeUsername(){
    const input = document.getElementById("username-input")

    const regex = /^(?=.{3,}$)[a-zA-Z0-9_\-\.]*$/;
    if (!regex.test(input.value)) {
        input.setCustomValidity("Invalid username. It must be at least 2 characters in letters, numbers, '_', '-', and '.'.");
        input.reportValidity()
        return
    } else {
        input.setCustomValidity("");
    }

    const onload = function() { // request successful
        setElement('global.user.username', input.value)
        closeMenu('#change-username')
    };
    xhr("/change_username?value=".concat(input.value),onload,"POST")
}
window.changeUsername = changeUsername

// Status mode → its default text and icon
const STATUS_TEXTS = {"0":"Online","1":"Idle","2":"Do not Disturb","3":"Offline"}
const STATUS_ICONS = {"0":"green","1":"orange","2":"RED","3":"spymode"}

function changeStatus(mode){
    const status = {"mode":mode,"text": global.user.status.text !== getDefaultMessage(global.user.status.mode)?global.user.status.text:null, "emoji": global.user.status.emoji?global.user.status.emoji:null, "expiration":global.user.status.expiration?global.user.status.expiration:null}

    const onload = function() { // request successful
        status.text = status.text?status.text:getDefaultMessage(status.mode)
        status.icon = status.icon?status.icon:STATUS_ICONS[status.mode]
        setElement('global.user.status', status)
        closeMenu('#custom-status')
    };
    xhr("/change_status?value=".concat(JSON.stringify(status)),onload,"POST")
}
window.changeStatus = changeStatus

function setCustomStatus(){
    const input = document.getElementById("input-status")
    const modeDrop = document.getElementById("drop-status-mode").querySelector(".selected")
    const expDrop = document.getElementById("drop-status-exp").querySelector(".selected")

    const now = new Date()
    const brusselsOffset = -now.getTimezoneOffset() * 60 * 1000; // Negative offset for CET/CEST

    const hour = new Date(now.getTime() + brusselsOffset)
    hour.setHours(hour.getHours() + 1)

    const hours = new Date(now.getTime() + brusselsOffset)
    hours.setHours(hours.getHours() + 4)

    const half = new Date(now.getTime() + brusselsOffset)
    half.setMinutes(half.getMinutes() + 30)

    const tomorrow = new Date(now.getTime() + brusselsOffset)
    tomorrow.setDate(tomorrow.getDate() + 1)
    tomorrow.setHours(0, 0, 0, 0)

    const exps = [tomorrow,hours,hour,half]
    const exp = expDrop.getAttribute("data-value") != 4 ? exps[expDrop.getAttribute("data-value")] : null

    const status = {"mode":modeDrop.getAttribute("data-value"),"text": input.value, "emoji":global.user.status.emoji,"expiration":exp}

    const onload = function() { // request successful
        status.text = status.text?status.text:getDefaultMessage(status.mode)
        status.icon = status.icon?status.icon:STATUS_ICONS[status.mode]
        setElement('global.user.status', status)
        closeMenu('#custom-status')
    };
    xhr("/change_status?value=".concat(JSON.stringify(status)),onload,"POST")
}
window.setCustomStatus = setCustomStatus

function getDefaultMessage(mode){
    return STATUS_TEXTS[mode]
}
window.getDefaultMessage = getDefaultMessage

// Contact & friend-request privacy toggles save instantly (Discord UX, no save bar).
// Optimistic update + revert on a non-200 (xhr onload fires on 4xx too).
function setPrivacyPref(key, value){
    if (!global.user.privacy) global.user.privacy = {}
    const previous = global.user.privacy[key]
    setElement("global.user.privacy."+key, value)
    const effect = function(){
        if (this.status !== 200){
            setElement("global.user.privacy."+key, previous)   // revert
            const input = document.getElementById("privacy-"+key)
            if (input) input.checked = previous
        }
    }
    xhr("change_privacy?key="+encodeURIComponent(key)+"&value="+(value ? "true" : "false"), effect, "POST")
}
window.setPrivacyPref = setPrivacyPref

// Minimal API Keys actions used by the devs-settings template
function createApiKey(){
    const name = document.getElementById('api-key-name').value.trim()
    const perms = []

    if(!name){
        // simple client-side validation
        uiAlert(_t('Please provide a name for the API key'))
        return
    }

    const payload = {name: name, permissions: perms}
    const onload = function(){
        // Expecting server to return the newly created key object: {id, name, key, created, permissions}
        try{
            const newKey = JSON.parse(this.responseText)
            // mark visible so it is shown unmasked once
            newKey.visible = true
            addElement('global.user.apiKeys', newKey)

            // show modal with the raw key value
            const val = newKey.key || ''
            const preview = document.getElementById('new-api-key-value')
            if(preview){ preview.textContent = val; preview.style.cursor = 'pointer'; preview.onclick = copyCreatedKey }
            const modal = document.getElementById('createdKeyModal')
            if(modal) modal.style.display = 'block'

            // clear input
            const inp = document.getElementById('api-key-name')
            if(inp) inp.value = ''
        }catch(e){
            console.log('createApiKey: invalid response', this.responseText)
        }
    }

    xhr('create_api_key', onload, 'POST', true, payload)
}
window.createApiKey = createApiKey

async function revokeKey(id){
    if(!(await uiConfirm(_t('Are you sure you want to revoke this API key?'), {danger: true, confirmLabel: _t('Revoke')}))){
        return
    }
    const onload = function(){
        // remove from global.user.apiKeys
        if(!global.user || !global.user.apiKeys) return
        for(let i = 0; i < global.user.apiKeys.length; i++){
            if(global.user.apiKeys[i].id.toString() === id.toString()){
                deleteElement('global.user.apiKeys', i)
                break
            }
        }
    }
    xhr('revoke_api_key?key_id='+encodeURIComponent(id), onload)
}
window.revokeKey = revokeKey

async function regenerateKey(id){
    if(!(await uiConfirm(_t('Regenerate this API key ? The previous value will stop working.'), {danger: true, confirmLabel: _t('Regenerate')}))){
        return
    }
    const onload = function(){
        try{
            const resp = JSON.parse(this.responseText)
            // resp should contain the new key string and maybe metadata
            const newKeyValue = resp.key || resp

            if(!global.user || !global.user.apiKeys) return
            for(let i=0;i<global.user.apiKeys.length;i++){
                if(global.user.apiKeys[i].id.toString() === id.toString()){
                    // update value and mark visible once
                    global.user.apiKeys[i].key = newKeyValue
                    global.user.apiKeys[i].visible = true
                    // show modal with new value
                    const preview = document.getElementById('new-api-key-value')
                    if(preview) { preview.textContent = newKeyValue; preview.style.cursor = 'pointer'; preview.onclick = copyCreatedKey }
                    const modal = document.getElementById('createdKeyModal')
                    if(modal) modal.style.display = 'block'
                    // update element so subscribers react
                    setElement('global.user.apiKeys['+i+'].key', newKeyValue)
                    setElement('global.user.apiKeys['+i+'].visible', true)
                    break
                }
            }
        }catch(e){
            console.log('regenerateKey: invalid response', this.responseText)
        }
    }
    xhr('regenerate_api_key?key_id='+encodeURIComponent(id), onload)
}
window.regenerateKey = regenerateKey

// Copy-to-clipboard helper for the created/regenerated key preview
function copyCreatedKey(){
    const preview = document.getElementById('new-api-key-value')
    if(!preview) return
    const text = preview.textContent ? preview.textContent.trim() : ''
    if(!text) return

    navigator.clipboard.writeText(text).then(()=>{ showCopyFeedback(preview) }).catch(()=>{ fallbackCopy(text, preview) })

}
window.copyCreatedKey = copyCreatedKey


function showCopyFeedback(anchor){
    // small transient feedback element
    const f = document.createElement('div')
    f.className = 'muted'
    f.style.marginTop = '8px'
    f.textContent = _t('Copied to clipboard')
    anchor.parentElement.appendChild(f)
    setTimeout(()=>{ try{ f.remove() }catch(e){} }, 1500)
}

function loadUserApiKeys(){
    const onload = function(){
        try{
            const keys = JSON.parse(this.responseText)
            // ensure structure and default visibility
            if(!global.user) global.user = {}
            global.user.apiKeys = keys.map(function(k){
                k.visible = false
                // ensure created is a string
                if(k.created) k.created = k.created.toString()
                return k
            })
            // trigger reactive update
            setElement('global.user.apiKeys', global.user.apiKeys)
        }catch(e){
            console.log('loadUserApiKeys: invalid response', this.responseText)
        }
    }
    xhr('get_user_api_keys', onload)
}
window.loadUserApiKeys = loadUserApiKeys

function addEmail(){
    const input = document.getElementById("new-email-input")
    const emailValue = input.value.trim()

    // Basic email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(emailValue)) {
        input.setCustomValidity("Invalid email address.");
        input.reportValidity()
        return
    } else {
        input.setCustomValidity("");
    }

    const onload = function() {
        const response = JSON.parse(this.responseText)
        if (response.error) {
            uiAlert(response.error)
        } else {
            // Add the new email to the list
            if (!global.user.additional_emails) {
                global.user.additional_emails = []
            }
            pushElement('global.user.additional_emails', response)
            input.value = ''
        }
    };
    xhr("/add_email?email=".concat(encodeURIComponent(emailValue)), onload, "POST")
}
window.addEmail = addEmail

async function removeEmail(emailId){
    if (!(await uiConfirm(_t('Are you sure you want to remove this email address?'), {danger: true, confirmLabel: _t('Remove')}))) {
        return
    }

    const onload = function() {
        const response = JSON.parse(this.responseText)
        if (response.error) {
            uiAlert(response.error)
        } else {
            // Remove the email from the list
            if (global.user.additional_emails) {
                const index = global.user.additional_emails.findIndex(e => e.id === emailId)
                if (index !== -1) {
                    deleteVal('global.user.additional_emails', index)
                }
            }
        }
    };
    xhr("/remove_email?email_id=".concat(emailId), onload, "POST")
}
window.removeEmail = removeEmail
