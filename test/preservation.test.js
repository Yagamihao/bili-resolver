import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';

const origin = 'https://bili.example';
const bvid = 'BV13R1WzXEpc';
const cid = 43962074086;
const duration = 28402;
const media = 'https://upos-test.bilivideo.com/fixture-media.mp4';
const metadata = {
    cid,
    duration,
    title: 'Fixture track',
    pic: 'https://i0.hdslb.com/cover.jpg',
    owner: { name: 'Fixture author' },
};

function request(path, options) {
    return worker.fetch(new Request(new URL(path, origin), options), {});
}

function proxyPath(url) {
    return '/proxy?' + new URLSearchParams({ url });
}

function installPublicApiMock(playback) {
    const fetchMock = vi.fn((input, init) => {
        const url = new URL(input);
        expect(url.origin).toBe('https://api.bilibili.com');
        const headers = new Headers(init.headers);
        expect(headers.has('Cookie')).toBe(false);
        expect(headers.has('Authorization')).toBe(false);

        if (url.pathname === '/x/web-interface/view') {
            expect(url.searchParams.get('bvid')).toBe(bvid);
            return Response.json({ code: 0, data: metadata });
        }
        if (url.pathname === '/x/player/playurl') {
            expect(url.searchParams.get('bvid')).toBe(bvid);
            expect(url.searchParams.get('cid')).toBe(String(cid));
            return playback(url);
        }
        throw new Error('Unexpected public API request');
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe('Video resolver', () => {
    it('preserves public video metadata and the P1 identity through the JSON API', async () => {
        const upstream = installPublicApiMock(url => {
            expect(url.searchParams.get('qn')).toBe('64');
            return Response.json({ code: 0, data: { quality: 64, durl: [{ url: media }] } });
        });
        const response = await request('/api/video?text=' + bvid + '&qn=64');

        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body).toMatchObject({
            status: 'success',
            bvid,
            page: 1,
            cid,
            duration,
            title: metadata.title,
            pic: metadata.pic,
            author: metadata.owner.name,
            quality: 64,
            isLive: false,
        });

        const playable = new URL(body.playableUrl);
        const download = new URL(body.downloadUrl);
        expect(playable.origin).toBe(origin);
        expect(playable.pathname).toBe('/proxy');
        expect(playable.searchParams.get('url')).toBe(media);
        expect(playable.searchParams.has('dl')).toBe(false);
        expect(download.origin).toBe(origin);
        expect(download.pathname).toBe('/proxy');
        expect(download.searchParams.get('url')).toBe(media);
        expect(download.searchParams.get('dl')).toBe('1');
        expect(upstream).toHaveBeenCalledTimes(2);
    });

    it('rejects invalid video identifiers before contacting Bilibili', async () => {
        const upstream = vi.fn();
        vi.stubGlobal('fetch', upstream);

        const response = await request('/api/video?text=invalid-video');
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ status: 'error', message: '无效的 BV 号' });
        expect(upstream).not.toHaveBeenCalled();
    });

    it.each([[-404, 404], [-352, 403], [-403, 403], [-500, 502]])(
        'reports Bilibili code %s as HTTP %s and makes no alternate request',
        async (code, expectedStatus) => {
            const upstream = installPublicApiMock(() => Response.json({ code, message: 'fixture failure' }));
            const response = await request('/api/video?text=' + bvid);

            expect(response.status).toBe(expectedStatus);
            expect(await response.json()).toEqual({
                status: 'error', message: expect.any(String),
                diagnostic: { stage: 'playurl', httpStatus: 200, bilibiliCode: code,
                    failure: expectedStatus === 403 ? 'bilibili_access_denied' : 'bilibili_error' },
            });
            expect(upstream).toHaveBeenCalledTimes(2);
        },
    );

    it('resolves a fresh playback link for repeated requests and disables response caching', async () => {
        const firstMedia = 'https://upos-test.bilivideo.com/first-issued.mp4';
        const secondMedia = 'https://upos-test.bilivideo.com/second-issued.mp4';
        const outputs = [firstMedia, secondMedia];
        const upstream = installPublicApiMock(() => Response.json({
            code: 0,
            data: { quality: 64, durl: [{ url: outputs.shift() }] },
        }));

        for (const expectedMedia of [firstMedia, secondMedia]) {
            const response = await request('/api/video?text=' + bvid + '&qn=64');
            expect(response.status).toBe(200);
            expect(response.headers.get('Cache-Control')).toBe('no-store');
            const body = await response.json();
            expect(new URL(body.playableUrl).searchParams.get('url')).toBe(expectedMedia);
        }
        expect(upstream).toHaveBeenCalledTimes(4);
    });
});

