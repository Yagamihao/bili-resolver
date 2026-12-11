import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DirectRelayStore, handleDirectRelayRequest } from '../direct-relay.mjs';

const origin = 'https://worker.example.test';
const host = 'approved-media.example.test';
const firstTime = Date.UTC(2026, 11, 10, 12, 0);
const token = 'fixture-admin-token';
const media = 'https://' + host + '/video/one.mp4?cid=111&signature=fixture-secret';
const baseTrack = { contentId: 'bili:BV13R1WzXEpc:111', title: '夜間測試', page: 4, mediaUrl: media };
const headers = { Authorization: 'Bearer ' + token };

function fixture(t, settings = {}, legacy = null) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  if (legacy) {
    db.exec(`
      CREATE TABLE direct_slots (
        slot_id INTEGER PRIMARY KEY,
        content_id TEXT NOT NULL UNIQUE,
        locator TEXT NOT NULL,
        media_url TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        title TEXT,
        part_page INTEGER
      )
    `);
    db.prepare('INSERT INTO direct_slots VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      0, baseTrack.contentId, legacy.locator, legacy.url, firstTime + 120_000, baseTrack.title, baseTrack.page);
  }
  const sql = {
    exec(query, ...bindings) {
      if (!bindings.length && !/^\s*SELECT\b/i.test(query)) return db.exec(query);
      const statement = db.prepare(query);
      if (!/^\s*SELECT\b/i.test(query)) return statement.run(...bindings);
      return {
        toArray: () => statement.all(...bindings),
        one() {
          const rows = statement.all(...bindings);
          assert.equal(rows.length, 1);
          return rows[0];
        },
      };
    },
  };
  const ctx = {
    storage: {
      sql,
      transactionSync(callback) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = callback();
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
  };
  let time = firstTime;
  let probe = () => mp4();
  const probes = [];
  const storageRequests = [];
  let store;
  const env = {
    DIRECT_RELAY_ENABLED: 'true',
    DIRECT_RELAY_MEDIA_HOST: host,
    DIRECT_RELAY_ROTATABLE_QUERY_KEYS: 'signature,deadline',
    DIRECT_RELAY_ADMIN_TOKEN: token,
    DIRECT_RELAY_STORE: {
      idFromName(name) {
        assert.equal(name, 'beach-direct-relay-v1');
        return name;
      },
      get(id) {
        assert.equal(id, 'beach-direct-relay-v1');
        return { fetch(request) {
          assert.equal(request.headers.has('Authorization'), false);
          storageRequests.push({ path: new URL(request.url).pathname, method: request.method });
          return store.fetch(request);
        }};
      },
    },
    ...settings,
  };
  function restart() {
    store = new DirectRelayStore(ctx, env, {
      now: () => time,
      async fetchImpl(url, init) {
        assert.equal(new URL(url).hostname, env.DIRECT_RELAY_MEDIA_HOST);
        assert.equal(init.method, 'HEAD');
        assert.equal(init.redirect, 'manual');
        assert.equal(init.cache, 'no-store');
        assert.deepEqual(init.headers, { Accept: 'video/mp4' });
        assert.ok(init.signal instanceof AbortSignal);
        probes.push(url);
        return await probe(url, init);
      },
    });
  }
  function request(path, init) {
    return handleDirectRelayRequest(new Request(origin + path, init), env);
  }
  restart();
  return {
    env, probes, storageRequests, restart, request,
    now: () => time,
    advance(milliseconds = 2000) { time += milliseconds; },
    respond(handler) { probe = handler; },
    put(slotId, changes = {}, requestHeaders = headers) {
      return request('/direct/slots/' + slotId, {
        method: 'PUT',
        headers: requestHeaders,
        body: JSON.stringify({ ...baseTrack, expiresAt: new Date(time + 120_000).toISOString(), ...changes }),
      });
    },
  };
}

function mp4(responseHeaders = {}, status = 200) {
  return new Response(null, {
    status,
    headers: { 'Content-Type': 'video/mp4', 'Content-Length': '64000', ...responseHeaders },
  });
}

async function rejects(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.has('Location'), false);
  assert.deepEqual(await response.json(), { schemaVersion: 1, error: code });
}

async function expectRedirect(response, target) {
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), target);
  assert.equal(response.headers.get('Content-Length'), '0');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.body, null);
  assert.equal(await response.text(), '');
}

