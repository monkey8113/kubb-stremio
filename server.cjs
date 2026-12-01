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
const prefix = 'kubb:';
const catalogs = {
  movie: { id: 'kubb-movies', name: 'Kubb.tv Movies', category: '0,1,3' },
  series: { id: 'kubb-series', name: 'Kubb.tv Series', category: '0,1,4' },
};
const manifest = {
  id: 'local.kubb.stremio',
  version: '0.4.1',
  name: 'Kubb.tv',
  description: 'Browse and search Kubb.tv movies and series.',
  behaviorHints: { configurable: true },
  resources: ['catalog', 'meta', 'stream'],
  types: Object.keys(catalogs),
  idPrefixes: [prefix],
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

async function getTitle(key, type) {
  const details = await getDetails(key);
  if (!details?.title) return undefined;
  const meta = toMeta(details, type, key);
  meta.background = imageUrl(details.background || details.backdrop) || meta.poster;
  if (type === 'series') meta.videos = await getVideos(key, details);
  return { meta };
}

const matchCache = new Map();
const aliasCache = new Map();

function remember(cache, key, value, ttl) {
  if (cache.size >= 500) cache.delete(cache.keys().next().value);
  cache.set(key, { value, expires: Date.now() + ttl });
}

function recalled(cache, key) {
  const entry = cache.get(key);
  if (!entry || entry.expires <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function namedPart(meta) {
  const part = meta.type === 'series' && meta.name.match(/^(.+?)\s*第(\d+|[一二三四五六七八九十])[部季]$/);
  const number = part ? Number(part[2]) || '一二三四五六七八九十'.indexOf(part[2]) + 1 : 1;
  return { part: Boolean(part), season: number, name: part ? part[1] : meta.name };
}

function tmdbNames(item) {
  return [item.title, item.name, item.original_title, item.original_name];
}

function numberedEpisodes(videos, episodes) {
  if (!videos?.length || videos.length !== episodes?.length) return false;
  const numbers = new Set(episodes.map(episode => episode.episode_number));
  return numbers.size === videos.length && videos.every(video => {
    const match = video.title.match(/^(?:第\s*)?(\d+)(?:\s*[集话話期])?$/);
    return match && Number(match[1]) === video.episode && numbers.has(video.episode);
  });
}

async function matchTitle(meta, token) {
  const { part, season, name } = namedPart(meta);
  const type = meta.type === 'movie' ? 'movie' : 'tv';
  const language = process.env.TMDB_LANGUAGE || 'zh-TW';
  const params = {
    query: name,
    ...(!part || season === 1 ? { [type === 'movie' ? 'year' : 'first_air_date_year']: meta.releaseInfo } : {}),
  };
  const title = normalizedTitle(name);
  function exact(results) {
    return (results || []).filter(item => {
      const year = (item.release_date || item.first_air_date)?.slice(0, 4);
      return ((part && season > 1) || year === meta.releaseInfo) &&
        tmdbNames(item).some(value => normalizedTitle(value) === title);
    });
  }
  let matches = exact((await tmdb(`search/${type}`, { ...params, language: 'zh-CN' }, token)).results);
  if (!matches.length && language !== 'zh-CN') {
    matches = exact((await tmdb(`search/${type}`, { ...params, language }, token)).results);
  }
  if (matches.length !== 1) return null;
  const match = matches[0];
  const [details, seasonData] = await Promise.all([
    tmdb(`${type}/${match.id}`, { language, append_to_response: 'external_ids' }, token).catch(() => null),
    type === 'tv' ? tmdb(`tv/${match.id}/season/${season}`, { language }, token).catch(() => null) : null,
  ]);
  const imdb = details?.external_ids?.imdb_id || details?.imdb_id;
  const imdbId = /^tt\d{5,12}$/.test(imdb || '') ? imdb : undefined;
  const episodeMatch = type === 'movie' || numberedEpisodes(meta.videos, seasonData?.episodes);
  if (part && season > 1) {
    const year = Number(seasonData?.air_date?.slice(0, 4));
    const difference = Math.abs(year - Number(meta.releaseInfo));
    if (difference !== 0 && !(difference === 1 && episodeMatch)) return null;
  }
  let imdbEpisodeMatch = type === 'movie';
  if (imdbId && type === 'tv' && episodeMatch) {
    try {
      const response = await fetch(`https://v3-cinemeta.strem.io/meta/series/${imdbId}.json`, {
        signal: AbortSignal.timeout(2500),
      });
      if (response.ok) {
        const { meta: imdbMeta } = await response.json();
        const numbered = (imdbMeta?.videos || []).filter(video =>
          typeof video.id === 'string' && video.id.startsWith(`${imdbId}:${season}:`));
        const ids = new Set(numbered.map(video => video.id));
        imdbEpisodeMatch = ids.size === meta.videos.length &&
          meta.videos.every(video => ids.has(`${imdbId}:${season}:${video.episode}`));
      }
    } catch {}
  }
  return {
    tmdb: `tmdb:${match.id}`, imdb: imdbId, season, part,
    episodeMatch, imdbEpisodeMatch, artwork: details || match, seasonData,
    wholeTitle: type === 'movie' || (!part && (details?.number_of_seasons === 1 ||
      details?.seasons?.filter(item => item.season_number > 0).length === 1)),
  };
}

async function getMapping(meta, token) {
  if (!token || !/^\d{4}$/.test(meta.releaseInfo || '')) return null;
  const key = `${meta.type}:${meta.id}`;
  const cached = recalled(matchCache, key);
  if (cached !== undefined) return cached;
  const pending = matchTitle(meta, token).then(mapping => {
    if (mapping) {
      for (const alias of [mapping.tmdb, mapping.imdb].filter(Boolean)) {
        const aliasKey = `${meta.type}:${alias}:${mapping.season}`;
        const source = meta.id.slice(prefix.length);
        const prior = recalled(aliasCache, aliasKey);
        remember(aliasCache, aliasKey, prior !== undefined && prior !== source ? null : source, 3600000);
      }
    }
    remember(matchCache, key, mapping, mapping ? 3600000 : 300000);
    return mapping;
  }).catch(() => {
    matchCache.delete(key);
    return null;
  });
  remember(matchCache, key, pending, 20000);
  return pending;
}

function playbackId(mapping) {
  if (!mapping?.episodeMatch) return undefined;
  return mapping.imdb && mapping.imdbEpisodeMatch ? mapping.imdb : mapping.tmdb;
}

function addArtwork(meta, mapping) {
  if (!mapping) return;
  const { imdb, tmdb: tmdbId, artwork, seasonData, episodeMatch } = mapping;
  meta.ids = { ...(imdb ? { imdb } : {}), tmdb: tmdbId.slice(5) };
  const poster = meta.poster;
  meta.poster = tmdbImage(seasonData?.poster_path || artwork.poster_path, 'w500') || poster;
  meta.background = tmdbImage(artwork.backdrop_path, 'w1280') || meta.background;
  const stills = new Map((seasonData?.episodes || []).map(episode => [episode.episode_number, episode.still_path]));
  for (const video of meta.videos || []) {
    video.thumbnail = (episodeMatch && tmdbImage(stills.get(video.episode), 'w300')) ||
      (video.thumbnail === poster && tmdbImage(artwork.backdrop_path, 'w300')) || video.thumbnail;
  }
}

async function shareSearchIds(catalog, token) {
  if (!token) return catalog;
  await Promise.all(catalog.metas.map(async item => {
    try {
      const title = await getTitle(item.id.slice(prefix.length), item.type);
      if (!title) return;
      const mapping = await getMapping(title.meta, token);
      const primary = mapping?.wholeTitle && playbackId(mapping);
      if (primary) item.id = primary;
    } catch {}
  }));
  return catalog;
}

async function resolveAlias(type, alias, season, token) {
  if (!token) return undefined;
  const key = `${type}:${alias}:${season}`;
  const known = recalled(aliasCache, key);
  if (known !== undefined) return known || undefined;
  const tmdbType = type === 'movie' ? 'movie' : 'tv';
  const tmdbId = alias.startsWith('tmdb:')
    ? Number(alias.slice(5))
    : (await tmdb(`find/${alias}`, { external_source: 'imdb_id' }, token))
      [`${tmdbType}_results`]?.[0]?.id;
  if (!tmdbId) return undefined;
  const details = await tmdb(`${tmdbType}/${tmdbId}`, { language: 'zh-CN' }, token);
  const names = [...new Set(tmdbNames(details).filter(Boolean))];
  const results = await Promise.all(names.map(name => getCatalog(type, new URLSearchParams({ search: name })).catch(() => null)));
  const candidates = new Map(results.flatMap(result => result?.metas || []).map(item => [item.id, item]));
  const checked = await Promise.all([...candidates.values()].filter(item => {
    const name = normalizedTitle(namedPart(item).name);
    return names.some(value => normalizedTitle(value) === name);
  }).map(async item => {
    try {
      const id = item.id.slice(prefix.length);
      const title = await getTitle(id, type);
      if (!title) return undefined;
      const mapping = await getMapping(title.meta, token);
      return mapping?.tmdb === `tmdb:${tmdbId}` && mapping.season === season &&
        (alias.startsWith('tmdb:') || mapping.imdb === alias) ? id : undefined;
    } catch { return undefined; }
  }));
  const matches = checked.filter(Boolean);
  if (matches.length === 1) return matches[0];
  return undefined;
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

async function getStreams(key, type, episodeId) {
  const id = `${prefix}${key}${episodeId ? ':' + episodeId : ''}`;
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
  if (path === '/manifest.json') {
    if (!token) return manifest;
    const idPrefixes = [prefix, 'tmdb:', 'tt'];
    return {
      ...manifest,
      description: tmdbToken ? manifest.description : manifest.description + tmdbCredit,
      idPrefixes,
      resources: manifest.resources.map(resource => typeof resource === 'string' ? resource : { ...resource, idPrefixes }),
    };
  }
  const catalog = path.match(/^\/catalog\/(movie|series)\/([^/]+)(?:\/([^/]*))?\.json$/);
  if (catalog) {
    const [, type, catalogId, embedded] = catalog;
    if (catalogId !== catalogs[type].id && !(type === 'series' && catalogId === 'kubb-test')) return null;
    const extra = embedded ? new URLSearchParams(embedded) : url.searchParams;
    const results = await getCatalog(type, extra);
    return extra.get('search') ? shareSearchIds(results, token) : results;
  }
  const media = decodeURIComponent(path).match(/^\/(meta|stream)\/(movie|series)\/(.+)\.json$/);
  if (!media) return null;
  const [, resource, type, requested] = media;
  const native = requested.match(/^kubb:([a-zA-Z0-9]{6,32})(?::(ep-[a-zA-Z0-9]{6,32}|[1-9][0-9]*))?$/);
  const alias = requested.match(/^(tmdb:\d{1,12}|tt\d{5,12})(?::([1-9]\d{0,2}):([1-9]\d{0,5}))?$/);
  if (!native && !alias) return null;
  const sharedSeason = Number(alias?.[2] || 1);
  let id = native?.[1];
  if (alias) {
    if (!token || (resource === 'meta' && alias[2]) ||
        (resource === 'stream' && (type === 'series') !== Boolean(alias[2]))) return null;
    try { id = await resolveAlias(type, alias[1], sharedSeason, token); }
    catch { return resource === 'stream' ? { streams: [] } : null; }
    if (!id) return resource === 'stream' ? { streams: [] } : null;
  }
  if (resource === 'stream' && native) return getStreams(id, type, native[2]);
  if (resource === 'meta' && native?.[2]) return null;
  const title = await getTitle(id, type);
  if (!title) return null;
  const mapping = await getMapping(title.meta, token);
  if (alias && (!mapping || mapping.season !== sharedSeason || ![mapping.imdb, mapping.tmdb].includes(alias[1]))) {
    return resource === 'stream' ? { streams: [] } : null;
  }
  if (resource === 'stream') {
    if (!mapping.episodeMatch || (type === 'series' && alias[1] === mapping.imdb && !mapping.imdbEpisodeMatch)) {
      return { streams: [] };
    }
    const video = title.meta.videos?.find(item => item.episode === Number(alias[3]));
    return getStreams(id, type, video?.id.split(':').at(-1));
  }
  const { meta } = title;
  addArtwork(meta, mapping);
  const primary = alias?.[1] || playbackId(mapping);
  if (alias) meta.id = alias[1];
  if (mapping?.episodeMatch && primary && (primary !== mapping.imdb || mapping.imdbEpisodeMatch)) {
    for (const video of meta.videos || []) {
      video.id = `${primary}:${mapping.season}:${video.episode}`;
      video.season = mapping.season;
    }
  }
  return { meta };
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
