/**
 * Authentication helpers for E2E tests.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);

// The front server started by playwright.config.mjs (static files + proxy to the
// app), or e.g. E2E_BASE_URL=http://localhost:808 to go through nginx.
export const SERVER_URL = process.env.E2E_BASE_URL || 'http://localhost:8808';
export const TEST_PASSWORD = 'Test123!';

/** "user:password" of the HTTP basic auth in front of staging (E2E_BASIC_AUTH), or null. */
const BASIC_AUTH = process.env.E2E_BASIC_AUTH || null;
/** Playwright's httpCredentials for that auth (only for the app's own origin). */
export const HTTP_CREDENTIALS = BASIC_AUTH
    ? { username: BASIC_AUTH.slice(0, BASIC_AUTH.indexOf(':')), password: BASIC_AUTH.slice(BASIC_AUTH.indexOf(':') + 1),
        origin: new URL(SERVER_URL).origin }
    : undefined;
/** The same, as a header for Node's fetch (the global teardown). */
export const BASIC_AUTH_HEADERS = BASIC_AUTH ? { authorization: `Basic ${Buffer.from(BASIC_AUTH).toString('base64')}` } : {};

/** The secret (E2E_CF_TOKEN) that a Cloudflare WAF "Skip" rule on the staging hosts looks for, so the
 *  suite's traffic is not challenged as a bot (the server's IPv6 changes with the DDNS, a secret doesn't).
 *  Node's fetch sends it as a header; the browsers send it as a COOKIE (CF_STORAGE_STATE): a custom request
 *  header on every request (extraHTTPHeaders) forces a CORS preflight on each cross-origin fetch, e.g. the
 *  app's page fetching an image of the content site, which fails. */
export const CF_HEADERS = process.env.E2E_CF_TOKEN ? { 'x-ci-token': process.env.E2E_CF_TOKEN } : {};
/** The same secret as a cookie of the app's parent domain (carbonlab.dev: the app and its websocket host). */
export const CF_STORAGE_STATE = process.env.E2E_CF_TOKEN
    ? { cookies: [{ name: 'ci_token', value: process.env.E2E_CF_TOKEN,
        domain: '.' + new URL(SERVER_URL).hostname.split('.').slice(1).join('.'), path: '/',
        httpOnly: true, secure: true, sameSite: 'Lax', expires: -1 }], origins: [] }
    : undefined;
/** Everything staging's front doors want, as headers (Node's fetch). */
export const FRONT_HEADERS = { ...BASIC_AUTH_HEADERS, ...CF_HEADERS };
// Signup + first page loads: when the run's first browsers all start at once it can
// take more than 10 s (it's setup: the tests time what they check themselves).
const NAVIGATION_TIMEOUT = 30000;

/** False when the app under test runs without DEBUG (staging): the debug-only endpoints
 *  (get_debug_otp, get_debug_mails) answer 403, so the specs that need them are skipped. */
export const APP_DEBUG = process.env.E2E_APP_DEBUG !== 'false';

/**
 * The sign-up verification code of `email`.
 * DEBUG app: /get_debug_otp. Otherwise E2E_OTP_COMMAND (misc/staging_otp.sh) reads it
 * from the auth database, on the machine that runs the app: the sign-up flow itself
 * stays the real one, only the way the test reads the code differs.
 */
async function getOtp(page, email) {
    if (APP_DEBUG) {
        const otpResponse = await page.request.post(`${SERVER_URL}/get_debug_otp?email=${encodeURIComponent(email)}`);
        if (!otpResponse.ok()) {
            throw new Error(`Failed to get OTP: ${otpResponse.status()}`);
        }
        return (await otpResponse.json()).code;
    }
    const command = process.env.E2E_OTP_COMMAND;
    if (!command) throw new Error('E2E_APP_DEBUG=false needs E2E_OTP_COMMAND (e.g. misc/staging_otp.sh)');
    const { stdout } = await execFileAsync('bash', [command, email]);
    const code = stdout.trim();
    if (!/^\d{6}$/.test(code)) throw new Error(`No verification code for ${email} (got "${code}")`);
    return code;
}

