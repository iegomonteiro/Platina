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
const emVoo = new Map(); // dedupe: mesma URL em voo = uma chamada só
// Base HowLongToBeat embutida (dataset público, mar/2026): tempos dos jogos do
// dono por game_key + catálogo enxuto pra qualquer jogo. A página viva do HLTB
// atualiza por id quando responde; a busca programática deles recusa (403).
let DADOS = { porChave: {}, catalogo: [] };
try { DADOS = JSON.parse(fs.readFileSync(path.join(DIR, 'dados-jogos.json'), 'utf8')); } catch {}
// Detalhes das DLCs dos jogos do dono (sinopse pt-BR, horas, preço), base
// pesquisada: Steam pt-BR quando há, HowLongToBeat pras horas e sinopse
// traduzida quando a DLC não está na Steam (ex.: Valhalla, AWE).
let DLCS = {};
try { DLCS = JSON.parse(fs.readFileSync(path.join(DIR, 'dlc-detalhes.json'), 'utf8')); } catch {}
// Notas Metacritic pesquisadas pros jogos do dono (Steam/Wikidata/Metacritic).
let META = { porChave: {} };
try { META = JSON.parse(fs.readFileSync(path.join(DIR, 'metacritic.json'), 'utf8')); } catch {}
// Sinopses de história em pt-BR pesquisadas pros jogos do dono.
let SINOPSES = { porChave: {} };
try { SINOPSES = JSON.parse(fs.readFileSync(path.join(DIR, 'sinopses.json'), 'utf8')); } catch {}
// Empresa (desenvolvedora/publicadora) de biblioteca + franquias: Wikidata/Steam.
let EMPRESAS = { porChave: {} };
try { EMPRESAS = JSON.parse(fs.readFileSync(path.join(DIR, 'empresas-jogos.json'), 'utf8')); } catch {}
// Identidade canonica: o mesmo jogo tem chave manual (base pesquisada),
// chave Steam (busca/catalogo) e entrada na grade da franquia. Os aliases
// ligam steam:<id> -> chave canonica; sem isso o Spider-Man abria pela
// busca como "Remastered 2022" so-PC, ignorando a base certa (PS5/PS4/PC).
let FRANQ = { porChave: {}, franquias: {}, aliases: {} };
try { FRANQ = JSON.parse(fs.readFileSync(path.join(DIR, 'franquias-plataformas.json'), 'utf8')); } catch {}
const GRADE_POR_CHAVE = new Map();
for (const [fid, f] of Object.entries(FRANQ.franquias || {}))
  for (const j of f.jogos || [])
    if (j.chave) GRADE_POR_CHAVE.set(j.chave, { titulo: j.titulo, ano: j.ano || null, capa: j.capa || '', franquia: fid });
