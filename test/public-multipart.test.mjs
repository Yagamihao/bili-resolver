import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Run from the repository root with npm run test:multipart.
// Alternatively set BILI_WORKER_PATH to the patched index.js. All networking is mocked.
const workerPath = process.env.BILI_WORKER_PATH || resolve('index.js');
const { default: worker } = await import(pathToFileURL(workerPath).href);
const bvid = 'BV1aB2cD3eF4';
const workerHost = 'https://worker.example';
const apiOrigin = 'https://api.bilibili.com';
const pages = [
    { page: 2, cid: 2002, part: 'Track two', duration: 262 },
    { page: 1, cid: 1001, part: 'Track one', duration: 28402 },
    { page: 3, cid: 3003, part: 'Track three', duration: 203 },
];

function fixture(t, options = {}) {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (input, init) => {
        const url = new URL(input);
        calls.push({ url, init });
        if (['mock-cdn.bilivideo.com','upos-hz-mirrorakam.akamaized.net'].includes(url.hostname)) {
            assert.equal(init.redirect, 'manual');
            assert.equal(new Headers(init.headers).get('Cookie'), null);
            if (options.mediaResponse) return options.mediaResponse(url, init);
            return new Response('fake media', {
                status: 206,
                headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-9/100' },
            });
        }
        assert.equal(url.origin, apiOrigin, 'unexpected external transport');
        assert.equal(init.redirect, 'manual');
        const requestHeaders = new Headers(init.headers);
        assert.equal(requestHeaders.get('Cookie'), null);
        assert.equal(requestHeaders.get('Authorization'), null);
        assert.equal(requestHeaders.get('Referer'), 'https://www.bilibili.com/video/' + bvid + '/');
        if (options.apiResponse) { const override = options.apiResponse(url); if (override) return override; }
        switch (url.pathname) {
            case '/x/web-interface/view':
                return Response.json({ code: 0, data: { cid: 1001, title: 'Full video', duration: 28402, rights: { pay: options.pay ?? 0 } } });
            case '/x/player/pagelist':
                return Response.json(options.pageResult ?? { code: 0, data: pages });
            case '/x/player/playurl':
                assert.equal(url.searchParams.get('platform'), 'html5');
                assert.equal(url.searchParams.get('fnval'), '1');
                assert.equal(url.searchParams.get('w_rid'), null);
                if (options.playResult) return options.playResult;
                return Response.json({
                    code: 0,
                    data: {
                        quality: Number(url.searchParams.get('qn')),
                        durl: [{ url: 'https://mock-cdn.bilivideo.com/' + url.searchParams.get('cid') + '.mp4' }],
                    },
                });
            default:
                assert.fail('Unexpected API path ' + url.pathname);
        }
    });
    return calls;
}

function request(path, init) {
    return worker.fetch(new Request(new URL(path, workerHost), init));
}

function videoRequests(calls) {
    return calls.filter(({ url }) => /\/playurl$/.test(url.pathname)).map(({ url }) => url);
}

async function assertRedirect(response, expectedCid, qn, calls) {
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const location = new URL(response.headers.get('Location'));
    assert.equal(location.origin, workerHost);
    assert.equal(location.pathname, '/proxy');
    assert.equal(new URL(location.searchParams.get('url')).pathname, '/' + expectedCid + '.mp4');
    const requests = videoRequests(calls);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].searchParams.get('cid'), String(expectedCid));
    assert.equal(requests[0].searchParams.get('qn'), String(qn));
    return location;
}

test('legacy request keeps default P1 and default quality without an extra page-list lookup', async t => {
    const calls = fixture(t);
    await assertRedirect(await request('/player/?url=' + bvid), 1001, 116, calls);
    assert.equal(calls.some(({ url }) => url.pathname === '/x/player/pagelist'), false);
});

