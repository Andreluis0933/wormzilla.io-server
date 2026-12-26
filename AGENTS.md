# AGENTS.md

Notas de engenharia do Worm Doce (fork de `wormzilla.io-server`). O cliente é o
bundle minificado em `js/0tEwHoKWpm.js`; o servidor é Node em `server/`.

## Escala do mundo (importante)

- O cliente trabalha em unidades pequenas: a minhoca inicial tem ~5 segmentos
  com espaçamento `jb = 0.025 * (5 + 0.9 * segs)` (≈0,25 unidade) e a câmera
  mostra **~11 unidades de largura** (zoom `Pc = 4 + Hi * jb`, `Hi` vem da
  Seção 11). A câmera não depende do tamanho da arena, então o que o jogador
  vê de doce é `FOOD_COUNT_MAX / (pi * WORLD_HALF^2)`.
- `WORLD_HALF` voltou ao padrão do cliente (**500**, `WORLD_SIZE` 1000): é a
  arena original e o raio do anel que o cliente desenha. Com 120 a arena
  encolhia, o fundo de hexágonos era ampliado e a borda ficava perto demais
  (as duas coisas são escaladas por `lh`). Para manter a densidade de comida
  com a arena 17x maior, `FOOD_COUNT_MAX` subiu para 80k — mas **todo o campo
  é reenviado no join**, então aumentar muito mais transforma o pacote inicial
  em megabytes (com ~157k o cliente não renderiza mais nada).
- A borda desenhada pelo cliente é `circle(0, 0, lh)` com `lh = WORLD_HALF`
  enviado no init. Matar na borda derruba a conexão com NET-000, então o
  servidor empurra a cabeça para dentro (`clampToArena`), tanto no movimento
  (`updatePlayerMovement`, antes de inserir o segmento) quanto em
  `checkWormCollisions`. O limite usa `WALL_MARGIN_MULT = 1.65`: o cliente
  desenha o corpo bem mais grosso que `getRadius()`, e parar em
  `WORLD_HALF - getRadius()` deixava o sprite atravessando o anel.
- Posições de comida/ability vão no pacote apenas como id empacotado:
  `x = ((id & 0xFFFF) / 32768 - 1) * (1.02 * lh)` (ver `packPosToId`).

## Registro de sprites (`media/registry.wormzilla`)

- O registro é JSON ofuscado (XOR + percent-encoding); `tools/art/build_registry.py`
  lê/escreve. `registry["1"]` = imagens, `["3"]` = frames, com `{0: imagem,
  1: x, 2: y, 3: w, 4: h, 7/8: tamanho lógico}`.
- **O cliente só carrega as TRÊS primeiras imagens de `registry["1"]`.** As
  demais entram com `Texture.EMPTY` (fonte 1x1) e qualquer frame preso a elas
  nunca desenha — foi a causa de as comidinhas ficarem invisíveis.
  Por isso `tools/art/merge_atlas.py` empacota todas as artes em
  `images/wd/atlas.webp` e o slot `"0"` aponta para ele.
- Ao gerar arte nova: `gen_art.py` → `merge_atlas.py` → `build_registry.py`
  (`--food-ref` controla o tamanho do doce; 78 = doces pequenos).
- Acessórios (chapéus/olhos/boca/óculos): o cliente monta o frame em
  `y.xm(h, p, _)` e o renderizador em `rt.prototype.sb` faz
  `anchor = 0.5 - (5 - 0.5*7)/w` e `size = cabeca * w / 8`. Ou seja, **`5`,`6`
  não são a âncora**: são a posição do "ponto da cabeça" medida a partir da
  esquerda/topo *dentro da caixa* `7`,`8`, e a âncora real em pixels é
  `x = w/2 + 7/2 - 5` (idem em y com `6`,`8`). Usar `5`,`6` direto (como se
  fossem a âncora) empurrava olhos/óculos ~0,27 cabeça para trás e chapéus
  para o lado errado. `tools/art/gen_art.py` agora declara onde a arte deve
  ficar (`EYES_PLACE`/`GLASSES_PLACE`/`MOUTH_PLACE`/`HAT_GAP`, em frações de
  cabeça) medindo o centroide sólido do sprite recortado, e daí deriva `5..8`.
- A arte dos olhos/boca/óculos é desenhada em "face space" (x = lateral,
  y = para a boca) e rotacionada 90° no `finish_head_sprite`, porque em worm
  space +x é a direção do movimento: sem a rotação os dois olhos ficam um
  atrás do outro.