test('feature requires explicit opt-in and leaves legacy and prior playlist routes out of the module', async t => {
  const client = fixture(t, { DIRECT_RELAY_ENABLED: undefined });
  for (const path of ['/player/?url=foo', '/api/video', '/proxy?url=fixture', '/v', '/playlist/slot/1', '/playlist/list']) {
    assert.equal(await client.request(path), null);
  }
  await rejects(await client.request('/play/0.mp4'), 503, 'relay_disabled');
  await rejects(await client.request('/state/0'), 503, 'relay_disabled');
  await rejects(await client.put(0), 503, 'relay_disabled');
  assert.equal(client.probes.length, 0);
  assert.equal(client.storageRequests.length, 0);
});

test('admin requests authenticate before storage and never forward the token', async t => {
  const client = fixture(t);
  const noToken = await client.put(0, {}, {});
  assert.equal(noToken.headers.get('WWW-Authenticate'), 'Bearer');
  await rejects(noToken, 401, 'unauthorised');
  await rejects(await client.put(0, {}, { Authorization: 'Bearer ' + token + 'x' }), 401, 'unauthorised');
  const wrongVerb = await client.request('/direct/slots/0', { method: 'POST' });
  assert.equal(wrongVerb.headers.get('Allow'), 'PUT');
  await rejects(wrongVerb, 405, 'method_not_allowed');
  delete client.env.DIRECT_RELAY_ADMIN_TOKEN;
  await rejects(await client.put(0), 503, 'admin_not_configured');
  assert.equal(client.storageRequests.length, 0);
  assert.equal(client.probes.length, 0);
  client.env.DIRECT_RELAY_ADMIN_TOKEN = token;
  assert.equal((await client.put(0)).status, 200);
  assert.deepEqual(client.storageRequests, [{ path: '/direct/slots/0', method: 'PUT' }]);
  assert.deepEqual(client.probes, [media]);
});

test('GET and HEAD issue the exact authorised empty redirect and never fetch media themselves', async t => {
  const client = fixture(t);
  const put = await client.put(0);
  assert.equal(put.status, 200);
  const expectedState = {
    schemaVersion: 1, slotId: 0, status: 'PREPARED', ready: true, contentId: baseTrack.contentId,
    title: baseTrack.title, page: baseTrack.page, expiresAt: new Date(firstTime + 120_000).toISOString(),
  };
  assert.deepEqual(await put.json(), expectedState);
  client.respond(() => assert.fail('playback routes must never contact the origin'));
  for (const method of ['GET', 'HEAD']) {
    await expectRedirect(await client.request('/play/0.mp4?url=https://ignored.example/', {
      method, headers: { Range: 'bytes=24576-28671' },
    }), media);
  }
  const state = await client.request('/state/0');
  const catalog = await client.request('/direct/catalog');
  assert.equal(state.headers.get('Cache-Control'), 'no-store');
  assert.equal(catalog.headers.get('Cache-Control'), 'no-store');
  assert.ok(!(await state.clone().text()).includes('fixture-secret'));
  assert.ok(!(await catalog.clone().text()).includes('fixture-secret'));
  assert.deepEqual(await state.json(), expectedState);
  assert.deepEqual(await catalog.json(), { schemaVersion: 1, slotCapacity: 500, slots: [expectedState] });
  assert.equal(client.probes.length, 1);
});

test('unassigned routes, invalid slot numbers, extensions, methods and HEAD errors are bounded', async t => {
  const client = fixture(t);
  for (const slot of ['-1', '00', '500', '1.5', 'x', '1000']) {
    await rejects(await client.request('/play/' + slot + '.mp4'), 404, 'invalid_slot');
    await rejects(await client.request('/state/' + slot), 404, 'invalid_slot');
  }
  await rejects(await client.request('/play/0.MP4'), 404, 'invalid_slot');
  await rejects(await client.request('/state/0', { method: 'POST' }), 405, 'method_not_allowed');
  await rejects(await client.request('/play/0.mp4'), 404, 'slot_unassigned');
  const head = await client.request('/play/0.mp4', { method: 'HEAD' });
  assert.equal(head.status, 404);
  assert.equal(head.body, null);
  assert.equal((await (await client.request('/state/0')).json()).status, 'UNASSIGNED');
  assert.deepEqual((await (await client.request('/direct/catalog')).json()).slots, []);
});