// Email of the test account each page is logged in as (see accountOf).
const accounts = new WeakMap();

/** Email of the test account `page` was last logged in with by loginUser. */
export function accountOf(page) {
    return accounts.get(page);
}

/**
 * Creates and logs in a user (follows the real flow: /auth -> /verif -> /channels).
 * @param {Page} page - The Playwright page
 * @param {string} username - Username (used as the email prefix)
 * @returns {Promise<Object>} Logged-in user information
 */
export async function loginUser(page, username) {
    // + the worker: tests run in parallel and most name their users `prefix_${Date.now()}`,
    // two of them starting in the same millisecond would share an account. Stable within a
    // worker, so logging the same username in again still finds the same account.
    const email = `${username}_w${process.env.TEST_WORKER_INDEX ?? 0}@test.com`;
    const password = TEST_PASSWORD;

    // 1. Go to /auth
    await page.goto(`${SERVER_URL}/auth`);

    // 2. Fill form fields and submit
    await page.fill('input[name="email"]', email);
    await page.fill('input[name="password"]', password);

    // IMPORTANT: Wait for the navigation that happens after submit.
    // The form performs an XHR request then redirects in the callback.
    await Promise.all([
        page.waitForNavigation({ timeout: NAVIGATION_TIMEOUT }), // Wait for redirect
        page.click('button[type="submit"]')          // Click submit
    ]);

    // 3.1 - If it is a new account, user is redirected to /verif
    const currentUrl = page.url();

    if (currentUrl.includes('/verif')) {
        console.log(`   📧 New account - verification needed for ${email}`);

        // 3.1.1 - Retrieve OTP through the get_debug_otp endpoint
        const code = await getOtp(page, email);
        console.log(`   🔑 OTP retrieved: ${code}`);

        // 3.1.2 - Fill OTP
        await page.fill('input[name="code"]', code);

        // 3.1.3 - Submit and wait for navigation to /channels
        await Promise.all([
            page.waitForNavigation({ timeout: NAVIGATION_TIMEOUT }),
            page.click('button[type="submit"]')
        ]);
    }

    // 3.2 - Ensure we are on /channels
    const finalUrl = page.url();
    if (!finalUrl.includes('/channels')) {
        // Capture any displayed error message
        const errorMessage = await page.locator('#messageframe').textContent().catch(() => '');
        throw new Error(`Navigation failed. Current URL: ${finalUrl}. Error: ${errorMessage || 'Unknown'}`);
    }

    console.log(`   ✅ User ${email} logged in and on /channels`);
    accounts.set(page, email);

    return { email, username };
}

/**
 * Logs in multiple users sequentially.
 * @param {Array<{page: Page, username: string}>} users - List of pages and usernames
 * @returns {Promise<Array<Object>>} Logged-in user info list
 */
export async function loginMultipleUsers(users) {
    console.log(`   👥 Logging in ${users.length} users...`);

    const loggedInUsers = [];
    for (const { page, username } of users) {
        const userInfo = await loginUser(page, username);
        loggedInUsers.push(userInfo);
        // Small delay to avoid overloading the server
        if (users.length > 2) {
            await page.waitForTimeout(200);
        }
    }

    console.log(`   ✅ ${users.length} users logged in`);
    return loggedInUsers;
}

/**
 * Waits until the user is fully authenticated and the app is ready.
 * @param {Page} page - The Playwright page
 * @param {number} timeout - Timeout in ms (default: 10000)
 */
export async function waitForAuthComplete(page, timeout = 10000) {
    // Wait for WebSocket connection AND CallManager initialization
    await page.waitForFunction(() => {
        return window.global?.state?.websocket?.readyState === WebSocket.OPEN
            && window.global?.state?.callManager !== undefined
            && window.global?.state?.clientID !== undefined;
    }, undefined, { timeout });

    console.log('   ✅ Auth complete: WebSocket connected and app ready');
}