const canonica = k => (k && FRANQ.aliases && FRANQ.aliases[k]) || k || '';
// Tradução automática com cache pro catálogo fora da base (MyMemory, sem chave).
async function traduzirPt(texto) {
  const t = String(texto || '').replace(/<[^>]*>/g, '').trim().slice(0, 900);
  if (!t) return '';
  // já parece português? mantém
  if (/[ãõçáéíóúâêô]/.test(t) && !/\b(the|and|with|your|you|game|play)\b/i.test(t)) return t;
  const chave = 'traducao:' + t.slice(0, 120);
  const hit = cache.get(chave);
  if (hit && Date.now() - hit.t < 30 * 24 * 3600 * 1000) return hit.v;
  try {
    const d = await buscarJson('https://api.mymemory.translated.net/get?q=' + encodeURIComponent(t) + '&langpair=en|pt-BR', 30 * 24 * 3600 * 1000, 4000);
    const v = d && d.responseData && d.responseData.translatedText;
    if (v && !/MYMEMORY WARNING|INVALID/i.test(v)) { cache.set(chave, { t: Date.now(), v }); return v; }
  } catch {}
  // sem traducao confirmada, melhor vazio do que ingles vazando na pagina
  return /\b(the|and|with|your|you|must|story|world|journey|game)\b/i.test(t) ? '' : t;
}
const normTitulo = t => String(t || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// Titulo de catalogo vem com marca registrada: "Call of Duty(R): Warzone(TM)".
const limparTitulo = t => String(t || '').replace(/[®™©]/g, '').replace(/\s+/g, ' ').trim();
const slugTitulo = t => normTitulo(t).replace(/ /g, '-');
// Chave da base pode diferir da chave salva (manual:<slug> x steam:<id>):
// procurar tambem pelo titulo, senao empresa/Metacritic/sinopse somem.
function daBasePorTitulo(base, gameKey, titulo) {
  if (!base || !base.porChave) return null;
  const semEdicao = slugTitulo(limparTitulo(titulo))
    .replace(/-(remastered|remake|definitive-edition|complete-edition|goty-edition|game-of-the-year-edition|enhanced-edition|directors-cut|uncaged-edition)$/, '');
  return base.porChave[canonica(gameKey)] || (gameKey && base.porChave[gameKey]) ||
    base.porChave['manual:' + slugTitulo(limparTitulo(titulo))] ||
    base.porChave['manual:' + semEdicao] || null;
}
const catalogoPorNome = new Map();
const catalogoPorId = new Map();
for (const linha of DADOS.catalogo || []) {
  const arr = catalogoPorNome.get(linha[0]) || [];
  arr.push(linha); catalogoPorNome.set(linha[0], arr);
  catalogoPorId.set(linha[1], linha);
}
// Ano de lancamento ORIGINAL pelo catalogo HLTB (a entrada salva so tinha
// ano em parte dos jogos, e na Steam e ano de port/remaster).
function anoCatalogo(q, gameKey) {
  const doDono = gameKey && DADOS.porChave ? DADOS.porChave[gameKey] : null;
  if (doDono && doDono.hltb) {
    const linha = catalogoPorId.get(doDono.hltb);
    if (linha && linha[5]) return linha[5];
  }
  const cands = (catalogoPorNome.get(normTitulo(q)) || []).filter(c => c[5]);
  if (!cands.length) return null;
  return [...cands].sort((a, b) => (b[8] || 0) - (a[8] || 0))[0][5];
}
async function buscarJson(url, ttlMs, timeoutMs = 4500) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  if (emVoo.has(url)) return emVoo.get(url);
  const promessa = (async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'beaten/1.0 (diario pessoal de jogos)', 'Accept': 'application/json' }
      });
      if (r.status === 429 && /wikidata|wikipedia/.test(url)) {
        await new Promise(r2 => setTimeout(r2, 900));
        const r3 = await fetch(url, { headers: { 'User-Agent': 'beaten/1.0 (diario pessoal de jogos)', 'Accept': 'application/json' } });
        if (!r3.ok) throw new Error('HTTP ' + r3.status);
        const v3 = await r3.json();
        cache.set(url, { t: Date.now(), v: v3 });
        return v3;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const v = await r.json();
      cache.set(url, { t: Date.now(), v });
      if (cache.size > 600) cache.delete(cache.keys().next().value);
      return v;
    } finally { clearTimeout(timer); emVoo.delete(url); }
  })();
  emVoo.set(url, promessa);
  return promessa;
}
const emCache = url => { const h = cache.get(url); return h ? h.v : null; };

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
  const vistos = new Set();
  const results = [];
  for (const i of items) {
    const chave = canonica('steam:' + i.id);
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    const grade = GRADE_POR_CHAVE.get(chave);
    results.push({
      game_key: chave,
      steam_id: i.id,
      title: grade ? grade.titulo : limparTitulo(i.name),
      cover_url: grade && grade.capa ? grade.capa : capaSteam(i.id),
      backdrop_url: fundoSteam(i.id),
      release_year: grade && grade.ano ? grade.ano : anoCatalogo(limparTitulo(i.name), chave),
      genres: [],
      platforms: [],
      developer: '',
      description: '',
      coming_soon: false
    });
  }
  return { results };
}

// DLC duplicada por variante de nome (Phantom Liberty x Cyberpunk 2077:
// Phantom Liberty) e pacote que nao e DLC jogavel fora da lista.
function dedupeDlcs(lista, titulo) {
  const base = normTitulo(titulo || '');
  const vistos = new Set(); const saida = [];
  for (let nome of lista || []) {
    nome = limparTitulo(nome);
    if (!nome || /toolkit|redmod|bonus content|premium bundle|tarnished pack|soundtrack|trilha sonora|artbook|wallpaper|season pass|passe de temporada|digital deluxe|deluxe edition|upgrade|blackcell|pacote de equipe|team pack|league.*pack|pontos do|points pack|currency|moedas|starter pack|pacote inicial/i.test(nome)) continue;
    let chave = normTitulo(nome);
    if (base && chave.startsWith(base + ' ')) chave = chave.slice(base.length + 1);
    if (vistos.has(chave)) continue;
    vistos.add(chave); saida.push(nome);
  }
  return saida;
}
async function apiGame(id) {
  const url = 'https://store.steampowered.com/api/appdetails?appids=' + id + '&cc=BR&l=brazilian&filters=basic,categories,genres,platforms,dlc,price_overview,release_date,screenshots,metacritic,developers,publishers';
  const data = await buscarJson(url, 6 * 60 * 60 * 1000, 4000);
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
  const catIds = new Set((d.categories || []).map(c => c.id));
  const modes = [];
  if (catIds.has(2)) modes.push('Campanha');
  if (catIds.has(1) || catIds.has(49) || catIds.has(36)) modes.push('Multiplayer');
  if (catIds.has(9) || catIds.has(38) || catIds.has(39)) modes.push('Cooperativo');
  if (catIds.has(24) || catIds.has(37)) modes.push('Tela dividida');
  let dlcs = [];
  if (Array.isArray(d.dlc) && d.dlc.length) {
    const nomes = await Promise.all(d.dlc.slice(0, 12).map(async dlcId => {
      try {
        const dd = await buscarJson('https://store.steampowered.com/api/appdetails?appids=' + dlcId + '&cc=BR&l=brazilian&filters=basic', 6 * 60 * 60 * 1000, 2500);
        const r = dd[String(dlcId)];
        return r && r.success && r.data ? r.data.name : null;
      } catch { return null; }
    }));
    dlcs = dedupeDlcs(nomes, d.name);
  }
  const chaveCanon = canonica('steam:' + id);
  const gradeCanon = GRADE_POR_CHAVE.get(chaveCanon);
  const generos = (d.genres || []).map(g => g.description).filter(Boolean);
  return {
    dlcs, modes,
    is_free: Boolean(d.is_free),
    price: d.price_overview ? { final: d.price_overview.final / 100, initial: d.price_overview.initial / 100, discount: d.price_overview.discount_percent } : null,
    game_key: chaveCanon,
    steam_id: Number(id),
    title: gradeCanon ? gradeCanon.titulo : limparTitulo(d.name || ''),
    cover_url: gradeCanon && gradeCanon.capa ? gradeCanon.capa : capaSteam(id),
    backdrop_url: ((d.screenshots && (d.screenshots[1] || d.screenshots[0])) || {}).path_full || d.background_raw || d.header_image || fundoSteam(id),
    release_year: gradeCanon && gradeCanon.ano ? gradeCanon.ano : (ano ? Number(ano) : null),
    genres: generos.length > 1 ? generos.filter(g => !/^casual$/i.test(g)) : generos,
    platforms: plataformas,
    developer: (d.developers || [])[0] || '',
    publisher: (d.publishers || [])[0] || '',
    description: (d.short_description || '').replace(/<[^>]*>/g, ''),
    coming_soon: Boolean(d.release_date && d.release_date.coming_soon),
    metacritic: d.metacritic && d.metacritic.score ? { nota: d.metacritic.score, url: d.metacritic.url || null } : null
  };
}