test('rotation allows explicitly authorised signature keys while pinning path, stable query and content after restart', async t => {
  const client = fixture(t);
  assert.equal((await client.put(499)).status, 200);
  client.restart();
  client.advance();
  const rotated = media.replace('fixture-secret', 'second-signature');
  assert.equal((await client.put(499, { mediaUrl: rotated, title: undefined, page: undefined })).status, 200);
  const state = await (await client.request('/state/499')).json();
  assert.equal(state.title, baseTrack.title);
  assert.equal(state.page, baseTrack.page);
  await expectRedirect(await client.request('/play/499.mp4'), rotated);
  client.advance(120_000);
  await rejects(await client.request('/play/499.mp4'), 410, 'slot_expired');
  await rejects(await client.put(499, { mediaUrl: rotated.replace('one.mp4', 'two.mp4') }), 409, 'slot_identity_conflict');
  await rejects(await client.put(499, { mediaUrl: rotated.replace('cid=111', 'cid=112') }), 409, 'slot_identity_conflict');
  await rejects(await client.put(499, { contentId: 'different-content' }), 409, 'slot_identity_conflict');
  await rejects(await client.put(498), 409, 'content_already_assigned');
  assert.equal(client.probes.length, 2);
  const renew = await client.put(499, { mediaUrl: rotated });
  assert.equal(renew.status, 200);
  await expectRedirect(await client.request('/play/499.mp4'), rotated);
});

test('unconfigured query allowlist treats all query fields as part of locator identity', async t => {
  const client = fixture(t, { DIRECT_RELAY_ROTATABLE_QUERY_KEYS: undefined });
  assert.equal((await client.put(1)).status, 200);
  client.advance();
  await rejects(await client.put(1, { mediaUrl: media.replace('fixture-secret', 'wrong-rotation') }), 409, 'slot_identity_conflict');
  assert.equal(client.probes.length, 1);
});

test('identity preserves literal stable query encoding and order, ignoring only configured raw names', async t => {
  const client = fixture(t);
  const base = 'https://' + host + '/video/one.mp4?';
  const first = base + 'quality=720&cid=111&signature=original';
  assert.equal((await client.put(0, { mediaUrl: first })).status, 200);
  client.advance();
  for (const mediaUrl of [
    base + 'quality=%37%32%30&cid=111&signature=rotated',
    base + 'cid=111&quality=720&signature=rotated',
    base + 'quality=720&cid=111&%73ignature=rotated',
  ]) {
    await rejects(await client.put(0, { mediaUrl }), 409, 'slot_identity_conflict');
    await expectRedirect(await client.request('/play/0.mp4'), first);
  }
  assert.equal(client.probes.length, 1);
  const renewed = base + 'signature=rotated&quality=720&cid=111';
  assert.equal((await client.put(0, { mediaUrl: renewed })).status, 200);
  await expectRedirect(await client.request('/play/0.mp4'), renewed);
});

test('renewal checks full media length, using total from a valid 206 HEAD', async t => {
  const client = fixture(t);
  assert.equal((await client.put(0)).status, 200);
  client.restart();
  const rotated = media.replace('fixture-secret', 'rotation-for-length');
  const headRange = total => mp4({
    'Content-Length': '4096',
    'Content-Range': 'bytes 4096-8191/' + total,
  }, 206);
  for (const response of [mp4({ 'Content-Length': '65000' }), headRange(65000)]) {
    client.advance();
    client.respond(() => response);
    await rejects(await client.put(0, { mediaUrl: rotated }), 409, 'media_identity_mismatch');
    await expectRedirect(await client.request('/play/0.mp4'), media);
  }
  client.advance();
  client.respond(() => headRange(64000));
  assert.equal((await client.put(0, { mediaUrl: rotated })).status, 200);
  await expectRedirect(await client.request('/play/0.mp4'), rotated);
});

