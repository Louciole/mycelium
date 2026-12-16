// Emoji boards (pickEmoji: where a picked emoji goes, by the board's data-target) and message
// reactions (picker, toggle, who reacted).
import global from "./framework/global.mjs"
import {setElement} from "./framework/vesta.mjs"
import {closeFM} from "./framework/navigation.mjs"
import {xhr, escapeHTML} from "./framework/templating.mjs"

/** Inserts text at the cursor saved on the input's blur (saveCursorPosition), as if typed. */
function insertAtCursor(input, text) {
    if (!input) return
    const cursor = global.state.previousCursor ?? {start: input.value.length, end: input.value.length}
    input.value = input.value.slice(0, cursor.start) + text + input.value.slice(cursor.end)
    global.state.previousCursor = {start: cursor.start + text.length, end: cursor.start + text.length}
    input.dispatchEvent(new Event('input', {bubbles: true}))
}

/**
 * Where a picked emoji goes, by the board's data-target. An item carries
 * data-emoji (the reaction ref) and data-text (what an input receives); data-input
 * on the board is the input's selector (default: the active composer).
 */
const EMOJI_TARGETS = {
    input: (emoji, board) => insertAtCursor(document.querySelector(board.dataset.input || 'textarea.selected'), emoji.text),
    reaction: (emoji) => { toggleReaction(global.state.reactionPickerTarget, emoji.ref); closeFM() },
    status: (emoji) => { setElement('global.user.status.emoji', emoji.text); closeFM() },
}

function pickEmoji(event) {
    const item = event.currentTarget
    const board = item.closest('.emoji-board')
    const pick = EMOJI_TARGETS[board?.dataset.target]
    if (!pick) return console.warn('[pickEmoji] emoji board without a known data-target:', board)
    pick({ref: item.dataset.emoji, text: item.dataset.text}, board)
}
window.pickEmoji = pickEmoji

/**
 * Category icon → scrolls ITS board's list to the group with the same data-cat.
 * Not an <a href="#id">: every board renders the same groups (ids would collide, the first
 * board in the DOM — often a hidden one — would scroll) and the hash is the app's route.
 */
function scrollToEmojiCat(event) {
    const board = event.currentTarget.closest('.emoji-board')
    const scrollable = board.querySelector('.scrollable')
    const cat = event.currentTarget.dataset.cat
    const findGroup = () => [...scrollable.querySelectorAll('.group')].find(g => g.dataset.cat === cat)

    let group = findGroup()
    const search = board.querySelector('.search input')
    if (!group && search?.value) {   // search results shown: back to the categories
        search.value = ''
        searchEmojis({target: search})
        group = findGroup()
    }
    if (!group) return

    // content-visibility: auto — the groups this scroll brings on screen swap their size estimate
    // for their real one over the next frames and push the target away: re-align until it holds
    // still (or the user scrolls by hand).
    const token = scrollable._emojiCatScroll = {}
    let still = 0, frames = 0
    const align = () => {
        if (scrollable._emojiCatScroll !== token) return
        const delta = group.getBoundingClientRect().top - scrollable.getBoundingClientRect().top
        const before = scrollable.scrollTop
        scrollable.scrollTop += delta
        still = Math.abs(delta) < 1 || scrollable.scrollTop === before ? still + 1 : 0   // at the bottom it can't move further
        if (still < 3 && ++frames < 30) requestAnimationFrame(align)
    }
    const userScroll = () => { if (scrollable._emojiCatScroll === token) scrollable._emojiCatScroll = null }
    scrollable.addEventListener('wheel', userScroll, {once: true, passive: true})
    scrollable.addEventListener('touchstart', userScroll, {once: true, passive: true})
    align()
}
window.scrollToEmojiCat = scrollToEmojiCat

function openReactionPicker(event, messageId) {
    global.state.reactionPickerTarget = messageId;
    toggleFM('reaction-picker');
    const picker = document.getElementById('reaction-picker');
    const rect = event.currentTarget.getBoundingClientRect();
    picker.style.top = `${Math.max(10, rect.top - picker.offsetHeight - 10)}px`;
    picker.style.left = `${rect.left - picker.offsetWidth }px`;
    picker.style.bottom = 'unset'
    picker.style.width = 'fit-content'
}
window.openReactionPicker = openReactionPicker;



