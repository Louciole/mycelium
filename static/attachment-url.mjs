// URL of an upload (a path saveFile returned: a pfp, an emoji, an attachment's
// filepath…). Uploads are served by a separate, cookieless site (CONTENT_ORIGIN,
// [CONTENT] in server.ini) so an uploaded HTML/SVG never runs with the app's origin:
//   • public files (avatars, banners, server icons, emojis): straight from it;
//   • private ones (a folder per drive / notes channel / message place): through
//     /attachment, which checks access and redirects to a signed URL.
// Private = in a folder (public files sit at the root; which folders exist and who
// reads them: PRIVATE_FOLDERS in routes/attachments.py). Without CONTENT_ORIGIN, the app's
// own /static/attachments/ (old behaviour).
//
// A namespace import: a /config the service worker cached before CONTENT_ORIGIN
// existed still loads (a named import of a missing export would break the boot).
import * as config from "/config"
import {exemptFromRelease} from "/static/framework/release.mjs"

exemptFromRelease("/attachment")   // a redirect to the content site: no X-Vesta-Release (a preflight there)

const CONTENT_ORIGIN = (config.CONTENT_ORIGIN || "").replace(/\/$/, "")

const encodePath = (path) => path.split("/").map(encodeURIComponent).join("/")

/** "" when there's no file (an unset pfp…): background-image:url() then shows nothing. */
export function attachmentUrl(path) {
    if (!path || path === "null" || path === "undefined") return ""
    path = String(path)
    if (path.startsWith("/static/")) return path
    if (!CONTENT_ORIGIN) return "/static/attachments/" + encodePath(path)
    if (path.includes("/")) return "/attachment?path=" + encodeURIComponent(path)
    return CONTENT_ORIGIN + "/" + encodePath(path)
}

/** A message attachment as a download, from the app's origin (<a download> ignores
 *  another origin's files; message attachments have no extension on disk). The server
 *  names it as it was uploaded: a name in the URL could be anything. */
export function attachmentDownloadUrl(path) {
    return `/attachment?path=${encodeURIComponent(path)}&download=1`
}

window.attachmentUrl = attachmentUrl
window.attachmentDownloadUrl = attachmentDownloadUrl