test('a later strong ETag is pinned and cannot be changed, weakened or removed', async t => {
  const client = fixture(t);
  client.respond(() => mp4({ ETag: 'W/"fixture-original"' }));
  assert.equal((await client.put(0)).status, 200);
  const rotated = media.replace('fixture-secret', 'strong-signature');
  client.advance();
  client.respond(() => mp4({ ETag: '"fixture-original"' }));
  assert.equal((await client.put(0, { mediaUrl: rotated })).status, 200);

  client.restart();
  const renewed = media.replace('fixture-secret', 'last-signature');
  for (const etag of [null, 'W/"fixture-original"', '"changed"', '"fixture-original", "duplicate"']) {
    client.advance();
    client.respond(() => mp4(etag === null ? {} : { ETag: etag }));
    await rejects(await client.put(0, { mediaUrl: renewed }), 409, 'media_identity_mismatch');
    await expectRedirect(await client.request('/play/0.mp4'), rotated);
  }
  client.advance();
  client.respond(() => mp4({ ETag: '"fixture-original"' }));
  const success = await client.put(0, { mediaUrl: renewed });
  assert.equal(success.status, 200);
  assert.ok(!(await success.text()).includes('fixture-original'));
  await expectRedirect(await client.request('/play/0.mp4'), renewed);
});

test('old SQLite rows retain playback, reject raw locator changes and pin metadata on first valid renewal', async t => {
  const base = 'https://' + host + '/video/one.mp4?';
  const url = base + 'quality=720&cid=111&signature=before-migration';
  const client = fixture(t, {}, { url, locator: base + 'cid=111&quality=720' });
  await expectRedirect(await client.request('/play/0.mp4'), url);
  await rejects(await client.put(0, { mediaUrl: base + 'cid=111&quality=720&signature=changed' }),
    409, 'slot_identity_conflict');
  assert.equal(client.probes.length, 0);

  const renewed = base + 'quality=720&cid=111&signature=after-migration';
  client.respond(() => mp4({ ETag: '"fixture-migration"' }));
  assert.equal((await client.put(0, { mediaUrl: renewed })).status, 200);
  client.restart();
  await expectRedirect(await client.request('/play/0.mp4'), renewed);
  client.advance();
  client.respond(() => mp4({ 'Content-Length': '65000', ETag: '"fixture-migration"' }));
  await rejects(await client.put(0, { mediaUrl: url }), 409, 'media_identity_mismatch');
  await expectRedirect(await client.request('/play/0.mp4'), renewed);
});

test('valid provider deadline shortens relay expiry and redirects stop at the exact boundary', async t => {
  const client = fixture(t);
  const deadline = String(firstTime / 1000 + 75);
  const target = media + '&deadline=' + deadline;
  const setup = await client.put(0, { mediaUrl: target });
  assert.equal(setup.status, 200);
  assert.equal((await setup.json()).expiresAt, new Date(firstTime + 15_000).toISOString());
  client.advance(14_999);
  await expectRedirect(await client.request('/play/0.mp4'), target);
  client.advance(1);
  await rejects(await client.request('/play/0.mp4'), 410, 'slot_expired');
  const state = await (await client.request('/state/0')).json();
  assert.equal(state.status, 'EXPIRED');
  assert.equal(state.ready, false);
  await rejects(await client.put(0, { mediaUrl: target }), 400, 'media_deadline_too_close');
  assert.equal(client.probes.length, 1);
});

test('invalid and out-of-window expiry values never reach the media origin', async t => {
  const client = fixture(t);
  for (const expiresAt of ['never', 123, '2026-12-10T12:30:00Z', '2026-12-10T12:00:09Z', '2026-12-10T11:59:00Z',
    '2026-02-30T12:10:00Z', '2026-12-10T12:10:00+00:00']) {
    await rejects(await client.put(0, { expiresAt }), 400, 'invalid_expiry');
  }
  await rejects(await client.put(0, { mediaUrl: media + '&deadline=sometime' }), 400, 'invalid_media_deadline');
  assert.equal(client.probes.length, 0);
});

test('host, credentials, ports, fragments, whitespace and duplicate query values cannot cross the allowlist', async t => {
  const client = fixture(t);
  const unsafe = [
    media.replace('https:', 'http:'),
    media.replace(host, host + '.wrong.example'),
    media.replace(host, 'other.example'),
    media.replace(host, '127.0.0.1'),
    media.replace(host, host + ':444'),
    media.replace(host, 'login:pass@' + host),
    media + '#fragment',
    media + '\r\nLocation: other',
    media + '&cid=888',
    media + '&c%69d=888',
    ' javascript:alert(1)',
  ];
  for (const mediaUrl of unsafe) await rejects(await client.put(0, { mediaUrl }), 400, 'invalid_media_url');
  assert.equal(client.probes.length, 0);
  client.env.DIRECT_RELAY_MEDIA_HOST = '127.0.0.1';
  await rejects(await client.request('/state/0'), 503, 'invalid_media_host_config');
});

