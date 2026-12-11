const SCHEMA = 1;
const SLOT_COUNT = 500;
const STORE_NAME = 'beach-direct-relay-v1';
const MAX_BODY = 8192;
const MAX_URL = 4096;
const MAX_TTL = 15 * 60_000;
const MIN_TTL = 10_000;
const DEADLINE_MARGIN = 60_000;
const HEAD_TIMEOUT = 5_000;
const ADMIN_INTERVAL = 2_000;
const NO_STORE = { 'Cache-Control': 'no-store' };

class RelayError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function failure(code, status, request, headers) {
  const responseHeaders = { ...NO_STORE, ...headers };
  if (request.method === 'HEAD') return new Response(null, { status, headers: responseHeaders });
  return Response.json({ schemaVersion: SCHEMA, error: code }, { status, headers: responseHeaders });
}

function supportedRoute(path) {
  if (path === '/direct/catalog') return { type: 'catalog', methods: ['GET'] };
  const formats = [
    ['/play/', 'play', /^\/play\/(0|[1-9][0-9]{0,2})\.mp4$/, ['GET', 'HEAD']],
    ['/state/', 'state', /^\/state\/(0|[1-9][0-9]{0,2})$/, ['GET']],
    ['/direct/slots/', 'provision', /^\/direct\/slots\/(0|[1-9][0-9]{0,2})$/, ['PUT']],
  ];
  for (const [prefix, type, pattern, methods] of formats) {
    if (!path.startsWith(prefix)) continue;
    const match = pattern.exec(path);
    const slotId = match ? Number(match[1]) : -1;
    return { type, slotId, methods };
  }
  return null;
}

function config(env) {
  if (env.DIRECT_RELAY_ENABLED !== 'true') throw new RelayError('relay_disabled', 503);
  const host = env.DIRECT_RELAY_MEDIA_HOST;
  const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (typeof host !== 'string' || host.length > 253 || !hostname.test(host) ||
      /\.(?:localhost|local|internal)$/.test(host)) {
    throw new RelayError('invalid_media_host_config', 503);
  }
  const keys = (env.DIRECT_RELAY_ROTATABLE_QUERY_KEYS || '').split(',').map(key => key.trim()).filter(Boolean);
  if (keys.length > 32 || keys.some(key => !/^[a-zA-Z0-9_-]{1,64}$/.test(key))) {
    throw new RelayError('invalid_query_key_config', 503);
  }
  return { host, rotatableKeys: new Set(keys) };
}

function assertRoute(route, request) {
  if (!route) throw new RelayError('not_found', 404);
  if (route.slotId === -1 || route.slotId >= SLOT_COUNT) throw new RelayError('invalid_slot', 404);
  if (!route.methods.includes(request.method)) throw new RelayError('method_not_allowed', 405);
}

function approvedUrl(value, options, includeLegacyLocator = false) {
  if (typeof value !== 'string' || !value || value.length > MAX_URL || /[^\x21-\x7e]/.test(value)) {
    throw new RelayError('invalid_media_url', 400);
  }
  let url;
  try { url = new URL(value); }
  catch { throw new RelayError('invalid_media_url', 400); }
  if (url.href !== value || url.protocol !== 'https:' || url.hostname !== options.host ||
      url.port || url.username || url.password || url.hash || url.pathname === '/') {
    throw new RelayError('invalid_media_url', 400);
  }
  const names = new Set();
  for (const key of url.searchParams.keys()) {
    if (names.has(key)) throw new RelayError('invalid_media_url', 400);
    names.add(key);
  }
  const base = url.origin + url.pathname;
  const rawQuery = url.search ? url.search.slice(1).split('&') : value.endsWith('?') ? [''] : [];
  const stableFields = rawQuery.filter(field => {
    const equals = field.indexOf('=');
    const key = equals < 0 ? field : field.slice(0, equals);
    return !options.rotatableKeys.has(key);
  });
  const target = {
    deadline: url.searchParams.get('deadline'),
    locator: base + (stableFields.length ? '?' + stableFields.join('&') : ''),
  };
  if (includeLegacyLocator) {
    const oldIdentity = new URLSearchParams(url.searchParams);
    for (const key of options.rotatableKeys) oldIdentity.delete(key);
    oldIdentity.sort();
    target.legacyLocator = base + '?' + oldIdentity;
  }
  return target;
}