// Estimativa de horas + DLCs + modos, automáticos (padrão CENA: a página
// mostra, o usuário não informa). Fontes: base HLTB embutida e página viva
// do jogo no HowLongToBeat (SSR, __NEXT_DATA__), que traz tempos atuais,
// relacionamentos (DLCs) e níveis single/coop/multi.
async function paginaHltb(id) {
  const chave = 'hltb-pagina:' + id;
  const hit = cache.get(chave);
  if (hit && Date.now() - hit.t < 7 * 24 * 3600 * 1000) return hit.v;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch('https://howlongtobeat.com/game/' + id, {
      signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!r.ok) return null;
    const html = await r.text();
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return null;
    const dados = JSON.parse(m[1]).props.pageProps.game.data;
    const g = dados.game[0];
    const horas = seg => seg ? Math.round(seg / 360) / 10 : null;
    const v = {
      title: g.game_name, main: horas(g.comp_main), extra: horas(g.comp_plus), comp: horas(g.comp_100),
      dlcs: (dados.relationships || []).filter(x => x.game_type === 'dlc' || x.game_type === 'expansion').map(x => x.game_name),
      rel: (dados.relationships || []).filter(x => x.game_type === 'dlc' || x.game_type === 'expansion')
        .map(x => ({ id: x.game_id, nome: x.game_name, nota: x.review_score || null,
          horas: [horas(x.comp_main), horas(x.comp_plus), horas(x.comp_100)] })),
      resumo: (g.profile_summary || '').replace(/\s+/g, ' ').trim().slice(0, 600),
      imagem: g.game_image ? 'https://howlongtobeat.com/games/' + g.game_image : null,
      ano: (g.release_world || '').slice(0, 4) || null,
      steam: g.profile_steam || null,
      sp: Boolean(g.comp_lvl_sp)
    };
    cache.set(chave, { t: Date.now(), v });
    return v;
  } catch { return null; } finally { clearTimeout(timer); }
}
// Página viva só em segundo plano: aquece o cache sem segurar a resposta.
function aquecerHltb(id) {
  if (!id) return;
  const hit = cache.get('hltb-pagina:' + id);
  if (hit && Date.now() - hit.t < 7 * 24 * 3600 * 1000) return;
  paginaHltb(id).catch(() => {});
}
function vivaEmCache(id) {
  const hit = id ? cache.get('hltb-pagina:' + id) : null;
  return hit && Date.now() - hit.t < 7 * 24 * 3600 * 1000 ? hit.v : null;
}
function estimativaBase(q, gameKey, ano) {
  const doDono = gameKey && DADOS.porChave ? DADOS.porChave[gameKey] : null;
  let base = null;
  if (doDono) {
    base = { id: doDono.hltb, main: doDono.h[0], extra: doDono.h[1], comp: doDono.h[2],
      dlcs: doDono.dlcs || [], modos: doDono.modos || [] };
  } else {
    const cands = catalogoPorNome.get(normTitulo(q)) || [];
    if (cands.length) {
      const ordenados = [...cands].sort((a, b) => {
        const da = ano && a[5] ? Math.abs(a[5] - ano) : 99;
        const db = ano && b[5] ? Math.abs(b[5] - ano) : 99;
        return da - db || (b[8] || 0) - (a[8] || 0);
      });
      const c = ordenados[0];
      const modos = ['Campanha'];
      if (c[6] > 2) modos.push('Cooperativo');
      if (c[7] > 2) modos.push('Multiplayer');
      base = { id: c[1], main: c[2], extra: c[3], comp: c[4], dlcs: [], modos };
    }
  }
  if (!base) return { found: false, ano: anoCatalogo(q, gameKey), hltbId: null };
  aquecerHltb(base.id);
  const viva = vivaEmCache(base.id);
  const main = (viva && viva.main) || base.main;
  if (!main && !(viva && viva.dlcs.length) && !base.dlcs.length)
    return { found: false, ano: (viva && Number(viva.ano)) || anoCatalogo(q, gameKey) };
  return {
    found: Boolean(main), title: (viva && viva.title) || q, hltbId: base.id,
    main, extra: (viva && viva.extra) || base.extra, comp: (viva && viva.comp) || base.comp,
    dlcs: [...new Set([...(base.dlcs || []), ...((viva && viva.dlcs) || [])])],
    modos: base.modos,
    ano: (viva && Number(viva.ano)) || anoCatalogo(q, gameKey)
  };
}