test('updated host configuration withdraws old redirects without exposing signed targets', async t => {
  const client = fixture(t);
  assert.equal((await client.put(0)).status, 200);
  client.env.DIRECT_RELAY_MEDIA_HOST = 'other-approved.example.test';
  const state = await (await client.request('/state/0')).json();
  assert.equal(state.status, 'UNAVAILABLE');
  await rejects(await client.request('/play/0.mp4'), 503, 'slot_unavailable');
  assert.equal(client.probes.length, 1);
});

test('provider redirects and access denials are never followed or retried', async t => {
  const client = fixture(t);
  client.respond(() => new Response(null, { status: 302, headers: { Location: 'https://different.example/file.mp4' } }));
  await rejects(await client.put(0), 502, 'media_check_failed');
  assert.deepEqual(client.probes, [media]);
  client.advance();
  client.respond(() => new Response('private provider diagnostic', { status: 412 }));
  await rejects(await client.put(0), 412, 'media_access_denied');
  assert.deepEqual(client.probes, [media, media]);
  await rejects(await client.request('/play/0.mp4'), 404, 'slot_unassigned');
});

test('bounded HEAD rejects non-MP4, zero size and malformed 206 without discarding an existing link', async t => {
  const client = fixture(t);
  assert.equal((await client.put(0)).status, 200);
  const rotated = media.replace('fixture-secret', 'second-signature');
  for (const [response, error] of [
    [mp4({ 'Content-Type': 'text/html' }), 'media_not_mp4'],
    [mp4({ 'Content-Length': '0' }), 'media_not_mp4'],
    [mp4({ 'Content-Length': '4096', 'Content-Range': 'bytes 0-4094/64000' }, 206), 'media_invalid_range'],
  ]) {
    client.advance();
    client.respond(() => response);
    await rejects(await client.put(0, { mediaUrl: rotated }), 422, error);
    await expectRedirect(await client.request('/play/0.mp4'), media);
  }
  client.advance();
  client.respond(() => mp4({ 'Content-Length': '4096', 'Content-Range': 'bytes 0-4095/64000' }, 206));
  assert.equal((await client.put(0, { mediaUrl: rotated })).status, 200);
  await expectRedirect(await client.request('/play/0.mp4'), rotated);
});

test('administrative cooldown survives restart and concurrent callers cannot trigger a second probe', async t => {
  const client = fixture(t);
  assert.equal((await client.put(0)).status, 200);
  client.restart();
  const throttle = await client.put(0);
  assert.equal(throttle.headers.get('Retry-After'), '2');
  await rejects(throttle, 429, 'provision_cooldown');
  client.advance();
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  client.respond(() => {
    started.resolve();
    return reply.promise;
  });
  const rotated = media.replace('fixture-secret', 'second-signature');
  const pending = client.put(0, { mediaUrl: rotated });
  await started.promise;
  await rejects(await client.put(0), 409, 'provision_in_progress');
  await expectRedirect(await client.request('/play/0.mp4'), media);
  reply.resolve(mp4());
  assert.equal((await pending).status, 200);
  await expectRedirect(await client.request('/play/0.mp4'), rotated);
  assert.equal(client.probes.length, 2);
});

test('oversized or malformed admin bodies are rejected before reaching SQLite', async t => {
  const client = fixture(t);
  await rejects(await client.request('/direct/slots/0', { method: 'PUT', headers, body: 'x'.repeat(8193) }),
    413, 'body_too_large');
  await rejects(await client.request('/direct/slots/0', { method: 'PUT', headers, body: 'garbage' }),
    400, 'invalid_body');
  assert.equal(client.storageRequests.length, 0);
  assert.equal(client.probes.length, 0);
});

