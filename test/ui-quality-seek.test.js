import { describe, expect, it } from 'vitest';
import worker from '../index.js';

describe('Browser quality and playback controls', () => {
    it('offers 1080P+, 1080P, 720P and 480P requests', async () => {
        const response = await worker.fetch(new Request('https://bili.example/'), {});
        expect(response.status).toBe(200);
        const html = await response.text();

        const select = html.match(/<select\b[^>]*id="videoQn"[^>]*>[\s\S]*?<\/select>/)?.[0];
        expect(select).toBeDefined();
        expect(select).toMatch(/<option value="116">1080P\+<\/option>/);
        expect(select).toMatch(/<option value="80" selected>1080P<\/option>/);
        expect(select).toMatch(/<option value="64">720P<\/option>/);
        expect(select).toMatch(/<option value="32">480P<\/option>/);
    });

    it('provides inline native video controls for playback and seeking', async () => {
        const response = await worker.fetch(new Request('https://bili.example/'), {});
        const html = await response.text();
        expect(html).toMatch(/<video\b[^>]+id="inlineVideo"[^>]*\bcontrols\b[^>]*\bplaysinline\b/);
    });
});
