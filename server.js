const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const INDEX_FILE = path.join(ROOT, 'index.html');

function loadEnvFile() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    if (!line || line.trim().startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (key && !(key in process.env)) process.env[key] = value;
  }
}

loadEnvFile();

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS, GET',
    'Access-Control-Allow-Headers': 'Content-Type',
    ...headers,
  });
  res.end(body);
}

async function fetchJSON(url) {
  const response = await fetch(url);
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!response.ok) {
    throw new Error(json?.meta?.error || json?.error || json?.message || `HTTP ${response.status}`);
  }

  if (json?.meta?.code && json.meta.code !== 200) {
    throw new Error(json?.meta?.error || `2GIS API error ${json.meta.code}`);
  }

  return json;
}

function getItems(payload) {
  return payload?.result?.items || payload?.items || [];
}

function extractWebsite(item) {
  if (typeof item.site === 'string' && item.site) return item.site;
  if (typeof item.url === 'string' && item.url.startsWith('http')) return item.url;
  if (Array.isArray(item.sites) && item.sites.length) {
    const site = item.sites.find(Boolean);
    if (typeof site === 'string') return site;
    if (site?.url) return site.url;
    if (site?.value) return site.value;
  }
  return '';
}

function extractPhone(item) {
  if (Array.isArray(item.contact_groups)) {
    for (const group of item.contact_groups) {
      for (const contact of group.contacts || []) {
        const type = String(contact?.type || '').toLowerCase();
        if (type.includes('phone') || type.includes('tel')) {
          return contact?.value || contact?.text || '';
        }
      }
    }
  }
  return item.phone || '';
}

function map2GISItem(item) {
  return {
    id: item.id,
    name: item.name || 'Без названия',
    category: item?.rubrics?.[0]?.name || item?.rubric?.name || item?.subtitle || 'Не указано',
    address: item.full_address_name || item.address_name || item?.address?.name || 'Адрес не найден',
    phone: extractPhone(item),
    website: extractWebsite(item),
    rating: item?.reviews?.general_rating || item?.reviews?.rating || item?.rating || 0,
    reviewCount: item?.reviews?.reviews_count || item?.reviews?.count || item?.reviews?.review_count || 0,
    source: '2gis',
  };
}

async function findCityId(cityName, apiKey) {
  const base = 'https://catalog.api.2gis.com/3.0';
  const url = `${base}/items?type=adm_div.city&q=${encodeURIComponent(cityName)}&key=${encodeURIComponent(apiKey)}`;
  const payload = await fetchJSON(url);
  const items = getItems(payload);
  if (!items.length) return null;
  return items[0]?.id || null;
}

async function handleSearch(req, res) {
  if (req.method === 'OPTIONS') return send(res, 200, '');
  if (req.method !== 'POST') return send(res, 405, JSON.stringify({ error: 'Method not allowed' }), { 'Content-Type': 'application/json' });

  const apiKey = process.env.DGIS_API_KEY;
  if (!apiKey) {
    return send(res, 500, JSON.stringify({ error: 'DGIS_API_KEY is missing' }), { 'Content-Type': 'application/json' });
  }

  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', async () => {
    try {
      const parsed = body ? JSON.parse(body) : {};
      const { city, niche, pages = 2, withoutSiteOnly = true } = parsed;

      if (!city || !niche) {
        return send(res, 400, JSON.stringify({ error: 'city and niche are required' }), { 'Content-Type': 'application/json' });
      }

      const base = 'https://catalog.api.2gis.com/3.0';
      let cityId = null;
      try {
        cityId = await findCityId(city, apiKey);
      } catch (e) {
        console.warn('City lookup failed:', e.message);
      }

      const collected = [];
      const maxPages = Math.min(5, Math.max(1, Number(pages) || 1));
      for (let page = 1; page <= maxPages; page++) {
        const params = new URLSearchParams({
          type: 'branch',
          sort: 'rating',
          page_size: '10',
          page: String(page),
          key: apiKey,
        });

        if (cityId) {
          params.set('q', niche);
          params.set('city_id', String(cityId));
        } else {
          params.set('q', `${city} ${niche}`);
        }

        if (withoutSiteOnly) params.set('has_site', 'false');

        const payload = await fetchJSON(`${base}/items?${params.toString()}`);
        const items = getItems(payload);
        if (!items.length) break;
        collected.push(...items.map(map2GISItem));
      }

      return send(res, 200, JSON.stringify({ leads: collected, cityId, total: collected.length }), { 'Content-Type': 'application/json' });
    } catch (error) {
      return send(res, 500, JSON.stringify({ error: error.message || 'Unknown error' }), { 'Content-Type': 'application/json' });
    }
  });
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host}`);

  if (reqUrl.pathname === '/api/search') {
    return handleSearch(req, res);
  }

  if (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') {
    const html = fs.readFileSync(INDEX_FILE, 'utf8');
    return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8' });
  }

  const filePath = path.join(ROOT, reqUrl.pathname.replace(/^\//, ''));
  if (filePath.startsWith(ROOT) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath).toLowerCase();
    const typeMap = {
      '.js': 'application/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.svg': 'image/svg+xml',
    };
    const content = fs.readFileSync(filePath);
    return send(res, 200, content, { 'Content-Type': typeMap[ext] || 'application/octet-stream' });
  }

  return send(res, 404, 'Not Found', { 'Content-Type': 'text/plain; charset=utf-8' });
});

server.listen(PORT, () => {
  console.log(`LeadMap running on http://localhost:${PORT}`);
});
