#!/usr/bin/env python3
"""Auditoria repetível da identidade/dados do beaten.

Conta as classes de erro que o Iego achou na madrugada de 28/12/2026
(Spider-Man só-PC com capa Remastered e afins). Rode antes/depois de
qualquer correção de base:  python3 auditoria.py
Saída: contagem por classe + lista nominal do que restou.
"""
import json, re, sys, unicodedata
from collections import Counter, defaultdict
from pathlib import Path

DIR = Path(__file__).parent

def load(nome):
    return json.loads((DIR / nome).read_text(encoding='utf-8'))

def slug(t):
    t = unicodedata.normalize('NFKD', t or '').encode('ascii', 'ignore').decode().lower()
    return re.sub(r'[^a-z0-9]+', '-', t).strip('-')

def steam_id_da_capa(capa):
    m = re.search(r'steam/apps/(\d+)', capa or '')
    return m.group(1) if m else None

def main():
    fp = load('franquias-plataformas.json')
    pk = fp.get('porChave', {})
    aliases = fp.get('aliases', {})
    imp = load('import-backloggd-madmaax.json')
    lib = imp['entries']
    empresas = load('empresas-jogos.json')['porChave']
    meta = load('metacritic.json')['porChave']
    sinopses = load('sinopses.json')['porChave']

    grade = [(fid, g) for fid, f in fp['franquias'].items() for g in f['jogos']]
    def chave_grade(g):
        return g.get('chave') or 'manual:' + slug(g['titulo'])

    classes = {}

    # 1) jogo da grade sem chave própria (casamento frágil por título)
    classes['grade_sem_chave'] = [f"{g['titulo']} ({g['ano']})" for _, g in grade if not g.get('chave')]

    # 2) capa Steam cujo id não resolve pra entrada da base (o defeito do Spider-Man)
    sem_alias = []
    for _, g in grade:
        sid = steam_id_da_capa(g.get('capa'))
        if not sid:
            continue
        sk = 'steam:' + sid
        if sk != chave_grade(g) and aliases.get(sk) != chave_grade(g):
            sem_alias.append(f"{g['titulo']} ({g['ano']}) app {sid}")
    classes['capa_steam_sem_alias'] = sem_alias

    # 3) títulos homônimos dividindo a mesma chave manual (jogos diferentes)
    por_slug = defaultdict(list)
    for _, g in grade:
        por_slug[slug(g['titulo'])].append(g)
    colisoes = []
    for s, gs in por_slug.items():
        if len(gs) > 1:
            chaves = [chave_grade(g) for g in gs]
            if len(set(chaves)) < len(chaves):
                colisoes.append(f"{gs[0]['titulo']}: " + ', '.join(
                    f"{g['ano']}={chave_grade(g)}" for g in gs))
    classes['homonimos_mesma_chave'] = colisoes

    # 4) jogo da grade sem entrada de plataformas/franquia na base
    classes['grade_sem_base'] = [f"{g['titulo']} ({g['ano']})"
                                 for _, g in grade if chave_grade(g) not in pk]

    # 5) plataformas impossíveis/suspeitas por era (pré-2013 com PS5/Series)
    anos = {}
    for _, g in grade:
        anos.setdefault(chave_grade(g), g['ano'])
    for e in lib:
        anos.setdefault(e['game_key'], e.get('release_year'))
    # pré-2013 com PS5/Series conferidos um a um em 28/12/2026: remaster,
    # coletânea ou clássico emulado vendido na plataforma (não retrocompat.)
    verificados = {
        'manual:grand-theft-auto-vice-city',      # Definitive Edition
        'manual:metal-gear-solid-3-snake-eater',  # Master Collection Vol. 1
        'manual:resident-evil',                   # Director's Cut via PS Classics
        'manual:star-wars-battlefront-ii',        # Classic Collection
        'manual:star-wars-the-clone-wars',        # conversão emulada PS2 (2024)
        'manual:tomb-raider',                     # I-III Remastered
        'manual:tomb-raider-legend',              # PS2 emulado nos Classics
        'steam:108710',                           # Alan Wake Remastered
        'steam:1547000',                          # San Andreas Definitive
        'steam:202970',                           # Black Ops II port PS4/PS5 (2026)
        'steam:2668510',                          # Red Dead Redemption nativo Series (2025)
        'steam:42700',                            # Black Ops port PS4/PS5 (2026)
    }
    suspeitos = []
    for k, v in pk.items():
        ano = anos.get(k)
        if ano and ano < 2013 and set(v.get('plataformas') or []) & {'ps5', 'xboxseries'} \
           and k not in verificados:
            suspeitos.append(f"{k} ({ano}): {','.join(v['plataformas'])}")
    classes['pre2013_ps5_series_sem_verificacao'] = sorted(suspeitos)

    # 6) biblioteca: buracos contados
    classes['biblioteca_sem_empresa'] = [e['title'] for e in lib if e['game_key'] not in empresas]
    classes['biblioteca_sem_metacritic'] = [e['title'] for e in lib if e['game_key'] not in meta]
    # sem franquia só é buraco se não foi conferido como jogo único
    classes['biblioteca_sem_franquia'] = [e['title'] for e in lib
                                          if not (pk.get(e['game_key']) or {}).get('franquia')
                                          and not (pk.get(e['game_key']) or {}).get('semFranquia')]
    classes['biblioteca_sem_plataforma'] = [e['title'] for e in lib
                                            if not (pk.get(e['game_key']) or {}).get('plataformas')]

    # 7) sinopse falando da edição em vez do jogo (Remasterizado/Definitive...)
    edicao = []
    titulos = {chave_grade(g): g['titulo'] for _, g in grade}
    for e in lib:
        titulos.setdefault(e['game_key'], e['title'])
    for k, texto in sinopses.items():
        titulo = titulos.get(k, '')
        if re.search(r'remaster|definitive edition|edição definitiva|enhanced edition', texto or '', re.I) \
           and not re.search(r'remaster|definitive|enhanced', titulo, re.I):
            edicao.append(f"{titulo or k}: {texto[:70]}…")
    classes['sinopse_de_edicao'] = edicao

    # 8) cobertura da grade nas outras bases
    chaves_grade = [chave_grade(g) for _, g in grade]
    cobertura = {
        'grade_total': len(grade),
        'grade_com_empresa': sum(1 for k in chaves_grade if k in empresas),
        'grade_com_metacritic': sum(1 for k in chaves_grade if k in meta),
        'grade_com_sinopse': sum(1 for k in chaves_grade if k in sinopses),
        'biblioteca_total': len(lib),
        'aliases': len(aliases),
    }

    print('== cobertura ==')
    for k, v in cobertura.items():
        print(f'{k}: {v}')
    print('\n== classes de erro ==')
    for nome, itens in classes.items():
        print(f'{nome}: {len(itens)}')
        for item in itens[:40]:
            print(f'  - {item}')
        if len(itens) > 40:
            print(f'  … e mais {len(itens) - 40}')
    return 0

if __name__ == '__main__':
    sys.exit(main())
