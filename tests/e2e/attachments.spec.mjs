import { test, expect } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loginUser, SERVER_URL } from './helpers/authHelpers.mjs';
import { waitForAppReady, createConversation } from './helpers/callHelpers.mjs';
import { createChannel, setupServer, enc } from './helpers/permissionHelpers.mjs';

// Uploads are served by the content site ([CONTENT] ORIGIN: another site than the
// app, played by tests/e2e/frontServer.mjs), never by the app's origin. Private files
// (a folder per drive / notes channel / message place) only through /attachment,
// which checks access and redirects to a signed URL (routes/attachments.py).

const TEST_TIMEOUT = 120000;
// 1×1 PNG
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** Posts a message with one PNG attachment; returns its saved filepath. */
async function postImage(page, placeId, filename) {
    return page.evaluate(async ({ placeId, filename, PNG }) => {
        const r = await fetch(`/send_message?conv=${encodeURIComponent(JSON.stringify({ id: placeId }))}&content=pic`, {
            method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ attachments: [{ dataUrl: PNG, filename, mimeType: 'image/png' }] }),
        });
        if (!r.ok) throw new Error(`send_message ${r.status}`);
        let atts = (await r.json()).message.attachments;
        if (typeof atts === 'string') atts = JSON.parse(atts);
        return atts[0].filepath;
    }, { placeId, filename, PNG });
}

/** Width of `src` once loaded as an <img> in the page (0 if it failed). */
const imageWidth = (page, src) => page.evaluate((src) => new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth);
    img.onerror = () => resolve(0);
    img.src = src;
}), src);

const statusOf = (page, url) => page.evaluate(async (url) => (await fetch(url, { credentials: 'include' })).status, url);

