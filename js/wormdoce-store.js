/*
 * Worm Doce shop panel.
 *
 * The bundled client ships a full screen store that can only equip things in
 * memory (`Pa(id, type)`): the sprite swaps, nothing is persisted, and the
 * wallet/price UI around it is cosmetic. This file replaces that screen with a
 * small panel that floats over the start screen, draws the catalogue straight
 * from the registry the client downloads, and writes every pick to
 * /api/select-property so it survives reloads.
 *
 * Equipping goes through the client's own profile model (`Pa`), which is what
 * redraws the start screen preview with skin and accessories together.
 */
(function () {
  'use strict';

  var GROUPS = [
    { type: 'eyes', dict: 'eyesDict', label: 'Olhos' },
    { type: 'mouths', dict: 'mouthsDict', label: 'Boca' },
    { type: 'glasses', dict: 'glassesDict', label: '\u00d3culos' }
  ];

  var TOKEN_KEY = 'wormdoce_equip_token';

  // ── session token ───────────────────────────────────────────────────
  // Same obfuscation the login bridge uses for wtr_config.
  function dec(s) {
    var out = '';
    var e = parseInt(s.substring(0, 2), 16);
    for (var i = 2; i < s.length; i += 2) {
      var c = parseInt(s.substring(i, i + 2), 16);
      e = (3793 + 4513 * e) & 255;
      out += String.fromCharCode(c ^ e);
    }
    return decodeURIComponent(out);
  }

  function configToken() {
    try {
      var raw = localStorage.getItem('wtr_config');
      if (!raw) return '';
      var obj = raw.charAt(0) === '{' ? JSON.parse(raw) : JSON.parse(dec(raw));
      return (obj && obj['1ak']) || '';
    } catch (e) {
      return '';
    }
  }

  function token() {
    var captured = '';
    try { captured = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) {}
    return captured || configToken();
  }

  // The OAuth flow only reveals the token inside an /api/ response.
  function grab(body) {
    if (!body || body.indexOf('"token"') === -1) return;
    try {
      var d = JSON.parse(body);
      var data = (d && d.data) || d;
      var t = (data && data.token) || (d && d.token);
      if (t && typeof t === 'string' && t.length > 8) {
        try { sessionStorage.setItem(TOKEN_KEY, t); } catch (e) {}
      }
    } catch (e) {}
  }

  if (window.fetch) {
    var origFetch = window.fetch;
    window.fetch = function () {
      var p = origFetch.apply(this, arguments);
      try {
        p.then(function (res) {
          try { res.clone().text().then(grab, function () {}); } catch (e) {}
        }, function () {});
      } catch (e) {}
      return p;
    };
  }

  var OrigXHR = window.XMLHttpRequest;
  if (OrigXHR) {
    var xhrOpen = OrigXHR.prototype.open;
    var xhrSend = OrigXHR.prototype.send;
    OrigXHR.prototype.open = function (method, url) {
      this.__wdUrl = String(url || '');
      return xhrOpen.apply(this, arguments);
    };
    OrigXHR.prototype.send = function () {
      var xhr = this;
      if (xhr.__wdUrl && xhr.__wdUrl.indexOf('/api/') !== -1) {
        xhr.addEventListener('load', function () {
          try { grab(xhr.responseText); } catch (e) {}
        });
      }
      return xhrSend.apply(this, arguments);
    };
  }

  // ── toast ───────────────────────────────────────────────────────────
  var toastEl = null;
  var toastTimer = 0;
  function toast(msg, ok) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.id = 'wdToast';
      toastEl.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:26px', 'transform:translateX(-50%)',
        'padding:10px 18px', 'border-radius:12px', 'font:700 15px/1.2 system-ui,sans-serif',
        'color:#fff', 'z-index:99999', 'pointer-events:none', 'opacity:0',
        'transition:opacity .18s ease', 'border:1.5px solid #000',
        'box-shadow:0 6px 18px #0009'
      ].join(';');
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.background = ok
      ? 'linear-gradient(180deg,#42ff7b,#00c95a)'
      : 'linear-gradient(180deg,#ff8a8a,#e63b3b)';
    toastEl.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.style.opacity = '0'; }, 1700);
  }

  // ── profile model ───────────────────────────────────────────────────
  // `Pa` (equip) lives on a closure-private instance, so the instance is
  // captured by watching the few fields it owns. The hooks sit on
  // Object.prototype but only ever see objects without their own property, and
  // are removed as soon as the model shows up.
  var MODEL_FIELDS = ['pa', 'nb', 'pb', 'ib', 'qb'];
  var model = null;

  function isModel(obj) {
    return !!obj && typeof obj === 'object' && typeof obj.Pa === 'function' &&
      typeof obj.Oa === 'function' && typeof obj.Eg === 'function';
  }

  function captureModel() {
    if (model) return model;
    MODEL_FIELDS.forEach(function (name) {
      try {
        Object.defineProperty(Object.prototype, name, {
          configurable: true,
          get: function () {
            if (!model && isModel(this)) model = this;
            return undefined;
          },
          set: function (value) {
            Object.defineProperty(this, name, {
              value: value, writable: true, configurable: true, enumerable: true
            });
            if (!model && isModel(this)) model = this;
          }
        });
      } catch (e) {}
    });
    return null;
  }

  function releaseModelHooks() {
    MODEL_FIELDS.forEach(function (name) {
      try { delete Object.prototype[name]; } catch (e) {}
    });
  }

  function equipped(type) {
    var m = captureModel() || model;
    if (!m) return null;
    try {
      var id = m.Oa(type);
      return typeof id === 'number' ? id : null;
    } catch (e) {
      return null;
    }
  }

  // ── persistence ─────────────────────────────────────────────────────
  var inFlight = {};
  var saved = {};

  function save(type, id, loud) {
    var tok = token();
    if (!tok) {
      if (loud) toast('Entre na sua conta para salvar', false);
      return Promise.resolve(false);
    }
    if (saved[type] === id || inFlight[type] === id) {
      if (loud && saved[type] === id) toast('J\u00e1 est\u00e1 equipado', true);
      return Promise.resolve(false);
    }
    inFlight[type] = id;
    var url = '/api/select-property/' + encodeURIComponent(tok) +
      '?id=' + encodeURIComponent(id) + '&type=' + encodeURIComponent(type);
    return fetch(url, { method: 'POST', body: new FormData(), credentials: 'same-origin' })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (data && data.code === 200) {
          saved[type] = id;
          if (loud) toast('Aplicado!', true);
          return true;
        }
        if (loud) toast('N\u00e3o foi poss\u00edvel salvar', false);
        return false;
      })
      .catch(function () {
        if (loud) toast('Falha de conex\u00e3o', false);
        return false;
      })
      .then(function (r) {
        if (inFlight[type] === id) delete inFlight[type];
        return r;
      });
  }

  // ── registry (catalogue + atlas) ────────────────────────────────────
  // Mirrors the client's XOR obfuscation, so the shop lists exactly what the
  // game itself downloaded and can draw the sprites from the same atlas.
  function decodeRegistry(text) {
    text = String(text || '').trim();
    var seed = parseInt(text.substring(0, 2), 16);
    var n = (text.length - 2) >> 1;
    var enc = new Uint8Array(n);
    for (var i = 0; i < n; i++) {
      var raw = parseInt(text.substring(2 + i * 2, 4 + i * 2), 16);
      seed = (3793 + 4513 * seed) & 255;
      enc[i] = raw ^ seed;
    }
    var out = new Uint8Array(n);
    var o = 0;
    for (var k = 0; k < n; k++) {
      var b = enc[k];
      if (b === 37 && k + 2 < n) {
        var hex = String.fromCharCode(enc[k + 1], enc[k + 2]);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out[o++] = parseInt(hex, 16);
          k += 2;
          continue;
        }
      }
      out[o++] = b;
    }
    return JSON.parse(new TextDecoder('utf-8').decode(out.subarray(0, o)));
  }

  var reg = null;
  var frames = null;
  var atlas = null;
  var skinById = {};

  function loadCatalogue() {
    return fetch('/media/registry.wormzilla', { credentials: 'same-origin' })
      .then(function (res) { return res.text(); })
      .then(function (text) {
        reg = decodeRegistry(text);
        frames = reg['3'] || {};
        skinById = {};
        (reg.skinArrayDict || []).forEach(function (s) { skinById[s.id] = s; });
        var src = (reg['1'] && reg['1']['0']) || '/images/wd/atlas.webp';
        return new Promise(function (resolve) {
          atlas = new Image();
          atlas.onload = atlas.onerror = function () { resolve(reg); };
          atlas.src = src;
        });
      });
  }

  function frame(name) {
    if (!name || !atlas || !frames) return null;
    var f = frames[name];
    if (!f || f['0'] !== '0') return null;
    return f;
  }

  function drawFit(ctx, name, box, pad) {
    var f = frame(name);
    if (!f) return false;
    var size = box - (pad || 0) * 2;
    var s = Math.min(size / f['3'], size / f['4']);
    var w = f['3'] * s;
    var h = f['4'] * s;
    ctx.drawImage(atlas, f['1'], f['2'], f['3'], f['4'],
      (box - w) / 2, (box - h) / 2, w, h);
    return true;
  }

  function skinSlices(id) {
    var skin = skinById[id] || skinById[1];
    return (skin && skin.base) || [];
  }

  function itemSprite(type, id) {
    if (!reg || !id) return null;
    var dict = reg[type + 'Dict'];
    var entry = dict && dict[String(id)];
    return entry ? entry['0'] : null;
  }

  // Deduplicated catalogue: several upstream ids share one sprite (they were
  // remapped onto our art), so showing every id would repeat the same drawing.
  function catalogue(type) {
    if (!reg) return [];
    if (type === 'skins') {
      return (reg['4'] || []).map(function (c) {
        return { name: c.name, ids: c.list.slice() };
      });
    }
    var dict = reg[type + 'Dict'] || {};
    var seen = {};
    var ids = [];
    Object.keys(dict)
      .map(function (k) { return parseInt(k, 10); })
      .sort(function (a, b) { return a - b; })
      .forEach(function (id) {
        if (!id) return;
        var sprite = dict[String(id)] && dict[String(id)]['0'];
        if (!sprite || seen[sprite]) return;
        seen[sprite] = 1;
        ids.push(id);
      });
    return [{ name: '', ids: ids }];
  }

  // ── painting ────────────────────────────────────────────────────────
  function paint(canvas, draw) {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = parseInt(canvas.getAttribute('data-w') || '64', 10);
    var h = parseInt(canvas.getAttribute('data-h') || String(w), 10);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return draw(ctx, w, h) !== false;
  }

  var lazyQueue = [];
  var lazyObserver = null;

  function paintLazy(canvas, draw) {
    if (!('IntersectionObserver' in window) || !lazyObserver) {
      paint(canvas, draw);
      return;
    }
    lazyQueue.push({ canvas: canvas, draw: draw });
    lazyObserver.observe(canvas);
  }

  function initLazyObserver(root) {
    lazyObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        lazyObserver.unobserve(entry.target);
        for (var i = lazyQueue.length - 1; i >= 0; i--) {
          if (lazyQueue[i].canvas === entry.target) {
            paint(lazyQueue[i].canvas, lazyQueue[i].draw);
            lazyQueue.splice(i, 1);
          }
        }
      });
    }, { root: root, rootMargin: '200px' });
  }

  function paintItem(ctx, w, type, id) {
    if (type === 'skins') return drawFit(ctx, skinSlices(id)[0], w, 4);
    return drawFit(ctx, itemSprite(type, id), w, 4);
  }

  // ── panel DOM ───────────────────────────────────────────────────────
  var shop = null;
  var body = null;
  var tabs = [];
  var VIEWS = [['acc', 'Acess\u00f3rios'], ['skins', 'Skins']];

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }

  function buildPanel() {
    if (shop) return;
    shop = el('div');
    shop.id = 'wdShop';

    var dim = el('div', 'wd-dim');
    dim.addEventListener('click', closePanel);

    var panel = el('div', 'wd-panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Acess\u00f3rios e skins');

    var head = el('div', 'wd-panel-head');
    var list = el('div', 'wd-tabs');
    list.setAttribute('role', 'tablist');
    VIEWS.forEach(function (pair) {
      var tab = el('button', 'wd-tab', pair[1]);
      tab.type = 'button';
      tab.id = pair[0] === 'acc' ? 'wdTabAcc' : 'wdTabSkins';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('data-wd-tab', pair[0]);
      tab.setAttribute('aria-controls', pair[0] === 'acc' ? 'wdViewAcc' : 'wdViewSkins');
      tab.addEventListener('click', function () { showView(pair[0]); });
      tabs.push(tab);
      list.appendChild(tab);
    });

    var close = el('button', 'wd-panel-close', '\u00d7');
    close.type = 'button';
    close.id = 'wdShopClose';
    close.setAttribute('aria-label', 'Fechar');
    close.addEventListener('click', closePanel);

    head.appendChild(list);
    head.appendChild(close);

    body = el('div', 'wd-panel-body');
    panel.appendChild(head);
    panel.appendChild(body);

    shop.appendChild(dim);
    shop.appendChild(panel);
    document.body.appendChild(shop);

    body.appendChild(buildGroups());
    body.appendChild(buildSkins());
    initLazyObserver(body);
  }

  function showView(next) {
    var want = next === 'skins' ? 'skins' : 'acc';
    var views = body.querySelectorAll('[data-wd-view]');
    for (var i = 0; i < views.length; i++) {
      views[i].hidden = views[i].getAttribute('data-wd-view') !== want;
    }
    for (var j = 0; j < tabs.length; j++) {
      var on = tabs[j].getAttribute('data-wd-tab') === want;
      tabs[j].classList.toggle('is-on', on);
      tabs[j].setAttribute('aria-selected', on ? 'true' : 'false');
      tabs[j].setAttribute('tabindex', on ? '0' : '-1');
    }
    body.scrollTop = 0;
    refreshSelection();
  }

  function buildGroups() {
    var wrap = el('div', 'wd-views');
    wrap.id = 'wdViewAcc';
    wrap.setAttribute('role', 'tabpanel');
    wrap.setAttribute('aria-labelledby', 'wdTabAcc');
    wrap.setAttribute('data-wd-view', 'acc');
    wrap.hidden = true;
    GROUPS.forEach(function (group) {
      var list = catalogue(group.type)[0];
      if (!list || !list.ids.length) return;
      wrap.appendChild(makeSection(group.label, group.type, [0].concat(list.ids), true));
    });
    return wrap;
  }

  function buildSkins() {
    var wrap = el('div', 'wd-views');
    wrap.id = 'wdViewSkins';
    wrap.setAttribute('role', 'tabpanel');
    wrap.setAttribute('aria-labelledby', 'wdTabSkins');
    wrap.setAttribute('data-wd-view', 'skins');
    wrap.hidden = true;
    catalogue('skins').forEach(function (cat) {
      wrap.appendChild(makeSection(cat.name, 'skins', cat.ids, false));
    });
    return wrap;
  }

  function makeSection(label, type, ids, withNone) {
    var section = el('section', 'wd-group');
    if (label) section.appendChild(el('h4', 'wd-group-title', label));
    var grid = el('div', 'wd-grid');
    ids.forEach(function (id) {
      if (!withNone && !id) return;
      if (withNone && id && !itemSprite(type, id)) return;
      if (type === 'skins' && !skinSlices(id).length) return;
      grid.appendChild(makeItem(type, id, !id));
    });
    section.appendChild(grid);
    return section;
  }

  function makeItem(type, id, isNone) {
    var btn = el('button', 'wd-item');
    btn.type = 'button';
    btn.setAttribute('data-wd-type', type);
    btn.setAttribute('data-wd-id', String(id));
    btn.setAttribute('aria-label', isNone ? 'Nenhum' : type + ' ' + id);
    if (isNone) {
      btn.classList.add('is-none');
      btn.appendChild(el('span', 'wd-none-mark', '\u2205'));
    } else {
      var canvas = el('canvas', 'wd-item-art');
      canvas.setAttribute('data-w', '58');
      canvas.setAttribute('data-h', '58');
      btn.appendChild(canvas);
      paintLazy(canvas, function (ctx, w) { paintItem(ctx, w, type, id); });
    }
    btn.addEventListener('click', function () { apply(type, id); });
    return btn;
  }

  // ── selection + apply ───────────────────────────────────────────────
  function refreshSelection() {
    if (!body) return;
    var items = body.querySelectorAll('.wd-item');
    var current = { skins: equipped('skins') };
    GROUPS.forEach(function (g) { current[g.type] = equipped(g.type); });
    for (var i = 0; i < items.length; i++) {
      var node = items[i];
      var type = node.getAttribute('data-wd-type');
      var id = parseInt(node.getAttribute('data-wd-id'), 10);
      var active = current[type] === id;
      node.classList.toggle('is-on', active);
      node.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function apply(type, id) {
    var m = captureModel() || model;
    if (!m) {
      toast('Aguarde o carregamento do jogo', false);
      return;
    }
    try {
      m.Pa(id, type);
    } catch (e) {
      toast('N\u00e3o foi poss\u00edvel aplicar', false);
      return;
    }
    releaseModelHooks();
    refreshSelection();
    save(type, id, true);
  }

  function openPanel(target) {
    buildPanel();
    shop.classList.add('active');
    showView(target);
  }

  function closePanel() {
    if (shop) shop.classList.remove('active');
  }

  // ── wiring ──────────────────────────────────────────────────────────
  // The bundle's own store only opens the full screen modal, which this panel
  // replaces: those clicks are swallowed in the capture phase. The worm on the
  // start screen is the same entry point it uses in the original game.
  function intercept() {
    document.addEventListener('click', function (ev) {
      var target = ev.target;
      if (!target || !target.closest) return;
      var store = target.closest('.store-btn');
      var arrow = target.closest('.home-skins-next, .home-skins-prev');
      var worm = target.closest('.home-center-skins');
      if (!store && !arrow && !worm) return;
      ev.preventDefault();
      ev.stopPropagation();
      openPanel(arrow ? 'skins' : 'acc');
    }, true);

    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && shop && shop.classList.contains('active')) {
        ev.stopPropagation();
        closePanel();
        return;
      }
      if (ev.key !== 'Enter' && ev.key !== ' ' && ev.key !== 'Spacebar') return;
      var target = ev.target;
      if (!target || !target.closest || !target.closest('.home-center-skins')) return;
      ev.preventDefault();
      ev.stopPropagation();
      openPanel('acc');
    }, true);
  }

  function boot() {
    captureModel();
    intercept();
    var tries = 0;
    var poll = setInterval(function () {
      if (captureModel() || ++tries > 120) clearInterval(poll);
    }, 250);
    loadCatalogue().catch(function () {});
  }

  window.addEventListener('load', function () {
    if (model) releaseModelHooks();
  });

  // Small handle for the browser tests: they equip through the same path the
  // panel uses and check what the client actually applied.
  window.__wdShop = { apply: apply, equipped: equipped, open: openPanel };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