function toggleReaction(messageId, emoji) {
    const convId = global.state.activeConv;
    if (!convId || !global.convs[convId] || !global.convs[convId].messages[messageId]) return;
    
    xhr(`toggle_reaction?message_id=${messageId}&emoji=${encodeURIComponent(emoji)}` + '&client_id=' + encodeURIComponent(global.state.clientID ?? ''), (e) => {
        if (e.target.status === 200) {
            const response = JSON.parse(e.target.responseText);
            setElement(`global.convs[${global.state.activeConv}].messages[${messageId}].reactions`, response.reactions);
        } else {
             console.error("Failed to toggle reaction");
        }
    }, "POST");
}
window.toggleReaction = toggleReaction;

function renderReactionTooltipText(place, messageId, emoji, voters) {
    const msg = global.convs[place]?.messages?.[messageId];
    if (!msg || !msg.reactions || !msg.reactions[emoji]) return '';

    if (voters.length === 0) return '';
    
    // Show up to 3 names, then 'and X others'
    let displayNames = [];
    let othersCount = 0;
    
    for(let i=0; i < voters.length; i++) {
       const vid = voters[i];
       if (vid === global.user.id) {
           displayNames.push(_t("Vous"));
       } else if (global.users[vid]) {
           displayNames.push(escapeHTML(global.users[vid].display));
       } else {
           displayNames.push(`User #${vid}`);
           loadUsers([vid]);
       }
    }
    
    if (displayNames.length > 3) {
        othersCount = displayNames.length - 3;
        displayNames = displayNames.slice(0, 3);
    }
    
    let text = displayNames.join(', ');
    if (othersCount > 0) {
        text += ` ${_t('et')} ${othersCount} ${_t('autres')}`;
    }

    const is_custom = emoji.startsWith('custom:')
    const is_standard = emoji.startsWith('standard:')
    let emojiHtml
    if (is_custom){
        emojiHtml = (() => { const [,sid,eid] = emoji.split(':'); const serv = Object.values(global.servers||{}).find(s=>s.id==sid); const e = serv?.customEmojis?.find(x=>x.id==eid); return e ? `<img src="${attachmentUrl(e.file)}" style="width:2rem;height:2rem;object-fit:contain">` : ':emoji:' })()
    }else if(is_standard){
        emojiHtml = (() => { const name = emoji.split(':')[2]; const e = CUSTOM_EMOJIS[name]; return e ? `<img src="${e}" style="width:2rem;height:2rem;object-fit:contain">` : ':emoji:' })()
    }else{
        emojiHtml = escapeHTML(emoji)
    }
    return `<div class="emoji-big">${emojiHtml}</div><div class="voters">${text}</div>`;
}
window.renderReactionTooltipText = renderReactionTooltipText;

function openReactionVoters(place, messageId, emoji) {
    const msg = global.convs[place]?.messages?.[messageId];
    if (!msg || !msg.reactions) return;

    const allReactions = msg.reactions;
    const options = [];
    const votes = {};
    const allVoters = new Set();
    let selectedOptionId = 1;
    let currentId = 1;

    for (const [reactionEmoji, reactionVoters] of Object.entries(allReactions)) {
        if (reactionVoters && reactionVoters.length > 0) {
            options.push({ id: currentId, text: reactionEmoji });
            votes[currentId] = reactionVoters;
            reactionVoters.forEach(voterId => allVoters.add(voterId));

            if (reactionEmoji === emoji) {
                selectedOptionId = currentId;
            }
            currentId++;
        }
    }

    if (options.length === 0) return;

    const data = {
        totalVoters: allVoters.size,
        poll: { question: `${_t('Réactions')}` },
        options: options,
        votes: votes
    };
    
    global.state.pollVotersData = data;
    global.state.pollVotersSelectedOption = selectedOptionId;
    
    openMenu('poll-voters');
    setTimeout(() => {window.renderPollVotersContent();}, 100);
}
window.openReactionVoters = openReactionVoters;