describe('Live resolver', () => {
    it.each(['FLV', 'HLS'])('resolves the official public %s stream', async format => {
        const source = new URL('/live/channel.' + (format === 'HLS' ? 'm3u8' : 'flv'), media).href;
        const upstream = vi.fn(input => {
            const url = new URL(input);
            expect(url.origin).toBe('https://api.live.bilibili.com');
            if (url.pathname === '/room/v1/Room/get_info') {
                expect(url.searchParams.get('room_id')).toBe('12345');
                return Response.json({ code: 0, data: {
                    room_id: 12345,
                    live_status: 1,
                    title: 'Fixture public broadcast',
                    user_cover: metadata.pic,
                } });
            }
            expect(url.pathname).toBe('/room/v1/Room/playUrl');
            expect(url.searchParams.get('cid')).toBe('12345');
            return Response.json({ code: 0, data: { durl: [{ url: source }] } });
        });
        vi.stubGlobal('fetch', upstream);

        const response = await request('/api/live?room=https://live.bilibili.com/12345');
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body).toMatchObject({
            status: 'success',
            title: 'Fixture public broadcast',
            pic: metadata.pic,
            isLive: true,
            format,
        });
        expect(body.downloadUrl).toBe(body.playableUrl);
        const playable = new URL(body.playableUrl);
        expect(playable.origin).toBe(origin);
        expect(playable.pathname).toBe('/proxy');
        expect(playable.searchParams.get('url')).toBe(source);
        expect(upstream).toHaveBeenCalledTimes(2);
    });
});

describe('Media proxy', () => {
    it('rejects an off-domain target before contacting the network', async () => {
        const upstream = vi.fn();
        vi.stubGlobal('fetch', upstream);

        const response = await request(proxyPath('https://upos.bilivideo.com.example/fixture.mp4'));
        expect(response.status).toBe(403);
        expect(upstream).not.toHaveBeenCalled();
    });

    it('passes a large seek range and copies the media response headers and body', async () => {
        const range = 'bytes=2192240448-2192240449';
        const contentRange = 'bytes 2192240448-2192240449/3000000000';
        const upstream = vi.fn((url, init) => {
            expect(String(url)).toBe(media);
            expect(new Headers(init.headers).get('Range')).toBe(range);
            return new Response(new Uint8Array([21, 42]), {
                status: 206,
                headers: {
                    'Content-Type': 'video/mp4',
                    'Accept-Ranges': 'bytes',
                    'Content-Length': '2',
                    'Content-Range': contentRange,
                },
            });
        });
        vi.stubGlobal('fetch', upstream);

        const response = await request(proxyPath(media), { headers: { Range: range } });
        expect(response.status).toBe(206);
        expect(response.headers.get('Content-Type')).toBe('video/mp4');
        expect(response.headers.get('Content-Range')).toBe(contentRange);
        expect(response.headers.get('Accept-Ranges')).toBe('bytes');
        expect(response.headers.get('Content-Length')).toBe('2');
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([21, 42]));
        expect(upstream).toHaveBeenCalledTimes(1);
    });

    it('rewrites relative and absolute HLS segments through the same Worker', async () => {
        const playlist = 'https://upos-test.bilivideo.com/live/main.m3u8';
        const absoluteSegment = 'https://upos-test.bilivideo.cn/segments/second.ts';
        const upstream = vi.fn(url => {
            expect(String(url)).toBe(playlist);
            return new Response('#EXTM3U\n#EXTINF:5,\nfirst.ts\n#EXTINF:5,\n' + absoluteSegment + '\n', {
                headers: { 'Content-Type': 'application/x-mpegurl' },
            });
        });
        vi.stubGlobal('fetch', upstream);

        const response = await request(proxyPath(playlist));
        expect(response.status).toBe(200);
        expect(response.headers.get('Content-Type')).toBe('application/vnd.apple.mpegurl');
        const body = await response.text();
        expect(body.startsWith('#EXTM3U')).toBe(true);
        const links = body.split('\n').filter(line => line && !line.startsWith('#')).map(line => new URL(line));
        expect(links.map(link => link.origin + link.pathname)).toEqual([origin + '/proxy', origin + '/proxy']);
        expect(links.map(link => link.searchParams.get('url'))).toEqual([
            new URL('first.ts', playlist).href,
            absoluteSegment,
        ]);
        expect(upstream).toHaveBeenCalledTimes(1);
    });

    it('rejects an absent media URL without calling the network', async () => {
        const upstream = vi.fn();
        vi.stubGlobal('fetch', upstream);

        const response = await request('/proxy');
        expect(response.status).toBe(400);
        expect(upstream).not.toHaveBeenCalled();
    });
});