function matchesSlot(previous, candidate, options) {
  if (!previous) return true;
  if (previous.content_id !== candidate.contentId) return false;
  if (previous.media_length !== null) return previous.locator === candidate.locator;
  try {
    const stored = approvedUrl(previous.media_url, options, true);
    return stored.legacyLocator === previous.locator && stored.locator === candidate.locator;
  } catch {
    return false;
  }
}

function expiry(value, deadline, now) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) {
    throw new RelayError('invalid_expiry', 400);
  }
  const supplied = Date.parse(value);
  const canonical = value.length === 20 ? value.slice(0, -1) + '.000Z' : value;
  if (!Number.isFinite(supplied) || new Date(supplied).toISOString() !== canonical ||
      supplied > now + MAX_TTL || supplied < now + MIN_TTL) {
    throw new RelayError('invalid_expiry', 400);
  }
  if (deadline === null) return supplied;
  const deadlineMs = Number(deadline) * 1000;
  if (!/^[1-9]\d{0,12}$/.test(deadline) || !Number.isSafeInteger(deadlineMs)) {
    throw new RelayError('invalid_media_deadline', 400);
  }
  const effective = Math.min(supplied, deadlineMs - DEADLINE_MARGIN);
  if (effective < now + MIN_TTL) throw new RelayError('media_deadline_too_close', 400);
  return effective;
}

function parseCandidate(payload, options, now) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      typeof payload.contentId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(payload.contentId)) {
    throw new RelayError('invalid_content_id', 400);
  }
  const { mediaUrl, title, page } = payload;
  if (title != null && (typeof title !== 'string' || [...title].length > 160 ||
      /[\x00-\x1f\x7f]|https?:\/\//i.test(title) || !title.trim())) {
    throw new RelayError('invalid_title', 400);
  }
  if (page != null && (!Number.isSafeInteger(page) || page < 1)) {
    throw new RelayError('invalid_page', 400);
  }
  const target = approvedUrl(mediaUrl, options);
  return {
    contentId: payload.contentId,
    mediaUrl,
    title: typeof title === 'string' ? title.trim() : title,
    page,
    locator: target.locator,
    expiresAt: expiry(payload.expiresAt, target.deadline, now),
  };
}

async function readAdminBody(request) {
  const reader = request.body?.getReader();
  if (!reader) throw new RelayError('invalid_body', 400);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunks = [];
  let count = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      count += value.byteLength;
      if (count > MAX_BODY) {
        try { await reader.cancel(); } catch { /* Still return a bounded error. */ }
        throw new RelayError('body_too_large', 413);
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return JSON.parse(chunks.join(''));
  } catch (error) {
    if (error instanceof RelayError) throw error;
    throw new RelayError('invalid_body', 400);
  } finally {
    reader.releaseLock();
  }
}

async function authenticated(request, token) {
  const supplied = request.headers.get('Authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!supplied || supplied.length > 4096) return false;
  const encoder = new TextEncoder();
  const [actual, expected] = await Promise.all([supplied, token].map(async value =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))));
  let difference = 0;
  for (let i = 0; i < actual.length; i++) difference |= actual[i] ^ expected[i];
  return difference === 0;
}

