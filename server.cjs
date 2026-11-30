'use strict';
const http = require('node:http');
const { chromium } = require('playwright');

const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { createHash, randomBytes } = require('node:crypto');

const site = 'https://www.kubb.tv';
const api = 'https://m10.kubb.tv';
const rank = 'https://rankv21.kubb.tv';
const pageSize = 24;
const catalogs = {
  movie: { id: 'kubb-movies', name: 'Kubb.tv Movies', category: '0,1,3' },
  series: { id: 'kubb-series', name: 'Kubb.tv Series', category: '0,1,4' },
};
const manifest = {
  id: 'local.kubb.stremio',
  version: '0.3.1',
  name: 'Kubb.tv',
  description: 'Browse and search Kubb.tv movies and series.',
  behaviorHints: { configurable: true },
  resources: ['catalog', 'meta', 'stream'],
  types: Object.keys(catalogs),
  idPrefixes: ['kubb:'],
  catalogs: Object.entries(catalogs).map(([type, { id, name }]) => ({
    type, id, name, extra: [{ name: 'search' }, { name: 'skip' }],
  })),
};

async function request(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`Kubb API HTTP ${response.status}`);
  return response;
}

let configPromise;
let configExpires = 0;
function getConfig() {
  if (!configPromise || Date.now() >= configExpires) {
    configExpires = Date.now() + 15 * 60 * 1000;
    configPromise = request(`${site}/list`).then(response => response.text()).then(html => {
      const match = html.match(/"pConfig"\s*:\s*(\{[^}]+\})/);
      if (!match) throw new Error('Kubb request configuration missing');
      const config = JSON.parse(match[1]);
      if (!config.publicKey || !config.privateKey?.[0]) throw new Error('Invalid Kubb configuration');
      return config;
    }).catch(error => {
      configPromise = undefined;
      throw error;
    });
  }
  return configPromise;
}

function encodeQuery(parameters) {
  return new URLSearchParams(parameters).toString().replaceAll('+', '%20');
}

async function kubbRequest(endpoint, parameters, post) {
  const query = encodeQuery(parameters);
  for (let attempt = 0; attempt < 2; attempt++) {
    const config = await getConfig();
    const input = `${config.publicKey}&${decodeURIComponent(query).toLowerCase()}&${config.privateKey[0]}`;
    const signature = { vv: createHash('md5').update(input).digest('hex'), pub: config.publicKey };
    const options = post ? { method: 'POST', body: new URLSearchParams({ ...post, ...signature }) } : {};
    const url = `${endpoint}?${query}${post ? '' : `&${encodeQuery(signature)}`}`;
    const { data } = await (await request(url, options)).json();
    if (data?.code === 0) return data.info?.[0];
    if (attempt === 0 && data?.msg?.includes('签名')) {
      configPromise = undefined;
      continue;
    }
    throw new Error('Kubb metadata request failed');
  }
}

const keyPattern = /^[a-zA-Z0-9]{6,32}$/;
function imageUrl(value, fullSize = false) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const url = URL.parse(value.trim(), site);
  if (!url) return undefined;
  if (!['http:', 'https:'].includes(url.protocol)) return undefined;
  if (url.hostname === 'static.dnvod.tv') url.hostname = 'static.kubb.tv';
  url.protocol = 'https:';
  if (fullSize) {
    url.pathname = url.pathname.replace(/(\d)s(?=\.(?:gif|jpe?g|png|webp)$)/i, '$1');
  }
  return url.href;
}

function posterUrl(item) {
  return imageUrl(item.image) || imageUrl(item.imgPath, true);
}

function toMeta(item, type, key) {
  return {
    id: `kubb:${key}`,
    type,
    name: item.title,
    poster: posterUrl(item),
    description: keyPattern.test(item.contxt || '') ? undefined : item.contxt || undefined,
    releaseInfo: String(item.year || item.post_Year || item.postTime || '').slice(0, 4) || undefined,
  };
}

function mediaType(item) {
  const category = (item.videoClassID || item.cid || '').split(',')[2];
  if (item.atypeName === '电影' || item.isFilm || category === '3') return 'movie';
  if (item.atypeName === '电视剧' || item.isSerial || ['4', '5', '6'].includes(category) ||
      item.languagesPlayList?.playList?.length > 1) return 'series';
  return 'movie';
}