- Doces e loot: `portionDict` 0-33 = doces, 34-57 = loot de morte (24 cores,
  `cfg.LOOT_TEXTURE_BASE`/`LOOT_TYPES`). O byte enviado é `type %
  cfg.FOOD_TEXTURE_TYPES`, então os dois blocos precisam existir no registro
  (o teste `every candy and loot texture...` garante isso).
- `--food-ref` maior = doce menor (o `7` do frame vira o divisor do tamanho).
  112 dá doces de ~0,35 cabeça; 72 fica grande demais.

## Loja e skins

- Ids de skin no banco precisam ser **números**: `Kn(id, type)` no cliente
  compara com `includes()` e string nunca casa — era por isso que tudo
  aparecia bloqueado. `db.ownedIds()` normaliza na saída.
- O bundle não tem endpoint de equipar: `Pa(id, type)` só troca o sprite em
  memória e o próximo login reaplica o que está no banco. Quem fecha o ciclo é
  `POST /api/select-property/:token?id=&type=` (server) + `js/wormdoce-store.js`
  (observa `#wzsSkinMeta`/`#wzsAccMeta`, chama o endpoint e reativa o botão
  "Select", que o bundle deixa sempre escondido).
- Preço/disponibilidade vêm de `server/catalog.js`, que lê o **mesmo** registro
  que o cliente baixa (`media/registry.wormzilla`) — sem tabela duplicada.
- `db.normalizeSkinCatalog()` roda no boot e descarta skins que não existem no
  catálogo atual (o id space mudou quando o Worm Doce substituiu o original).
- Catálogo de skins = 6 famílias com os nomes do original, ids 1..120
  (`Simple`, `Classic Skins`, `Colorfull Worms`, `Vibrant Skins`, `Zebra Skins`,
  `Galaxi`) + a skin oficial `Bolo de Morango` (id 121, família listada em
  primeiro). A arte não é a do original (aquele catálogo é 1768 logos de times
  enviados por jogadores, que não estão no repositório e não são nossos): cada
  skin é gerada a partir do **brilho da bolinha original** (`images/default.webp`,
  `gen_art.py:skin_bead`), com máscara circular e brilho branco (`glow` colorido
  vira listra pintada na bolinha lisa).
- A bolinha é a **primeira célula de 64x64** de `images/default.webp` (a folha
  tem 4 sprites de 64: bolinha, olhos, boca, estrela). Recortar 80x80 puxa a
  borda do sprite dos olhos e desenha um risco escuro na lateral de toda skin.
- `media/registry.wormzilla` aponta o atlas com `?v=<sha1 curto>`
  (`build_registry.py`): estático é servido com cache de 1h, e sem isso um
  cliente com o atlas antigo leria os offsets novos em pixels velhos.
- Item de cabeça (chapéus) saiu da loja: `#store-hat` fica escondido no
  `style.css` e `GROUPS` em `js/wormdoce-store.js` não tem `hats`. O chapéu já
  equipado continua sendo renderizado pelo cliente.
- A **loja é a tela do próprio bundle** (`#wzs-store`): rail de categorias
  (`#wzsSkinCats` / `#wzsAccGroups`), carrossel com preview animado, setas e o
  `Pa` do cliente. Não existe painel nosso por cima. `js/wormdoce-store.js` só
  cobre o que o bundle não faz: persiste em `/api/select-property`, troca a
  barra de carrinho/moeda falsa (`Add`/`Remove`/`Buy`/`Get Coins`/`wzsPay`) por
  um botão `Selecionar` que vira `Equipado`, renomeia rótulos para PT e abre a
  tela pela minhoca do menu (`.home-center-skins`), pelas setas do carrossel
  (direto em Skins) e pelo `.store-btn` (do bundle). Esc e clique no dim fecham.
- Navegar na loja é **só preview**: o bundle chama `Pa` a cada item e esse call
  fica bloqueado (flag `committing`) até o jogador clicar `Selecionar` — sem
  isso qualquer passeio de carrossel já salvava a skin.
- A loja vive dentro de `#stage`, que é escalado por `transform` para caber na
  tela (design ~1786px). Por isso **não** colocar `@media` redimensionando
  `#wzsSkinCanvas`/`#wzsAccCanvas`: canvas com largura 0 no boot quebra o init do
  preview (`TypeError ... reading 'ja'`) e a tela toda fica em "Loading...".
- `#wzsCoins`/wallet continuam escondidos: o jogo não vende nada.

## Banco de dados e persistência (não perder contas)

- O banco é **uma imagem SQLite** (`sql.js`) mantida em memória e despejada
  inteira a cada escrita (`saveDb`, em `server/database.js`). Não existe tabela
  por usuário em disco: é um arquivo só.
