import { handleDirectRelayRequest } from './direct-relay.mjs';
export { DirectRelayStore } from './direct-relay.mjs';

/**
 * Beach Bilibili playback worker. Anonymous HTTPS requests to public Bilibili APIs.
 */
const VERSION = '20261210-001';
const VIDEO_SITE = 'https://www.bilibili.com/';
const VIDEO_API = 'https://api.bilibili.com';
const LIVE_API = 'https://api.live.bilibili.com';
const PUBLIC_USER_AGENT = 'Mozilla/5.0';
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const ACCESS_HTTP_STATUS = new Set([401, 403, 412, 429, 451]);
const ACCESS_API_CODES = new Set([-101, -352, -403, -412, -10403, 62002]);

const VIDEO_API_PHASES = new Set(['view', 'pagelist', 'playurl']);
const MAX_DIAGNOSTIC_JSON_BYTES = 16384;

class PublicSourceError extends Error {
    constructor(message, status = 502, diagnostic = undefined) {
        super(message);
        this.status = status;
        this.diagnostic = diagnostic;
    }
}

function biliNumericCode(value) {
    return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647 ? value : null;
}

function videoApiDiagnostic(phase, category, httpStatus = null, biliCode = null) {
    if (!VIDEO_API_PHASES.has(phase)) return undefined;
    const diagnostic = { stage: phase, httpStatus, bilibiliCode: biliNumericCode(biliCode), failure: category };
    console.info({ event: 'bilibili_public_api', ...diagnostic });
    return diagnostic;
}

function hasJsonContentType(response) {
    return (response.headers.get('Content-Type') || '').toLowerCase().includes('application/json');
}

async function discardResponseBody(response) {
    try { await response.body?.cancel(); } catch { /* The HTTP status remains authoritative. */ }
}

async function readFailureBiliCode(response) {
    if (!response.body || !hasJsonContentType(response)) {
        await discardResponseBody(response);
        return null;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let json = '';
    let length = 0;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > MAX_DIAGNOSTIC_JSON_BYTES) {
                await reader.cancel();
                return null;
            }
            json += decoder.decode(value, { stream: true });
        }
        return biliNumericCode(JSON.parse(json + decoder.decode())?.code);
    } catch {
        return null;
    } finally {
        reader.releaseLock();
    }
}

function apiUrl(origin, path, params) {
    const url = new URL(path, origin);
    url.search = new URLSearchParams(params).toString();
    return url;
}

function videoReferer(bvid) {
    return /^BV[a-zA-Z0-9]{10}$/.test(bvid || '') ? new URL('/video/' + bvid + '/', VIDEO_SITE).href : VIDEO_SITE;
}

async function fetchPublicApi(url, { accept = 'application/json', bvid = url.searchParams.get('bvid'), phase } = {}) {
    let response;
    try {
        response = await fetch(url, { redirect: 'manual', headers: { Accept: accept, Referer: videoReferer(bvid), 'User-Agent': PUBLIC_USER_AGENT }, signal: AbortSignal.timeout(8000) });
    } catch (e) {
        const category = e?.name === 'TimeoutError' ? 'timeout' : 'network_error';
        throw new PublicSourceError('Bilibili 公開來源暫時無法連線', 502, videoApiDiagnostic(phase, category));
    }
    if (!response.ok) {
        let biliCode = null;
        if (VIDEO_API_PHASES.has(phase)) biliCode = await readFailureBiliCode(response);
        else await discardResponseBody(response);

        const accessBlocked = ACCESS_HTTP_STATUS.has(response.status);
        const category = accessBlocked ? 'http_access_denied' : response.status >= 300 && response.status < 400 ? 'redirect_rejected' : 'http_error';
        const message = accessBlocked ? 'Bilibili 拒絕匿名請求' : 'Bilibili 公開來源回應異常';
        const status = accessBlocked || response.status === 404 ? response.status : 502;
        throw new PublicSourceError(message, status, videoApiDiagnostic(phase, category, response.status, biliCode));
    }
    return response;
}

async function fetchPublicJson(origin, path, params, phase) {
    const response = await fetchPublicApi(apiUrl(origin, path, params), { phase });
    const classify = (category, biliCode) => videoApiDiagnostic(phase, category, response.status, biliCode);
    if (!hasJsonContentType(response)) {
        await discardResponseBody(response);
        throw new PublicSourceError('Bilibili 公開來源沒有回傳 JSON', 502, classify('unexpected_content_type'));
    }
    let result;
    try { result = await response.json(); }
    catch { throw new PublicSourceError('Bilibili 公開來源回傳無效 JSON', 502, classify('invalid_json')); }
    const code = biliNumericCode(result?.code);
    if (ACCESS_API_CODES.has(code)) {
        throw new PublicSourceError('Bilibili 拒絕匿名請求', 403, classify('bilibili_access_denied', code));
    }
    if (code !== 0 || !result.data) {
        const category = code !== 0 ? 'bilibili_error' : 'missing_data';
        throw new PublicSourceError('Bilibili 影片資料或公開串流無法取得', code === -404 ? 404 : 502, classify(category, code));
    }
    classify(null, code);
    return result;
}

async function expandShortLink(id) {
    let response;
    try {
        response = await fetch(new URL(id, 'https://b23.tv/'), { redirect: 'manual', signal: AbortSignal.timeout(8000) });
        const location = response.headers.get('Location');
        if (!REDIRECT_STATUS.has(response.status) || !location) return '';
        const target = new URL(location);
        const allowedHosts = ['bilibili.com', 'www.bilibili.com', 'm.bilibili.com', 'live.bilibili.com'];
        return target.protocol === 'https:' && !target.username && !target.password && !target.port &&
            allowedHosts.includes(target.hostname) ? target.href : '';
    } catch {
        return '';
    } finally {
        await response?.body?.cancel();
    }
}

function mediaUrl(value, base) {
    const target = new URL(value, base);
    const host = target.hostname;
    const allowed = host.endsWith('.bilivideo.com') || host.endsWith('.bilivideo.cn') ||
        host === 'upos-hz-mirrorakam.akamaized.net';
    if (target.protocol !== 'https:' || target.username || target.password || target.port || target.hash || !allowed) {
        throw new PublicSourceError('不允許的 Bilibili 媒體來源', 403);
    }
    return target;
}

function proxyUrl(host, source, name = '', download = false, bvid = '') {
    const url = new URL('/proxy', host);
    url.searchParams.set('url', mediaUrl(source).href);
    if (bvid) url.searchParams.set('bvid', bvid);
    if (name) url.searchParams.set('name', name);
    if (download) url.searchParams.set('dl', '1');
    return url.href;
}

