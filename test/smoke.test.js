import { describe, expect, it } from 'vitest';
import worker from '../index.js';

const origin = 'https://bili.example';

describe('Worker public entry points', () => {
    it('reports only a version without caching the response', async () => {
        const response = await worker.fetch(new Request(origin + '/v'), {});
        expect(response.status).toBe(200);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(await response.json()).toEqual({ version: expect.stringMatching(/^\d{8}-\d{3}$/) });
    });

    it('returns the browser page at the root', async () => {
        const response = await worker.fetch(new Request(origin), {});
        expect(response.status).toBe(200);
        expect(response.headers.get('Content-Type')).toContain('text/html');
        expect(await response.text()).toContain('<!DOCTYPE html>');
    });

    it('returns 404 for an unknown public route', async () => {
        const response = await worker.fetch(new Request(origin + '/unknown-resource'), {});
        expect(response.status).toBe(404);
    });
});