test('P2 uses authoritative page number and validated CID regardless of array order', async t => {
    const calls = fixture(t);
    const result = await request('/player/?url=' + bvid + '&p=2&cid=2002&qn=64');
    const location = await assertRedirect(result, 2002, 64, calls);
    const pageCall = calls.find(({ url }) => url.pathname === '/x/player/pagelist');
    assert.equal(pageCall.url.searchParams.get('bvid'), bvid);
    assert.equal(location.searchParams.get('name'), 'Track two');
    const response = await request(location, { headers: { Range: 'bytes=0-9' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Type'), 'video/mp4');
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-9/100');
    assert.equal(calls.at(-1).init.headers.get('Range'), 'bytes=0-9');
});

test('CID-only selects its exact page, never a user-supplied unchecked media key', async t => {
    const calls = fixture(t);
    await assertRedirect(await request('/player?url=' + bvid + '&cid=3003'), 3003, 116, calls);
});

test('an encoded Bilibili URL provides its page to both playback and metadata routes', async t => {
    const calls = fixture(t);
    const source = encodeURIComponent('https://www.bilibili.com/video/' + bvid + '?p=2&cid=2002');
    await assertRedirect(await request('/player/?url=' + source), 2002, 116, calls);
    const metadata = await request('/api/video?text=' + source);
    assert.equal(metadata.status, 200);
    const body = await metadata.json();
    assert.equal(body.status, 'success');
    assert.equal(body.page, 2);
    assert.equal(body.cid, 2002);
    assert.equal(body.title, 'Track two');
    assert.equal(body.duration, 262);
});

test('browser BV shortcut stays a web redirect and retains the selected part', async t => {
    const calls = fixture(t);
    const response = await request('/' + bvid + '?p=2&cid=2002');
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const location = new URL(response.headers.get('Location'));
    assert.equal(location.pathname, '/');
    const displaySource = new URL(location.searchParams.get('text'));
    assert.equal(displaySource.searchParams.get('p'), '2');
    assert.equal(displaySource.searchParams.get('cid'), '2002');
    assert.equal(calls.length, 0);
});

test('sequential selections for the same BV do not share CID or media target', async t => {
    const calls = fixture(t);
    const first = await request('/player?url=' + bvid + '&p=2');
    const next = await request('/player?url=' + bvid + '&p=3');
    assert.notEqual(first.headers.get('Location'), next.headers.get('Location'));
    assert.deepEqual(videoRequests(calls).map(url => url.searchParams.get('cid')), ['2002', '3003']);
    assert.equal(first.headers.get('Cache-Control'), 'no-store');
    assert.equal(next.headers.get('Cache-Control'), 'no-store');
});

test('mismatched, out-of-range and unknown qualifiers do not select or redirect to P1', async t => {
    const calls = fixture(t);
    for (const [suffix, status] of [['p=2&cid=1001', 400], ['p=9999', 404], ['cid=9999', 404]]) {
        const response = await request('/player/?url=' + bvid + '&' + suffix);
        assert.equal(response.status, status);
        assert.equal(response.headers.get('Location'), null);
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
        assert.equal((await response.json()).status, 'error');
    }
    assert.deepEqual(videoRequests(calls), []);
});

test('malformed, duplicate, conflicting or unsafe selectors fail before resolving', async t => {
    const calls = fixture(t);
    const nested = encodeURIComponent('https://www.bilibili.com/video/' + bvid + '?p=2');
    for (const path of [
        '/player?url=' + bvid + '&p=0',
        '/player?url=' + bvid + '&p=1.2',
        '/player?url=' + bvid + '&p=1e2',
        '/player?url=' + bvid + '&p=1&p=2',
        '/player?url=' + bvid + '&cid=9007199254740992',
        '/player?url=' + nested + '&p=3',
        '/api/video?text=' + bvid + '&cid=',
    ]) {
        const response = await request(path);
        assert.equal(response.status, 400);
        assert.equal(response.headers.get('Location'), null);
    }
    assert.equal(calls.length, 0);
});

test('invalid public pagelist response does not issue a media request', async t => {
    const calls = fixture(t, { pageResult: { code: 0, data: null } });
    const response = await request('/player?url=' + bvid + '&p=2');
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('Location'), null);
    assert.deepEqual(videoRequests(calls), []);
});

test('existing paid-video rejection applies before any explicit part lookup', async t => {
    const calls = fixture(t, { pay: 1 });
    const response = await request('/player?url=' + bvid + '&p=2');
    assert.equal(response.headers.get('Location'), null);
    assert.equal((await response.json()).status, 'error');
    assert.equal(calls.some(({ url }) => url.pathname === '/x/player/pagelist'), false);
    assert.deepEqual(videoRequests(calls), []);
});

test('metadata returns the original duration for P1 and the selected duration for P3', async t => {
    fixture(t);
    const defaultMetadata = await (await request('/api/video?text=' + bvid)).json();
    assert.equal(defaultMetadata.title, 'Full video');
    assert.equal(defaultMetadata.duration, 28402);
    const selectedMetadata = await (await request('/api/video?text=' + bvid + '&p=3')).json();
    assert.equal(selectedMetadata.duration, 203);
});

test('a public pagelist row with invalid duration is rejected before requesting media', async t => {
    const calls = fixture(t, { pageResult: { code: 0, data: [{ ...pages[0], duration: 0 }] } });
    const response = await request('/player?url=' + bvid + '&p=2&cid=2002');
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('Location'), null);
    assert.deepEqual(videoRequests(calls), []);
});

test('HTTP and JSON access or risk denial stop at the first official API response', async t => {
    let responseFactory = () => new Response('denied', { status: 412 });
    const calls = fixture(t, { apiResponse: () => responseFactory() });
    const first = await request('/player/?url=' + bvid + '&p=2');
    assert.equal(first.status, 412);
    assert.equal(first.headers.get('Location'), null);
    assert.equal(calls.length, 1);
    responseFactory = () => Response.json({ code: -352, message: 'denied' });
    const second = await request('/api/video?text=' + bvid + '&p=2');
    assert.equal(second.status, 403);
    assert.equal(calls.length, 2);
    assert.deepEqual(videoRequests(calls), []);
});

test('refuses split or unofficial-origin media URLs returned by playurl', async t => {
    const calls = fixture(t, { playResult: Response.json({ code: 0, data: { durl: [{ url: 'https://example.invalid/not-bili.mp4' }] } }) });
    const response = await request('/player/?url=' + bvid);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('Location'), null);
    assert.equal(videoRequests(calls).length, 1);
});