async function getCatalog(type, extras) {
  const search = (extras.get('search') || '').trim().slice(0, 150);
  const skip = Number(extras.get('skip') || 0);
  if (!Number.isSafeInteger(skip) || skip < 0 || skip > 24000) return { metas: [] };
  const page = Math.floor(skip / pageSize) + 1;
  let result;
  if (search) {
    result = await kubbRequest(`${rank}/v3/list/briefsearch`, {
      tags: search, orderby: 4, page, size: pageSize, desc: 0, isserial: -1,
    }, { tags: search });
  } else {
    result = await kubbRequest(`${api}/api/list/Search`, {
      cinema: 1, page, size: pageSize, orderby: 1, desc: 1,
      cid: catalogs[type].category, isIndex: -1, isfree: -1,
    });
  }
  const metas = new Map();
  for (const item of (result?.result || []).slice(skip % pageSize)) {
    const key = item.key || item.vid || item.contxt;
    if (item.title && keyPattern.test(key || '') && mediaType(item) === type) {
      metas.set(key, toMeta(item, type, key));
    }
  }
  return { metas: [...metas.values()] };
}

async function getDetails(key) {
  return kubbRequest(`${api}/v3/video/detail`, {
    cinema: 1, device: 1, player: 'CkPlayer', tech: 'HLS', country: 'HU',
    lang: 'cns', v: 1, id: key, region: 'MY',
  });
}

async function getVideos(key, details) {
  const result = await kubbRequest(`${api}/v3/video/languagesplaylist`, {
    cinema: 1, vid: key, lsk: 1, taxis: details.taxis ?? 0, cid: details.cid || '',
  });
  return (result?.playList || []).filter(episode => keyPattern.test(episode.key || ''))
    .map((episode, index) => ({
      id: `kubb:${key}:ep-${episode.key}`,
      title: episode.name || `Episode ${index + 1}`,
      season: 1,
      episode: index + 1,
      thumbnail: imageUrl(episode.imgPath, true) || posterUrl(details),
    }));
}

const tmdbToken = process.env.TMDB_READ_TOKEN?.trim();
const tmdbCredit = ' This product uses the TMDB API but is not endorsed or certified by TMDB.';
if (tmdbToken) {
  manifest.description += tmdbCredit;
}

function normalizedTitle(value) {
  return (value || '').normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}]/gu, '');
}

function tmdbImage(path, size) {
  if (typeof path !== 'string' || !/^\/[A-Za-z0-9_-]+\.(?:jpg|png|webp)$/i.test(path)) return undefined;
  return `https://image.tmdb.org/t/p/${size}${path}`;
}

