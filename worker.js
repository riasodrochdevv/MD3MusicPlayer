/**
 * MD3 Player gateway — Cloudflare Worker (ES module).
 *
 * Зачем: браузер не может напрямую ходить в api.music.yandex.net (нет CORS), а ссылки
 * на файлы Яндекс Музыки требуют подписи. Шлюз без хранилища: ваш токен живёт только
 * в браузере плеера и приходит в заголовке X-YM-Token.
 *
 * Деплой: dash.cloudflare.com → Workers & Pages → Create → Hello World → Edit code →
 * вставьте этот файл → Deploy. Адрес вида https://имя.ваш-аккаунт.workers.dev вставьте
 * в плеере: Настройки → Сервисы → Яндекс Музыка.
 *
 * Необязательно: в Settings → Variables добавьте ALLOW_ORIGIN = https://ваш-сайт.github.io,
 * тогда шлюз будет отвечать только вашему сайту.
 *
 * Неофициальный API: Яндекс может изменить его в любой момент. Для полных треков нужна
 * подписка Яндекс Плюс, без неё сервис отдаёт 30-секундные фрагменты.
 */
const API = 'https://api.music.yandex.net';
const OAUTH = 'https://oauth.yandex.ru';
// Данные приложения Яндекс Музыки для Android: их используют все сторонние клиенты
const CLIENT_ID = '23cabbbdc6cd418abb4b39c32c41195d';
const CLIENT_SECRET = '53bc75238f0c4d08a118e51fe9203300';
const MUSIC_CLIENT = 'YandexMusicAndroid/24026191';
const FILE_CLIENT = 'YandexMusicDesktopAppWindows/5.95.0';
const SIGN_KEY = 'kzqU4XhfCaY6B6JTHODeq5';
const API_PATHS = /^(account|search|tracks|artists|albums|playlists|users|rotor|landing3|genres|feed)(\/|$)/;

const cors = (env, extra = {}) => ({
  'Access-Control-Allow-Origin': (env && env.ALLOW_ORIGIN) || '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-YM-Token, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
  'Access-Control-Max-Age': '86400',
  Vary: 'Origin',
  ...extra,
});
const json = (env, data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: cors(env, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }) });

