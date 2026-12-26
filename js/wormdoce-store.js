/*
 * Worm Doce store controller.
 *
 * The client bundle already draws the store screen (#wzs-store): category rail,
 * carousel, live preview and the in-memory equip call (Pa). What it does not do
 * is anything around that: nothing is persisted, and the screen still carries
 * the upstream cart/coin chrome (Add, Remove, Buy, Get Coins) of a shop this
 * game does not have -- every item here is free.
 *
 * So this file keeps the original screen and its behaviour (browse = try on)
 * and adds the rest: persistence through /api/select-property, a single
 * "Selecionar" button with the item name, the opening shortcuts (worm in the
 * menu, menu arrows, Esc) and Portuguese labels.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'wormdoce_equip_token';

  var GROUPS = {
    'store-eyes': { type: 'eyes', label: 'Olhos' },
    'store-mouth': { type: 'mouths', label: 'Boca' },
    'store-glasses': { type: 'glasses', label: '\u00d3culos' },
    'store-hat': { type: 'hats', label: 'Chap\u00e9u' }
  };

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

  // While the store is open the bundle applies every browsed item (the preview
  // is the try on). Browsing must not change what the player owns, so those
  // calls are held back: only the Select button commits (and saves). At boot
  // the client re-applies the saved pick and that path is untouched.
  var committing = false;

  function wrapEquip(m) {
    if (!m || m.__wdEquipWrapped) return;
    var orig = m.Pa;
    m.Pa = function (id, type) {
      if (isOpen() && !committing) {
        refresh();
        return undefined;
      }
      return orig.apply(this, arguments);
    };
    m.__wdEquipWrapped = true;
  }

  // ── registry (names and positions for the pick label) ───────────────
  // Mirrors the client's XOR obfuscation, so the label always describes the id
  // the store is previewing.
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
  var skinCats = [];
  var accIds = {};

  // Several upstream ids share one sprite (they were remapped onto our art), so
  // the pick is described by the same deduplicated list the store walks.
  function loadCatalogue() {
    return fetch('/media/registry.wormzilla', { credentials: 'same-origin' })
      .then(function (res) { return res.text(); })
      .then(function (text) {
        reg = decodeRegistry(text);
        skinCats = (reg['4'] || []).map(function (c) {
          return { name: c.name, ids: (c.list || []).slice() };
        });
        Object.keys(GROUPS).forEach(function (btn) {
          var type = GROUPS[btn].type;
          var dict = reg[type + 'Dict'] || {};
          var seen = {};
          var ids = [];
          Object.keys(dict)
            .map(function (k) { return parseInt(k, 10); })
            .sort(function (a, b) { return a - b; })
            .forEach(function (id) {
              var sprite = id && dict[String(id)] && dict[String(id)]['0'];
              if (!sprite || seen[sprite]) return;
              seen[sprite] = 1;
              ids.push(id);
            });
          accIds[type] = ids;
        });
        refresh();
      });
  }

  // ── store screen ────────────────────────────────────────────────────
  var store = null;
  var pickName = {};
  var pickBtn = {};
  var view = 'acc';

  function byId(id) { return document.getElementById(id); }

  function isOpen() {
    return !!store && store.classList.contains('active');
  }

  function openStore(target) {
    if (!store) return;
    store.classList.add('active');
    var pill = target === 'skins' ? byId('store-skins') : byId('store-wears');
    if (pill && !pill.classList.contains('active')) pill.click();
    view = target === 'skins' ? 'skins' : 'acc';
    refresh();
  }

  function closeStore() {
    if (store) store.classList.remove('active');
  }

  // The bundle writes the id it is previewing into the meta line ("ID: 12").
  function metaId(el) {
    if (!el) return 0;
    var m = /(\d+)\s*$/.exec(el.textContent || '');
    return m ? parseInt(m[1], 10) : 0;
  }

  function activeGroup() {
    var nodes = document.querySelectorAll('#wzsAccGroups .wzs-vbtn');
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].classList.contains('active')) return GROUPS[nodes[i].id] || null;
    }
    return GROUPS['store-eyes'];
  }

  function currentPick() {
    if (view === 'skins') {
      var id = metaId(byId('wzsSkinMeta'));
      return id ? { type: 'skins', id: id } : null;
    }
    var group = activeGroup();
    var accId = metaId(byId('wzsAccMeta'));
    return group && accId ? { type: group.type, id: accId } : null;
  }

  function position(list, id) {
    var at = list ? list.indexOf(id) : -1;
    return at < 0 ? '' : (at + 1) + '/' + list.length;
  }

  function label(pick) {
    if (!pick) return '';
    if (pick.type === 'skins') {
      for (var i = 0; i < skinCats.length; i++) {
        var cat = skinCats[i];
        if (cat.ids.indexOf(pick.id) !== -1) {
          return cat.name + ' \u00b7 ' + position(cat.ids, pick.id);
        }
      }
      return 'Skin ' + pick.id;
    }
    var group = activeGroup();
    var name = group ? group.label : pick.type;
    var where = position(accIds[pick.type], pick.id);
    return where ? name + ' \u00b7 ' + where : name;
  }

  // Only the visible view is updated: the other one is display:none and gets
  // refreshed when its tab is opened.
  function refresh() {
    var pick = currentPick();
    var key = view === 'skins' ? 'wzsSkin' : 'wzsAcc';
    var text = label(pick);
    if (pickName[key] && pickName[key].textContent !== text) pickName[key].textContent = text;
    var btn = pickBtn[key];
    if (!btn) return;
    var on = !!(pick && equipped(pick.type) === pick.id);
    btn.classList.toggle('is-on', on);
    btn.textContent = on ? 'Equipado' : 'Selecionar';
  }

  function equip(pick) {
    if (!pick) return false;
    var m = captureModel() || model;
    if (!m) {
      toast('Aguarde o carregamento do jogo', false);
      return false;
    }
    committing = true;
    try {
      m.Pa(pick.id, pick.type);
    } catch (e) {
      toast('N\u00e3o foi poss\u00edvel aplicar', false);
      return false;
    } finally {
      committing = false;
    }
    releaseModelHooks();
    save(pick.type, pick.id, true);
    refresh();
    return true;
  }

  function build() {
    store = byId('wzs-store');
    if (!store || store.__wdReady) return !!store;
    store.__wdReady = true;

    pickName = { wzsSkin: byId('wzsSkinPickName'), wzsAcc: byId('wzsAccPickName') };
    pickBtn = { wzsSkin: byId('wzsSkinSelect'), wzsAcc: byId('wzsAccSelect') };

    Object.keys(pickBtn).forEach(function (key) {
      var btn = pickBtn[key];
      if (!btn) return;
      btn.addEventListener('click', function () {
        var pick = currentPick();
        if (!pick) return;
        if (equipped(pick.type) === pick.id) {
          toast('J\u00e1 est\u00e1 equipado', true);
          return;
        }
        equip(pick);
      });
    });

    var dim = store.querySelector('.wzs-dim');
    if (dim) dim.addEventListener('click', closeStore);

    ['store-wears', 'store-skins'].forEach(function (id) {
      var pill = byId(id);
      if (!pill) return;
      pill.addEventListener('click', function () {
        view = id === 'store-skins' ? 'skins' : 'acc';
        setTimeout(refresh, 0);
      });
    });

    // The bundle rewrites the meta line on every category/arrow change.
    ['wzsSkinMeta', 'wzsAccMeta'].forEach(function (id) {
      var meta = byId(id);
      if (!meta) return;
      new MutationObserver(refresh).observe(meta, {
        childList: true, characterData: true, subtree: true
      });
    });

    var groups = byId('wzsAccGroups');
    if (groups) {
      new MutationObserver(refresh).observe(groups, {
        childList: true, attributes: true, subtree: true, attributeFilter: ['class']
      });
    }

    var title = byId('wzsTitle');
    if (title) {
      var translate = function () {
        var now = title.textContent || '';
        var next = now.replace(/^Store/, 'Loja').replace(/Accessories/g, 'Acess\u00f3rios');
        if (next !== now) title.textContent = next;
      };
      translate();
      new MutationObserver(translate).observe(title, {
        childList: true, characterData: true, subtree: true
      });
    }

    return true;
  }

  // ── opening shortcuts ───────────────────────────────────────────────
  // The bundle binds the STORE button and the worm canvas; the other menu entry
  // points are ours, so they open the same screen instead of a second UI.
  function wireMenu() {
    var worm = document.querySelector('.home-center-skins');
    if (worm) {
      worm.addEventListener('click', function (ev) {
        if (!ev.target || !ev.target.closest) return;
        // the canvas is the bundle's own entry point, the arrows open skins
        if (ev.target.closest('#skin-prev-canvas, .home-skins-next, .home-skins-prev')) return;
        openStore('acc');
      });
      worm.addEventListener('keydown', function (ev) {
        if (ev.key !== 'Enter' && ev.key !== ' ' && ev.key !== 'Spacebar') return;
        ev.preventDefault();
        openStore('acc');
      });
    }

    ['home-skins-prev', 'home-skins-next'].forEach(function (cls) {
      var nodes = document.querySelectorAll('.' + cls);
      for (var i = 0; i < nodes.length; i++) {
        nodes[i].addEventListener('click', function () { openStore('skins'); });
      }
    });

    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && isOpen()) {
        ev.stopPropagation();
        closeStore();
      }
    }, true);
  }

  function boot() {
    captureModel();
    build();
    wireMenu();
    var tries = 0;
    var poll = setInterval(function () {
      var m = captureModel();
      if (m) {
        wrapEquip(m);
        refresh();
        if (++tries > 4) {
          clearInterval(poll);
          releaseModelHooks();
        }
      } else if (++tries > 160) {
        clearInterval(poll);
        releaseModelHooks();
      }
    }, 250);
    loadCatalogue().catch(function () {});
  }

  // Small handle for the browser tests: they pick through the same path the
  // store uses and check what the client actually applied.
  window.__wdShop = {
    open: openStore,
    close: closeStore,
    equipped: equipped,
    current: function () { return currentPick(); },
    label: function () { return label(currentPick()); },
    select: function () { return equip(currentPick()); }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