async function tmdb(path, params, token) {
  const response = await fetch(`https://api.themoviedb.org/3/${path}?${new URLSearchParams(params)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error(`TMDB HTTP ${response.status}`);
  return response.json();
}

async function enrichArtwork(meta, token) {
  if (!token || !/^\d{4}$/.test(meta.releaseInfo || '')) return;
  const movie = meta.type === 'movie';
  const type = movie ? 'movie' : 'tv';
  const locale = process.env.TMDB_LANGUAGE || 'zh-TW';
  const part = movie ? null : meta.name.match(/^(.+?)\s*第(\d+|[一二三四五六七八九十])部$/);
  const chineseNumbers = '一二三四五六七八九十';
  const seasonNumber = part ? Number(part[2]) || chineseNumbers.indexOf(part[2]) + 1 : 1;
  const searchName = part?.[1] || meta.name;
  const title = normalizedTitle(searchName);
  try {
    const { results } = await tmdb(`search/${type}`, {
      query: searchName, language: locale,
      ...(!part || seasonNumber === 1 ? { [movie ? 'year' : 'first_air_date_year']: meta.releaseInfo } : {}),
    }, token);
    const matches = (results || []).filter(item => {
      const names = movie ? [item.title, item.original_title] : [item.name, item.original_name];
      const date = movie ? item.release_date : item.first_air_date;
      return (part && seasonNumber > 1 || date?.slice(0, 4) === meta.releaseInfo) &&
        names.some(name => normalizedTitle(name) === title);
    });
    if (matches.length !== 1) return;
    const match = matches[0];
    const season = meta.videos?.length
      ? await tmdb(`tv/${match.id}/season/${seasonNumber}`, { language: locale }, token)
      : undefined;
    const episodes = season?.episodes;
    if (part && (!season || (seasonNumber > 1 && season.air_date?.slice(0, 4) !== meta.releaseInfo))) return;
    const kubbPoster = meta.poster;
    const backdrop = tmdbImage(match.backdrop_path, 'w1280');
    meta.poster = tmdbImage(season?.poster_path || match.poster_path, 'w500') || meta.poster;
    meta.background = backdrop || meta.background;
    if (!meta.videos?.length) return;

    // Use the series backdrop where Kubb did not provide an episode image.
    for (const video of meta.videos) {
      if (video.thumbnail === kubbPoster) video.thumbnail = tmdbImage(match.backdrop_path, 'w300') || video.thumbnail;
    }
    // Require a complete numbered match before attaching episode-specific stills.
    if (episodes?.length !== meta.videos.length || !meta.videos.every(video =>
      /^\d+$/.test(video.title) && Number(video.title) === video.episode)) return;
    const byNumber = new Map(episodes.map(episode => [episode.episode_number, episode]));
    if (!meta.videos.every(video => byNumber.has(video.episode))) return;
    for (const video of meta.videos) {
      video.thumbnail = tmdbImage(byNumber.get(video.episode).still_path, 'w300') || video.thumbnail;
    }
  } catch (error) {
    console.warn('TMDB artwork unavailable:', error.message);
  }
}

const browserIdleMs = 5 * 60 * 1000;
let browserPromise;
let closingBrowser;
let idleTimer;

async function getBrowser() {
  if (closingBrowser) await closingBrowser;
  browserPromise ??= chromium.launch({ headless: true }).then(browser => {
    const launched = browserPromise;
    browser.once('disconnected', () => {
      if (browserPromise === launched) browserPromise = undefined;
    });
    return browser;
  }).catch(error => {
    browserPromise = undefined;
    throw error;
  });
  return browserPromise;
}

async function resolvePlaylist(pageUrl) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    const playlist = page.waitForResponse(response => {
      const url = new URL(response.url());
      return response.ok() && url.protocol === 'https:' &&
        url.pathname.endsWith('.m3u8') && url.searchParams.has('vv') &&
        url.searchParams.has('pub');
    }, { timeout: 25000 });
    const [response] = await Promise.all([
      playlist, page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 18000 }),
    ]);
    return response.url();
  } finally {
    await page.close();
  }
}

const requests = new Map();

function scheduleBrowserClose() {
  if (requests.size || !browserPromise) return;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    const idleBrowser = browserPromise;
    browserPromise = undefined;
    closingBrowser = idleBrowser?.then(browser => browser.close())
      .catch(error => console.warn('Chromium idle shutdown:', error.name))
      .finally(() => { closingBrowser = undefined; });
  }, browserIdleMs);
  idleTimer.unref();
}

function resolveStream(id, page) {
  if (!requests.has(id)) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    requests.set(id, resolvePlaylist(page).finally(() => {
      requests.delete(id);
      scheduleBrowserClose();
    }));
  }
  return requests.get(id);
}

async function handler(url) {
  let token = tmdbToken;
  let path = url.pathname;
  const configured = path.match(/^\/c\/([a-f0-9]{48})(\/.*)$/);
  if (configured) {
    try { token = await readFile(join(configDirectory, configured[1]), 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    path = configured[2];
  }
  if (path === '/health') return { ok: true };
  if (path === '/manifest.json') return token && !tmdbToken ? { ...manifest, description: manifest.description + tmdbCredit } : manifest;
  const catalog = path.match(/^\/catalog\/(movie|series)\/([^/]+)(?:\/([^/]*))?\.json$/);
  if (catalog) {
    const [, type, catalogId, embedded] = catalog;
    if (catalogId !== catalogs[type].id && !(type === 'series' && catalogId === 'kubb-test')) return null;
    return getCatalog(type, embedded ? new URLSearchParams(embedded) : url.searchParams);
  }
  const media = decodeURIComponent(path).match(
    /^\/(meta|stream)\/(movie|series)\/(kubb:([a-zA-Z0-9]{6,32})(?::(ep-[a-zA-Z0-9]{6,32}|[1-9][0-9]*))?)\.json$/,
  );
  if (!media) return null;
  const [, resource, type, id, key, episodeId] = media;
  if (resource === 'meta') {
    if (episodeId) return null;
    const details = await getDetails(key);
    if (!details?.title) return null;
    const meta = toMeta(details, type, key);
    meta.background = imageUrl(details.background || details.backdrop) || meta.poster;
    if (type === 'series') meta.videos = await getVideos(key, details);
    await enrichArtwork(meta, token);
    return { meta };
  }
  let episodeKey = episodeId?.startsWith('ep-') ? episodeId.slice(3) : undefined;
  if (type === 'series' && episodeId && !episodeKey) {
    const details = await getDetails(key);
    if (!details) return { streams: [] };
    const videos = await getVideos(key, details);
    episodeKey = videos[Number(episodeId) - 1]?.id.split(':ep-')[1];
  }
  if (type === 'series' && !episodeKey || type === 'movie' && episodeId) return { streams: [] };
  const page = new URL(`${site}/play/${key}`);
  if (episodeKey) page.searchParams.set('id', episodeKey);
  const browserLink = { name: 'Kubb.tv in browser', externalUrl: page.href };
  try {
    const url = await resolveStream(id, page.href);
    return { streams: [{ name: 'Kubb.tv HLS', url, behaviorHints: { notWebReady: true } }, browserLink] };
  } catch (error) {
    console.warn('Unable to resolve Kubb.tv HLS:', error.name);
    return { streams: [browserLink] };
  }
}

const configDirectory = process.env.KUBB_CONFIG_DIR || '/app/config';
const configurationPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Configure Kubb.tv for Stremio</title>
<style>
:root{color-scheme:dark;font:16px system-ui;background:#15131c;color:#f4f1fa}
main{max-width:34rem;margin:12vh auto;padding:1.5rem}
form{display:grid;gap:.8rem;margin-block:1.5rem}
input,button{font:inherit;padding:.65rem;border-radius:.45rem;border:1px solid #68617b}
button{background:#6248aa;color:white;cursor:pointer}
a{color:#c7b6ff} p{line-height:1.5} input{width:100%;box-sizing:border-box}
</style></head>
<body><main><h1>Kubb.tv for Stremio</h1>
<p>Add your TMDB token for extra artwork, or install with the server defaults.</p>
<form id="setup">
<label for="token">TMDB API Read Access Token (optional)</label>
<input id="token" type="password" autocomplete="off" spellcheck="false" maxlength="2048">
<button type="submit">Check token and prepare install link</button>
</form>
<p id="status" role="status"></p>
<p><a id="install" href="manifest.json">Install in Stremio</a></p>
<label for="manifest">Manifest URL</label><input id="manifest" readonly>
<p><a href="https://www.themoviedb.org/settings/api" rel="noreferrer">Get a TMDB token</a></p>
<p><a href="https://www.themoviedb.org/" rel="noreferrer"><img src="https://www.themoviedb.org/assets/2/v4/logos/v2/blue_short-171f3e3fc3c2421bce99c9f007147f1ff27b06321ffd6652bbe0d501f0ba4f6e.svg" alt="TMDB" width="100"></a></p>
<p>This product uses the TMDB API but is not endorsed or certified by TMDB.</p>
<script>
const field = document.querySelector('#token');
const manifest = document.querySelector('#manifest');
const install = document.querySelector('#install');
const status = document.querySelector('#status');
function setInstall(path) {
  const url = new URL(path, location.href);
  manifest.value = url.href;
  install.href = url.href.replace(/^https?:/, 'stremio:');
}
setInstall('manifest.json');
document.querySelector('#setup').addEventListener('submit', async event => {
  event.preventDefault();
  const token = field.value.trim();
  if (!token) { setInstall('manifest.json'); status.textContent = 'Using server defaults.'; return; }
  const button = event.submitter;
  button.disabled = true;
  status.textContent = 'Checking TMDB token…';
  try {
    const response = await fetch(new URL('configure', location.href), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not save these settings.');
    field.value = '';
    setInstall(data.manifest);
    status.textContent = 'TMDB connected. Your install link is ready.';
  } catch (error) {
    status.textContent = error.message;
  } finally { button.disabled = false; }
});
</script></main></body></html>`;

async function createConfiguration(request) {
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '') ||
      ['cross-site', 'same-site'].includes(request.headers['sec-fetch-site'])) {
    return [415, { error: 'Submit settings from the Configure page.' }];
  }
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 4096) return [413, { error: 'Token is too long.' }];
  }
  let token;
  try { token = JSON.parse(body)?.token?.trim(); } catch {}
  if (!token || !/^[A-Za-z0-9_.-]{20,2048}$/.test(token)) {
    return [400, { error: 'Enter the TMDB API Read Access Token.' }];
  }
  const check = await fetch('https://api.themoviedb.org/3/authentication', {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(6000),
  });
  if (check.status === 401 || check.status === 403) {
    return [400, { error: 'TMDB rejected this token.' }];
  }
  if (!check.ok) return [502, { error: 'TMDB is unavailable. Try again shortly.' }];
  const id = randomBytes(24).toString('hex');
  await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  await writeFile(join(configDirectory, id), token, { flag: 'wx', mode: 0o600 });
  return [201, { manifest: `c/${id}/manifest.json` }];
}

http.createServer(async (request, response) => {
  let payload;
  let status = 200;
  try {
    const url = new URL(request.url, 'http://localhost');
    const configure = url.pathname === '/configure' || /^\/c\/[a-f0-9]{48}\/configure$/.test(url.pathname);
    if (request.method === 'GET' && (configure || url.pathname === '/')) {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
      });
      response.end(configurationPage);
      return;
    }
    if (request.method === 'POST' && configure) {
      [status, payload] = await createConfiguration(request);
      if (payload.manifest && url.pathname !== '/configure') payload.manifest = '../../' + payload.manifest;
    } else {
      payload = request.method === 'GET' ? await handler(url) : null;
      if (!payload) status = 404;
    }
  } catch (error) {
    console.warn('Request failed:', error.name);
    status = 502;
  }
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(payload ?? {}));
}).listen(7000, '0.0.0.0');