class VideoPartError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

function readVideoPart(params, input = '') {
    const link = input.match(/https?:\/\/[^\s<>"']+/i)?.[0];
    let nestedParams;
    if (link) {
        try {
            const source = new URL(link);
            if (source.hostname === 'bilibili.com' || source.hostname.endsWith('.bilibili.com') || source.hostname === 'b23.tv') {
                nestedParams = source.searchParams;
            }
        } catch (e) { /* The existing resolver still accepts text containing a BV ID. */ }
    }

    function read(name) {
        const outer = params.getAll(name);
        const nested = nestedParams?.getAll(name) ?? [];
        if (outer.length > 1 || nested.length > 1) throw new VideoPartError(`重复的 ${name} 参数`);
        const values = [...outer, ...nested];
        if (values.some(value => !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))) {
            throw new VideoPartError(`无效的 ${name} 参数`);
        }
        if (values.length === 2 && values[0] !== values[1]) throw new VideoPartError(`冲突的 ${name} 参数`);
        return values.length ? Number(values[0]) : null;
    }

    return { page: read('p'), cid: read('cid') };
}

function selectVideoPart(result, { page, cid }) {
    if (result?.code !== 0 || !Array.isArray(result.data)) {
        throw new VideoPartError('无法验证视频分 P', 502);
    }
    const matches = result.data.filter(row => row && (page !== null ? Number(row.page) === page : Number(row.cid) === cid));
    if (matches.length !== 1) throw new VideoPartError('未找到唯一的视频分 P', 404);
    const selected = matches[0];
    const selectedPage = Number(selected.page);
    const selectedCid = Number(selected.cid);
    if (!Number.isSafeInteger(selectedPage) || selectedPage < 1 || !Number.isSafeInteger(selectedCid) || selectedCid < 1) {
        throw new VideoPartError('无效的视频分 P 数据', 502);
    }
    if (cid !== null && cid !== selectedCid) throw new VideoPartError('指定的 p 与 cid 不匹配');
    const duration = Number(selected.duration);
    if (!Number.isFinite(duration) || duration <= 0) throw new VideoPartError('无效的视频分 P 时长', 502);
    return { page: selectedPage, cid: selectedCid, part: String(selected.part || ''), duration };
}

function videoRedirect(location) {
    return new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store' } });
}

async function resolveVideo(bvid, qn, host, selection = { page: null, cid: null }) {
    const { data: metadata } = await fetchPublicJson(VIDEO_API, '/x/web-interface/view', { bvid }, 'view');
    if (metadata?.rights?.pay === 1) throw new PublicSourceError('此影片需要付費權限', 403);

    const explicitPart = selection.page !== null || selection.cid !== null;
    const defaultCid = Number(metadata.cid);
    const defaultDuration = Number(metadata.duration);
    const part = explicitPart || !Number.isSafeInteger(defaultCid) || defaultCid < 1
        ? selectVideoPart(await fetchPublicJson(VIDEO_API, '/x/player/pagelist', { bvid }, 'pagelist'),
            explicitPart ? selection : { page: 1, cid: null })
        : null;
    const page = part?.page ?? 1;
    const cid = part?.cid ?? defaultCid;
    const duration = part?.duration ?? (Number.isFinite(defaultDuration) && defaultDuration > 0 ? defaultDuration : undefined);
    const title = part?.part || metadata.title || bvid;
    const result = await fetchPublicJson(VIDEO_API, '/x/player/playurl', {
        bvid, cid, qn: qn || 116, fnval: 1, fnver: 0, platform: 'html5',
    }, 'playurl');
    const streams = result.data.durl;
    if (!Array.isArray(streams) || streams.length !== 1 || !streams[0]?.url) {
        throw new PublicSourceError('Bilibili 未提供單一可播放的公開媒體檔案');
    }
    const source = mediaUrl(streams[0].url).href;
    return {
        title, pic: metadata.pic || '', bvid, page, cid, duration,
        author: metadata.owner?.name || '', playableUrl: proxyUrl(host, source, title, false, bvid),
        downloadUrl: proxyUrl(host, source, title, true, bvid), quality: result.data.quality, isLive: false,
    };
}

async function resolveLive(roomId, host) {
    const { data: room } = await fetchPublicJson(LIVE_API, '/room/v1/Room/get_info', { room_id: roomId });
    if (room.live_status !== 1 && room.live_status !== 2) throw new PublicSourceError('直播間未開播', 404);
    const { data } = await fetchPublicJson(LIVE_API, '/room/v1/Room/playUrl', {
        cid: room.room_id, platform: 'h5', quality: 3,
    });
    const source = data.durl?.[0]?.url;
    if (!source) throw new PublicSourceError('Bilibili 未提供公開直播串流');
    return {
        title: room.title || '', pic: room.user_cover || room.keyframe || '', author: '',
        playableUrl: proxyUrl(host, source), downloadUrl: proxyUrl(host, source),
        quality: 0, isLive: true, format: new URL(source).pathname.toLowerCase().endsWith('.m3u8') ? 'HLS' : 'FLV',
    };
}

// --- 双模式 UI ---
const UI = (host) => `
<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="referrer" content="no-referrer">
    <title>Bilibili 解析</title>
    <style>
        * { box-sizing: border-box; }
        body { margin: 0; color: #f1f5f9; background: #0f172a; font-family: system-ui, sans-serif; min-height: 100vh; display: grid; place-items: center; padding: 1rem; }
        .max-w-lg { max-width: 32rem; width: 100%; }
        h1 { margin: 0; color: #bae6fd; letter-spacing: -.06em; font-size: 2.25rem; }
        h2, h3, p { margin: .3rem 0; }
        button, input, select, a { font: inherit; }
        button, select, .glass a { color: #fff; background: #334155; border: 0; border-radius: .55rem; padding: .5rem .8rem; text-decoration: none; }
        button:hover, .glass a:hover { background: #475569; }
        input[type="text"] { color: #e2e8f0; background: #0f172a; border: 1px solid #475569; border-radius: .55rem; padding: .55rem .75rem; min-width: 0; }
        .glass { border-radius: 1rem; padding: 1rem; overflow: hidden; margin-bottom: .8rem; }
        img, video { max-width: 100%; }
        #resPic { width: 7rem; border-radius: .5rem; object-fit: cover; }
        #inlineVideo { display: block; width: 100%; border-radius: .5rem; }
        .flex { display: flex; flex-wrap: wrap; } .flex-1 { flex: 1; } .gap-2 { gap: .5rem; } .gap-3 { gap: .75rem; } .gap-4 { gap: 1rem; }
        .items-center { align-items: center; } .justify-between { justify-content: space-between; } .justify-center { justify-content: center; }
        .text-center { text-align: center; } .w-full { width: 100%; } .relative { position: relative; } .absolute { position: absolute; }
        .mt-2 { margin-top: .5rem; } .mt-3 { margin-top: .75rem; } .mt-4, .mb-4 { margin-block: 1rem; }
        .mb-6 { margin-bottom: 1.25rem; } .hidden, #inlineVideo.hidden { display: none; } .cursor-pointer { cursor: pointer; }
        .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } .object-cover { object-fit: cover; }
        .rounded { border-radius: .3rem; } .w-10 { width: 2.5rem; } .h-6 { height: 1.5rem; } .bg-center { background-position: center; } .bg-cover { background-size: cover; }
        .text-xs { font-size: .8rem; } .text-slate-500, .text-slate-400 { color: #94a3b8; } .bg-blue-600 { background: #2563eb; }
        .glass { background: rgba(30, 41, 59, 0.7); backdrop-filter: blur(20px); border: 1px solid rgba(255, 255, 255, 0.1); }
        .bg-gradient-mesh { background: radial-gradient(at 0% 0%, hsla(253,16%,7%,1) 0, transparent 50%), radial-gradient(at 50% 0%, hsla(225,39%,30%,1) 0, transparent 50%), radial-gradient(at 100% 0%, hsla(339,49%,30%,1) 0, transparent 50%); position: fixed; inset: 0; z-index: -1; }
        #bg-cover { position: fixed; inset: 0; z-index: -1; opacity: 0; transition: 1s; background-size: cover; background-position: center; filter: blur(30px) brightness(0.4); transform: scale(1.1); }
        .toast { position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%) translateY(100px); background: rgba(0,0,0,0.8); color: white; padding: 10px 20px; border-radius: 50px; transition: 0.3s; z-index: 100; }
        .toast.show { transform: translateX(-50%) translateY(0); }
        .toast.warn { background: rgba(180,80,0,0.9); }
        .mode-btn { transition: all 0.2s; }
        .mode-btn.active { background: linear-gradient(to right, #2563eb, #4f46e5); color: white; }
    </style>
</head>
<body class="text-slate-100 min-h-screen flex flex-col items-center justify-center p-4">
    <div class="bg-gradient-mesh"></div>
    <div id="bg-cover"></div>

    <div class="w-full max-w-lg relative z-10">
        <div class="text-center mb-6 space-y-1">
            <h1 class="text-4xl font-black tracking-tighter text-transparent bg-clip-text bg-gradient-to-r from-blue-400 to-pink-500">BILI PARSER</h1>
            <p class="text-xs font-bold text-slate-500 tracking-[0.4em] uppercase">v3.2</p>
        </div>

        <!-- 模式切换 -->
        <div class="flex justify-center mb-4">
            <div class="glass rounded-full p-1 flex gap-1">
                <button id="modeVideo" onclick="setMode('video')" class="mode-btn active px-4 py-2 rounded-full text-sm font-bold">📺 视频</button>
                <button id="modeLive" onclick="setMode('live')" class="mode-btn px-4 py-2 rounded-full text-sm font-bold text-slate-400 hover:text-white">📡 直播</button>
            </div>
        </div>

        <div class="glass rounded-3xl p-6 space-y-4">
            <!-- 视频模式 -->
            <div id="videoPanel" class="space-y-3">
                <input type="text" id="videoInput" placeholder="粘贴 BV号 / 视频链接..." 
                    class="w-full bg-slate-900/60 border border-slate-700/50 rounded-xl px-4 py-4 text-sm focus:ring-2 focus:ring-blue-500 outline-none text-center">
                
                <div class="flex gap-2">
                    <select id="videoQn" class="bg-slate-900/60 border border-slate-700/50 rounded-xl px-3 py-3 text-xs text-slate-300 w-1/3 text-center">
                        <option value="116">1080P+</option>
                        <option value="80" selected>1080P</option>
                        <option value="64">720P</option>
                        <option value="32">480P</option>
                    </select>
                    <button onclick="parseVideo()" class="flex-1 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 font-bold py-3 rounded-xl shadow-lg active:scale-95">解析视频</button>
                </div>

                <div class="flex justify-between items-center px-1 pt-1">
                    <span class="text-[10px] text-slate-500 font-bold tracking-widest">OPTIONS</span>
                    <label class="flex items-center gap-2 cursor-pointer">
                        <input type="checkbox" id="questMode" class="peer hidden">
                        <div class="w-3.5 h-3.5 rounded border border-slate-500 peer-checked:bg-blue-500 peer-checked:border-blue-500 flex items-center justify-center">
                            <svg class="w-2.5 h-2.5 text-white hidden peer-checked:block" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="4" d="M5 13l4 4L19 7"></path></svg>
                        </div>
                        <span class="text-xs text-slate-400 peer-checked:text-blue-400">Quest 兼容</span>
                    </label>
                </div>
            </div>

            <!-- 直播模式 -->
            <div id="livePanel" class="hidden space-y-3">
                <input type="text" id="liveInput" placeholder="输入直播房间号..." 
                    class="w-full bg-slate-900/60 border border-slate-700/50 rounded-xl px-4 py-4 text-sm focus:ring-2 focus:ring-pink-500 outline-none text-center">
                
                <button onclick="parseLive()" class="w-full bg-gradient-to-r from-pink-600 to-rose-600 hover:from-pink-500 font-bold py-3 rounded-xl shadow-lg active:scale-95">解析直播</button>
                
                <p class="text-[10px] text-slate-500 text-center">⚠️ OV 节点可能无法播放，需多尝试几次</p>
            </div>

            <!-- 加载 -->
            <div id="loader" class="hidden py-8 text-center"><div class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-white"></div></div>

            <!-- 结果 -->
            <div id="result" class="hidden space-y-4 pt-4 border-t border-white/5">
                <div id="playerBox" class="relative"><video id="inlineVideo" class="hidden w-full rounded-xl bg-black" controls playsinline></video><div id="danmakuLayer" class="absolute inset-0 pointer-events-none overflow-hidden" style="font-weight:700;color:#fff;text-shadow:0 1px 3px #000,0 0 2px #000"></div></div>
                <div class="flex gap-4 items-start">
                    <img id="resPic" referrerpolicy="no-referrer" class="w-28 h-16 object-cover rounded-lg shadow-md bg-slate-800 shrink-0">
                    <div class="min-w-0 flex-1 space-y-1">
                        <h3 id="resTitle" class="text-sm font-bold leading-tight line-clamp-2"></h3>
                        <p id="resAuthor" class="text-[10px] text-slate-400 truncate"></p>
                        <div class="flex items-center gap-2">
                            <span id="resTag" class="text-[10px] bg-pink-500/20 text-pink-300 px-1.5 py-0.5 rounded font-bold uppercase">VIDEO</span>
                            <span id="resQuality" class="text-[10px] bg-blue-500/20 text-blue-300 px-1.5 py-0.5 rounded">1080P</span>
                        </div>
                    </div>
                </div>
                <div class="relative">
                    <input id="link" readonly class="w-full bg-slate-900/40 border border-slate-700/50 rounded-xl px-4 py-3 text-xs text-slate-300 outline-none font-mono tracking-tight">
                    <button onclick="copyLink()" class="absolute right-2 top-2 bg-slate-700/50 hover:bg-slate-600 text-xs px-3 py-1 rounded-lg transition">复制</button>
                </div>
                <div class="grid grid-cols-2 gap-3">
                    <a id="btnPreview" target="_blank" class="flex items-center justify-center bg-slate-700/50 hover:bg-slate-700 py-3 rounded-xl text-sm font-bold transition">预览</a>
                    <a id="btnDownload" href="#" class="flex items-center justify-center bg-gradient-to-r from-pink-600 to-rose-600 hover:from-pink-500 hover:to-rose-500 py-3 rounded-xl text-sm font-bold shadow-lg transition transform hover:-translate-y-0.5 text-center">下载</a>
                </div>
            </div>
        </div>

        <!-- 历史记录 (仅视频) -->
        <div id="historyArea" class="hidden mt-6 glass rounded-3xl p-5">
            <h4 class="text-xs font-bold text-slate-500 uppercase mb-3 flex justify-between"><span>最近解析</span><span onclick="clearHistory()" class="cursor-pointer hover:text-white">清除</span></h4>
            <div id="historyList" class="space-y-2"></div>
        </div>

        <p class="text-center text-[10px] text-slate-600 mt-4"></p>
    </div>

    <div id="toast" class="toast">消息</div>

    <script>
        let currentMode = 'video';
        let currentPlayableUrl = '';
        let isCurrentLive = false;
        function setMode(mode) {
            currentMode = mode;
            document.querySelectorAll('.mode-btn').forEach(b => {
                b.classList.remove('active', 'text-white');
                b.classList.add('text-slate-400');
            });
            document.getElementById(mode === 'video' ? 'modeVideo' : 'modeLive').classList.add('active', 'text-white');
            document.getElementById(mode === 'video' ? 'modeVideo' : 'modeLive').classList.remove('text-slate-400');
            
            document.getElementById('videoPanel').style.display = mode === 'video' ? 'block' : 'none';
            document.getElementById('livePanel').style.display = mode === 'live' ? 'block' : 'none';
            document.getElementById('result').classList.add('hidden');
            document.getElementById('historyArea').classList.toggle('hidden', mode !== 'video' || !hasHistory());
        }

        function hasHistory() { return JSON.parse(localStorage.getItem('bili_history') || '[]').length > 0; }

        function showToast(msg, type='success') {
            const t = document.getElementById('toast');
            t.innerText = msg;
            t.className = 'toast show ' + (type === 'warn' ? 'warn' : '');
            setTimeout(() => t.classList.remove('show'), 2500);
        }


        function loadHistory() {
            const h = JSON.parse(localStorage.getItem('bili_history') || '[]');
            const list = document.getElementById('historyList'); const area = document.getElementById('historyArea');
            list.innerHTML = ''; if (h.length === 0 || currentMode !== 'video') { area.classList.add('hidden'); return; }
            area.classList.remove('hidden');
            h.forEach(item => {
                const div = document.createElement('div');
                div.className = 'flex items-center gap-3 p-2 hover:bg-white/5 rounded-lg cursor-pointer';
                div.onclick = () => {
                    const source = new URL('https://www.bilibili.com/video/' + item.bvid);
                    if ((item.page || 1) > 1) source.searchParams.set('p', String(item.page));
                    document.getElementById('videoInput').value = source.href;
                    parseVideo();
                };
                const title = document.createElement('p');
                title.className = 'text-xs truncate text-slate-300 flex-1';
                title.textContent = item.title;
                div.appendChild(title);
                list.appendChild(div);
            });
        }
        function saveHistory(data) {
            let h = JSON.parse(localStorage.getItem('bili_history') || '[]'); 
            const page = data.page || 1;
            h = h.filter(x => x.bvid !== data.bvid || (x.page || 1) !== page);
            h.unshift({ bvid: data.bvid, page, title: data.title, pic: data.pic });
            if (h.length > 5) h.pop(); 
            localStorage.setItem('bili_history', JSON.stringify(h)); 
            loadHistory();
        }
        function clearHistory() { localStorage.removeItem('bili_history'); loadHistory(); }
        loadHistory();
        const initialText = new URLSearchParams(location.search).get('text');
        if (initialText) { document.getElementById('videoInput').value = initialText; parseVideo(); }

        // --- 弹幕层（resources=bilibarrage2） ---
        const dmState = { items: [], lastT: -1, lane: 0, requestId: 0 };
        function dmClear() {
            const layer = document.getElementById('danmakuLayer');
            if (layer) layer.innerHTML = '';
            dmState.items = []; dmState.lastT = -1; dmState.lane = 0;
            dmState.requestId++;
        }
        async function dmLoad(bvid, page, cid) {
            dmClear();
            const requestId = dmState.requestId;
            try {
                const res = await fetch('/player/?resources=bilibarrage2&id=' + encodeURIComponent(bvid) + '&p=' + encodeURIComponent(page));
                const j = await res.json();
                if (requestId !== dmState.requestId || Number(j.cid) !== Number(cid)) return;
                const d = j.data || {};
                const items = [];
                (d.RollBarrage || []).forEach(x => items.push({ text: x.text, t: x.time, type: 'roll', done: false }));
                (d.BottomBarrage || []).forEach(x => items.push({ text: x.text, t: x.time, type: 'bottom', done: false }));
                (d.TopBarrage || []).forEach(x => items.push({ text: x.text, t: x.time, type: 'top', done: false }));
                items.sort((a, b) => a.t - b.t);
                dmState.items = items;
            } catch (e) {}
        }
        function dmSpawn(item) {
            const layer = document.getElementById('danmakuLayer');
            if (!layer || !item.text) return;
            const el = document.createElement('div');
            el.textContent = item.text;
            el.style.position = 'absolute';
            el.style.whiteSpace = 'nowrap';
            if (item.type === 'roll') {
                const lanes = Math.max(1, Math.floor(layer.clientHeight / 26));
                el.style.top = ((dmState.lane % lanes) * 26 + 4) + 'px';
                dmState.lane += 1;
                el.style.left = '100%';
                el.style.transition = 'transform 9s linear';
                layer.appendChild(el);
                requestAnimationFrame(() => { el.style.transform = 'translateX(-' + (layer.clientWidth + el.offsetWidth + 20) + 'px)'; });
                setTimeout(() => el.remove(), 9200);
            } else {
                el.style.left = '50%';
                el.style.transform = 'translateX(-50%)';
                if (item.type === 'top') el.style.top = '6px'; else el.style.bottom = '8px';
                layer.appendChild(el);
                setTimeout(() => el.remove(), 4000);
            }
        }
        function dmTick(video) {
            if (!dmState.items.length || video.paused) return;
            const t = video.currentTime;
            if (t < dmState.lastT - 1.5) dmState.items.forEach(i => { i.done = false; });
            dmState.lastT = t;
            for (const item of dmState.items) {
                if (item.done || item.t > t) continue;
                item.done = true;
                if (t - item.t < 5) dmSpawn(item);
            }
        }
        document.getElementById('inlineVideo').addEventListener('timeupdate', function() { dmTick(this); });

        function copyLink() {
            const link = document.getElementById('link').value;
            if(link) { navigator.clipboard.writeText(link); showToast('已复制'); }
        }

        async function parseVideo() {
            const input = document.getElementById('videoInput').value;
            const isQuest = document.getElementById('questMode').checked;
            const qn = isQuest ? 64 : document.getElementById('videoQn').value;
            if (!input) { showToast('请输入内容'); return; }
            
            document.getElementById('loader').classList.remove('hidden'); 
            document.getElementById('result').classList.add('hidden');
            document.getElementById('bg-cover').style.opacity = '0';

            try {
                const res = await fetch('/api/video?text=' + encodeURIComponent(input) + '&qn=' + qn);
                const data = await res.json();
                if (data.status === 'success') {
                    showResult(data, isQuest);
                    saveHistory(data);
                } else showToast(data.message);
            } catch (e) { showToast('请求失败'); } 
            finally { document.getElementById('loader').classList.add('hidden'); }
        }

        async function parseLive() {
            const input = document.getElementById('liveInput').value;
            if (!input) { showToast('请输入房间号'); return; }
            
            document.getElementById('loader').classList.remove('hidden'); 
            document.getElementById('result').classList.add('hidden');
            document.getElementById('bg-cover').style.opacity = '0';

            try {
                const res = await fetch('/api/live?room=' + encodeURIComponent(input));
                const data = await res.json();
                if (data.status === 'success') {
                    showResult(data, false);
                } else showToast(data.message);
            } catch (e) { showToast('请求失败'); } 
            finally { document.getElementById('loader').classList.add('hidden'); }
        }

        function getPreviewUrl(data) { return data.playableUrl; }
        function startInlinePreview(url) {
            const video = document.getElementById('inlineVideo');
            video.classList.remove('hidden');
            video.src = url;
        }

        function showResult(data, isQuest) {
            let pic = '';
            try {
                const url = new URL(data.pic);
                if (url.hostname.endsWith('.hdslb.com')) {
                    url.protocol = 'https:';
                    pic = url.href;
                }
            } catch (e) {}
            currentPlayableUrl = data.playableUrl;
            isCurrentLive = data.isLive;
            if (pic) document.getElementById('resPic').src = pic;
            else document.getElementById('resPic').removeAttribute('src');
            document.getElementById('bg-cover').style.backgroundImage = pic ? 'url(' + JSON.stringify(pic) + ')' : '';
            document.getElementById('bg-cover').style.opacity = '0.4';
            document.getElementById('resTitle').innerText = data.title;
            document.getElementById('resAuthor').innerText = data.author;
            
            const tag = document.getElementById('resTag');
            const qn = document.getElementById('resQuality');
            const btnDl = document.getElementById('btnDownload');
            
            const btnPreview = document.getElementById('btnPreview');
            document.getElementById('link').value = data.playableUrl;
            btnPreview.href = data.playableUrl;
            if (!data.isLive) {
                btnPreview.onclick = (event) => { event.preventDefault(); startInlinePreview(getPreviewUrl(data)); };
            }
            if (data.isLive) {
                tag.innerText = 'LIVE';
                tag.className = 'text-[10px] bg-red-500/20 text-red-300 px-1.5 py-0.5 rounded font-bold uppercase';
                qn.innerText = data.format;
                btnDl.innerText = '复制直链';
                btnDl.href = '#';
                btnDl.onclick = (e) => { e.preventDefault(); navigator.clipboard.writeText(data.downloadUrl); showToast('直链已复制'); };
            } else {
                tag.innerText = 'VIDEO';
                tag.className = 'text-[10px] bg-pink-500/20 text-pink-300 px-1.5 py-0.5 rounded font-bold uppercase';
                const qnMap = { 116: '1080P+', 80: '1080P', 64: '720P', 32: '480P' };
                qn.innerText = isQuest ? 'Quest' : (qnMap[data.quality] || 'MP4');
                btnDl.innerText = '下载';
                btnDl.href = data.downloadUrl;
                btnDl.onclick = null;
            }
            
            document.getElementById('result').classList.remove('hidden');
            if (!data.isLive && data.bvid) dmLoad(data.bvid, data.page, data.cid);
            else dmClear();
        }
    </script>
</body>
</html>
`;

const MEDIA_HEADERS = ['Content-Type', 'Content-Length', 'Accept-Ranges', 'Content-Range'];
const HLS_TYPE = 'application/vnd.apple.mpegurl';
const STREAM_TYPES = new Set(['application/octet-stream', 'application/mp4']);

async function fetchMedia(target, method, headers) {
    let current = target;
    for (let hop = 0; hop <= 3; hop++) {
        const response = await fetch(current, { method, headers, redirect: 'manual' });
        if (!REDIRECT_STATUS.has(response.status)) return { response, finalUrl: current };

        const location = response.headers.get('Location');
        await response.body?.cancel();
        if (!location || hop === 3) throw new PublicSourceError('Bilibili 媒體重新導向無效');
        current = mediaUrl(location, current);
    }
}

function rewritePlaylist(body, base, host, bvid) {
    if (!body.trimStart().startsWith('#EXTM3U')) throw new PublicSourceError('Bilibili HLS 清單無效');
    return body.split(/\r?\n/).map(line => {
        if (!line.trim()) return line;
        if (!line.startsWith('#')) return proxyUrl(host, mediaUrl(line.trim(), base).href, '', false, bvid);
        if (line.startsWith('#EXT-X-KEY:') && !/(?:^|[:,])METHOD=NONE(?:,|$)/.test(line)) {
            throw new PublicSourceError('不支援需要額外授權的 HLS 媒體', 403);
        }
        return line.replace(/URI="([^"]+)"/g, (_, uri) => 'URI="' + proxyUrl(host, mediaUrl(uri, base).href, '', false, bvid) + '"');
    }).join('\n');
}

