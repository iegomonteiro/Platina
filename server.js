// beaten — servidor mínimo sem dependências.
// Serve o site estático e faz proxy de catálogo (Steam não manda CORS,
// então a busca precisa passar por aqui; sem chave e sem conta de plataforma).
const http = require('http');
const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const PORT = process.env.PORT || 3000;

// Ícones viajam no repositório como .b64 (snapshot só aceita texto).
for (const nome of ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png']) {
  try {
    const b64 = fs.readFileSync(path.join(DIR, nome + '.b64'), 'utf8');
    fs.writeFileSync(path.join(DIR, nome), Buffer.from(b64.trim(), 'base64'));
  } catch { /* segue com o PNG local, se houver */ }
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.ico': 'image/x-icon'
};

const cache = new Map();
async function buscarJson(url, ttlMs) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'beaten/1.0 (diario pessoal de jogos)', 'Accept': 'application/json' }
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const v = await r.json();
    cache.set(url, { t: Date.now(), v });
    if (cache.size > 400) cache.delete(cache.keys().next().value);
    return v;
  } finally { clearTimeout(timer); }
}

function capaSteam(id) {
  return `https://cdn.cloudflare.steamstatic.com/steam/apps/${id}/library_600x900.jpg`;
}
function fundoSteam(id) {
  return `https://cdn.cloudflare.steamstatic.com/steam/apps/${id}/header.jpg`;
}

async function apiSearch(q) {
  const url = 'https://store.steampowered.com/api/storesearch/?term=' +
    encodeURIComponent(q) + '&l=brazilian&cc=BR';
  const data = await buscarJson(url, 10 * 60 * 1000);
  const items = (data.items || []).filter(i => i.type === 'app' || i.type === 'game' || !i.type).slice(0, 12);
  return {
    results: items.map(i => ({
      game_key: 'steam:' + i.id,
      steam_id: i.id,
      title: i.name,
      cover_url: capaSteam(i.id),
      backdrop_url: fundoSteam(i.id),
      release_year: null,
      genres: [],
      platforms: [],
      developer: '',
      description: '',
      coming_soon: false
    }))
  };
}

async function apiGame(id) {
  const url = 'https://store.steampowered.com/api/appdetails?appids=' + id + '&cc=BR&l=brazilian';
  const data = await buscarJson(url, 6 * 60 * 60 * 1000);
  const rec = data[String(id)];
  if (!rec || !rec.success || !rec.data) return null;
  const d = rec.data;
  const ano = d.release_date && d.release_date.date
    ? (String(d.release_date.date).match(/(19|20)\d{2}/) || [null])[0] : null;
  const plataformas = [];
  if (d.platforms) {
    if (d.platforms.windows) plataformas.push('PC');
    if (d.platforms.mac) plataformas.push('Mac');
    if (d.platforms.linux) plataformas.push('Linux');
  }
  return {
    game_key: 'steam:' + id,
    steam_id: Number(id),
    title: d.name || '',
    cover_url: capaSteam(id),
    backdrop_url: d.header_image || fundoSteam(id),
    release_year: ano ? Number(ano) : null,
    genres: (d.genres || []).map(g => g.description).filter(Boolean),
    platforms: plataformas,
    developer: (d.developers || [])[0] || '',
    description: (d.short_description || '').replace(/<[^>]*>/g, ''),
    coming_soon: Boolean(d.release_date && d.release_date.coming_soon)
  };
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/healthz') return json(res, 200, { ok: true, app: 'beaten' });
    if (u.pathname === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim();
      if (q.length < 2) return json(res, 200, { results: [] });
      return json(res, 200, await apiSearch(q));
    }
    if (u.pathname === '/api/game') {
      const id = (u.searchParams.get('id') || '').replace(/\D/g, '');
      if (!id) return json(res, 400, { error: 'id obrigatorio' });
      const g = await apiGame(id);
      return g ? json(res, 200, g) : json(res, 404, { error: 'nao encontrado' });
    }
    let file = u.pathname === '/' ? '/index.html' : u.pathname;
    file = path.normalize(decodeURIComponent(file)).replace(/^(\.\.[/\\])+/, '');
    const full = path.join(DIR, file);
    if (!full.startsWith(DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      // SPA: qualquer rota desconhecida volta pra home
      const idx = fs.readFileSync(path.join(DIR, 'index.html'));
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
      return res.end(idx);
    }
    const ext = path.extname(full);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400'
    });
    fs.createReadStream(full).pipe(res);
  } catch (e) {
    json(res, 502, { error: 'catalogo indisponivel', detail: String(e && e.message || e) });
  }
});

server.listen(PORT, () => console.log('beaten ouvindo em ' + PORT));
