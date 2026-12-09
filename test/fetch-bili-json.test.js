import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';

const BVID = 'BV1AbCdEfGhJ';
const VIEW = '/x/web-interface/view';
const PLAYURL = '/x/player/playurl';
const OFFICIAL_API = 'https://api.bilibili.com';
const WORKER = 'https://bili.test';

afterEach(() => vi.unstubAllGlobals());

function mockFetch(routes) {
    const fetch = vi.fn(async (input) => {
        const url = new URL(input);
        const reply = routes[url.pathname];
        if (!reply) throw new Error('Unexpected upstream request: ' + url.pathname);
        return reply();
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
}

function resolveRequest() {
    return worker.fetch(new Request(WORKER + '/api/video?text=' + BVID + '&qn=64'));
}

const viewData = () => Response.json({ code: 0, data: { cid: 123, duration: 99, title: 'Public video' } });
const refusedMessage = 'Bilibili 拒絕匿名請求';
const missingMessage = 'Bilibili 影片資料或公開串流無法取得';

async function expectError(response, status, message) {
    expect(response.status).toBe(status);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({
        status: 'error', message,
        diagnostic: expect.objectContaining({ stage: expect.any(String), failure: expect.any(String) }),
    });
}

function expectOnlyPaths(fetch, paths) {
    expect(fetch.mock.calls.map(([url]) => [url.origin, url.pathname])).toEqual(
        paths.map(path => [OFFICIAL_API, path]),
    );
}

describe('official video JSON responses', () => {
    it('returns a playable same-origin proxy URL for a successful official response', async () => {
        const media = 'https://sample.bilivideo.com/demo.mp4';
        const fetch = mockFetch({
            [VIEW]: viewData,
            [PLAYURL]: () => Response.json({ code: 0, data: { quality: 64, durl: [{ url: media }] } }),
        });
        const response = await resolveRequest();

        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body).toMatchObject({
            status: 'success', title: 'Public video', bvid: BVID, cid: 123, duration: 99, quality: 64,
        });
        const proxy = new URL(body.playableUrl);
        expect(proxy.origin).toBe(WORKER);
        expect(proxy.pathname).toBe('/proxy');
        expect(proxy.searchParams.get('url')).toBe(media);
        expectOnlyPaths(fetch, [VIEW, PLAYURL]);
    });

    it('uses anonymous public requests with redirect protection and a bounded timeout', async () => {
        const fetch = mockFetch({ [VIEW]: () => Response.json({ code: -404 }) });
        await resolveRequest();

        const [, options] = fetch.mock.calls[0];
        const headers = new Headers(options.headers);
        expect(options.redirect).toBe('manual');
        expect(options.signal).toBeInstanceOf(AbortSignal);
        expect(headers.get('accept')).toBe('application/json');
        expect(headers.get('referer')).toBe('https://www.bilibili.com/video/' + BVID + '/');
        expect(headers.has('cookie')).toBe(false);
        expect(headers.has('authorization')).toBe(false);
        expectOnlyPaths(fetch, [VIEW]);
    });

    it('rejects an upstream redirect without requesting the destination', async () => {
        const fetch = mockFetch({
            [VIEW]: () => new Response(null, {
                status: 302,
                headers: { Location: 'https://example.invalid/unexpected' },
            }),
        });

        await expectError(await resolveRequest(), 502, 'Bilibili 公開來源回應異常');
        expectOnlyPaths(fetch, [VIEW]);
    });

    it('maps the provider not-found code to 404 before requesting playback', async () => {
        const fetch = mockFetch({ [VIEW]: () => Response.json({ code: -404, message: 'not found' }) });

        await expectError(await resolveRequest(), 404, missingMessage);
        expectOnlyPaths(fetch, [VIEW]);
    });

    it('maps ordinary provider failures and absent success data to 502', async () => {
        for (const payload of [{ code: -400 }, { code: 62004 }, { code: 0 }, null]) {
            const fetch = mockFetch({ [VIEW]: () => Response.json(payload) });

            await expectError(await resolveRequest(), 502, missingMessage);
            expectOnlyPaths(fetch, [VIEW]);
        }
    });
});

describe('official denial and malformed JSON', () => {
    it('preserves access denial statuses and makes no secondary lookup', async () => {
        for (const status of [401, 403, 412, 429, 451]) {
            const fetch = mockFetch({ [VIEW]: () => new Response('blocked', { status }) });

            await expectError(await resolveRequest(), status, refusedMessage);
            expectOnlyPaths(fetch, [VIEW]);
        }
    });

    it('treats provider access-denial JSON as a 403 without retrying another source', async () => {
        for (const code of [-101, -352, -403, -412, -10403, 62002]) {
            const fetch = mockFetch({ [VIEW]: () => Response.json({ code }) });

            await expectError(await resolveRequest(), 403, refusedMessage);
            expectOnlyPaths(fetch, [VIEW]);
        }
    });

    it('rejects an HTML challenge response without exposing its body', async () => {
        const fetch = mockFetch({
            [VIEW]: () => new Response('<html>upstream challenge</html>', { headers: { 'Content-Type': 'text/html' } }),
        });

        await expectError(await resolveRequest(), 502, 'Bilibili 公開來源沒有回傳 JSON');
        expectOnlyPaths(fetch, [VIEW]);
    });

    it('rejects invalid JSON without exposing the parser exception or upstream body', async () => {
        for (const body of ['<html>upstream challenge</html>', '{broken json']) {
            const fetch = mockFetch({
                [VIEW]: () => new Response(body, { headers: { 'Content-Type': 'application/json' } }),
            });

            await expectError(await resolveRequest(), 502, 'Bilibili 公開來源回傳無效 JSON');
            expectOnlyPaths(fetch, [VIEW]);
        }
    });

    it('returns the playback source denial after metadata, with no alternate source request', async () => {
        const fetch = mockFetch({
            [VIEW]: viewData,
            [PLAYURL]: () => Response.json({ code: -352 }),
        });

        await expectError(await resolveRequest(), 403, refusedMessage);
        expectOnlyPaths(fetch, [VIEW, PLAYURL]);
    });
});
