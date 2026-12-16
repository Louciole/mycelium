// What the pickers and the autocomplete menus search: emojis (standard and the servers' custom
// ones) and friends, ranked by fuzzyScore (also the Ctrl+K palette's, search.mjs).
import global from "./framework/global.mjs"
import emojis from "./emojis.mjs"
import {getRelevantUser} from "./main.mjs"

const CUSTOM_EMOJIS = {
    'bzh': '/static/images/bzh.png',
    ':bzh:': '<img class="custom-emoji" src="/static/images/bzh.png" alt=":bzh:">'
}
window.CUSTOM_EMOJIS = CUSTOM_EMOJIS

export function renderEmoji(text) {
    for (const [code, html] of Object.entries(CUSTOM_EMOJIS)) {
        text = text.split(code).join(html)
    }
    return text
}
window.renderEmoji = renderEmoji

function stdEmojiItem(emoji) {
    return emoji.img
        ? {ref: `standard:${emoji.char}`, text: emoji.char, name: emoji.name, img: emoji.img}
        : {ref: emoji.char, text: emoji.char, name: emoji.name}
}

function serverEmojiItem(serverId, e) {
    return {ref: `custom:${serverId}:${e.id}`, text: `:${e.name}:`, name: e.name, img: attachmentUrl(e.file), server: true}
}
window.serverEmojiItem = serverEmojiItem

export function loadEmojis(){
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