test('proxy validates target host before fetch and stops at an unsafe redirect', async t => {
    const calls = fixture(t, { mediaResponse: () => new Response(null, {
        status: 302, headers: { Location: 'https://example.invalid/content.mp4' },
    }) });
    const proxy = source => '/proxy?url=' + encodeURIComponent(source);
    for (const target of [
        'https://mock-cdn.bilivideo.com.example.invalid/asset.mp4',
        'http://mock-cdn.bilivideo.com/asset.mp4',
        'https://unrelated.akamaized.net/asset.mp4',
        'https://mock-cdn.bilivideo.com:9443/asset.mp4',
    ]) {
        assert.equal((await request(proxy(target))).status, 403);
    }
    assert.equal(calls.length, 0);
    const response = await request(proxy('https://mock-cdn.bilivideo.com/asset.mp4'));
    assert.equal(response.status, 403);
    assert.equal(calls.length, 1);
    assert.equal(response.headers.get('Location'), null);
});

test('a trusted relative redirect retains byte Range above the signed 32-bit limit', async t => {
    const calls = fixture(t, { mediaResponse: url => url.pathname === '/redirect'
        ? new Response(null, { status: 307, headers: { Location: '/media.mp4' } })
        : new Response('range', { status: 206, headers: {
            'Content-Type': 'video/mp4', 'Content-Range': 'bytes 2500000000-2500000004/3932667042', 'Accept-Ranges': 'bytes',
        } }) });
    const proxy = '/proxy?url=' + encodeURIComponent('https://upos-hz-mirrorakam.akamaized.net/redirect');
    const response = await request(proxy, { headers: { Range: 'bytes=2500000000-2500000004', Cookie: 'test=ignore' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 2500000000-2500000004/3932667042');
    assert.equal(await response.text(), 'range');
    assert.equal(calls.length, 2);
    assert.ok(calls.every(call => call.init.headers.get('Range') === 'bytes=2500000000-2500000004'));
});

test('proxy surfaces an upstream denied range without retrying', async t => {
    const calls = fixture(t, { mediaResponse: () => new Response('denied', { status: 403 }) });
    const response = await request('/proxy?url=' + encodeURIComponent('https://mock-cdn.bilivideo.com/media.mp4'));
    assert.equal(response.status, 403);
    assert.equal(calls.length, 1);
});

test('proxy rejects non-media HTML response and retains HEAD semantics', async t => {
    const calls = fixture(t, { mediaResponse: (url, init) => url.pathname === '/wrong'
        ? new Response('<html>not media</html>', { headers: { 'Content-Type': 'text/html' } })
        : new Response(null, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '100' } }) });
    const proxy = path => '/proxy?url=' + encodeURIComponent('https://mock-cdn.bilivideo.com' + path);
    assert.equal((await request(proxy('/wrong'))).status, 502);
    const response = await request(proxy('/media.mp4'), { method: 'HEAD' });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '');
    assert.equal(response.headers.get('Content-Length'), '100');
    assert.equal(calls.at(-1).init.method, 'HEAD');
    assert.equal((await request(proxy('/media.mp4'), { method: 'POST' })).status, 405);
    assert.equal(calls.length, 2);
});