test('timeout stops after a single HEAD, with no GET or fallback', async t => {
  const client = fixture(t);
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    assert.equal(milliseconds, 5000);
    return AbortSignal.abort(new DOMException('fixture timeout', 'TimeoutError'));
  });
  client.respond((url, init) => { throw init.signal.reason; });
  await rejects(await client.put(0), 504, 'media_check_timeout');
  await rejects(await client.request('/play/0.mp4'), 404, 'slot_unassigned');
  assert.equal(client.probes.length, 1);
});


test('the Worker sends a client to the approved media origin for actual byte-range reads', async t => {
  const { createServer } = await import('node:http');
  const { readFile } = await import('node:fs/promises');
  const worker = (await import('../index.js')).default;
  const clip = await readFile(new URL('./fixtures/direct-relay.mp4', import.meta.url));
  const mediaRequests = [];
  const workerRequests = [];
  const stored = fixture(t);

  async function listen(handler) {
    const server = createServer(handler);
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return 'http://127.0.0.1:' + server.address().port;
  }

  const cdn = await listen((request, response) => {
    mediaRequests.push({ method: request.method, range: request.headers.range });
    if (request.url !== '/media/fixture.mp4') {
      response.writeHead(404).end();
      return;
    }
    const mediaHeaders = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' };
    if (request.method === 'HEAD') {
      response.writeHead(200, { ...mediaHeaders, 'Content-Length': clip.length }).end();
      return;
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range || '');
    const first = Number(range?.[1]);
    const last = Number(range?.[2]);
    if (!range || first > last || last >= clip.length) {
      response.writeHead(416, { 'Content-Range': 'bytes */' + clip.length }).end();
      return;
    }
    const body = clip.subarray(first, last + 1);
    response.writeHead(206, {
      ...mediaHeaders,
      'Content-Length': body.length,
      'Content-Range': 'bytes ' + first + '-' + last + '/' + clip.length,
    }).end(body);
  });

  const approved = 'https://' + host + '/media/fixture.mp4';
  // The test maps the declared HTTPS fixture host to a loopback transport.
  // The Worker stores and emits the actual declared URL unchanged.
  function requestFixture(url, init) {
    const target = new URL(url);
    assert.equal(target.origin, 'https://' + host);
    return fetch(cdn + target.pathname + target.search, init);
  }
  stored.respond(requestFixture);
  const admin = await worker.fetch(new Request(origin + '/direct/slots/7', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ contentId: 'fixture:original-clip', mediaUrl: approved,
      expiresAt: new Date(stored.now() + 120_000).toISOString() }),
  }), stored.env);
  assert.equal(admin.status, 200);
  assert.equal((await admin.json()).status, 'PREPARED');
  assert.equal(mediaRequests.length, 1);
  assert.equal(mediaRequests[0].method, 'HEAD');

  const relay = await listen(async (request, response) => {
    workerRequests.push(request.url);
    try {
      const reply = await worker.fetch(new Request(origin + request.url, {
        method: request.method, headers: request.headers,
      }), stored.env);
      response.writeHead(reply.status, Object.fromEntries(reply.headers));
      response.end(Buffer.from(await reply.arrayBuffer()));
    } catch {
      response.writeHead(500).end();
    }
  });

  for (const [first, last] of [[0, 63], [4096, 4160]]) {
    const range = { Range: 'bytes=' + first + '-' + last };
    const redirect = await fetch(relay + '/play/7.mp4', { redirect: 'manual', headers: range });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('Location'), approved);
    assert.equal(redirect.headers.get('Cache-Control'), 'no-store');
    assert.equal(redirect.headers.get('Content-Length'), '0');
    assert.equal((await redirect.arrayBuffer()).byteLength, 0);
    const direct = await requestFixture(redirect.headers.get('Location'), { headers: range });
    assert.equal(direct.status, 206);
    assert.equal(direct.headers.get('Content-Range'), 'bytes ' + first + '-' + last + '/' + clip.length);
    assert.deepEqual(Buffer.from(await direct.arrayBuffer()), clip.subarray(first, last + 1));
  }
  assert.deepEqual(workerRequests, ['/play/7.mp4', '/play/7.mp4']);
  assert.equal(stored.probes.length, 1);
  assert.deepEqual(mediaRequests, [
    { method: 'HEAD', range: undefined },
    { method: 'GET', range: 'bytes=0-63' },
    { method: 'GET', range: 'bytes=4096-4160' },
  ]);
});

