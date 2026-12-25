# AGENTS.md

Notas de engenharia do Worm Doce (fork de `wormzilla.io-server`). O cliente é o
bundle minificado em `js/0tEwHoKWpm.js`; o servidor é Node em `server/`.

## Escala do mundo (importante)

- O cliente trabalha em unidades pequenas: a minhoca inicial tem ~5 segmentos
  com espaçamento `jb = 0.025 * (5 + 0.9 * segs)` (≈0,25 unidade) e a câmera
  mostra **~11 unidades de largura** (zoom `Pc = 4 + Hi * jb`, `Hi` vem da
  Seção 11). Por isso `WORLD_HALF` é 120 (não 500): com raio 500 a arena ficava
  dezenas de telas de distância e a densidade de comida em tela era ~zero.
- A borda desenhada pelo cliente é `circle(0, 0, lh)` com `lh = WORLD_HALF`
  enviado no init. O servidor mantém a cabeça dentro dela (empurra para dentro
  em `checkWormCollisions`); matar na borda derruba a conexão com NET-000.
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

## Protocolo (Seção 11 = dados do meu jogador)

- `yl()`: flags Int8, `kb` Float32 quando bit1, `Hi` Float32 quando bit2 (bit
  0x04), headX/headY, food_nearby, habilidades. Enviar o próprio verme na
  Seção 6 a cada tick causa tremida (briga com `Ci()`); mandar uma vez basta.

## Teste local

- `cd server && PORT=12001 node server.js`; harness Playwright em `/tmp/harness`
  (token de teste em `wtr_config`, `{"1r":238,"1ak":<token>}`).
- FPS no sandbox é ~10 (SwiftShader), não é indicativo de produção.
