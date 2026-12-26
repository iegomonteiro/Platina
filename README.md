# beaten

Diário de jogos estilo CENA, inspiração Backloggd, **sem conexão com qualquer
plataforma** — tudo manual. Substitui o PLATINA no mesmo endereço/repositório.

- `index.html` — o site inteiro (single-file, como o CENA).
- `server.js` — servidor mínimo sem dependências: serve o site e faz proxy do
  catálogo (a Steam não manda CORS, então a busca passa por aqui; sem chave,
  sem conta). Também gera os PNGs de ícone a partir dos `.b64` no boot.
- `supabase-setup.sql` — tabelas `beaten_*` no mesmo projeto Supabase do
  CENA/chorus (mesma conta funciona), RLS dono-apenas, anônimo sem acesso.
  **Já aplicado** em 26/12/2026 e auditado.
- Catálogo: busca da loja Steam (capa vertical, ano, gêneros em pt-BR) via
  proxy; reserva CheapShark direto no navegador; reserva manual com título,
  capa por URL ou upload — pra exclusivos que não estão na Steam.
- Sem conta: modo local no aparelho, sincroniza ao entrar.
- Imagem de app: `icon.svg`, `icon-192.png`, `icon-512.png`,
  `apple-touch-icon.png` (+ `.b64` de cada PNG, porque o snapshot só aceita
  texto) e `manifest.webmanifest` com nome `beaten`.

## Publicar (no lugar do PLATINA)

1. Push deste conteúdo para o repo `iegomonteiro/Platina` (com aprovação).
   Atenção: os arquivos antigos do PLATINA (`snapshot.json`, `guides.json`,
   `trophies/`) devem sair do repo na mesma subida.
2. No Render, o serviço atual do PLATINA (`srv-dcmskkqvcj2c73bmdf8g`) precisa
   virar **Web Service** Node (`npm start`, sem build) — como site estático a
   busca do catálogo cai na reserva CheapShark (funciona, mas sem
   ano/gêneros/sinopse). Se o serviço atual já for web service, só trocar o
   start command.
3. Deploy manual e conferir ao vivo o marcador `data-beaten-real` no HTML,
   o `/healthz` e uma busca real.
4. No iPhone, apagar o atalho antigo do PLATINA e readicionar pra pegar o
   ícone novo do beaten.

Desenvolvido por Iego