async function verifyMedia(fetchImpl, mediaUrl) {
  const signal = AbortSignal.timeout(HEAD_TIMEOUT);
  let response;
  try {
    response = await fetchImpl(mediaUrl, {
      method: 'HEAD',
      redirect: 'manual',
      cache: 'no-store',
      headers: { Accept: 'video/mp4' },
      signal,
    });
  } catch {
    throw new RelayError(signal.aborted ? 'media_check_timeout' : 'media_check_failed', signal.aborted ? 504 : 502);
  }
  try { await response.body?.cancel(); } catch { /* A HEAD probe only needs response headers. */ }
  if (response.status !== 200 && response.status !== 206) {
    const denied = [401, 403, 412, 429, 451].includes(response.status);
    throw new RelayError(denied ? 'media_access_denied' : 'media_check_failed', denied ? response.status : 502);
  }
  const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  const lengthHeader = response.headers.get('Content-Length');
  const length = Number(lengthHeader);
  if (type !== 'video/mp4' || !/^\d+$/.test(lengthHeader ?? '') || !Number.isSafeInteger(length) || length <= 0) {
    throw new RelayError('media_not_mp4', 422);
  }
  let totalLength = length;
  if (response.status === 206) {
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('Content-Range') || '');
    const [first, last, total] = range ? range.slice(1).map(Number) : [];
    if (![first, last, total].every(Number.isSafeInteger) || first > last || last >= total || length !== last - first + 1) {
      throw new RelayError('media_invalid_range', 422);
    }
    totalLength = total;
  }
  const etag = response.headers.get('ETag');
  const strongEtag = /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag ?? '') ? etag : null;
  return { totalLength, strongEtag };
}

function handledError(error, request, route) {
  const known = error instanceof RelayError;
  const headers = known && error.status === 405 ? { Allow: route.methods.join(', ') } : undefined;
  return failure(known ? error.code : 'relay_storage_unavailable', known ? error.status : 503, request, headers);
}

export async function handleDirectRelayRequest(request, env) {
  const pathname = new URL(request.url).pathname;
  const route = supportedRoute(pathname);
  if (!route) return null;
  try {
    assertRoute(route, request);
    config(env);
    if (!env.DIRECT_RELAY_STORE) throw new RelayError('relay_storage_unavailable', 503);
    const init = { method: request.method };
    if (route.type === 'provision') {
      const token = env.DIRECT_RELAY_ADMIN_TOKEN;
      if (!token) throw new RelayError('admin_not_configured', 503);
      if (!await authenticated(request, token)) {
        return failure('unauthorised', 401, request, { 'WWW-Authenticate': 'Bearer' });
      }
      const payload = await readAdminBody(request);
      init.body = JSON.stringify(payload);
    }
    const store = env.DIRECT_RELAY_STORE.get(env.DIRECT_RELAY_STORE.idFromName(STORE_NAME));
    return await store.fetch(new Request('https://direct-relay-store.invalid' + pathname, init));
  } catch (error) {
    return handledError(error, request, route);
  }
}

