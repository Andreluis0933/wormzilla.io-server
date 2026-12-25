/*
 * Worm Doce store bridge.
 *
 * The bundled client only equips skins/accessories in memory: `Pa(id, type)`
 * swaps the local sprite, the store preview updates, and nothing is persisted
 * -- so the next reload (or the login payload, which re-applies the DB values)
 * reverted the worm to whatever was stored server side. There is no store API
 * in the bundle at all, hence this file: it watches the store preview and
 * POSTs the currently shown item to /api/select-property so the choice
 * survives reloads, other devices and the in-game worm.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'wormdoce_equip_token';
  var SAVE_DELAY = 350;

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

  function capturedToken() {
    try { return sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
  }

  function token() {
    return capturedToken() || configToken();
  }

  // Any /api/ response that carries a token is the freshest source; the same
  // payload also tells us what is currently equipped, so the bridge does not
  // re-save the item the store opens on.
  var saved = {};       // type -> id known to be equipped
  var timers = {};
  var inFlight = {};

  var EQUIPPED_FIELDS = {
    skin: 'skin_id', eyes: 'eyes_id', mouth: 'mouth_id',
    glasses: 'glasses_id', hat: 'hat_id',
  };

  function grab(body) {
    if (!body || body.indexOf('"token"') === -1) return;
    try {
      var d = JSON.parse(body);
      var data = (d && d.data) || d;
      var t = (data && data.token) || (d && d.token);
      if (t && typeof t === 'string' && t.length > 8) {
        try { sessionStorage.setItem(TOKEN_KEY, t); } catch (e) {}
      }
      if (data) {
        Object.keys(EQUIPPED_FIELDS).forEach(function (type) {
          var v = data[EQUIPPED_FIELDS[type]];
          if (typeof v === 'number' && !(type in saved)) saved[type] = v;
        });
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
    var open = OrigXHR.prototype.open;
    var send = OrigXHR.prototype.send;
    OrigXHR.prototype.open = function (method, url) {
      this.__wdUrl = String(url || '');
      return open.apply(this, arguments);
    };
    OrigXHR.prototype.send = function () {
      var xhr = this;
      if (xhr.__wdUrl && xhr.__wdUrl.indexOf('/api/') !== -1) {
        xhr.addEventListener('load', function () {
          try { grab(xhr.responseText); } catch (e) {}
        });
      }
      return send.apply(this, arguments);
    };
  }

  // ── toast ───────────────────────────────────────────────────────────
  var toastEl = null;
  var toastTimer = 0;
  function toast(msg, ok) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.id = 'wdStoreToast';
      toastEl.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:26px', 'transform:translateX(-50%)',
        'padding:10px 18px', 'border-radius:12px', 'font:700 15px/1.2 system-ui,sans-serif',
        'color:#fff', 'z-index:99999', 'pointer-events:none', 'opacity:0',
        'transition:opacity .18s ease', 'border:1.5px solid #000',
        'box-shadow:0 6px 18px #0009',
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

  // ── persistence ─────────────────────────────────────────────────────
  var inFlight = {};

  function save(type, id, loud) {
    var tok = token();
    if (!tok) {
      if (loud) toast('Entre na sua conta para salvar', false);
      return Promise.resolve(false);
    }
    if (inFlight[type] === id) return Promise.resolve(false);
    inFlight[type] = id;
    var url = '/api/select-property/' + encodeURIComponent(tok) +
      '?id=' + encodeURIComponent(id) + '&type=' + encodeURIComponent(type);
    var body = new FormData();
    return fetch(url, { method: 'POST', body: body, credentials: 'same-origin' })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (data && data.code === 200) {
          saved[type] = id;
          if (loud) toast(type === 'skin' ? 'Skin equipada!' : 'Acessório equipado!', true);
          return true;
        }
        if (loud) toast('Não foi possível equipar', false);
        return false;
      })
      .catch(function () {
        if (loud) toast('Falha de conexão', false);
        return false;
      })
      .then(function (r) {
        if (inFlight[type] === id) delete inFlight[type];
        return r;
      });
  }

  function queue(type, id) {
    clearTimeout(timers[type]);
    timers[type] = setTimeout(function () { save(type, id, false); }, SAVE_DELAY);
  }

  function itemId(el) {
    var m = /(\d+)/.exec((el && el.textContent) || '');
    return m ? parseInt(m[1], 10) : null;
  }

  function watch(cfg) {
    var meta = document.getElementById(cfg.meta);
    var locked = document.getElementById(cfg.locked);
    var select = document.getElementById(cfg.select);
    if (!meta) return;

    function refresh(loud) {
      var id = itemId(meta);
      var isLocked = !!(locked && locked.classList.contains('active'));
      if (select) select.classList.toggle('active', !isLocked && id !== null);
      if (isLocked || id === null) return;
      var type = cfg.type();
      if (!(type in saved)) {
        // nothing was captured from the login payload: the first value the
        // store shows is what is equipped, so do not save it back
        if (type === 'skin' && id === 0) return;
        saved[type] = id;
        return;
      }
      if (saved[type] === id || inFlight[type] === id) {
        if (loud && saved[type] === id) {
          toast(type === 'skin' ? 'Skin já equipada' : 'Acessório já equipado', true);
          if (select) select.classList.remove('active');
        }
        return;
      }
      if (loud) {
        clearTimeout(timers[type]);
        save(type, id, true).then(function (ok) {
          if (ok && select) select.classList.remove('active');
        });
      } else {
        queue(type, id);
      }
    }

    new MutationObserver(function () { refresh(false); })
      .observe(meta, { childList: true, characterData: true, subtree: true });
    if (locked) {
      new MutationObserver(function () { refresh(false); })
        .observe(locked, { attributes: true, attributeFilter: ['class'] });
    }
    if (select) {
      select.addEventListener('click', function (ev) {
        ev.preventDefault();
        refresh(true);
      });
    }
  }

  function accessoryType() {
    var tabs = [['store-eyes', 'eyes'], ['store-mouth', 'mouth'],
                ['store-glasses', 'glasses'], ['store-hat', 'hat']];
    for (var i = 0; i < tabs.length; i++) {
      var btn = document.getElementById(tabs[i][0]);
      if (btn && btn.classList.contains('active')) return tabs[i][1];
    }
    return 'eyes';
  }

  function boot() {
    watch({ meta: 'wzsSkinMeta', locked: 'wzsSkinLocked', select: 'wzsSkinSelect',
            type: function () { return 'skin'; } });
    watch({ meta: 'wzsAccMeta', locked: 'wzsAccLocked', select: 'wzsAccSelect',
            type: accessoryType });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
