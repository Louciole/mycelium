import { test, expect } from '@playwright/test';
import { loginUser } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';

// The WS handshake (Vesta 1.4): the socket opens, the client gets a 60 s ticket from
// /wsTicket over HTTP (its session cookie says who it is), sends it in its first frame
// {"type": "register", "ticket"}, and the server answers {"type": "hello", "clientID", "release"}.
// Any process can check a ticket: nothing ties the HTTP request to the socket's process.
// If the ticket can't be had, the client must reconnect, never keep a socket without a
// clientID (the app used to stay on "Mycelium is loading" forever).

test.describe('WebSocket handshake', () => {
    test.setTimeout(120000);

    test('every reload completes the handshake', async ({ page }) => {
        await loginUser(page, `e2e_ws_reload_${Date.now()}`);
        await waitForAppReady(page);

        const ticketStatuses = [];
        page.on('response', (r) => {
            if (r.url().includes('/wsTicket')) ticketStatuses.push(r.status());
        });

        for (let i = 0; i < 12; i++) {
            await page.reload();
            await waitForAppReady(page, 10000);
        }
        // One ticket per reload, every one of them good the first time
        expect(ticketStatuses.length).toBeGreaterThanOrEqual(12);
        expect(ticketStatuses.filter((s) => s !== 200)).toEqual([]);
    });

    test('a failed /wsTicket reconnects instead of hanging', async ({ page }) => {
        await loginUser(page, `e2e_ws_retry_${Date.now()}`);
        await waitForAppReady(page);

        let failed = 0;
        await page.route('**/wsTicket*', async (route) => {
            if (failed++ === 0) {
                await route.fulfill({ status: 500, contentType: 'text/html', body: '<h1>500</h1>' });
            } else {
                await route.continue();
            }
        });

        await page.reload();
        await waitForAppReady(page, 15000);
        expect(failed).toBeGreaterThanOrEqual(2);
    });

    test('a socket without a valid ticket is refused', async ({ page }) => {
        await loginUser(page, `e2e_ws_ticket_${Date.now()}`);
        await waitForAppReady(page);

        const outcome = (ticket) => page.evaluate(async (ticket) => {
            const { WEBSOCKETS } = await import('/config');
            return new Promise((resolve) => {
                const ws = new WebSocket(WEBSOCKETS);
                const messages = [];
                ws.onopen = () => ws.send(JSON.stringify({ type: 'register', ticket }));
                ws.onmessage = (e) => messages.push(JSON.parse(e.data).type);
                ws.onclose = (e) => resolve({ code: e.code, messages });
                setTimeout(() => { resolve({ code: 'open', messages }); ws.close(); }, 5000);
            });
        }, ticket);

        // A forged ticket (wrong signature) closes the socket before any message
        const forged = await outcome('eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOjEsInB1cnBvc2UiOiJ3cyJ9.x');
        expect(forged).toEqual({ code: 4001, messages: [] });

        // A real one opens the socket: hello with a clientID
        const ticket = await (await page.request.get('/wsTicket')).text();
        const good = await page.evaluate(async (ticket) => {
            const { WEBSOCKETS } = await import('/config');
            return new Promise((resolve) => {
                const ws = new WebSocket(WEBSOCKETS);
                ws.onopen = () => ws.send(JSON.stringify({ type: 'register', ticket }));
                ws.onmessage = (e) => { resolve(JSON.parse(e.data)); ws.close(1000); };
                setTimeout(() => resolve(null), 5000);
            });
        }, ticket);
        expect(good?.type).toBe('hello');
        expect(Number.isInteger(good?.clientID)).toBe(true);
    });
});