- Alvo durável, em ordem de preferência (`persistence()`):
  - `DATABASE_URL` → a imagem inteira é espelhada no Postgres, tabela
    `game_db` (id 1, `BYTEA`), com flush debounced de 1s e flush no SIGTERM.
    Se o Postgres não responder no boot o servidor **não cai para o arquivo**
    (isso bifurcaria os dados); só com `DB_ALLOW_FILE_FALLBACK=1`.
  - `DB_PATH`/`DATA_DIR` apontando para **fora** de `server/` (um volume
    montado) → arquivo com escrita atômica (`game.db.bin.tmp` + rename).
- `REQUIRE_DB_PERSISTENCE=1` (ligado no `fly.toml`) faz o boot **falhar** em vez
  de rodar num disco descartável. Sem ele, só um aviso no log.
- `fly.toml` monta o volume `wormdoce_data` em `/data` e aponta
  `DB_PATH=/data/game.db.bin`. Volume vazio no primeiro boot é **semeado** com
  `server/db/game.db.bin` que vem na imagem (não começa vazio).
- Consequência prática: **deploy sem volume e sem `DATABASE_URL` zera contas e
  pontos** — por isso o guard existe. Testes em `server/persistence.test.js`
  cobrem o restart e o seed.

### Runbook do primeiro deploy com volume (Fly)

As contas que estão no ar hoje vivem na **camada da máquina em execução**, não
na imagem, então o passo 1 não é opcional:

```sh
# 0. o que já existe? (se já houver volume, pule o passo 2 e use esse nome)
fly volumes list -a wormdoce-io

# 1. backup do banco que está rodando (antes de qualquer deploy)
fly ssh console -a wormdoce-io -C "cat /app/server/db/game.db.bin" > backup-game.db.bin

# 2. volume na mesma região da máquina
fly volumes create wormdoce_data -a wormdoce-io --region gru --size 1

# 3. joga o backup dentro do volume (banco pequeno: base64 na linha de comando)
B64=$(base64 -w0 backup-game.db.bin)
fly machine run --rm -a wormdoce-io --region gru --volume wormdoce_data:/data \
  --entrypoint /bin/sh "$(fly image show -a wormdoce-io --json | jq -r '.Tags[0]')" \
  -c "echo $B64 | base64 -d > /data/game.db.bin && ls -l /data"

# 4. deploy (o guard confirma que /data está montado)
fly deploy -a wormdoce-io
fly logs -a wormdoce-io   # deve mostrar: [DB] Store: volume -> /data/game.db.bin
```

Conferência depois do deploy: login, pontos e leaderboard do topo continuam os
mesmos de antes; e o arquivo em `/data` recebe escrita a cada partida.

## Protocolo (Seção 11 = dados do meu jogador)

- `yl()`: flags Int8, `kb` Float32 quando bit1, `Hi` Float32 quando bit2 (bit
  0x04), headX/headY, food_nearby, habilidades. Enviar o próprio verme na
  Seção 6 a cada tick causa tremida (briga com `Ci()`); mandar uma vez basta.

## Teste local

- `cd server && PORT=12001 node server.js`; harness Playwright em `/tmp/harness`
  (token de teste em `wtr_config`, `{"1r":238,"1ak":<token>}` — o `1r` é só
  cache local, quem manda na skin é o `skin_id` do login).
- Testes: `node --test server/collision.test.js server/catalog.test.js`.
- FPS no sandbox é ~10 (SwiftShader), não é indicativo de produção.
- **`index.html` é lido uma vez no boot** (`INDEX_TEMPLATE` em `server/server.js`):
  depois de editar o HTML é preciso reiniciar o `node server.js`; `style.css` e
  imagens são servidos do disco por request (aí basta o `?v=N`).
- Sem `node_modules` na raiz: o `ws` do servidor fica em `server/node_modules`.

## Login e HUD

- A sessão vai no pacote de join (opcode 90) como o token (`D["1ak"]`), não como
  nome. Sem token válido o socket fecha com **4001** — não existe modo visitante.
- `tokenExpired()` (`server/database.js`) é checado no login **e** no join, senão
  o cliente entra e o servidor recusa (tela de "não inicia").
- O cliente desenha o HUD em pixels do canvas, então ele cresce junto com o
  `devicePixelRatio`. Em paisagem compacta (`view-compact`, altura ≤ 560) o
  `index.html` força `devicePixelRatio = 1` para o HUD não engolir a tela; o
  preço é o jogo renderizado em 1x (fica macio em telas 2x/3x).
- `--stage-scale` é calculado no bundle (`s1()`, `/1786` e `/1070`) e também no
  script inline do `index.html`; os dois foram ajustados para `1240x640` no
  layout compacto — mexer em um só faz o outro sobrescrever.