/** sign = base64(HMAC-SHA256(key, ts + trackId + quality + codecs.join('') + transport)) без последнего символа */
export async function fileSign(ts, trackId, codecs, quality, transport) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(SIGN_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}${trackId}${quality}${codecs.join('')}${transport}`)));
  let s = '';
  for (const b of sig) s += String.fromCharCode(b);
  return btoa(s).slice(0, -1);
}

async function fileInfo(id, token) {
  let last = null;
  // Яндекс сам выбирает кодек из перечисленных: сначала AAC, потом MP3
  for (const codecs of [['aac-mp4', 'mp3'], ['mp3']]) {
    const ts = Math.floor(Date.now() / 1000);
    const q = new URLSearchParams({
      ts: String(ts), trackId: String(id), quality: 'lossless', codecs: codecs.join(','), transports: 'raw',
      sign: await fileSign(ts, id, codecs, 'lossless', 'raw'),
    });
    const r = await fetch(`${API}/get-file-info?${q}`, {
      headers: { Authorization: `OAuth ${token}`, 'X-Yandex-Music-Client': FILE_CLIENT },
    });
    if (r.status === 401 || r.status === 403) throw Object.assign(new Error('Яндекс не принимает токен'), { status: 401 });
    let j = null;
    try { j = await r.json(); } catch (e) { /* ignore */ }
    const d = j && j.result && j.result.downloadInfo;
    if (!d) { last = (j && j.error && (j.error.message || j.error.name)) || `get-file-info ${r.status}`; continue; }
    const url = d.url || (d.urls && d.urls[0]);
    if (!url) { last = 'нет ссылки на файл'; continue; }
    return { url, codec: d.codec, bitrate: d.bitrate, quality: d.quality, preview: d.quality === 'preview' };
  }
  throw new Error(last || 'нет доступного файла');
}

const tokenOf = (req, url) => req.headers.get('X-YM-Token') || url.searchParams.get('t') || '';

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
    try {
      if (p === '/') return json(env, { ok: true, name: 'md3-gateway', ym: true, au: true });

      /* --- вход: OAuth Device Flow (код вводится на ya.ru/device) --- */
      if (p === '/ym/auth/start') {
        const f = new URLSearchParams({
          client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
          device_id: url.searchParams.get('d') || 'md3-player', device_name: 'MD3 Player',
        });
        const r = await fetch(`${OAUTH}/device/code`, { method: 'POST', body: f });
        return json(env, await r.json(), r.ok ? 200 : 502);
      }
      if (p === '/ym/auth/poll') {
        const f = new URLSearchParams({
          grant_type: 'device_code', code: url.searchParams.get('code') || '',
          client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
        });
        const r = await fetch(`${OAUTH}/token`, { method: 'POST', body: f });
        const d = await r.json();
        // токен отдаём только access_token'ом, остальное браузеру не нужно
        return json(env, d.access_token ? { access_token: d.access_token, expires_in: d.expires_in } : d, 200);
      }

      /* --- прокси API (только нужные разделы) --- */
      if (p.startsWith('/ym/api/')) {
        const path = decodeURIComponent(p.slice('/ym/api/'.length));
        if (!API_PATHS.test(path)) return json(env, { error: 'path not allowed' }, 403);
        const token = tokenOf(req, url);
        if (!token) return json(env, { error: 'no token' }, 401);
        const init = {
          method: req.method === 'POST' ? 'POST' : 'GET',
          headers: { Authorization: `OAuth ${token}`, 'X-Yandex-Music-Client': MUSIC_CLIENT, 'Accept-Language': 'ru' },
        };
        if (init.method === 'POST') {
          init.body = await req.text();
          init.headers['Content-Type'] = req.headers.get('Content-Type') || 'application/json';
        }
        const qs = new URLSearchParams(url.search);
        qs.delete('t');
        const r = await fetch(`${API}/${path}${qs.toString() ? '?' + qs : ''}`, init);
        return new Response(await r.text(), { status: r.status, headers: cors(env, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }) });
      }

      /* --- ссылка на файл трека --- */
      if (p === '/ym/file') {
        const id = url.searchParams.get('id');
        const token = tokenOf(req, url);
        if (!id || !/^\d+$/.test(id)) return json(env, { error: 'bad id' }, 400);
        if (!token) return json(env, { error: 'no token' }, 401);
        try { return json(env, await fileInfo(id, token)); }
        catch (e) { return json(env, { error: e.message }, e.status || 502); }
      }

      /* --- поток файла через шлюз (для скачивания и запасной вариант воспроизведения) --- */
      if (p === '/ym/stream') {
        const id = url.searchParams.get('id');
        const token = tokenOf(req, url);
        if (!id || !/^\d+$/.test(id) || !token) return json(env, { error: 'bad request' }, 400);
        const info = await fileInfo(id, token);
        return pipe(env, req, info.url, { 'X-YM-Preview': info.preview ? '1' : '0', 'X-YM-Codec': info.codec || '' });
      }

      /* --- поток трека Audius (если браузер не может скачать напрямую) --- */
      if (p === '/au/stream') {
        const host = url.searchParams.get('host') || '';
        const id = url.searchParams.get('id') || '';
        if (!/^https:\/\/[a-z0-9.-]+$/i.test(host) || !/^[A-Za-z0-9]+$/.test(id)) return json(env, { error: 'bad request' }, 400);
        return pipe(env, req, `${host}/v1/tracks/${id}/stream?app_name=MD3Player`);
      }

      return json(env, { error: 'not found' }, 404);
    } catch (e) {
      return json(env, { error: String((e && e.message) || e) }, 502);
    }
  },
};

/** отдаёт файл с CORS и поддержкой Range (перемотка) */
async function pipe(env, req, target, extra = {}) {
  const h = {};
  const range = req.headers.get('Range');
  if (range) h.Range = range;
  const r = await fetch(target, { headers: h, redirect: 'follow' });
  const out = {};
  for (const k of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges']) {
    const v = r.headers.get(k);
    if (v) out[k] = v;
  }
  return new Response(r.body, { status: r.status, headers: cors(env, { ...out, ...extra, 'Cache-Control': 'private, max-age=600' }) });
}
