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
  const cats = (d.categories || []).map(c => c.description);
  const modes = [];
  if (cats.some(c => /single-player|um jogador/i.test(c))) modes.push('Campanha');
  if (cats.some(c => /multi-player|multijogador/i.test(c))) modes.push('Multiplayer');
  if (cats.some(c => /co-op|cooperativo/i.test(c))) modes.push('Cooperativo');
  if (cats.some(c => /online/i.test(c))) modes.push('Online');
  if (cats.some(c => /shared\/split screen|tela dividida/i.test(c))) modes.push('Tela dividida');
  let dlcs = [];
  if (Array.isArray(d.dlc) && d.dlc.length) {
    const nomes = await Promise.all(d.dlc.slice(0, 16).map(async dlcId => {
      try {
        const dd = await buscarJson('https://store.steampowered.com/api/appdetails?appids=' + dlcId + '&cc=BR&l=brazilian', 6 * 60 * 60 * 1000);
        const r = dd[String(dlcId)];
        return r && r.success && r.data ? r.data.name : null;
      } catch { return null; }
    }));
    dlcs = nomes.filter(Boolean);
  }
  return {
    dlcs, modes,
    is_free: Boolean(d.is_free),
    price: d.price_overview ? { final: d.price_overview.final / 100, initial: d.price_overview.initial / 100, discount: d.price_overview.discount_percent } : null,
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

// Estimativa de horas via HowLongToBeat (sem chave; token da própria busca do site).
// Se a fonte recusar, responde found:false e o app mostra "sem estimativa".
const HLTB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
async function apiHltb(q) {
  const chave = 'hltb:' + q.toLowerCase();
  const hit = cache.get(chave);
  if (hit && Date.now() - hit.t < 7 * 24 * 3600 * 1000) return hit.v;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const init = await fetch('https://howlongtobeat.com/api/search/site/init', {
      signal: ctrl.signal,
      headers: { 'User-Agent': HLTB_UA, 'Referer': 'https://howlongtobeat.com/' }
    });
    if (!init.ok) throw new Error('init ' + init.status);
    const { token } = await init.json();
    const r = await fetch('https://howlongtobeat.com/api/search/site', {
      method: 'POST', signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json', 'User-Agent': HLTB_UA,
        'Referer': 'https://howlongtobeat.com/', 'Origin': 'https://howlongtobeat.com',
        'x-auth-token': token
      },
      body: JSON.stringify({
        searchType: 'games', searchTerms: q.split(/\s+/), searchPage: 1, size: 8,
        searchOptions: { games: { userId: 0, platform: '', sortCategory: 'popular', rangeCategory: 'main',
          rangeTime: { min: 0, max: 0 }, gameplay: { perspective: '', flow: '', genre: '', difficulty: '' },
          rangeYear: { min: '', max: '' }, modifier: '' },
          users: { sortCategory: 'postcount' }, filter: '', sort: 0, randomizer: 0 }
      })
    });
    if (!r.ok) throw new Error('search ' + r.status);
    const d = await r.json();
    const norm = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const alvo = norm(q);
    const lista = (d && d.data) || [];
    const jogo = lista.find(g => norm(g.game_name) === alvo) ||
      lista.find(g => norm(g.game_name).startsWith(alvo) || alvo.startsWith(norm(g.game_name))) || lista[0];
    const horas = seg => seg ? Math.round(seg / 360) / 10 : null;
    const v = jogo ? { found: true, title: jogo.game_name, main: horas(jogo.comp_main),
      extra: horas(jogo.comp_plus), comp: horas(jogo.comp_100) } : { found: false };
    cache.set(chave, { t: Date.now(), v });
    return v;
  } catch {
    return { found: false };
  } finally { clearTimeout(timer); }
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
    if (u.pathname === '/api/hltb') {
      const q = (u.searchParams.get('q') || '').trim();
      if (q.length < 2) return json(res, 200, { found: false });
      return json(res, 200, await apiHltb(q));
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
