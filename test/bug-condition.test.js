import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';

const bvid = 'BV1aB2cD3eF4';
const site = 'https://worker.example';
const read = path => worker.fetch(new Request(site + path));
const view = () => Response.json({ code: 0, data: { title: 'Public video', cid: 1001, duration: 42 } });
const pages = () => Response.json({ code: 0, data: [
    { page: 1, cid: 1001, duration: 42, part: 'First' },
    { page: 2, cid: 1002, duration: 58, part: 'Second' },
] });

afterEach(() => vi.unstubAllGlobals());

describe('Official public playback failures', () => {
    it.each([
        ['HTTP access denial', () => new Response('denied', { status: 403 }), 403],
        ['HTTP risk control', () => new Response('denied', { status: 412 }), 412],
        ['HTTP rate limit', () => new Response('denied', { status: 429 }), 429],
        ['JSON risk control', () => Response.json({ code: -352 }), 403],
        ['login required', () => Response.json({ code: -101 }), 403],
        ['malformed JSON', () => new Response('<bad>', { headers: { 'content-type': 'application/json' } }), 502],
    ])('stops on %s without any fallback or technical parse error', async (_, respond, status) => {
        const fetch = vi.fn(respond);
        vi.stubGlobal('fetch', fetch);
        const response = await read('/player/?url=' + bvid + '&p=2');
        expect(response.status).toBe(status);
        expect(response.headers.get('Location')).toBeNull();
        expect(await response.json()).toEqual({
            status: 'error', message: expect.stringMatching(/Bilibili/),
        });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(new URL(fetch.mock.calls[0][0]).origin).toBe('https://api.bilibili.com');
        expect(fetch.mock.calls[0][1].redirect).toBe('manual');
    });

    it('does not submit playback requests if the official pagelist rejects the request', async () => {
        const fetch = vi.fn().mockImplementationOnce(view).mockImplementationOnce(() => new Response('denied', { status: 412 }));
        vi.stubGlobal('fetch', fetch);
        const response = await read('/api/video?text=' + bvid + '&p=2');
        expect(response.status).toBe(412);
        expect((await response.json()).status).toBe('error');
        expect(fetch.mock.calls.map(([input]) => new URL(input).pathname)).toEqual([
            '/x/web-interface/view', '/x/player/pagelist',
        ]);
    });

    it('does not change quality or egress after the selected stream is denied', async () => {
        const fetch = vi.fn().mockImplementationOnce(view).mockImplementationOnce(pages)
            .mockImplementationOnce(() => Response.json({ code: -403 }));
        vi.stubGlobal('fetch', fetch);
        const response = await read('/player/?url=' + bvid + '&p=2&cid=1002&qn=64');
        expect(response.status).toBe(403);
        expect(response.headers.get('Location')).toBeNull();
        expect(fetch).toHaveBeenCalledTimes(3);
        const inputs = fetch.mock.calls.map(([input, init]) => ({ url: new URL(input), headers: new Headers(init.headers) }));
        expect(inputs.every(({ url, headers }) =>
            url.origin === 'https://api.bilibili.com' && !headers.has('Cookie') && !headers.has('Authorization'))).toBe(true);
        const stream = inputs[2].url;
        expect(stream.pathname).toBe('/x/player/playurl');
        expect(stream.searchParams.get('cid')).toBe('1002');
        expect(stream.searchParams.get('qn')).toBe('64');
    });
});