// Enriquecimento de catalogo/busca fora das bases (biblioteca+franquias):
// jogo vindo da Steam abria com dado cru — plataforma so PC (veio da Steam),
// modos genericos das categorias, sem franquia, sem Metacritic, sinopse de
// marketing. A Wikidata completa ao vivo (cache 30d): plataformas reais,
// serie/franquia, modos, empresa, ano original, Metacritic (P444) e
// sinopse da Wikipedia em portugues. Sem fonte, ausencia honesta.
const PLATAFORMA_Q = {
  Q1406: 'pc', Q5014725: 'ps4', Q13361286: 'xboxone', Q10683: 'ps3',
  Q48263: 'xbox360', Q63184502: 'ps5', Q98973368: 'xboxseries',
  Q19610114: 'switch', Q122761124: 'switch2', Q56942: 'wiiu',
  Q203597: '3ds', Q170323: 'ds', Q48493: 'celular', Q94: 'celular'
};
const MODO_Q = { Q208850: 'Campanha', Q6895044: 'Multiplayer',
  Q1758804: 'Cooperativo', Q719798: 'Multiplayer' };
async function rotuloWikidata(qid) {
  try {
    const d = await buscarJson('https://www.wikidata.org/wiki/Special:EntityData/' + qid + '.json',
      30 * 24 * 3600 * 1000, 3500);
    const e = d.entities && d.entities[qid];
    const l = e && e.labels || {};
    const latino = ['en', 'pt', 'es', 'de', 'fr', 'it'].map(k => l[k] && l[k].value).find(Boolean);
    if (latino) return latino;
    const sitelink = e && e.sitelinks && e.sitelinks.enwiki && e.sitelinks.enwiki.title;
    return sitelink || '';
  } catch { return ''; }
}
function pontosCandidato(c, titulo, ano) {
  const rot = normTitulo(c.label), alvo = normTitulo(titulo);
  const desc = String(c.description || '').toLowerCase();
  let p = 0;
  if (rot === alvo) p += 100;
  else if (rot.startsWith(alvo) || alvo.startsWith(rot)) p += 40;
  if (/video game|jogo eletr|jogo de video/.test(desc)) p += 30;
  if (ano && desc.includes(String(ano))) p += 35;
  else if (ano && /\b(19|20)\d{2}\b/.test(desc)) p -= 45; // mesmo nome, outro ano = outro jogo
  if (/disambiguation|desambig/.test(desc)) p -= 100;
  if (/\b(film|song|album|book|novel|single|band)\b/.test(desc)) p -= 60;
  return p;
}
async function entidadeWikidata(titulo, ano) {
  const limpo = limparTitulo(titulo);
  const semEdicao = limpo.replace(/\s*[-:]?\s*(enhanced edition|enhanced|remastered|definitive edition|complete edition|game of the year edition|goty edition|directors cut|director's cut).*$/i, '').trim();
  const termos = [...new Set([limpo, semEdicao].filter(Boolean))];
  let candidatos = [];
  for (const termo of termos) {
    try {
      const d = await buscarJson('https://www.wikidata.org/w/api.php?action=wbsearchentities&format=json&language=en&type=item&limit=6&search=' +
        encodeURIComponent(termo), 30 * 24 * 3600 * 1000, 3500);
      candidatos = candidatos.concat(d.search || []);
    } catch {}
    if (candidatos.some(c => normTitulo(c.label) === normTitulo(termo))) break;
  }
  const vistos = new Set();
  candidatos = candidatos.filter(c => !vistos.has(c.id) && vistos.add(c.id))
    .map(c => ({ c, p: Math.max(...termos.map(t => pontosCandidato(c, t, ano))) }))
    .filter(x => x.p >= 40).sort((a, b) => b.p - a.p).slice(0, 3);
  for (const { c } of candidatos) {
    try {
      const d = await buscarJson('https://www.wikidata.org/wiki/Special:EntityData/' + c.id + '.json',
        30 * 24 * 3600 * 1000, 3500);
      const e = d.entities && d.entities[c.id];
      if (!e) continue;
      const tipos = ((e.claims && e.claims.P31) || [])
        .map(x => x.mainsnak.datavalue && x.mainsnak.datavalue.value && x.mainsnak.datavalue.value.id);
      if (!tipos.includes('Q7889')) continue; // so jogo de verdade
      return e;
    } catch {}
  }
  return null;
}
async function sinopseWikipedia(e) {
  const links = e.sitelinks || {};
  for (const [wiki, lang] of [['ptwiki', 'pt'], ['enwiki', 'en']]) {
    const titulo = links[wiki] && links[wiki].title;
    if (!titulo) continue;
    try {
      const d = await buscarJson('https://' + lang + '.wikipedia.org/api/rest_v1/page/summary/' +
        encodeURIComponent(titulo.replace(/ /g, '_')), 30 * 24 * 3600 * 1000, 3500);
      let texto = String(d.extract || '').replace(/\s+/g, ' ').trim();
      if (!texto) continue;
      if (texto.length > 620) texto = texto.slice(0, 620).replace(/\s+\S*$/, '') + '…';
      if (lang === 'pt') return texto;
      const traduzido = await traduzirPt(texto);
      if (traduzido) return traduzido;
    } catch {}
  }
  return '';
}
async function enriquecerCatalogo(titulo, ano) {
  const chave = 'wikidata:' + normTitulo(titulo) + '|' + (ano || '');
  const hit = cache.get(chave);
  if (hit && Date.now() - hit.t < (hit.v ? 30 * 24 : 1) * 3600 * 1000) return hit.v;
  let v = null;
  try {
    const e = await entidadeWikidata(titulo, ano);
    if (e) {
      const cl = e.claims || {};
      const ids = p => (cl[p] || []).map(x => x.mainsnak.datavalue && x.mainsnak.datavalue.value)
        .filter(Boolean);
      const plataformas = [...new Set(ids('P400').map(x => PLATAFORMA_Q[x.id]).filter(Boolean))];
      const modos = [...new Set(ids('P404').map(x => MODO_Q[x.id]).filter(Boolean))];
      const serieId = (ids('P179')[0] || {}).id || null;
      const generos = ids('P136').map(x => x.id);
      const anos = ids('P577').map(x => Number(String(x.time || '').slice(1, 5))).filter(Boolean);
      let metacritic = null;
      for (const nota of cl.P444 || []) {
        const q = nota.qualifiers || {};
        const fonte = ((q.P447 || [])[0] || {}).datavalue;
        if (!fonte || !fonte.value || fonte.value.id !== 'Q21039459') continue;
        const valor = Number(String(nota.mainsnak.datavalue.value).split('/')[0]);
        if (!valor) continue;
        const reviews = Number((((q.P7887 || [])[0] || {}).datavalue || {}).value?.amount || 0);
        if (!metacritic || reviews > metacritic.reviews) metacritic = { nota: valor, reviews };
      }
      const [serieNome, dev, pub, sinopse] = await Promise.all([
        serieId ? rotuloWikidata(serieId) : '',
        (ids('P178')[0] || {}).id ? rotuloWikidata(ids('P178')[0].id) : '',
        (ids('P123')[0] || {}).id ? rotuloWikidata(ids('P123')[0].id) : '',
        sinopseWikipedia(e)
      ]);
      v = {
        plataformas, modos,
        franquia: serieId && serieNome ? { qid: serieId, nome: serieNome } : null,
        empresa: dev || pub ? { desenvolvedora: dev || null, publicadora: pub || null } : null,
        metacritic: metacritic ? { nota: metacritic.nota, url: null } : null,
        ano: anos.length ? Math.min(...anos) : null,
        sinopse: sinopse || null,
        // battle royale / servico continuo: nao tem "zerar"
        liveService: generos.includes('Q30607131') ||
          (modos.length === 1 && modos[0] === 'Multiplayer' && !anos.length ? false : generos.includes('Q30607131')),
        fonte: 'Wikidata'
      };
    }
  } catch {}
  cache.set(chave, { t: Date.now(), v });
  return v;
}
// Jogos da franquia (serie) na Wikidata, pra faixa conectar nos dois sentidos
// mesmo quando a franquia nao esta na base pesquisada.
async function apiFranquiaWikidata(qid) {
  const query = 'SELECT ?item ?itemLabel (MIN(?data) AS ?ano) WHERE { ' +
    '?item wdt:P179 wd:' + qid + '. OPTIONAL { ?item wdt:P577 ?data. } ' +
    'SERVICE wikibase:label { bd:serviceParam wikibase:language "en,pt". } } ' +
    'GROUP BY ?item ?itemLabel ORDER BY ?ano LIMIT 80';
  const d = await buscarJson('https://query.wikidata.org/sparql?format=json&query=' +
    encodeURIComponent(query), 7 * 24 * 3600 * 1000, 8000);
  const jogos = ((d.results && d.results.bindings) || []).map(b => ({
    titulo: limparTitulo(b.itemLabel && b.itemLabel.value),
    ano: b.ano && b.ano.value ? Number(String(b.ano.value).slice(0, 4)) : null
  })).filter(j => j.titulo && !/^Q\d+$/.test(j.titulo));
  const vistos = new Set();
  return { jogos: jogos.filter(j => {
    const k = normTitulo(j.titulo) + '|' + (j.ano || '');
    return !vistos.has(k) && vistos.add(k);
  }) };
}

// Uma chamada só pra página do jogo: estimativa/DLC/modos da base na hora +
// detalhes Steam só se já estiverem em cache ou chegarem em 150ms (senão o
// cliente busca depois sem travar as seções).
async function apiPalco(q, gameKey, ano, steamId) {
  gameKey = canonica(gameKey);
  const grade = GRADE_POR_CHAVE.get(gameKey);
  q = grade ? grade.titulo : limparTitulo(q);
  if (grade && grade.ano) ano = grade.ano;
  const estimativa = estimativaBase(q, gameKey, ano);
  let metacritic = daBasePorTitulo(META, gameKey, q);
  let jogo = null;
  if (steamId) {
    const promessa = apiGame(steamId).catch(() => null);
    jogo = await Promise.race([promessa, new Promise(r => setTimeout(() => r(null), 2500))]);
  }
  const promessaCatalogo = enriquecerCatalogo(q,
    ano || estimativa.ano || (jogo && jogo.release_year)).catch(() => null);
  if (!metacritic && jogo && jogo.metacritic) metacritic = jogo.metacritic;
  // DLC/modos reais: a base so tem DLC dos jogos do dono; fora dela vem da
  // pagina viva do HLTB. Esperar (com teto) em vez de responder vazio e a
  // pagina dizer "nenhuma DLC conhecida" pra jogo que tem DLC.
  let viva = estimativa.hltbId ? vivaEmCache(estimativa.hltbId) : null;
  if (!viva && estimativa.hltbId && !(estimativa.dlcs && estimativa.dlcs.length)) {
    viva = await Promise.race([paginaHltb(estimativa.hltbId).catch(() => null),
      new Promise(r => setTimeout(() => r(null), 3500))]);
  }
  if (viva) {
    estimativa.dlcs = [...new Set([...(estimativa.dlcs || []), ...(viva.dlcs || [])])];
    if (!estimativa.main && viva.main) { estimativa.main = viva.main; estimativa.extra = viva.extra; estimativa.comp = viva.comp; estimativa.found = true; }
  }
  if (jogo && jogo.dlcs && jogo.dlcs.length)
    estimativa.dlcs = dedupeDlcs([...(estimativa.dlcs || []), ...jogo.dlcs], q);
  if (jogo && jogo.modes && jogo.modes.length)
    estimativa.modos = [...new Set([...(estimativa.modos || []), ...jogo.modes])];
  const catalogo = await Promise.race([promessaCatalogo,
    new Promise(r => setTimeout(() => r(null), 4000))]);
  if (!metacritic && catalogo && catalogo.metacritic) metacritic = catalogo.metacritic;
  if (catalogo && catalogo.modos && catalogo.modos.length) {
    estimativa.modos = catalogo.modos;
    if (jogo && (jogo.genres || []).some(g => /esporte|corrida|sports|racing/i.test(g)))
      estimativa.modos = estimativa.modos.map(m => m === 'Campanha' ? 'Um jogador' : m);
    catalogo.modos = estimativa.modos;
  }
  let sinopse = daBasePorTitulo(SINOPSES, gameKey, q);
  if (sinopse && /\b(the|and|with|your|you|must|story|world|journey)\b/i.test(sinopse) &&
      !/[ãõçáéíóúâêô]/i.test(sinopse)) sinopse = null; // base antiga em ingles nao vaza
  if (!sinopse && catalogo && catalogo.sinopse) sinopse = catalogo.sinopse;
  if (!sinopse && jogo && jogo.description) {
    sinopse = await Promise.race([traduzirPt(jogo.description), new Promise(r => setTimeout(() => r(null), 1500))]);
  }
  if (!sinopse && viva && viva.resumo) {
    sinopse = await Promise.race([traduzirPt(viva.resumo), new Promise(r => setTimeout(() => r(null), 1500))]);
  }
  const daBase = daBasePorTitulo(EMPRESAS, gameKey, q);
  const empresa = daBase && (daBase.desenvolvedora || daBase.publicadora)
    ? { desenvolvedora: daBase.desenvolvedora || null, publicadora: daBase.publicadora || null }
    : (jogo && (jogo.developer || jogo.publisher)
      ? { desenvolvedora: jogo.developer || null, publicadora: jogo.publisher || null }
      : (catalogo && catalogo.empresa) || null);
  const anoOriginal = estimativa.ano || anoCatalogo(q, gameKey) ||
    (catalogo && catalogo.ano) || (jogo && jogo.release_year) || null;
  if (jogo && grade) {
    jogo.title = grade.titulo;
    if (grade.capa) jogo.cover_url = grade.capa;
    if (grade.ano) jogo.release_year = grade.ano;
    if (sinopse) jogo.description = sinopse;
  }
  return { estimativa, jogo, metacritic, sinopse, empresa, ano: anoOriginal,
    chaveCanonica: gameKey, titulo: q, capa: grade ? grade.capa : null,
    catalogo: catalogo ? { plataformas: catalogo.plataformas, franquia: catalogo.franquia,
      modos: catalogo.modos, liveService: catalogo.liveService, fonte: catalogo.fonte } : null };
}
// Lote pros zerados/favoritos: base embutida, resposta imediata, sem rede.
function apiEstimativasLote(keys) {
  const out = {};
  for (const key of keys.slice(0, 250)) {
    const d = DADOS.porChave ? DADOS.porChave[key] : null;
    if (d) { aquecerHltb(d.hltb); out[key] = { main: d.h[0], extra: d.h[1], comp: d.h[2], dlcs: d.dlcs || [], modos: d.modos || [] }; }
    else out[key] = null;
  }
  return { estimativas: out };
}

// Detalhe de uma DLC ao tocar nela: sinopse, horas, preço. Base pesquisada
// primeiro (imediata); fora dela, Steam pt-BR da DLC + relações do HLTB.
async function detalheSteamDlc(id) {
  try {
    const dd = await buscarJson('https://store.steampowered.com/api/appdetails?appids=' + id + '&cc=BR&l=brazilian&filters=basic,price_overview,release_date,screenshots', 6 * 3600 * 1000, 3500);
    const r = dd[String(id)];
    if (!r || !r.success || !r.data) return null;
    const d = r.data;
    return {
      nomeSteam: limparTitulo(d.name || ''),
      sinopse: (d.short_description || '').replace(/<[^>]*>/g, '').trim(),
      gratis: Boolean(d.is_free),
      preco: d.price_overview ? { final: d.price_overview.final / 100, desconto: d.price_overview.discount_percent } : null,
      imagem: ((d.screenshots && (d.screenshots[1] || d.screenshots[0])) || {}).path_full || d.background_raw || d.header_image || null,
      ano: d.release_date && d.release_date.date ? (String(d.release_date.date).match(/(19|20)\d{2}/) || [null])[0] : null
    };
  } catch { return null; }
}
async function detalheSteamDlcPorNome(steamId, nome) {
  const base = await buscarJson('https://store.steampowered.com/api/appdetails?appids=' + steamId + '&cc=BR&l=brazilian&filters=basic,dlc', 6 * 3600 * 1000, 3500);
  const ids = (base[String(steamId)] && base[String(steamId)].data && base[String(steamId)].data.dlc) || [];
  const detalhes = await Promise.all(ids.slice(0, 16).map(async id => {
    const det = await detalheSteamDlc(id);
    return det ? Object.assign({ id }, det) : null;
  }));
  const alvo = normTitulo(nome);
  return detalhes.filter(Boolean)
    .filter(d => !/bundle|soundtrack|trilha sonora|artbook|art book|season pass|passe de temporada/i.test(d.nomeSteam || ''))
    .filter(d => { const n = normTitulo(d.nomeSteam || ''); return n === alvo || n.endsWith(' ' + alvo) || n.includes(alvo); })
    .sort((a, b) => (a.nomeSteam || '').length - (b.nomeSteam || '').length)[0] || null;
}
async function apiDlc(jogo, nome, gameKey, steamId) {
  const chaveBase = (gameKey || '') + '|' + normTitulo(nome);
  if (DLCS[chaveBase]) {
    const base = Object.assign({ nome, jogo }, DLCS[chaveBase]);
    const fraca = !base.imagem || /header\.jpg|capsule_\d+x\d+|\d+px-/.test(base.imagem);
    if (fraca && steamId) {
      const chaveImg = 'dlc-img:' + steamId + '|' + normTitulo(nome);
      const hitImg = cache.get(chaveImg);
      if (hitImg && Date.now() - hitImg.t < 7 * 24 * 3600 * 1000) {
        if (hitImg.v) base.imagem = hitImg.v;
        return base;
      }
      try {
        // a URL da imagem da base ja traz o id da DLC na Steam: direto nela,
        // sem depender do nome casar (nome vem traduzido, ex.: Caminhos Distintos)
        const idNaImagem = (String(base.imagem || '').match(/apps\/(\d+)\//) || [])[1];
        const busca = idNaImagem && idNaImagem !== String(steamId)
          ? detalheSteamDlc(idNaImagem) : detalheSteamDlcPorNome(steamId, nome);
        const det = await Promise.race([busca,
          new Promise(r => setTimeout(() => r(null), 3000))]);
        const img = det && det.imagem && !/header\.jpg/.test(det.imagem) ? det.imagem : null;
        cache.set(chaveImg, { t: Date.now(), v: img });
        if (img) base.imagem = img;
      } catch {}
    }
    return base;
  }
  const chaveCache = 'dlc:' + normTitulo(jogo) + '|' + normTitulo(nome);
  const hit = cache.get(chaveCache);
  if (hit && Date.now() - hit.t < 7 * 24 * 3600 * 1000) return hit.v;
  const out = { nome, jogo, sinopse: '', fonte: '', horas: null, gratis: false, preco: null, ano: null, imagem: null, nota: null };
  // Steam: DLCs do jogo-base casando pelo nome
  if (steamId) {
    try {
      const base = await buscarJson('https://store.steampowered.com/api/appdetails?appids=' + steamId + '&cc=BR&l=brazilian&filters=basic,dlc', 6 * 3600 * 1000, 3500);
      const ids = (base[String(steamId)] && base[String(steamId)].data && base[String(steamId)].data.dlc) || [];
      const detalhes = await Promise.all(ids.slice(0, 16).map(async id => {
        const det = await detalheSteamDlc(id);
        return det ? Object.assign({ id }, det) : null;
      }));
      const alvo = normTitulo(nome);
      const achado = detalhes.filter(Boolean)
        .filter(d => !/bundle|soundtrack|trilha sonora|artbook|art book|season pass|passe de temporada/i.test(d.nomeSteam || ''))
        .filter(d => { const n = normTitulo(d.nomeSteam || ''); return n === alvo || n.endsWith(' ' + alvo) || n.includes(alvo); })
        .sort((a, b) => (a.nomeSteam || '').length - (b.nomeSteam || '').length)[0];
      if (achado) Object.assign(out, achado, { fonte: 'Steam' });
    } catch {}
  }
  // HowLongToBeat: relação do jogo-base traz horas; página da DLC, resumo
  try {
    const est = estimativaBase(jogo, gameKey, null);
    const paiId = (gameKey && DADOS.porChave && DADOS.porChave[gameKey] && DADOS.porChave[gameKey].hltb) || null;
    const pai = paiId ? await paginaHltb(paiId) : null;
    const rel = pai && (pai.rel || []).find(x => normTitulo(x.nome) === normTitulo(nome));
    if (rel) {
      out.horas = rel.horas; out.nota = rel.nota;
      const pagina = await paginaHltb(rel.id);
      if (pagina) {
        if (!out.imagem) out.imagem = pagina.imagem;
        if (!out.ano) out.ano = pagina.ano;
        if (!out.sinopse && pagina.steam) {
          const det = await detalheSteamDlc(pagina.steam);
          if (det && det.sinopse) Object.assign(out, det, { fonte: 'Steam' });
        }
        if (!out.sinopse && pagina.resumo) { out.sinopse = pagina.resumo; out.fonte = 'HowLongToBeat (sinopse original)'; }
      }
    }
  } catch {}
  cache.set(chaveCache, { t: Date.now(), v: out });
  return out;
}

// Idioma do PC ao vivo pra jogo fora da base pesquisada: legenda/dublagem
// PT-BR da página oficial da Steam (supported_languages, * = áudio total).
async function apiIdiomas(id) {
  try {
    const data = await buscarJson('https://store.steampowered.com/api/appdetails?appids=' + id + '&cc=BR&l=brazilian&filters=basic', 7 * 24 * 3600 * 1000, 4000);
    const rec = data[String(id)];
    if (!rec || !rec.success || !rec.data) return { found: false };
    const langs = rec.data.supported_languages || '';
    const leg = langs.includes('Português (Brasil)');
    const dub = langs.includes('Português (Brasil)<strong>*</strong>');
    const soPtPt = !leg && langs.includes('Português (Portugal)');
    return { found: true, leg, dub, nota: soPtPt ? 'Só português de Portugal na Steam.' : '' };
  } catch { return { found: false }; }
}

function json(res, code, obj, cacheSeg) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheSeg ? 'public, max-age=' + cacheSeg + ', stale-while-revalidate=86400' : 'no-store' });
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
      return json(res, 200, estimativaBase(q, u.searchParams.get('key') || '', Number(u.searchParams.get('ano')) || null), 600);
    }
    if (u.pathname === '/api/palco') {
      const q = (u.searchParams.get('q') || '').trim();
      const steamId = (u.searchParams.get('id') || '').replace(/\D/g, '');
      return json(res, 200, await apiPalco(q, u.searchParams.get('key') || '', Number(u.searchParams.get('ano')) || null, steamId), 300);
    }
    if (u.pathname === '/api/franquia') {
      const qid = (u.searchParams.get('qid') || '').trim();
      if (!/^Q\d+$/.test(qid)) return json(res, 400, { error: 'qid invalido' });
      return json(res, 200, await apiFranquiaWikidata(qid), 3600);
    }
    if (u.pathname === '/api/estimativas') {
      const keys = (u.searchParams.get('keys') || '').split(',').map(k => k.trim()).filter(Boolean);
      return json(res, 200, apiEstimativasLote(keys), 600);
    }
    if (u.pathname === '/api/dlc') {
      const jogo = (u.searchParams.get('q') || '').trim();
      const nome = (u.searchParams.get('dlc') || '').trim();
      if (!nome) return json(res, 400, { error: 'dlc obrigatoria' });
      const steamId = (u.searchParams.get('id') || '').replace(/\D/g, '');
      return json(res, 200, await apiDlc(jogo, nome, u.searchParams.get('key') || '', steamId), 3600);
    }
    if (u.pathname === '/api/idiomas') {
      const id = (u.searchParams.get('id') || '').replace(/\D/g, '');
      if (!id) return json(res, 400, { error: 'id obrigatorio' });
      return json(res, 200, await apiIdiomas(id), 3600);
    }
    if (u.pathname === '/api/game') {
      const id = (u.searchParams.get('id') || '').replace(/\D/g, '');
      if (!id) return json(res, 400, { error: 'id obrigatorio' });
      const g = await apiGame(id);
      return g ? json(res, 200, g, 600) : json(res, 404, { error: 'nao encontrado' });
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
      'Cache-Control': (ext === '.html' || file.endsWith('sw.js')) ? 'no-cache' : 'public, max-age=86400'
    });
    fs.createReadStream(full).pipe(res);
  } catch (e) {
    json(res, 502, { error: 'catalogo indisponivel', detail: String(e && e.message || e) });
  }
});

server.listen(PORT, () => console.log('beaten ouvindo em ' + PORT));