test('/v exposes version only and landing loads no external scripts or styles', async () => {
    const version = await (await request('/v')).json();
    assert.deepEqual(Object.keys(version), ['version']);
    const html = await (await request('/')).text();
    assert.doesNotMatch(html, /<(?:script|link)[^>]+(?:src|href)="https?:/i);
});

test('anonymous live lookup only uses the official live API and proxies the selected media', async t => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (input, init) => {
        const url = new URL(input);
        calls.push(url);
        assert.equal(url.origin, 'https://api.live.bilibili.com');
        assert.equal(init.redirect, 'manual');
        assert.equal(new Headers(init.headers).get('Cookie'), null);
        if (url.pathname.endsWith('/get_info')) {
            return Response.json({ code: 0, data: { title: 'Live', room_id: 42, live_status: 1 } });
        }
        assert.equal(url.pathname, '/room/v1/Room/playUrl');
        assert.equal(url.searchParams.get('cid'), '42');
        return Response.json({ code: 0, data: { durl: [{ url: 'https://mock-cdn.bilivideo.com/live.m3u8' }] } });
    });
    const response = await request('/live/42');
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const location = new URL(response.headers.get('Location'));
    assert.equal(location.origin, workerHost);
    assert.equal(new URL(location.searchParams.get('url')).pathname, '/live.m3u8');
    assert.equal(calls.length, 2);
});

test('HLS child playlist and map links stay behind the same validated proxy', async t => {
    let contents = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\nsegment.ts\n';
    fixture(t, { mediaResponse: () => new Response(contents, {
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
    }) });
    const proxy = '/proxy?url=' + encodeURIComponent('https://mock-cdn.bilivideo.com/live/list.m3u8');
    const response = await request(proxy);
    assert.equal(response.status, 200);
    const lines = (await response.text()).split('\n');
    const map = new URL(lines[1].match(/URI="([^"]+)"/)[1]);
    const segment = new URL(lines[2]);
    assert.equal(map.pathname, '/proxy');
    assert.equal(segment.pathname, '/proxy');
    assert.equal(map.searchParams.get('url'), 'https://mock-cdn.bilivideo.com/live/init.mp4');
    assert.equal(segment.searchParams.get('url'), 'https://mock-cdn.bilivideo.com/live/segment.ts');
    contents = '#EXTM3U\nhttps://unrelated.example/segment.ts\n';
    assert.equal((await request(proxy)).status, 403);
});

test('invalid or split VOD reply does not masquerade as a complete recording', async t => {
    fixture(t, { playResult: Response.json({ code: 0, data: { durl: [
        { url: 'https://mock-cdn.bilivideo.com/a.mp4' }, { url: 'https://mock-cdn.bilivideo.com/b.mp4' },
    ] } }) });
    const response = await request('/player?url=' + bvid + '&p=2');
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('Location'), null);
});

test('redirect loops terminate without falling back to another CDN', async t => {
    const calls = fixture(t, { mediaResponse: () => new Response(null, {
        status: 302, headers: { Location: '/loop.mp4' },
    }) });
    const response = await request('/proxy?url=' + encodeURIComponent('https://mock-cdn.bilivideo.com/loop.mp4'));
    assert.equal(response.status, 502);
    assert.equal(calls.length, 4);
});
