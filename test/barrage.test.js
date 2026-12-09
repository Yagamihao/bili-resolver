import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { parseDanmakuElems, resolveBarrage } from '../index.js';

const HOST = 'https://bili.test';
const BVID = 'BV1AbCdEfGhJ';
const PAGELIST = '/x/player/pagelist';
const SEGMENT = '/x/v2/dm/web/seg.so';

afterEach(() => vi.unstubAllGlobals());

function mockFetch(routes) {
    const fetch = vi.fn(async (input) => {
        const url = new URL(input);
        const route = routes[url.pathname];
        if (!route) throw new Error('Unexpected upstream request: ' + url.pathname);
        return route(url);
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
}

function pageReply(pages) {
    return Response.json({ code: 0, data: pages });
}

function segmentReply(elems = []) {
    return new Response(new Uint8Array(elems.flatMap(elem => messageField(1, elem))), {
        headers: { 'Content-Type': 'application/octet-stream' },
    });
}

function varint(value) {
    const bytes = [];
    do {
        const digit = value & 0x7f;
        value = Math.floor(value / 128);
        bytes.push(digit | (value > 0 ? 0x80 : 0));
    } while (value > 0);
    return bytes;
}

function messageField(field, bytes) {
    return [...varint((field << 3) | 2), ...varint(bytes.length), ...bytes];
}

function numberField(field, value) {
    return [...varint(field << 3), ...varint(value)];
}

function danmaku({ text, progress, mode, color }) {
    return [
        ...numberField(2, progress),
        ...numberField(3, mode),
        ...(color === undefined ? [] : numberField(4, color)),
        ...messageField(7, new TextEncoder().encode(text)),
    ];
}

const page = (cid, part = 1, duration = 300) => ({ cid, page: part, part: 'P' + part, duration });
const request = (query) => new Request(HOST + '/player/?' + query);

describe('parseDanmakuElems', () => {
    it('decodes millisecond progress, mode, color and UTF-8 content from the segment fields', async () => {
        const response = segmentReply([
            danmaku({ text: '彈幕測試', progress: 95453, mode: 1, color: 65535 }),
            danmaku({ text: '底部', progress: 120000, mode: 4 }),
            danmaku({ text: '頂部', progress: 30000, mode: 5 }),
            danmaku({ text: '特殊', progress: 1000, mode: 7 }),
        ]);
        expect(parseDanmakuElems(await response.arrayBuffer())).toEqual([
            { text: '彈幕測試', time: 95.453, mode: 1, color: 65535 },
            { text: '底部', time: 120, mode: 4, color: 16777215 },
            { text: '頂部', time: 30, mode: 5, color: 16777215 },
            { text: '特殊', time: 1, mode: 7, color: 16777215 },
        ]);
    });
});

describe('resolveBarrage', () => {
    it('requests official segments and sorts eligible comments in their three display modes', async () => {
        const fetch = mockFetch({
            [PAGELIST]: () => pageReply([page(123, 1, 720)]),
            [SEGMENT]: (url) => url.searchParams.get('segment_index') === '1'
                ? segmentReply([
                    danmaku({ text: 'late', progress: 400000, mode: 1 }),
                    danmaku({ text: 'top', progress: 30000, mode: 5, color: 65535 }),
                    danmaku({ text: 'unsupported', progress: 1000, mode: 7 }),
                ])
                : segmentReply([
                    danmaku({ text: 'bottom', progress: 360000, mode: 4 }),
                    danmaku({ text: 'early', progress: 5000, mode: 6 }),
                ]),
        });

        const result = await resolveBarrage(BVID, 1);
        expect(fetch.mock.calls.map(([url]) => [url.origin, url.pathname])).toEqual([
            ['https://api.bilibili.com', PAGELIST],
            ['https://api.bilibili.com', SEGMENT],
            ['https://api.bilibili.com', SEGMENT],
        ]);
        expect(result).toEqual({
            code: 200, bv: BVID, p: '1', cid: 123, title: 'P1', owner: '',
            data: {
                RollBarrage: [
                    { time: '5.00000', text: '<color=#FFFFFF>early</color>' },
                    { time: '400.00000', text: '<color=#FFFFFF>late</color>' },
                ],
                BottomBarrage: [{ time: '360.00000', text: '<color=#FFFFFF>bottom</color>' }],
                TopBarrage: [{ time: '30.00000', text: '<color=#00FFFF>top</color>' }],
            },
        });
    });

    it('caps requests at 90 segments for a long video', async () => {
        const fetch = mockFetch({
            [PAGELIST]: () => pageReply([page(123, 1, 100000)]),
            [SEGMENT]: () => segmentReply(),
        });
        await resolveBarrage(BVID, 1);

        const segmentIndices = fetch.mock.calls.slice(1).map(([url]) => Number(url.searchParams.get('segment_index')));
        expect(segmentIndices).toEqual(Array.from({ length: 90 }, (_, index) => index + 1));
    });
});

describe('/player resources=bilibarrage2', () => {
    it('returns the player response shape with CORS and no-store headers', async () => {
        mockFetch({
            [PAGELIST]: () => pageReply([page(7)]),
            [SEGMENT]: () => segmentReply([danmaku({ text: 'hello', progress: 12000, mode: 1 })]),
        });
        const response = await worker.fetch(request('resources=bilibarrage2&id=' + BVID));

        expect(response.status).toBe(200);
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        const body = await response.json();
        expect(body).toMatchObject({
            code: 200, bv: BVID, p: '1',
            data: {
                TopBarrage: [], BottomBarrage: [],
                RollBarrage: [{ time: '12.00000', text: '<color=#FFFFFF>hello</color>' }],
            },
        });
    });

    it('retains the media redirect on the same route for normal video requests', async () => {
        const upstream = 'https://sample.bilivideo.com/demo.mp4';
        mockFetch({
            '/x/web-interface/view': () => Response.json({ code: 0, data: { cid: 123, duration: 99, title: 'Test video' } }),
            '/x/player/playurl': () => Response.json({ code: 0, data: { quality: 64, durl: [{ url: upstream }] } }),
        });
        const response = await worker.fetch(request('url=https://www.bilibili.com/video/' + BVID));

        expect(response.status).toBe(302);
        const redirect = new URL(response.headers.get('Location'));
        expect(redirect.origin).toBe(HOST);
        expect(redirect.pathname).toBe('/proxy');
        expect(redirect.searchParams.get('url')).toBe(upstream);
    });

    it('accepts separated and Udon-glued resource requests with valid page parameters', async () => {
        mockFetch({
            [PAGELIST]: () => pageReply([page(7), page(8, 2)]),
            [SEGMENT]: () => segmentReply([danmaku({ text: 'glued', progress: 1000, mode: 1 })]),
        });

        for (const [query, expectedPage] of [
            ['resources=bilibarrage2?id=' + BVID, '1'],
            ['resources=bilibarrage2' + BVID, '1'],
            ['resources=bilibarrage2' + BVID + '?p=2', '2'],
            ['resources=bilibarrage2&id=' + BVID + '&p=2', '2'],
        ]) {
            const response = await worker.fetch(request(query));
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({
                p: expectedPage,
                data: { RollBarrage: [{ time: '1.00000', text: '<color=#FFFFFF>glued</color>' }] },
            });
        }
    });

    it('returns player-friendly errors for invalid BV IDs and unknown resources', async () => {
        const fetch = mockFetch({});
        const invalid = await worker.fetch(request('resources=bilibarrage2&id=nope'));
        const unknown = await worker.fetch(request('resources=searchimage&id=' + BVID));

        expect(await invalid.json()).toEqual({ status: 'error', message: '无效的 BV 号' });
        expect(await unknown.json()).toEqual({ status: 'error', message: '不支持的 resources 类型' });
        expect(fetch).not.toHaveBeenCalled();
    });

    it('uses the requested page CID and declines a missing page before fetching segments', async () => {
        const fetch = mockFetch({
            [PAGELIST]: () => pageReply([page(111), page(222, 2)]),
            [SEGMENT]: () => segmentReply([danmaku({ text: 'P2', progress: 1000, mode: 1 })]),
        });
        const selected = await worker.fetch(request('resources=bilibarrage2&id=' + BVID + '&p=2'));
        expect(selected.status).toBe(200);
        expect(await selected.json()).toMatchObject({ p: '2', cid: 222 });
        expect(fetch.mock.calls[1][0].searchParams.get('oid')).toBe('222');

        fetch.mockClear();
        const missing = await worker.fetch(request('resources=bilibarrage2&id=' + BVID + '&p=3'));
        expect(missing.status).toBe(404);
        expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual([PAGELIST]);
    });

    it('returns official segment denial without switching sources', async () => {
        const fetch = mockFetch({
            [PAGELIST]: () => pageReply([page(123)]),
            [SEGMENT]: () => new Response(null, { status: 403 }),
        });
        const response = await worker.fetch(request('resources=bilibarrage2&id=' + BVID));

        expect(response.status).toBe(403);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(await response.json()).toEqual({ status: 'error', message: 'Bilibili 拒絕匿名請求' });
        expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual([PAGELIST, SEGMENT]);
    });
});
