import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';

const bvid = 'BV1aB2cD3eF4';
const cid = 23456789;
const sentinel = 'must-not-appear fixture value';
const view = () => Response.json({ code: 0, data: { title: sentinel, cid: 1234, duration: 65 } });
const pages = () => Response.json({ code: 0, data: [{ page: 2, cid, duration: 68, part: sentinel }] });
const media = () => Response.json({
    code: 0,
    data: { quality: 64, durl: [{ url: 'https://video.bilivideo.com/fixture.mp4?test=unreported-value' }] },
});

function stub(...responses) {
    const fetch = vi.fn();
    for (const response of responses) fetch.mockImplementationOnce(response);
    vi.stubGlobal('fetch', fetch);
    const logger = vi.spyOn(console, 'info').mockImplementation(() => {});
    return { fetch, logger };
}

function api(path = '/api/video?text=' + bvid + '&p=2&qn=64') {
    return worker.fetch(new Request('https://worker.example' + path));
}

const diagnostic = (stage, httpStatus, bilibiliCode, failure) => ({ stage, httpStatus, bilibiliCode, failure });

async function expectDiagnostic(response, expected, logger) {
    const body = await response.json();
    expect(body.status).toBe('error');
    expect(body.diagnostic).toEqual(expected);
    expect(logger.mock.calls.at(-1)).toEqual([{ event: 'bilibili_public_api', ...expected }]);
    const visible = JSON.stringify([body, logger.mock.calls]);
    expect(visible).not.toContain(sentinel);
    expect(visible).not.toContain(bvid);
    expect(visible).not.toContain(String(cid));
    expect(visible).not.toContain('https://');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Location')).toBeNull();
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('Anonymized public Bilibili resolution diagnostics', () => {
    it('returns the status and numeric business code from upstream HTTP 412 JSON, then stops', async () => {
        const { fetch, logger } = stub(() => Response.json({
            code: -412, message: sentinel, bvid, data: { cid, value: sentinel },
        }, { status: 412, headers: { 'X-Upstream-Trace': sentinel } }));
        const response = await api();
        expect(response.status).toBe(412);
        await expectDiagnostic(response, diagnostic('view', 412, -412, 'http_access_denied'), logger);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0][1].redirect).toBe('manual');
    });

    it('distinguishes an HTTP 200 Bilibili access rejection from an HTTP status denial', async () => {
        const { fetch, logger } = stub(() => Response.json({ code: -412, message: sentinel }));
        const response = await api();
        expect(response.status).toBe(403);
        await expectDiagnostic(response, diagnostic('view', 200, -412, 'bilibili_access_denied'), logger);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('records a pagelist denial after view success without contacting playurl', async () => {
        const { fetch, logger } = stub(view, () => Response.json({ code: -352, detail: sentinel }, { status: 412 }));
        const response = await api();
        expect(response.status).toBe(412);
        await expectDiagnostic(response, diagnostic('pagelist', 412, -352, 'http_access_denied'), logger);
        expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
            '/x/web-interface/view', '/x/player/pagelist',
        ]);
        expect(logger.mock.calls[0]).toEqual([{ event: 'bilibili_public_api', ...diagnostic('view', 200, 0, null) }]);
    });

    it('retains the specific playurl phase and honors the same single upstream', async () => {
        const { fetch, logger } = stub(view, pages, () => Response.json({ code: -403, message: sentinel }));
        const response = await api();
        expect(response.status).toBe(403);
        await expectDiagnostic(response, diagnostic('playurl', 200, -403, 'bilibili_access_denied'), logger);
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(logger.mock.calls[1]).toEqual([{ event: 'bilibili_public_api', ...diagnostic('pagelist', 200, 0, null) }]);
    });

    it('reports a rejected redirect without contacting or exposing its destination', async () => {
        const { fetch, logger } = stub(() => new Response(null, {
            status: 302, headers: { Location: 'https://unrelated.example/' + bvid },
        }));
        const response = await api();
        expect(response.status).toBe(502);
        await expectDiagnostic(response, diagnostic('view', 302, null, 'redirect_rejected'), logger);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('does not expose upstream transport exceptions', async () => {
        const { fetch, logger } = stub(() => { throw new Error('https://upstream.example/' + bvid + sentinel); });
        const response = await api();
        expect(response.status).toBe(502);
        await expectDiagnostic(response, diagnostic('view', null, null, 'network_error'), logger);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('records no business code when a denied response exceeds the inspection budget', async () => {
        const body = JSON.stringify({ message: sentinel.repeat(3000), code: -412 });
        const { fetch, logger } = stub(() => new Response(body, {
            status: 412, headers: { 'Content-Type': 'application/json' },
        }));
        const response = await api();
        expect(response.status).toBe(412);
        await expectDiagnostic(response, diagnostic('view', 412, null, 'http_access_denied'), logger);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('keeps successful response data and existing player failures compatible', async () => {
        const { fetch, logger } = stub(view, pages, media, () => new Response('denied', { status: 412 }));
        const response = await api();
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ status: 'success', page: 2, cid, duration: 68 });
        expect(logger.mock.calls.slice(0, 3)).toEqual([
            [{ event: 'bilibili_public_api', ...diagnostic('view', 200, 0, null) }],
            [{ event: 'bilibili_public_api', ...diagnostic('pagelist', 200, 0, null) }],
            [{ event: 'bilibili_public_api', ...diagnostic('playurl', 200, 0, null) }],
        ]);
        const player = await api('/player/?url=' + bvid);
        expect(player.status).toBe(412);
        expect(Object.keys(await player.json()).sort()).toEqual(['message', 'status']);
        expect(fetch).toHaveBeenCalledTimes(4);
    });
});