async function handleProxy(request, url, host) {
    const headers = new Headers({
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': MEDIA_HEADERS.join(', '),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    });
    try {
        const targetText = url.searchParams.get('url');
        if (!targetText) throw new PublicSourceError('缺少 Bilibili 媒體網址', 400);
        let target;
        try { target = mediaUrl(targetText); }
        catch (e) {
            if (e instanceof PublicSourceError) throw e;
            throw new PublicSourceError('Bilibili 媒體網址無效', 400);
        }
        const candidateBvid = url.searchParams.get('bvid') || '';
        const bvid = /^BV[a-zA-Z0-9]{10}$/.test(candidateBvid) ? candidateBvid : '';
        const upstream = new Headers({ 'Accept-Encoding': 'identity', Referer: videoReferer(bvid), 'User-Agent': PUBLIC_USER_AGENT });
        if (request.headers.has('Range')) upstream.set('Range', request.headers.get('Range'));
        const { response, finalUrl } = await fetchMedia(target, request.method, upstream);
        if (!response.ok) {
            const contentRange = response.headers.get('Content-Range');
            if (contentRange) headers.set('Content-Range', contentRange);
            await response.body?.cancel();
            const status = ACCESS_HTTP_STATUS.has(response.status) || [404, 416].includes(response.status) ? response.status : 502;
            throw new PublicSourceError('Bilibili 無法提供此公開媒體', status);
        }

        const type = (response.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
        const isPlaylist = type === HLS_TYPE || type === 'application/x-mpegurl' ||
            (STREAM_TYPES.has(type) && finalUrl.pathname.toLowerCase().endsWith('.m3u8'));
        const isMedia = type.startsWith('video/') || type.startsWith('audio/') || STREAM_TYPES.has(type);
        if (!isPlaylist && !isMedia) {
            await response.body?.cancel();
            throw new PublicSourceError('Bilibili 媒體格式無法識別');
        }
        if (isPlaylist) {
            headers.set('Content-Type', HLS_TYPE);
            if (request.method === 'HEAD') return new Response(null, { headers });
            if (Number(response.headers.get('Content-Length')) > 1048576) {
                await response.body?.cancel();
                throw new PublicSourceError('Bilibili HLS 清單太大');
            }
            const playlist = await response.text();
            if (playlist.length > 1048576) throw new PublicSourceError('Bilibili HLS 清單太大');
            return new Response(rewritePlaylist(playlist, finalUrl, host, bvid), { headers });
        }
        for (const name of MEDIA_HEADERS) {
            const value = response.headers.get(name);
            if (value) headers.set(name, value);
        }
        if (url.searchParams.get('dl') === '1') {
            const name = (url.searchParams.get('name') || 'bilibili').slice(0, 200);
            headers.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name) + '.mp4');
        }
        const body = request.method === 'HEAD' || response.status === 204 ? null : response.body;
        return new Response(body, { status: response.status, headers });
    } catch (e) {
        return new Response(e instanceof PublicSourceError ? e.message : 'Bilibili 媒體暫時無法連線', {
            status: e instanceof PublicSourceError ? e.status : 502, headers,
        });
    }
}

// --- 弹幕（VRChat 简-BiliPlayer resources=bilibarrage2 契约） ---
// 请求：GET /player/?resources=bilibarrage2&id=BVxxx&p=分P（可省）
// 返回：{ data: { TopBarrage: [{text,time}], BottomBarrage: [...], RollBarrage: [...] } }
// time 为秒（float，保留 1 位小数），用于对齐视频 currentTime。

// 极简 protobuf 解码：DmSegMobileReply.elems -> DanmakuElem。
// 真实字段（对真实 seg.so 逆向实测）：2=progress 毫秒(int32)，3=mode(int32)，7=content(string)；
// 1=id(int64，丢弃)、4=size、5=color、6=content hash(string)。注意不要用旧 XML 时代的字段表。
function parseDanmakuElems(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const elems = [];
    let p = 0;
    const rv = () => {
        // Number 累加：弹幕 progress（int32）精确；id（int64）超 2^53 会有精度损失但只用于跳过。
        let v = 0, s = 0, b;
        do { b = u8[p++]; v += (b & 0x7f) * Math.pow(2, s); s += 7; } while (b & 0x80);
        return v;
    };
    const skip = (wt) => {
        if (wt === 0) rv();
        else if (wt === 1) p += 8;
        else if (wt === 2) p += rv();
        else if (wt === 5) p += 4;
        else throw new Error('unsupported wire type: ' + wt);
    };
    // 真实响应在 elems 之后还有其它顶层字段（彩色弹幕配置等 JSON 块），
    // 对未知结构保持「尽力而为」：任何失步都停止外层循环，保留已解析的弹幕。
    while (p < u8.length) {
        let tag;
        try { tag = rv(); } catch (e) { break; }
        const fn = tag >>> 3, wt = tag & 7;
        if (fn === 1 && wt === 2) {
            // 注意求值顺序：先取长度（rv 会前移 p），再用移动后的 p 计算边界。
            const len = rv();
            const end = p + len;
            if (end > u8.length) break;
            const fields = {};
            let broken = false;
            while (p < end) {
                try {
                    const t2 = rv(), fn2 = t2 >>> 3, wt2 = t2 & 7;
                    if (wt2 === 0) fields[fn2] = rv();
                    else if (wt2 === 2) {
                        const l = rv();
                        if (p + l > u8.length) { broken = true; break; }
                        fields[fn2] = u8.subarray(p, p + l);
                        p += l;
                    }
                    else skip(wt2);
                } catch (e) { broken = true; break; }
            }
            p = end; // 无论内层是否失步，都按声明长度重新对齐
            if (!broken && fields[7] && fields[7].length) {
                elems.push({
                    text: new TextDecoder().decode(fields[7]),
                    time: (fields[2] || 0) / 1000,
                    mode: fields[3] || 1,
                    color: fields[4] || 16777215,
                });
            }
        } else {
            try { skip(wt); } catch (e) { break; }
        }
    }
    return elems;
}

function safeDecodeURIComponent(value) {
    try { return decodeURIComponent(value); } catch (e) { return value; }
}

const MAX_DANMAKU_SEGMENTS = 90;
const MAX_DANMAKU_ITEMS = 12000;
function capDanmakuList(list, budget) {
    if (list.length <= budget) return list;
    return Array.from({ length: budget }, (_, index) => list[Math.floor(index * list.length / budget)]);
}

async function resolveBarrage(bvid, page) {
    const selection = { page, cid: null };
    const pages = await fetchPublicJson(VIDEO_API, '/x/player/pagelist', { bvid });
    const { cid, duration, part } = selectVideoPart(pages, selection);
    const barrageMeta = { title: part, owner: '' };
    const segments = Math.min(Math.max(1, Math.ceil(duration / 360)), MAX_DANMAKU_SEGMENTS);
    const elems = [];
    for (let i = 1; i <= segments && elems.length < MAX_DANMAKU_ITEMS; i++) {
        const source = apiUrl(VIDEO_API, '/x/v2/dm/web/seg.so', { type: 1, oid: cid, pid: 0, segment_index: i });
        const response = await fetchPublicApi(source, { accept: 'application/octet-stream', bvid });
        const type = (response.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
        if (!type || type.startsWith('text/') || type.includes('json')) {
            await response.body?.cancel();
            throw new PublicSourceError('Bilibili 未提供公開彈幕資料');
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length) elems.push(...parseDanmakuElems(bytes).slice(0, MAX_DANMAKU_ITEMS - elems.length));
    }

    // 与 bil.ouo.chat 同款响应格式（简-BiliPlayer Udon 逐字段核对的 ground truth）：
    // time 为 5 位小数字符串，text 包 <color=#RRGGBB> Unity 富文本（颜色来自弹幕 color 字段）。
    const colorTag = (color, text) => '<color=#' + (Number(color) >>> 0).toString(16).padStart(6, '0').toUpperCase() + '>' + text + '</color>';
    const RollBarrage = [], BottomBarrage = [], TopBarrage = [];
    for (const el of elems) {
        if (!el.text) continue;
        const item = { time: el.time.toFixed(5), text: colorTag(el.color, el.text) };
        if (el.mode === 4) BottomBarrage.push(item);
        else if (el.mode === 5) TopBarrage.push(item);
        else if ((el.mode >= 1 && el.mode <= 3) || el.mode === 6) RollBarrage.push(item);
        // 7/8/9（特殊/高级弹幕）丢弃
    }
    const byTime = (a, b) => Number(a.time) - Number(b.time);
    RollBarrage.sort(byTime);
    BottomBarrage.sort(byTime);
    TopBarrage.sort(byTime);
    let data = { RollBarrage, BottomBarrage, TopBarrage };
    const total = RollBarrage.length + BottomBarrage.length + TopBarrage.length;
    if (total > MAX_DANMAKU_ITEMS) {
        const ratio = MAX_DANMAKU_ITEMS / total;
        data = {
            RollBarrage: capDanmakuList(RollBarrage, Math.max(1, Math.floor(RollBarrage.length * ratio))),
            BottomBarrage: capDanmakuList(BottomBarrage, Math.max(1, Math.floor(BottomBarrage.length * ratio))),
            TopBarrage: capDanmakuList(TopBarrage, Math.max(1, Math.floor(TopBarrage.length * ratio))),
        };
    }
    const result = {
        code: 200,
        title: barrageMeta.title,
        owner: barrageMeta.owner,
        bv: bvid,
        cid: cid,
        p: String(page),
        data: data,
    };
    return result;
}

export default {
    async fetch(request, env) {
        const directRelayReply = await handleDirectRelayRequest(request, env);
        if (directRelayReply !== null) return directRelayReply;
        const url = new URL(request.url);
        const host = url.origin;
        const path = url.pathname;

        if (request.method === 'OPTIONS') {
            return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Allow-Headers': '*' } });
        }

        if (request.method !== 'GET' && request.method !== 'HEAD') {
            return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD, OPTIONS' } });
        }

        // /live/房间号 直链入口
        const liveMatch = path.match(/^\/live\/(\d+)$/);
        if (liveMatch) {
            try {
                const res = await resolveLive(liveMatch[1], host);
                return videoRedirect(res.playableUrl);
            } catch (e) {
                return new Response(e instanceof PublicSourceError ? e.message : 'Bilibili 直播暫時無法連線', {
                    status: e instanceof PublicSourceError ? e.status : 502, headers: { 'Cache-Control': 'no-store' },
                });
            }
        }

        // VRChat 简-BiliPlayer 弹幕接口。Udon 侧只用字符串拼接（程序堆里没有 &id= 字面量），
        // 实际请求可能是 ?resources=bilibarrage2&id=BV、?resources=bilibarrage2?id=BV、
        // 甚至把 BV 直接粘在 resources 值后面。与原版服务器一致地宽容解析：
        // 整条查询串包含 bilibarrage2 即视为弹幕请求，BV 号和分 P 从整条查询串中提取。
        if (path === '/player' || path === '/player/') {
            const jsonHeaders = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
            const rawQuery = url.search.startsWith('?') ? url.search.slice(1) : (url.search || '');
            if (!rawQuery.toLowerCase().includes('bilibarrage2')) {
                // /player/?url=<B站链接/BV号> —— VRChat 电视直连播放入口：
                // 播放器无法解析 JSON，返回 302 跳到 /proxy 媒体流（支持 Range）。
                // 仅在带 url= 参数时触发；其它 resources 类型（musicimage 等）不受影响。
                const urlMatch = rawQuery.match(/url=([^&]*)/);
                const urlText = urlMatch ? safeDecodeURIComponent(urlMatch[1]) : '';
                const bv = urlMatch ? ((rawQuery.match(/(BV[a-zA-Z0-9]{10})/) || (urlText.match(/(BV[a-zA-Z0-9]{10})/) || []))[1]) : null;
                if (bv) {
                    const qn = parseInt((rawQuery.match(/qn=(\d+)/) || [])[1] || '116', 10) || 116;
                    try {
                        const part = readVideoPart(url.searchParams, urlText);
                        const res = await resolveVideo(bv, qn, host, part);
                        return videoRedirect(res.playableUrl);
                    } catch (e) {
                        const message = (e instanceof PublicSourceError || e instanceof VideoPartError) ? e.message : 'Bilibili 公開來源暫時無法連線';
                        return new Response(JSON.stringify({ status: 'error', message }), {
                            status: (e instanceof VideoPartError || e instanceof PublicSourceError) ? e.status : 502,
                            headers: { ...jsonHeaders, 'Cache-Control': 'no-store' },
                        });
                    }
                }
                return new Response(JSON.stringify({ status: 'error', message: '不支持的 resources 类型' }), { status: 200, headers: jsonHeaders });
            }
            const bv = (rawQuery.match(/(BV[a-zA-Z0-9]{10})/) || [])[1];
            if (!bv) return new Response(JSON.stringify({ status: 'error', message: '无效的 BV 号' }), { status: 200, headers: jsonHeaders });
            const p = parseInt((rawQuery.match(/(?:\?|&)p=(\d+)/) || [])[1] || '1', 10) || 1;
            try {
                const bar = await resolveBarrage(bv, p);
                return Response.json(bar, { headers: { ...jsonHeaders, 'Cache-Control': 'no-store' } });
            } catch (e) {
                return Response.json({ status: 'error', message: e instanceof PublicSourceError || e instanceof VideoPartError ? e.message : '無法取得公開彈幕' }, {
                    status: e instanceof PublicSourceError || e instanceof VideoPartError ? e.status : 502,
                    headers: { ...jsonHeaders, 'Cache-Control': 'no-store' },
                });
            }
        }

        if (path === '/proxy') return handleProxy(request, url, host);
        if (path === '/' || path === '') return new Response(UI(host), { headers: { 'Content-Type': 'text/html;charset=UTF-8' } });

        if (path === '/v') return Response.json({ version: VERSION }, { headers: { 'Cache-Control': 'no-store' } });

        const decodedPath = decodeURIComponent(path);
        const bvMatch = decodedPath.match(/(BV[a-zA-Z0-9]{10})/i);
        const b23Match = decodedPath.match(/b23\.tv\/([a-zA-Z0-9]+)/i);
        const liveRoomMatch = decodedPath.match(/live\.bilibili\.com\/(\d+)/i);

        if (!path.startsWith('/api/') && !path.startsWith('/proxy') && !path.startsWith('/v') && path !== '/') {
            if (liveRoomMatch) {
                try {
                    const res = await resolveLive(liveRoomMatch[1], host);
                    return videoRedirect(res.playableUrl);
                } catch (e) {
                    return Response.json({ status: 'error', message: e instanceof PublicSourceError ? e.message : 'Bilibili 直播暫時無法連線' }, { status: e instanceof PublicSourceError ? e.status : 502 });
                }
            }

            if (bvMatch || b23Match) {
                let finalBvid = bvMatch ? bvMatch[1] : null;
                let partSource = decodedPath.slice(1);
                if (b23Match && !finalBvid) {
                    partSource = await expandShortLink(b23Match[1]) || partSource;
                    finalBvid = partSource.match(/(BV[a-zA-Z0-9]{10})/)?.[1];
                    const shortLiveMatch = partSource.match(/live\.bilibili\.com\/(\d+)/i);
                    if (shortLiveMatch && !finalBvid) {
                        try { return videoRedirect((await resolveLive(shortLiveMatch[1], host)).playableUrl); }
                        catch (e) { return Response.json({ status: 'error', message: e.message }, { status: e instanceof PublicSourceError ? e.status : 502 }); }
                    }
                }

                if (finalBvid) {
                    try {
                        const { page, cid } = readVideoPart(url.searchParams, partSource);
                        const destination = new URL('/', host);
                        const source = new URL(`/video/${finalBvid}`, VIDEO_SITE);
                        if (page !== null) source.searchParams.set('p', String(page));
                        if (cid !== null) source.searchParams.set('cid', String(cid));
                        destination.searchParams.set('text', page !== null || cid !== null ? source.href : finalBvid);
                        return videoRedirect(destination.href);
                    } catch (e) {
                        if (!(e instanceof VideoPartError)) throw e;
                        return new Response(JSON.stringify({ status: 'error', message: e.message }), {
                            status: e.status,
                            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
                        });
                    }
                }
            }
        }

        // 视频 API
        if (path === '/api/video') {
            let text = url.searchParams.get('text');
            const qn = parseInt(url.searchParams.get('qn')) || 116;
            if (!text) return new Response(JSON.stringify({ status: 'error', message: 'Missing text' }), { status: 400 });

            const b23Match = text.match(/b23\.tv\/([a-zA-Z0-9]+)/);
            if (b23Match) text = await expandShortLink(b23Match[1]) || text;

            const bvMatch = text.match(/(BV[a-zA-Z0-9]{10})/);
            if (!bvMatch) return new Response(JSON.stringify({ status: 'error', message: '无效的 BV 号' }), { status: 200, headers: { 'Content-Type': 'application/json' } });

            try {
                const part = readVideoPart(url.searchParams, text);
                const res = await resolveVideo(bvMatch[1], qn, host, part);
                return new Response(JSON.stringify({ status: 'success', ...res }), {
                    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
                });
            } catch (e) {
                const message = (e instanceof PublicSourceError || e instanceof VideoPartError) ? e.message : 'Bilibili 公開來源暫時無法連線';
                const diagnostic = e instanceof PublicSourceError ? e.diagnostic : undefined;
                return new Response(JSON.stringify({ status: 'error', message, diagnostic }), {
                    status: (e instanceof VideoPartError || e instanceof PublicSourceError) ? e.status : 502,
                    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
                });
            }
        }

        // 直播 API
        if (path === '/api/live') {
            let room = url.searchParams.get('room');
            if (!room) return new Response(JSON.stringify({ status: 'error', message: 'Missing room' }), { status: 400 });

            const b23Match = room.match(/b23\.tv\/([a-zA-Z0-9]+)/);
            if (b23Match) room = await expandShortLink(b23Match[1]) || room;

            // 提取房间号：优先匹配 live.bilibili.com/数字，否则直接匹配纯数字
            const roomId = room.match(/live\.bilibili\.com\/(\d+)/)?.[1] || room.match(/(?<![a-zA-Z])(\d+)(?![a-zA-Z])/)?.[1] || room.match(/(\d+)/)?.[1];
            if (!roomId) return new Response(JSON.stringify({ status: 'error', message: '无效的房间号' }), { status: 200, headers: { 'Content-Type': 'application/json' } });

            try {
                const res = await resolveLive(roomId, host);
                return new Response(JSON.stringify({ status: 'success', ...res }), {
                    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
                });
            } catch (e) {
                return Response.json({ status: 'error', message: e instanceof PublicSourceError ? e.message : 'Bilibili 直播暫時無法連線' }, {
                    status: e instanceof PublicSourceError ? e.status : 502, headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' },
                });
            }
        }

        return new Response('Not Found', { status: 404 });
    }
}

export { resolveVideo, resolveBarrage, parseDanmakuElems };