/** Where /attachment sends this user for `path` (the signed URL), without following it. */
async function redirectOf(page, path) {
    const res = await page.context().request.get(`/attachment?path=${enc(path)}`, { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    return res.headers()['location'];
}

test.describe('Attachments — content site', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('private uploads: only who can see their place, through signed URLs', async ({ browser, request }) => {
        const { owner, ownerId, serverId, members, stamp, close } = await setupServer(browser, 'att', 2);
        const outsiderCtx = await browser.newContext();
        const outsider = await outsiderCtx.newPage();
        try {
            await loginUser(outsider, `e2e_att_out_${stamp}`);
            await waitForAppReady(outsider);
            const contentOrigin = await owner.evaluate(async () => (await import('/config')).CONTENT_ORIGIN);
            // another site than the app: on the local setup frontServer plays it on 127.0.0.1,
            // on staging it is the real content domain (misc/nginx_staging)
            expect(new URL(contentOrigin).hostname).not.toBe(new URL(SERVER_URL).hostname);
            if (['localhost', '127.0.0.1'].includes(new URL(SERVER_URL).hostname)) {
                expect(contentOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
            }

            // ── A server channel's attachment: in that channel's folder ───────
            const channelId = await createChannel(owner, serverId, 'textual');
            const inChannel = await postImage(owner, channelId, 'chan.png');
            expect(inChannel).toMatch(new RegExp(`^text_${channelId}/`));
            const link = await owner.evaluate((p) => window.attachmentUrl(p), inChannel);
            expect(link).toBe(`/attachment?path=${encodeURIComponent(inChannel)}`);

            // A member sees it: /attachment → a signed URL on the content site
            const member = members[0].page;
            expect(await imageWidth(member, link)).toBe(1);
            const signed = await redirectOf(member, inChannel);
            expect(signed.startsWith(`${contentOrigin}/${inChannel}?e=`)).toBe(true);
            // …a bearer URL: works without any cookie (the content site never sees one)
            const viaSigned = await request.get(signed);
            expect(viaSigned.status()).toBe(200);
            expect(viaSigned.headers()['content-security-policy']).toMatch(/^sandbox;/);
            // …but not unsigned or tampered (nor for another file: below)
            expect((await request.get(`${contentOrigin}/${inChannel}`)).status()).toBe(403);
            expect((await request.get(signed.replace(/&s=./, (m) => m.endsWith('A') ? '&s=B' : '&s=A'))).status()).toBe(403);

            // Someone outside the server: refused, link and download alike
            expect(await statusOf(outsider, link)).toBe(403);
            expect(await statusOf(outsider, `/attachment?path=${enc(inChannel)}&download=1`)).toBe(403);
            // …nor through a path that dodges the folder check on its way to the same file
            for (const dodge of ['./' + inChannel, inChannel.replace('/', '//'), inChannel.replace('text_', 'TEXT_')]) {
                expect(await statusOf(outsider, `/attachment?path=${enc(dodge)}&download=1`)).not.toBe(200);
            }
            expect(await imageWidth(outsider, link)).toBe(0);

            // Old links (/static/attachments/…) go through the same check
            expect(await imageWidth(member, `/static/attachments/${inChannel}`)).toBe(1);
            expect(await imageWidth(outsider, `/static/attachments/${inChannel}`)).toBe(0);

            // Download: the file itself, from the app's origin, under its name
            const dl = await member.evaluate(async (url) => {
                const r = await fetch(url, { credentials: 'include' });
                return { status: r.status, disposition: r.headers.get('content-disposition'), size: (await r.blob()).size };
            }, await member.evaluate((p) => window.attachmentDownloadUrl(p), inChannel));
            expect(dl.status).toBe(200);
            expect(dl.disposition).toContain('attachment; filename="chan.png"');
            expect(dl.size).toBeGreaterThan(0);
            // …named as uploaded, whatever the URL asks
            const renamed = await member.evaluate(async (url) =>
                (await fetch(url, { credentials: 'include' })).headers.get('content-disposition'),
                `/attachment?path=${enc(inChannel)}&download=setup.exe`);
            expect(renamed).toContain('filename="chan.png"');

            // ── A group conversation's attachment: its members only ───────────
            const convId = await createConversation(owner, `att${stamp}`, [ownerId, members[0].id, members[1].id]);
            const inConv = await postImage(owner, convId, 'conv.png');
            expect(inConv).toMatch(new RegExp(`^conv_${convId}/`));
            expect(await imageWidth(members[1].page, await owner.evaluate((p) => window.attachmentUrl(p), inConv))).toBe(1);
            expect(await statusOf(outsider, `/attachment?path=${enc(inConv)}`)).toBe(403);
            // (same bytes, another folder) the channel file's signature doesn't open it
            expect((await request.get(signed.replace(inChannel, inConv))).status()).toBe(403);

            // ── Public files (avatars…): straight from the content site, for anyone ─
            const pfp = await owner.evaluate(async (PNG) => {
                const r = await fetch('/change_pfp', { method: 'POST', credentials: 'include',
                    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: PNG }) });
                return (await r.json()).pfp;
            }, PNG);
            const pfpUrl = await owner.evaluate((p) => window.attachmentUrl(p), pfp);
            expect(pfpUrl).toBe(`${contentOrigin}/${pfp}`);
            const pub = await request.get(pfpUrl);
            expect(pub.status()).toBe(200);
            expect(pub.headers()['content-security-policy']).toMatch(/^sandbox;/);
            expect(await imageWidth(outsider, pfpUrl)).toBe(1);
        } finally {
            await outsiderCtx.close();
            await close();
        }
    });

    // Only routes/attachments.py lists the private folders; elsewhere "in a folder" is
    // private. A folder it doesn't know is refused everywhere, never served as public.
    test('a folder missing from PRIVATE_FOLDERS stays private', async ({ page, request }) => {
        const folder = `e2eundeclared_${Date.now()}`;
        const dir = fileURLToPath(new URL(`../../static/attachments/${folder}/`, import.meta.url));
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}x.png`, Buffer.from(PNG.split(',')[1], 'base64'));
        const file = `${folder}/x.png`;
        try {
            await loginUser(page, `e2e_att_undeclared_${Date.now()}`);
            await waitForAppReady(page);
            const contentOrigin = await page.evaluate(async () => (await import('/config')).CONTENT_ORIGIN);

            expect(await page.evaluate((p) => window.attachmentUrl(p), file))
                .toBe(`/attachment?path=${encodeURIComponent(file)}`);
            expect(await statusOf(page, `/attachment?path=${enc(file)}`)).toBe(404);
            expect(await statusOf(page, `/attachment?path=${enc(file)}&download=1`)).toBe(404);
            expect((await request.get(`${contentOrigin}/${file}`)).status()).toBe(403);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