export class DirectRelayStore {
  constructor(ctx, env, options = {}) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.env = env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.provisioning = false;
    this.storage.transactionSync(() => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS direct_slots (
          slot_id INTEGER PRIMARY KEY CHECK (slot_id >= 0 AND slot_id < 500),
          content_id TEXT NOT NULL UNIQUE,
          locator TEXT NOT NULL,
          media_url TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          title TEXT,
          part_page INTEGER
        );
        CREATE TABLE IF NOT EXISTS direct_admin_limit (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          next_attempt_at INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO direct_admin_limit (id) VALUES (1);
        CREATE TABLE IF NOT EXISTS direct_schema (version INTEGER PRIMARY KEY);
      `);
      if (this.sql.exec('SELECT version FROM direct_schema WHERE version = 2').toArray().length) return;
      this.sql.exec(`
        ALTER TABLE direct_slots ADD COLUMN media_length INTEGER;
        ALTER TABLE direct_slots ADD COLUMN media_etag TEXT;
        INSERT INTO direct_schema (version) VALUES (2);
      `);
    });
  }

  row(slotId) {
    return this.sql.exec('SELECT * FROM direct_slots WHERE slot_id = ?', slotId).toArray()[0];
  }

  publicState(slotId, row, options, now) {
    let status = row ? 'EXPIRED' : 'UNASSIGNED';
    if (row && row.expires_at > now) {
      try {
        approvedUrl(row.media_url, options);
        status = 'PREPARED';
      } catch {
        status = 'UNAVAILABLE';
      }
    }
    return {
      schemaVersion: SCHEMA,
      slotId,
      status,
      ready: status === 'PREPARED',
      contentId: row?.content_id ?? null,
      title: row?.title ?? null,
      page: row?.part_page ?? null,
      expiresAt: row ? new Date(row.expires_at).toISOString() : null,
    };
  }

  async fetch(request) {
    const route = supportedRoute(new URL(request.url).pathname);
    try {
      assertRoute(route, request);
      const options = config(this.env);
      if (route.type === 'provision') return await this.provision(route.slotId, request, options);
      const now = this.now();
      if (route.type === 'catalog') {
        const slots = this.sql.exec('SELECT * FROM direct_slots ORDER BY slot_id').toArray()
          .map(row => this.publicState(row.slot_id, row, options, now));
        return Response.json({ schemaVersion: SCHEMA, slotCapacity: SLOT_COUNT, slots }, { headers: NO_STORE });
      }
      const row = this.row(route.slotId);
      const state = this.publicState(route.slotId, row, options, now);
      if (route.type === 'state') return Response.json(state, { headers: NO_STORE });
      if (state.status === 'UNASSIGNED') return failure('slot_unassigned', 404, request);
      if (state.status === 'EXPIRED') return failure('slot_expired', 410, request);
      if (!state.ready) return failure('slot_unavailable', 503, request);
      return new Response(null, {
        status: 302,
        headers: { ...NO_STORE, 'Content-Length': '0', Location: row.media_url },
      });
    } catch (error) {
      return handledError(error, request, route);
    }
  }

  async provision(slotId, request, options) {
    const payload = await readAdminBody(request);
    const time = this.now();
    const candidate = parseCandidate(payload, options, time);
    if (this.provisioning) return failure('provision_in_progress', 409, request);
    const previous = this.row(slotId);
    if (!matchesSlot(previous, candidate, options)) {
      throw new RelayError('slot_identity_conflict', 409);
    }
    const existing = this.sql.exec('SELECT slot_id FROM direct_slots WHERE content_id = ?', candidate.contentId).toArray()[0];
    if (existing && existing.slot_id !== slotId) throw new RelayError('content_already_assigned', 409);

    const { next_attempt_at: next } = this.sql.exec('SELECT next_attempt_at FROM direct_admin_limit WHERE id = 1').one();
    if (time < next) {
      return failure('provision_cooldown', 429, request, { 'Retry-After': String(Math.ceil((next - time) / 1000)) });
    }
    this.provisioning = true;
    try {
      this.sql.exec('UPDATE direct_admin_limit SET next_attempt_at = ? WHERE id = 1', time + ADMIN_INTERVAL);
      const { totalLength, strongEtag } = await verifyMedia(this.fetchImpl, candidate.mediaUrl);
      if ((previous?.media_length != null && previous.media_length !== totalLength) ||
          (previous?.media_etag != null && previous.media_etag !== strongEtag)) {
        throw new RelayError('media_identity_mismatch', 409);
      }
      if (candidate.expiresAt < this.now() + MIN_TTL) throw new RelayError('media_expiry_too_close', 409);
      this.storage.transactionSync(() => {
        this.sql.exec(`
          INSERT INTO direct_slots (slot_id, content_id, locator, media_url, expires_at, title, part_page, media_length, media_etag)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(slot_id) DO UPDATE SET locator=excluded.locator, media_url=excluded.media_url,
            expires_at=excluded.expires_at, title=excluded.title, part_page=excluded.part_page,
            media_length=excluded.media_length, media_etag=excluded.media_etag
        `, slotId, candidate.contentId, candidate.locator, candidate.mediaUrl, candidate.expiresAt,
        candidate.title === undefined ? previous?.title ?? null : candidate.title,
        candidate.page === undefined ? previous?.part_page ?? null : candidate.page,
        totalLength, strongEtag);
      });
      return Response.json(this.publicState(slotId, this.row(slotId), options, this.now()), { headers: NO_STORE });
    } finally {
      this.provisioning = false;
    }
  }
}

