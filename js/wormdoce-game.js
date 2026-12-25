/*!
 * Wormdoce arena client — original implementation.
 *
 * The arena (background, boundary, candies, worms, camera, HUD, minimap,
 * ranking) is drawn from scratch on a 2D canvas. Nothing here is derived from
 * third-party game code or artwork: worms are stroke chains, candies are
 * procedural glow sprites and the arena is generated at runtime.
 *
 * The page keeps its own menu, sign-in and skin store; this module only takes
 * over the play button and the in-game render loop. It talks to the game
 * server over the same wire protocol the server already exposes.
 */
(function () {
  'use strict';

  // ── World constants (server-authoritative geometry) ─────────────────────
  var WORLD_R = 500;
  var TICK_MS = 95;
  var RENDER_DELAY = 105;      // ms of interpolation buffer
  var SCORE_PER_KB = 50;
  var SCALE_THRESHOLD = 4000;
  var GROWTH_FACTOR = 7000;
  var MAX_SEGMENTS = 200;

  var ABILITY_INFO = {
    0: { glyph: '»', color: '#6fd6ff' },
    1: { glyph: '∞', color: '#c58cff' },
    2: { glyph: 'U', color: '#ffd166' },
    3: { glyph: '2', color: '#8bffb0' },
    4: { glyph: '5', color: '#ff9ce0' },
    5: { glyph: '10', color: '#ff7b6b' },
    7: { glyph: '?', color: '#b9c4ff' }
  };

  // ── Helpers ─────────────────────────────────────────────────────────────
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function nowMs() { return performance.now(); }

  function segmentCount(kb) {
    var p = kb;
    if (p > SCALE_THRESHOLD) {
      p = Math.atan((p - SCALE_THRESHOLD) / GROWTH_FACTOR) * GROWTH_FACTOR + SCALE_THRESHOLD;
    }
    var s = Math.sqrt(4 * Math.pow(5 * p, 0.707106781186548) + 25);
    return Math.min(MAX_SEGMENTS, Math.max(3, Math.floor(5 * (s - 5) + 1)));
  }

  function bodySpacing(kb) {
    return 0.025 * (5 + 0.9 * segmentCount(kb));
  }

  // Segment spacing of a freshly spawned worm: the world-speed reference and
  // the size of one candy.
  var SPAWN_SPACING = bodySpacing(0.24);

  // Coarse spatial buckets for candy so a frame only touches what can be on
  // screen, not all ~30k items in the arena.
  var FOOD_CELL = 12;

  // Candy palette: 34 evenly spread hues so every food type reads as its own
  // colour while staying bright enough to glow on the dark arena.
  var CANDY_HUES = [];
  for (var ci = 0; ci < 34; ci++) CANDY_HUES.push((ci * 137.508) % 360);

  function hsl(h, s, l, a) {
    return 'hsla(' + h.toFixed(1) + ',' + s + '%,' + l + '%,' + (a === undefined ? 1 : a) + ')';
  }

  // Worm colours are derived from the equipped skin id, so two players with
  // different skins are always distinguishable without any image assets.
  var WORM_PALETTE = [
    '#ff8a3d', '#37d9ff', '#b47bff', '#4ef0a1', '#ffd24a', '#ff6ba9',
    '#7f9bff', '#a9b6ff', '#57e3c8', '#ff5a5a', '#c6ff4d', '#ff9dff'
  ];

  function wormColor(skinId, id) {
    var n = Math.abs((parseInt(skinId, 10) || 0) * 7 + (id || 0) * 3);
    return WORM_PALETTE[n % WORM_PALETTE.length];
  }

  function rgbOf(hex) {
    var n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function mixHex(hex, target, t) {
    var a = rgbOf(hex), b = rgbOf(target);
    return 'rgb(' + Math.round(lerp(a[0], b[0], t)) + ',' +
      Math.round(lerp(a[1], b[1], t)) + ',' + Math.round(lerp(a[2], b[2], t)) + ')';
  }

  function hexToRgba(color, a) {
    if (color.charAt(0) === '#') {
      var n = parseInt(color.slice(1), 16);
      return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
    }
    if (color.indexOf('hsla') === 0) return color.replace(/,[^,]+\)$/, ',' + a + ')');
    if (color.indexOf('rgb') === 0) return color.replace('rgb(', 'rgba(').replace(')', ',' + a + ')');
    return color;
  }

  // ── Stored session/config (same format the menu already writes) ─────────
  function decodeXor(str) {
    var out = '', key = parseInt(str.substring(0, 2), 16);
    for (var i = 2; i < str.length; i += 2) {
      var c = parseInt(str.substring(i, i + 2), 16);
      key = (3793 + 4513 * key) & 255;
      out += String.fromCharCode(c ^ key);
    }
    try { return decodeURIComponent(out); } catch (e) { return out; }
  }

  function readConfig() {
    var raw = null;
    try { raw = localStorage.getItem('wtr_config'); } catch (e) { return {}; }
    if (!raw) return {};
    try {
      var text = raw.charAt(0) === '{' ? raw : decodeXor(raw);
      return JSON.parse(text) || {};
    } catch (e) { return {}; }
  }

  function readToken() {
    var cfg = readConfig();
    var t = cfg['1ak'];
    return typeof t === 'string' && t.length > 8 ? t : null;
  }

  function decodeServerPayload(text) {
    if (!text) return null;
    try {
      var body = text.charAt(0) === '{' ? text : decodeXor(text);
      return JSON.parse(body);
    } catch (e) { return null; }
  }

  function unpackPos(packed) {
    var scale = 1.02 * WORLD_R;
    return {
      x: (((packed & 0xFFFF) / 32768) - 1) * scale,
      y: ((((packed >>> 16) & 0xFFFF) / 32768) - 1) * scale
    };
  }

  // ── Binary reader (wire format of the game server) ──────────────────────
  function Reader(buffer) {
    this.dv = new DataView(buffer);
    this.bytes = new Uint8Array(buffer);
    this.o = 0;
  }
  Reader.prototype.i8 = function () { var v = this.dv.getInt8(this.o); this.o += 1; return v; };
  Reader.prototype.u8 = function () { var v = this.dv.getUint8(this.o); this.o += 1; return v; };
  Reader.prototype.i16 = function () { var v = this.dv.getInt16(this.o); this.o += 2; return v; };
  Reader.prototype.u16 = function () { var v = this.dv.getUint16(this.o); this.o += 2; return v; };
  Reader.prototype.u32 = function () { var v = this.dv.getUint32(this.o); this.o += 4; return v; };
  Reader.prototype.f32 = function () { var v = this.dv.getFloat32(this.o); this.o += 4; return v; };
  Reader.prototype.str = function (n) {
    var s = '';
    for (var i = 0; i < n; i++) s += String.fromCharCode(this.u16());
    return s;
  };
  // Matches the server writer: the first byte carries the high bits.
  Reader.prototype.varint = function () {
    var b1 = this.u8();
    if ((b1 & 0x80) === 0) return b1;
    var b2 = this.u8();
    if ((b2 & 0x80) === 0) return b2 | ((b1 << 7) & 16256);
    var b3 = this.u8();
    if ((b3 & 0x80) === 0) return b3 | ((b2 << 7) & 16256) | ((b1 << 14) & 2080768);
    var b4 = this.u8();
    if ((b4 & 0x80) === 0) {
      return b4 | ((b3 << 7) & 16256) | ((b2 << 14) & 2080768) | ((b1 << 21) & 266338304);
    }
    return 0;
  };

  // ── Binary writer (join + input packets) ────────────────────────────────
  function Writer(size) {
    this.buf = new Uint8Array(size || 128);
    this.o = 0;
  }
  Writer.prototype.need = function (n) {
    if (this.o + n <= this.buf.length) return;
    var next = new Uint8Array(Math.max(this.buf.length * 2, this.o + n));
    next.set(this.buf.subarray(0, this.o));
    this.buf = next;
  };
  Writer.prototype.u8 = function (v) { this.need(1); this.buf[this.o++] = v & 255; };
  Writer.prototype.i16 = function (v) {
    this.need(2);
    this.buf[this.o++] = (v >> 8) & 255;
    this.buf[this.o++] = v & 255;
  };
  Writer.prototype.u16 = function (v) { this.i16(v); };
  Writer.prototype.u32 = function (v) {
    this.need(4);
    this.buf[this.o++] = (v >>> 24) & 255;
    this.buf[this.o++] = (v >>> 16) & 255;
    this.buf[this.o++] = (v >>> 8) & 255;
    this.buf[this.o++] = v & 255;
  };
  Writer.prototype.done = function () { return this.buf.subarray(0, this.o); };

  function makeGlowSprite(size, color, coreColor) {
    var cv = document.createElement('canvas');
    cv.width = cv.height = size;
    var c = cv.getContext('2d');
    var r = size / 2;
    var g = c.createRadialGradient(r, r, 0, r, r, r);
    g.addColorStop(0, '#ffffff');
    g.addColorStop(0.1, coreColor || color);
    g.addColorStop(0.26, color);
    g.addColorStop(0.4, hexToRgba(color, 0.92));
    g.addColorStop(0.6, hexToRgba(color, 0.4));
    g.addColorStop(1, hexToRgba(color, 0));
    c.fillStyle = g;
    c.beginPath();
    c.arc(r, r, r, 0, Math.PI * 2);
    c.fill();
    // Bright centre keeps small candies readable when zoomed out.
    var g2 = c.createRadialGradient(r, r, 0, r, r, r * 0.28);
    g2.addColorStop(0, 'rgba(255,255,255,0.98)');
    g2.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = g2;
    c.beginPath();
    c.arc(r, r, r * 0.28, 0, Math.PI * 2);
    c.fill();
    return cv;
  }

  // ── Game ────────────────────────────────────────────────────────────────
  function Game() {
    this.running = false;
    this.ready = false;
    this.dead = false;
    this.ws = null;
    this.token = null;
    this.profile = null;
    this.selfId = 0;
    this.online = 0;
    this.rank = 0;
    this.boards = [];
    this.entries = [];
    this.players = new Map();
    this.food = new Map();
    this.foodCells = new Map();
    this.flying = [];
    this.particles = [];
    this.dust = [];
    this.self = null;
    this.cam = { x: 0, y: 0, scale: 18 };
    this.camInit = false;
    this.input = { x: 0, y: 0, has: false, angle: 0, boost: false, touchBoost: false };
    this.lastSentAngle = -1;
    this.lastSentBoost = null;
    this.sendTimer = 0;
    this.raf = 0;
    this.lastFrame = 0;
    this.portalTimer = 0;
    this.lastHud = 0;
    this.serverName = '';
    this.canvas = null;
    this.ctx = null;
    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this.hud = null;
    this.el = null;
    this.candySprites = [];
    this.abilitySprites = [];
    this._bound = {};
    this._makeDust();
  }

  Game.prototype._makeDust = function () {
    // Deterministic pseudo-random dust gives the arena floor parallax detail
    // without pulling in any image asset.
    var seed = 1337;
    function rnd() {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    }
    for (var i = 0; i < 900; i++) {
      var a = rnd() * Math.PI * 2;
      var r = Math.sqrt(rnd()) * (WORLD_R - 6);
      this.dust.push({
        x: Math.cos(a) * r,
        y: Math.sin(a) * r,
        s: 0.12 + rnd() * 0.5,
        t: rnd() * Math.PI * 2
      });
    }
  };

  Game.prototype._ensureDom = function () {
    if (this.canvas) return;
    var stage = document.getElementById('gameStage') || document.getElementById('gameWrap');
    var canvas = document.createElement('canvas');
    canvas.className = 'wd-canvas';
    (stage || document.body).appendChild(canvas);
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });

    var hud = document.createElement('div');
    hud.className = 'wd-hud';
    hud.innerHTML =
      '<div class="wd-score">' +
        '<div class="wd-score-label">Your score</div>' +
        '<div class="wd-score-val">0</div>' +
        '<div class="wd-mass">Mass 0</div>' +
      '</div>' +
      '<div class="wd-abilities"></div>' +
      '<div class="wd-side">' +
        '<div class="wd-board">' +
          '<div class="wd-board-head"><span>Ranking</span><span class="wd-online"></span></div>' +
          '<ol class="wd-board-list"></ol>' +
        '</div>' +
        '<div class="wd-map"><canvas width="196" height="196"></canvas><div class="wd-map-label">ARENA</div></div>' +
      '</div>' +
      '<div class="wd-hint">Move with the mouse — hold SPACE or left click to turbo</div>' +
      '<button type="button" class="wd-boost">Turbo</button>' +
      '<div class="wd-toast"></div>';
    (stage || document.body).appendChild(hud);
    this.hud = hud;

    this.el = {
      score: hud.querySelector('.wd-score-val'),
      mass: hud.querySelector('.wd-mass'),
      list: hud.querySelector('.wd-board-list'),
      online: hud.querySelector('.wd-online'),
      abilities: hud.querySelector('.wd-abilities'),
      boostBtn: hud.querySelector('.wd-boost'),
      toast: hud.querySelector('.wd-toast'),
      map: hud.querySelector('.wd-map canvas')
    };
    this.mapCtx = this.el.map.getContext('2d');

    var boost = this.el.boostBtn;
    var isTouch = ('ontouchstart' in window) || navigator.maxTouchPoints > 0;
    boost.style.display = isTouch ? '' : 'none';
    var self = this;
    boost.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      self.input.touchBoost = true;
      boost.classList.add('wd-on');
    });
    var release = function () {
      self.input.touchBoost = false;
      boost.classList.remove('wd-on');
    };
    boost.addEventListener('pointerup', release);
    boost.addEventListener('pointercancel', release);
    boost.addEventListener('pointerleave', release);

    this._makeSprites();
    this._bindInput();
    this._resize();
  };

  Game.prototype._makeSprites = function () {
    var size = 64;
    for (var i = 0; i < CANDY_HUES.length; i++) {
      this.candySprites.push(makeGlowSprite(size, hsl(CANDY_HUES[i], 92, 62), hsl(CANDY_HUES[i], 100, 82)));
    }
    for (var k = 0; k < 8; k++) {
      var info = ABILITY_INFO[k] || ABILITY_INFO[7];
      this.abilitySprites.push(makeGlowSprite(size, info.color, mixHex(info.color, '#ffffff', 0.55)));
    }
  };

  Game.prototype._bindInput = function () {
    var self = this;
    var canvas = this.canvas;

    function point(e) {
      var rect = canvas.getBoundingClientRect();
      self.input.x = (e.clientX - rect.left) * (self.w / rect.width);
      self.input.y = (e.clientY - rect.top) * (self.h / rect.height);
      self.input.has = true;
    }

    this._bound.move = function (e) { point(e); };
    this._bound.down = function (e) {
      if (!self.running || self.dead) return;
      point(e);
      self.input.has = true;
      // Mouse: holding the pointer anywhere is turbo. Touch keeps turbo on the
      // dedicated button so dragging to steer never boosts by accident.
      if (e.pointerType === 'mouse') self.input.boost = true;
    };
    this._bound.up = function (e) {
      if (e.pointerType === 'mouse') self.input.boost = false;
    };
    this._bound.keydown = function (e) {
      if (!self.running) return;
      if (e.code === 'Space' || e.code === 'ShiftLeft' || e.code === 'ShiftRight') {
        self.input.boost = true;
        if (e.code === 'Space') e.preventDefault();
      }
    };
    this._bound.keyup = function (e) {
      if (e.code === 'Space' || e.code === 'ShiftLeft' || e.code === 'ShiftRight') self.input.boost = false;
    };
    this._bound.resize = function () { self._resize(); };
    this._bound.context = function (e) { e.preventDefault(); };
    this._bound.blur = function () { self.input.boost = false; self.input.touchBoost = false; };

    canvas.addEventListener('pointermove', this._bound.move);
    canvas.addEventListener('pointerdown', this._bound.down);
    window.addEventListener('pointerup', this._bound.up);
    window.addEventListener('pointercancel', this._bound.up);
    window.addEventListener('keydown', this._bound.keydown);
    window.addEventListener('keyup', this._bound.keyup);
    window.addEventListener('resize', this._bound.resize);
    window.addEventListener('blur', this._bound.blur);
    canvas.addEventListener('contextmenu', this._bound.context);
  };

  Game.prototype._resize = function () {
    if (!this.canvas) return;
    var w = window.innerWidth, h = window.innerHeight;
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(w * dpr));
    this.canvas.height = Math.max(1, Math.round(h * dpr));
    this.canvas.style.width = w + 'px';
    this.canvas.style.height = h + 'px';
  };

  // ── Lifecycle ───────────────────────────────────────────────────────────
  Game.prototype.showPortal = function (msg, pct) {
    var p = document.getElementById('gamePortal');
    if (!p) return;
    if (!msg) { p.classList.remove('active'); return; }
    var t = document.getElementById('portalMsg');
    var f = document.getElementById('portalFill');
    if (t) t.textContent = msg;
    if (f && pct !== undefined) f.style.width = clamp(pct, 0, 100) + '%';
    p.classList.add('active');
  };

  Game.prototype.toast = function (msg) {
    if (!this.el) return;
    var t = this.el.toast;
    t.textContent = msg;
    t.classList.add('wd-show');
    clearTimeout(this._toastTimer);
    var self = this;
    this._toastTimer = setTimeout(function () { t.classList.remove('wd-show'); }, 3200);
  };

  Game.prototype.start = async function () {
    if (this.running) this.stop(true);
    var token = readToken();
    if (!token) { this.toast('Please sign in again to play.'); return; }
    this.token = token;
    this._ensureDom();
    this.dead = false;
    this.ready = false;
    this.running = true;
    this._clearWorld();
    this.input.boost = false;
    this.input.touchBoost = false;
    this.lastSentAngle = -1;
    this.lastSentBoost = null;
    this.camInit = false;
    this.ready = false;

    var app = document.getElementById('app');
    var stage = document.getElementById('stage');
    if (app) app.classList.add('in-game');
    if (stage) stage.style.display = '';
    var over = document.getElementById('gameOver');
    if (over) over.classList.remove('open');
    if (this.hud) this.hud.hidden = false;
    if (this.canvas) this.canvas.hidden = false;

    this.showPortal('Connecting…', 12);

    var profile = null;
    try { profile = await fetchProfile(token); } catch (e) { profile = null; }
    if (!this.running) return;

    var start = null;
    try {
      var body = new FormData();
      body.append('token', token);
      var res = await fetch('/api/start_game/?v=4', { method: 'POST', body: body });
      start = await res.json();
    } catch (e) { start = null; }

    if (!this.running) return;
    if (!start || start.code !== 200) { this.fail('Could not start the game. Sign in again.'); return; }

    this.profile = profile;
    this.serverName = start.t || '';
    this.showPortal('Entering the arena…', 46);
    this._connect(resolveWsUrl(start.url));
  };

  Game.prototype.fail = function (msg) {
    this.stop(true);
    this.goHome();
    this.toast(msg || 'Something went wrong.');
  };

  Game.prototype._connect = function (url) {
    var self = this;
    var ws;
    try { ws = new WebSocket(url); } catch (e) { this.fail('Could not reach the game server.'); return; }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = function () {
      if (self.ws !== ws) return;
      try { ws.send(buildJoin(self.profile, self.token)); } catch (e) {}
      self._startInputLoop();
      self._startLoop();
    };
    ws.onmessage = function (ev) {
      if (self.ws !== ws) return;
      try { self._onPacket(ev.data); } catch (e) { console.warn('[arena] packet', e); }
    };
    ws.onclose = function (ev) {
      if (self.ws !== ws) return;
      self.ws = null;
      if (self.dead || !self.running || !self.ready) {
        if (self.running && !self.dead && !self.ready) {
          if (ev.code === 4000) self.fail('Server is full. Try again in a moment.');
          else if (ev.code === 4001) self.fail('Your session expired. Sign in again.');
          else self.fail('Connection lost.');
        }
        return;
      }
      self.fail('Connection lost.');
    };
    ws.onerror = function () {};

    this.portalTimer = setTimeout(function () {
      if (!self.ready && self.running) self.fail('The arena did not respond. Try again.');
    }, 9000);
  };

  Game.prototype._startInputLoop = function () {
    var self = this;
    clearInterval(this.sendTimer);
    this.sendTimer = setInterval(function () { self._sendInput(); }, 25);
  };

  Game.prototype._sendInput = function () {
    var ws = this.ws;
    if (!ws || ws.readyState !== 1 || !this.ready || this.dead) return;
    var boost = this.input.boost || this.input.touchBoost;
    var me = this.self;
    if (boost && me && me.kb <= 0.2) boost = false;
    if (!this.input.has && !boost) return;
    var ab = Math.round((((this.input.angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI * 2) * 256) & 255;
    if (ab === this.lastSentAngle && boost === this.lastSentBoost) return;
    this.lastSentAngle = ab;
    this.lastSentBoost = boost;
    var w = new Writer(8);
    w.u8(ab);
    w.u8(boost ? 1 : 0);
    w.u8(boost ? 255 : 0);
    try { ws.send(w.done()); } catch (e) {}
  };

  Game.prototype.stop = function (silent) {
    this.running = false;
    this.ready = false;
    clearInterval(this.sendTimer);
    clearTimeout(this.portalTimer);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.ws) {
      var ws = this.ws;
      this.ws = null;
      try { ws.close(1000, 'leave'); } catch (e) {}
    }
    this.showPortal(null);
    if (this.hud) this.hud.hidden = true;
    if (this.canvas) this.canvas.hidden = true;
    var app = document.getElementById('app');
    if (app) app.classList.remove('in-game');
    var over = document.getElementById('gameOver');
    if (over) over.classList.remove('open');
    if (!silent) this._clearWorld();
  };

  Game.prototype.goHome = function () {
    this.stop(true);
    this._clearWorld();
  };

  Game.prototype._clearWorld = function () {
    this.players.clear();
    this.food.clear();
    this.foodCells.clear();
    this.flying.length = 0;
    this.particles.length = 0;
    this.self = null;
    this.boards = [];
    this.entries = [];
    this.online = 0;
    this.rank = 0;
  };

  // ── Networking ──────────────────────────────────────────────────────────
  function fetchProfile(token) {
    return fetch('/api/login/' + encodeURIComponent(token), { cache: 'no-store' })
      .then(function (res) { return res.text(); })
      .then(function (text) {
        var data = decodeServerPayload(text);
        return data && data.code === 200 ? data.data : null;
      });
  }

  function resolveWsUrl(raw) {
    try {
      var u = new URL(raw, location.href);
      if (u.hostname !== location.hostname) {
        u.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        u.host = location.host;
      }
      if (location.protocol === 'https:' && u.protocol === 'ws:') u.protocol = 'wss:';
      return u.toString();
    } catch (e) { return raw; }
  }

  function buildJoin(profile, token) {
    var p = profile || {};
    var skin = parseInt(p.skin_id, 10) || 1;
    var eyes = parseInt(p.eyes_id, 10) || 0;
    var mouth = parseInt(p.mouth_id, 10) || 0;
    var hat = parseInt(p.hat_id, 10) || 0;
    var glasses = parseInt(p.glasses_id, 10) || 0;
    var w = new Writer(32 + token.length * 2);
    w.u8(90);
    w.i16(skin);
    w.i16(eyes);
    w.i16(mouth);
    w.i16(hat);
    w.i16(glasses);
    w.u16(0);
    w.u32(0);
    w.u8(0);
    for (var i = 0; i < token.length; i++) w.u16(token.charCodeAt(i) & 0xffff);
    return w.done();
  }

  // ── Packet handlers ─────────────────────────────────────────────────────
  Game.prototype._onPacket = function (data) {
    var r = new Reader(data);
    var op = r.u8();
    if (op === 0) this._onInit(r);
    else if (op === 1) this._onUpdate(r);
    else if (op === 3) this._onInventory(r);
    else if (op === 5) this._onDeath();
    // opcode 2 (legacy minimap bitmap) is ignored: the minimap is projected
    // from the player positions already kept for rendering.
  };

  Game.prototype._onInit = function (r) {
    r.u8();
    this.selfId = r.i16();
    r.f32(); r.f32(); r.f32();
    var hsCount = r.u8();
    for (var i = 0; i < hsCount; i++) {
      r.u8(); r.i16();
      var n = r.u8();
      r.str(n);
    }
    this.ready = true;
    clearTimeout(this.portalTimer);
    this.showPortal(null);
    if (this.hud) this.hud.hidden = false;
    if (this.canvas) this.canvas.hidden = false;
  };

  Game.prototype._onUpdate = function (r) {
    var i, k;
    var tNow = nowMs();
    r.i16(); // server tick delta (ms), not needed for rendering

    // 1. new spawns (food + ability orbs share one dictionary)
    var spawns = r.varint();
    for (i = 0; i < spawns; i++) {
      var packed = r.u32();
      var scale = r.f32();
      var gb = r.u8();
      var pos = unpackPos(packed);
      var ability = gb >= 200;
      this._addFood({
        id: packed,
        x: pos.x,
        y: pos.y,
        type: ability ? gb - 200 : gb,
        ability: ability,
        tier: ability ? 1 : (scale || 1),
        born: tNow,
        seed: (packed % 628) / 100
      });
    }

    // 2. grow pulses
    var pulses = r.varint();
    for (i = 0; i < pulses; i++) r.u32();

    // 3. eaten food
    var eaten = r.varint();
    for (i = 0; i < eaten; i++) {
      var fid = r.u32();
      var eater = r.i16();
      var f = this.food.get(fid);
      if (!f) continue;
      this._removeFood(f);
      var target = this._headOf(eater);
      if (target) {
        this.flying.push({
          x: f.x, y: f.y, tx: target.x, ty: target.y,
          born: tNow, type: f.type, ability: f.ability, tier: f.tier
        });
      }
      if (eater === this.selfId) this._burst(f.x, f.y, f.type, f.ability);
    }

    // 4. new players (the first packet carries the whole roster)
    var players = r.varint();
    for (i = 0; i < players; i++) {
      var id = r.i16();
      var skin = r.i16();
      var eyes = r.i16();
      var mouth = r.i16();
      var hat = r.i16();
      var glasses = r.i16();
      var role = r.u8();
      var nameLen = r.u8();
      var name = r.str(nameLen);
      var prev = this.players.get(id);
      if (prev) {
        prev.name = name; prev.skin = skin; prev.role = role;
        prev.eyes = eyes; prev.mouth = mouth; prev.hat = hat; prev.glasses = glasses;
      } else {
        this.players.set(id, {
          id: id, name: name, skin: skin, eyes: eyes, mouth: mouth, hat: hat,
          glasses: glasses, role: role, kb: 0, snaps: [],
          color: wormColor(skin, id), boosting: false
        });
      }
    }

    // 5. kill events
    var kills = r.varint();
    for (i = 0; i < kills; i++) {
      var victim = r.i16();
      var kflags = r.u8();
      var killer = (kflags & 0x01) ? r.i16() : 0;
      var deadP = this.players.get(victim);
      if (deadP) this.players.delete(victim);
      if (killer && killer === this.selfId) {
        this.toast('You eliminated ' + (deadP ? deadP.name : 'a worm') + '!');
      }
    }

    // 6. worm positions
    var worms = r.varint();
    for (i = 0; i < worms; i++) {
      var pid = r.i16();
      var kb = r.f32();
      var count = r.u8();
      var arr = new Float32Array(count * 2);
      for (k = 0; k < count; k++) {
        arr[k * 2] = r.f32();
        arr[k * 2 + 1] = r.f32();
      }
      if (pid === this.selfId) {
        if (!this.self) this._makeSelf(pid, kb);
        this.self.kb = kb;
        if (!this.self.segs || this.self.segs.length < 4) this.self.segs = arr;
      } else {
        var p = this.players.get(pid);
        if (!p) continue;
        p.kb = kb;
        p.snaps.push({ t: tNow, segs: arr });
        if (p.snaps.length > 8) p.snaps.shift();
      }
    }

    // 7. invisible worms
    r.u8();

    // 8. ability charge broadcasts (always empty from this server)
    var charge = r.varint();
    if (charge) return;

    // 9. server dots
    r.varint();

    // 10. headshot leaderboard (the score ranking arrives in opcode 3)
    var top = r.u8();
    var boards = [];
    for (i = 0; i < top; i++) {
      var tid = r.u16();
      var hs = r.u16();
      r.u8();
      boards.push({ id: tid, hs: hs });
    }
    this.boards = boards;

    // 11. my player data
    var myFlags = r.i8();
    if (myFlags & 0x02) {
      var myKb = r.f32();
      if (!this.self) this._makeSelf(this.selfId, myKb);
      this.self.kb = myKb;
    }
    if (myFlags & 0x04) r.f32();
    var hx = r.f32();
    var hy = r.f32();
    r.f32(); r.f32(); // nearby food hint, unused
    var abilityCount = r.varint();
    var abilities = [];
    for (i = 0; i < abilityCount; i++) {
      abilities.push({ type: r.i8(), charge: r.i8() });
    }
    if (!this.self) this._makeSelf(this.selfId, 0.24);
    this.self.abilities = abilities;
    this.self.boosting = (myFlags & 0x01) !== 0;
    this._pushSelfHead(hx, hy, tNow);

    // 12. trailing varint
    r.varint();
  };

  Game.prototype._makeSelf = function (id, kb) {
    this.self = {
      id: id, kb: kb || 0.24, snaps: [], path: [], segs: null,
      abilities: [], boosting: false,
      color: wormColor(this.profile && this.profile.skin_id, id)
    };
  };

  Game.prototype._pushSelfHead = function (x, y, t) {
    var s = this.self;
    if (!s) return;
    var last = s.snaps[s.snaps.length - 1];
    if (last && last.x === x && last.y === y) return;
    s.snaps.push({ t: t, x: x, y: y });
    if (s.snaps.length > 6) s.snaps.shift();
    if (!this.camInit) {
      this.cam.x = x;
      this.cam.y = y;
      this.camInit = true;
    }
  };

  Game.prototype._headOf = function (id) {
    if (id === this.selfId && this.self) return this._selfHead(nowMs() - RENDER_DELAY);
    var p = this.players.get(id);
    if (!p) return null;
    return this._wormHead(p, nowMs() - RENDER_DELAY);
  };

  Game.prototype._onInventory = function (r) {
    this.online = r.i16();
    this.rank = r.i16();
    var n = r.i8();
    var entries = [];
    for (var i = 0; i < n; i++) entries.push({ id: r.i16(), score: r.f32() });
    var vip = r.u8();
    for (var j = 0; j < vip; j++) { r.u8(); r.f32(); }
    this.entries = entries;
  };

  Game.prototype._onDeath = function () {
    this.dead = true;
    clearInterval(this.sendTimer);
    var score = this.self ? Math.floor(this.self.kb * SCORE_PER_KB) : 0;
    var over = document.getElementById('gameOver');
    if (over) over.classList.add('open');
    var sc = document.getElementById('wzGoScore');
    if (sc) sc.textContent = String(score);
    var top = document.getElementById('wzGoTop');
    if (top) top.textContent = this.rank > 0 ? ('TOP ' + this.rank) : 'TOP —';
    if (this.ws) {
      var ws = this.ws;
      this.ws = null;
      try { ws.close(1000, 'dead'); } catch (e) {}
    }
  };

  Game.prototype.restart = function () {
    var over = document.getElementById('gameOver');
    if (over) over.classList.remove('open');
    this.start();
  };

  // ── Simulation / camera ────────────────────────────────────────────────
  Game.prototype._selfHead = function (t) {
    var s = this.self;
    if (!s || !s.snaps.length) return { x: this.cam.x, y: this.cam.y };
    var a = s.snaps, n = a.length;
    if (n === 1) return { x: a[0].x, y: a[0].y };
    var last = a[n - 1];
    if (t >= last.t) {
      // Short extrapolation hides the gap until the next tick arrives.
      var prev = a[n - 2];
      var span = Math.max(1, last.t - prev.t);
      var over = Math.min(130, t - last.t) / span;
      var vx = last.x - prev.x, vy = last.y - prev.y;
      var l = Math.sqrt(vx * vx + vy * vy);
      var cap = 1.9;
      if (l > cap) { vx *= cap / l; vy *= cap / l; }
      return { x: last.x + vx * over, y: last.y + vy * over };
    }
    for (var i = n - 1; i > 0; i--) {
      if (a[i - 1].t <= t) {
        var A = a[i - 1], B = a[i];
        var al = (t - A.t) / Math.max(1, B.t - A.t);
        return { x: lerp(A.x, B.x, al), y: lerp(A.y, B.y, al) };
      }
    }
    return { x: a[0].x, y: a[0].y };
  };

  // Rebuilds the local worm from its travelled head path, sampling one body
  // point per segment spacing. Returns a flat [x,y,x,y,...] array.
  Game.prototype._selfBody = function (head) {
    var s = this.self;
    var kb = s ? s.kb : 0.24;
    var count = segmentCount(kb);
    var spacing = bodySpacing(kb);
    var path = s.path;
    var step = Math.min(1.2, Math.max(0.03, spacing * 0.35));

    if (path.length < 2) {
      path.unshift(head.x, head.y);
    } else {
      var dd = Math.hypot(head.x - path[0], head.y - path[1]);
      if (dd >= step) path.unshift(head.x, head.y);
      else { path[0] = head.x; path[1] = head.y; }
    }

    var out = [head.x, head.y];
    var px = head.x, py = head.y;
    var need = spacing;
    var used = 0;
    for (var i = 0; i < path.length && out.length < count * 2; i += 2) {
      var tx = path[i], ty = path[i + 1];
      var dx = tx - px, dy = ty - py;
      var d = Math.sqrt(dx * dx + dy * dy);
      while (d >= need && out.length < count * 2) {
        px += dx * (need / d);
        py += dy * (need / d);
        out.push(px, py);
        dx = tx - px; dy = ty - py;
        d = Math.sqrt(dx * dx + dy * dy);
        need = spacing;
      }
      need -= d;
      px = tx; py = ty;
      used = i + 2;
    }
    if (path.length > used + 6) path.length = used + 6;
    var tailX = out[out.length - 2], tailY = out[out.length - 1];
    while (out.length < count * 2) out.push(tailX, tailY);
    return out;
  };

  // Interpolates a remote worm between its two most recent server snapshots.
  Game.prototype._sampleWorm = function (p, t) {
    var snaps = p.snaps;
    if (!snaps.length) return null;
    if (snaps.length === 1) return snaps[0].segs;
    var n = snaps.length;
    var B = snaps[n - 1];
    if (t >= B.t) return B.segs;
    for (var i = n - 1; i > 0; i--) {
      var A = snaps[i - 1];
      var C = snaps[i];
      if (A.t <= t && t <= C.t) {
        var al = (t - A.t) / Math.max(1, C.t - A.t);
        var a = A.segs, b = C.segs;
        var count = Math.min(a.length, b.length) | 0;
        var out = new Float32Array(count);
        for (var k = 0; k < count; k += 2) {
          out[k] = lerp(a[k], b[k], al);
          out[k + 1] = lerp(a[k + 1], b[k + 1], al);
        }
        return out;
      }
    }
    return snaps[0].segs;
  };

  // Head-only interpolation: labels and food-flight targets do not need the
  // whole body array, and allocating one per worm per frame adds GC churn.
  Game.prototype._wormHead = function (p, t) {
    var snaps = p.snaps;
    if (!snaps.length) return null;
    var n = snaps.length;
    var last = snaps[n - 1];
    if (n === 1 || t >= last.t) return { x: last.segs[0], y: last.segs[1] };
    for (var i = n - 1; i > 0; i--) {
      var A = snaps[i - 1], C = snaps[i];
      if (A.t <= t && t <= C.t) {
        var al = (t - A.t) / Math.max(1, C.t - A.t);
        return {
          x: lerp(A.segs[0], C.segs[0], al),
          y: lerp(A.segs[1], C.segs[1], al)
        };
      }
    }
    return { x: snaps[0].segs[0], y: snaps[0].segs[1] };
  };

  Game.prototype._updateCamera = function (head, dt) {
    var kb = this.self ? this.self.kb : 0.24;
    var growth = Math.max(1, bodySpacing(kb) / SPAWN_SPACING);
    var baseView = clamp(this.w / 26, 30, 92);
    var viewW = baseView * Math.pow(growth, 0.6);
    var target = this.w / viewW;

    var kz = 1 - Math.exp(-dt / 260);
    this.cam.scale = lerp(this.cam.scale, target, kz);

    var lead = clamp(viewW * 0.055, 0, 6);
    var tx = head.x + Math.cos(this.input.angle) * lead;
    var ty = head.y + Math.sin(this.input.angle) * lead;
    var kp = 1 - Math.exp(-dt / 95);
    this.cam.x = lerp(this.cam.x, tx, kp);
    this.cam.y = lerp(this.cam.y, ty, kp);

    var lim = Math.max(0, WORLD_R - viewW * 0.5 * 0.92);
    this.cam.x = clamp(this.cam.x, -lim, lim);
    this.cam.y = clamp(this.cam.y, -lim, lim);
  };

  Game.prototype._burst = function (x, y, type, ability) {
    var color = ability ? (ABILITY_INFO[type % 8] || ABILITY_INFO[7]).color
      : hsl(CANDY_HUES[type % 34], 92, 66);
    for (var i = 0; i < 7; i++) {
      var a = Math.random() * Math.PI * 2;
      var sp = 1.2 + Math.random() * 3.2;
      this.particles.push({
        x: x, y: y,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        born: nowMs(), life: 0, max: 0.32 + Math.random() * 0.3,
        r: 0.06 + Math.random() * 0.12,
        color: color
      });
    }
    if (this.particles.length > 260) this.particles.splice(0, this.particles.length - 260);
  };

  // ── Render loop ─────────────────────────────────────────────────────────
  Game.prototype._startLoop = function () {
    if (this.raf) cancelAnimationFrame(this.raf);
    var self = this;
    this.lastFrame = nowMs();
    var step = function (t) {
      self.raf = requestAnimationFrame(step);
      var dt = Math.min(50, Math.max(1, t - self.lastFrame));
      self.lastFrame = t;
      self._frame(t, dt);
    };
    this.raf = requestAnimationFrame(step);
  };

  Game.prototype._frame = function (t, dt) {
    if (!this.ready || !this.self) return;
    var rt = t - RENDER_DELAY;

    if (this.input.has && !this.dead) {
      var sx = this.input.x - this.w / 2;
      var sy = this.input.y - this.h / 2;
      if (Math.sqrt(sx * sx + sy * sy) > 10) this.input.angle = Math.atan2(sy, sx);
    }

    var head = this._selfHead(rt);
    var body = this._selfBody(head);
    this.selfBody = body;
    this._updateCamera(head, dt);

    if (this.self.boosting && body.length >= 4) {
      var tailX = body[body.length - 2], tailY = body[body.length - 1];
      this.particles.push({
        x: tailX + (Math.random() - 0.5) * 0.3,
        y: tailY + (Math.random() - 0.5) * 0.3,
        vx: 0, vy: 0, born: t, life: 0, max: 0.45,
        r: 0.14 + Math.random() * 0.12,
        color: mixHex(this.self.color, '#ffffff', 0.45), soft: true
      });
    }

    this._render(t, dt);
    this._hud(t);
  };

  Game.prototype._render = function (t, dt) {
    var c = this.ctx, dpr = this.dpr, w = this.w, h = this.h;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = '#04030a';
    c.fillRect(0, 0, w, h);

    var rg = c.createRadialGradient(w * 0.5, h * 0.5, 0, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
    rg.addColorStop(0, '#0e0a20');
    rg.addColorStop(0.55, '#080614');
    rg.addColorStop(1, '#030207');
    c.fillStyle = rg;
    c.fillRect(0, 0, w, h);

    var s = this.cam.scale;
    c.setTransform(dpr * s, 0, 0, dpr * s, dpr * (w / 2 - this.cam.x * s), dpr * (h / 2 - this.cam.y * s));

    this._drawGrid(c, s);
    this._drawDust(c, t, s);
    this._drawBorder(c, s, t);
    this._drawFood(c, t, s);
    this._drawWorms(c, t, s);
    this._drawFx(c, t, s);

    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._drawEdgeWarning(c, w, h);
    this._drawVignette(c, w, h);
    this._drawLabels(c, s);
  };

  Game.prototype._view = function (pad) {
    var s = this.cam.scale;
    return {
      x0: this.cam.x - this.w / 2 / s - (pad || 0),
      x1: this.cam.x + this.w / 2 / s + (pad || 0),
      y0: this.cam.y - this.h / 2 / s - (pad || 0),
      y1: this.cam.y + this.h / 2 / s + (pad || 0)
    };
  };

  Game.prototype._drawGrid = function (c, s) {
    var v = this._view(2);
    var cell = 8;
    var x0 = Math.floor(v.x0 / cell) * cell, x1 = Math.ceil(v.x1 / cell) * cell;
    var y0 = Math.floor(v.y0 / cell) * cell, y1 = Math.ceil(v.y1 / cell) * cell;
    c.lineWidth = 1 / s;
    c.strokeStyle = 'rgba(128, 96, 220, 0.075)';
    c.beginPath();
    for (var x = x0; x <= x1; x += cell) { c.moveTo(x, y0); c.lineTo(x, y1); }
    for (var y = y0; y <= y1; y += cell) { c.moveTo(x0, y); c.lineTo(x1, y); }
    c.stroke();
    c.strokeStyle = 'rgba(168, 130, 255, 0.09)';
    c.beginPath();
    for (var x2 = x0; x2 <= x1; x2 += cell * 5) { c.moveTo(x2, y0); c.lineTo(x2, y1); }
    for (var y2 = y0; y2 <= y1; y2 += cell * 5) { c.moveTo(x0, y2); c.lineTo(x1, y2); }
    c.stroke();
  };

  Game.prototype._drawDust = function (c, t, s) {
    var v = this._view(1);
    c.fillStyle = 'rgba(196, 176, 255, 0.34)';
    var minR = 0.7 / s;
    for (var i = 0; i < this.dust.length; i++) {
      var d = this.dust[i];
      if (d.x < v.x0 || d.x > v.x1 || d.y < v.y0 || d.y > v.y1) continue;
      var tw = 0.45 + 0.55 * Math.sin(t / 1400 + d.t);
      c.globalAlpha = tw * 0.65;
      c.beginPath();
      c.arc(d.x, d.y, Math.max(minR, d.s * 0.34), 0, Math.PI * 2);
      c.fill();
    }
    c.globalAlpha = 1;
  };

  Game.prototype._drawBorder = function (c, s, t) {
    var lw = 1 / s;

    // Everything outside the arena reads as void, so the boundary is obvious
    // the moment it enters the view.
    c.beginPath();
    c.rect(this.cam.x - 4000, this.cam.y - 4000, 8000, 8000);
    c.arc(0, 0, WORLD_R, 0, Math.PI * 2, true);
    c.fillStyle = 'rgba(3, 2, 8, 0.93)';
    c.fill('evenodd');

    c.beginPath();
    c.arc(0, 0, WORLD_R, 0, Math.PI * 2);
    c.lineWidth = 34 * lw;
    c.strokeStyle = 'rgba(255, 62, 200, 0.07)';
    c.stroke();
    c.lineWidth = 14 * lw;
    c.strokeStyle = 'rgba(255, 82, 214, 0.22)';
    c.stroke();
    c.lineWidth = 6 * lw;
    c.strokeStyle = 'rgba(255, 92, 220, 0.6)';
    c.stroke();
    c.lineWidth = 2.6 * lw;
    c.strokeStyle = 'rgba(255, 240, 255, 0.95)';
    c.stroke();

    // Moving cyan segments make the wall read as an energy barrier.
    c.lineWidth = 8 * lw;
    c.strokeStyle = 'rgba(126, 246, 255, 0.85)';
    var base = (t / 2200) % (Math.PI * 2);
    for (var i = 0; i < 6; i++) {
      var a0 = base + i * (Math.PI / 3);
      c.beginPath();
      c.arc(0, 0, WORLD_R, a0, a0 + 0.3);
      c.stroke();
    }
    c.lineWidth = 1.2 * lw;
    c.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    c.beginPath();
    c.arc(0, 0, WORLD_R - 5, 0, Math.PI * 2);
    c.stroke();
  };

  Game.prototype._foodCellKey = function (cx, cy) {
    return ((cx + 1024) << 12) | (cy + 1024);
  };

  Game.prototype._addFood = function (f) {
    var cx = Math.floor(f.x / FOOD_CELL), cy = Math.floor(f.y / FOOD_CELL);
    f.cell = this._foodCellKey(cx, cy);
    var arr = this.foodCells.get(f.cell);
    if (!arr) { arr = []; this.foodCells.set(f.cell, arr); }
    arr.push(f);
    this.food.set(f.id, f);
  };

  Game.prototype._removeFood = function (f) {
    var arr = this.foodCells.get(f.cell);
    if (arr) {
      var i = arr.indexOf(f);
      if (i >= 0) arr.splice(i, 1);
    }
    this.food.delete(f.id);
  };

  Game.prototype._foodRadius = function (f) {
    if (f.ability) return SPAWN_SPACING * 1.6;
    return SPAWN_SPACING * (0.92 + 0.5 * ((f.tier || 1) - 1));
  };

  Game.prototype._drawFood = function (c, t, s) {
    var v = this._view(3);
    var cx0 = Math.floor(v.x0 / FOOD_CELL), cx1 = Math.floor(v.x1 / FOOD_CELL);
    var cy0 = Math.floor(v.y0 / FOOD_CELL), cy1 = Math.floor(v.y1 / FOOD_CELL);
    for (var cy = cy0; cy <= cy1; cy++) {
      for (var cx = cx0; cx <= cx1; cx++) {
        var arr = this.foodCells.get(this._foodCellKey(cx, cy));
        if (!arr) continue;
        for (var i = 0; i < arr.length; i++) {
          var f = arr[i];
          if (f.x < v.x0 || f.x > v.x1 || f.y < v.y0 || f.y > v.y1) continue;
          var sprite = f.ability
            ? this.abilitySprites[f.type % 8]
            : this.candySprites[f.type % 34];
          var r = this._foodRadius(f);
          var pulse = 1 + 0.09 * Math.sin(t / 380 + f.seed * 4);
          var d = r * 4.6 * pulse;
          c.drawImage(sprite, f.x - d / 2, f.y - d / 2, d, d);
        }
      }
    }
  };

  Game.prototype._drawWorm = function (c, pts, radius, color, boosting, t) {
    if (pts.length < 2) return;
    c.lineCap = 'round';
    c.lineJoin = 'round';

    c.beginPath();
    c.moveTo(pts[0], pts[1]);
    for (var i = 2; i < pts.length; i += 2) c.lineTo(pts[i], pts[i + 1]);

    if (boosting) {
      c.shadowColor = color;
      c.shadowBlur = 26;
      c.strokeStyle = hexToRgba(color, 0.32);
      c.lineWidth = radius * 2 + 10 / this.cam.scale;
      c.stroke();
      c.shadowBlur = 0;
    }

    // Soft halo so worms separate from the dark floor.
    c.shadowColor = hexToRgba(color, 0.55);
    c.shadowBlur = 16;
    c.strokeStyle = hexToRgba(color, 0.22);
    c.lineWidth = radius * 2 + 6 / this.cam.scale;
    c.stroke();
    c.shadowBlur = 0;

    c.strokeStyle = 'rgba(6, 2, 12, 0.92)';
    c.lineWidth = radius * 2 + 3.5 / this.cam.scale;
    c.stroke();

    var tailX = pts[pts.length - 2], tailY = pts[pts.length - 1];
    var body = c.createLinearGradient(pts[0], pts[1], tailX, tailY);
    body.addColorStop(0, mixHex(color, '#ffffff', 0.22));
    body.addColorStop(0.4, color);
    body.addColorStop(1, mixHex(color, '#000000', 0.28));
    c.strokeStyle = body;
    c.lineWidth = radius * 2;
    c.stroke();

    // Segment banding: short cross-lines read as a ridged body on big worms.
    if (pts.length >= 8) {
      c.strokeStyle = 'rgba(10, 4, 18, 0.13)';
      c.lineWidth = 1.6 / this.cam.scale;
      c.beginPath();
      for (var b = 4; b < pts.length - 2; b += 6) {
        var bx = pts[b], by = pts[b + 1];
        var nx = pts[b - 2] - pts[b + 2], ny = pts[b - 1] - pts[b + 3];
        var nl = Math.sqrt(nx * nx + ny * ny);
        if (nl < 0.0001) continue;
        nx /= nl; ny /= nl;
        var half = radius * 0.86;
        c.moveTo(bx - nx * half, by - ny * half);
        c.lineTo(bx + nx * half, by + ny * half);
      }
      c.stroke();
    }

    c.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    c.lineWidth = radius * 0.32;
    c.stroke();

    // Eyes look along the worm's direction of travel.
    var hx = pts[0], hy = pts[1];
    var dx = hx - pts[2], dy = hy - pts[3];
    var dl = Math.sqrt(dx * dx + dy * dy);
    if (dl < 0.0001) { dx = Math.cos(this.input.angle); dy = Math.sin(this.input.angle); }
    else { dx /= dl; dy /= dl; }

    var px = -dy, py = dx;
    var eyeR = Math.max(radius * 0.32, 1.05 / this.cam.scale);
    for (var side = -1; side <= 1; side += 2) {
      var ex = hx + dx * radius * 0.24 + px * side * radius * 0.5;
      var ey = hy + dy * radius * 0.24 + py * side * radius * 0.5;
      c.beginPath();
      c.arc(ex, ey, eyeR, 0, Math.PI * 2);
      c.fillStyle = '#ffffff';
      c.fill();
      c.beginPath();
      c.arc(ex + dx * eyeR * 0.34, ey + dy * eyeR * 0.34, eyeR * 0.5, 0, Math.PI * 2);
      c.fillStyle = '#1a0b26';
      c.fill();
      c.beginPath();
      c.arc(ex - eyeR * 0.22 + dx * eyeR * 0.12, ey - eyeR * 0.26, eyeR * 0.17, 0, Math.PI * 2);
      c.fillStyle = 'rgba(255,255,255,0.92)';
      c.fill();
    }
  };

  Game.prototype._drawWorms = function (c, t, s) {
    var rt = t - RENDER_DELAY;
    var v = this._view(6);
    var self = this;

    this.players.forEach(function (p) {
      if (!p.snaps.length) return;
      var pts = self._sampleWorm(p, rt);
      if (!pts || pts.length < 2) return;
      var radius = bodySpacing(p.kb) * 2.3;
      var spacing = bodySpacing(p.kb);
      var margin = Math.min(90, (pts.length / 2) * spacing) + radius + 4;
      if (pts[0] < v.x0 - margin || pts[0] > v.x1 + margin ||
          pts[1] < v.y0 - margin || pts[1] > v.y1 + margin) return;
      self._drawWorm(c, pts, radius, p.color, false, t);
      p.screenHead = { x: pts[0], y: pts[1], r: radius };
    });

    if (this.self && this.selfBody) {
      var radiusS = bodySpacing(this.self.kb) * 2.3;
      this._drawWorm(c, this.selfBody, radiusS, this.self.color, this.self.boosting, t);
    }
  };

  Game.prototype._drawFx = function (c, t, s) {
    var i;
    for (i = this.flying.length - 1; i >= 0; i--) {
      var fl = this.flying[i];
      var p = (t - fl.born) / 240;
      if (p >= 1) { this.flying.splice(i, 1); continue; }
      var e = p * p * (3 - 2 * p);
      var x = lerp(fl.x, fl.tx, e);
      var y = lerp(fl.y, fl.ty, e);
      var sprite = fl.ability ? this.abilitySprites[fl.type % 8] : this.candySprites[fl.type % 34];
      var r = SPAWN_SPACING * (1.05 + 0.5 * ((fl.tier || 1) - 1)) * 4.6 * (1 - 0.55 * p);
      c.drawImage(sprite, x - r / 2, y - r / 2, r, r);
    }

    for (i = this.particles.length - 1; i >= 0; i--) {
      var pt = this.particles[i];
      var sec = (t - pt.born) / 1000;
      if (!pt.born) { pt.born = t; sec = 0; }
      var life = sec / pt.max;
      if (life >= 1) { this.particles.splice(i, 1); continue; }
      var px = pt.x + (pt.vx || 0) * sec;
      var py = pt.y + (pt.vy || 0) * sec;
      c.globalAlpha = (1 - life) * (pt.soft ? 0.5 : 0.85);
      if (pt.soft) c.globalCompositeOperation = 'lighter';
      c.fillStyle = pt.color;
      c.beginPath();
      c.arc(px, py, pt.r * (1 - 0.35 * life), 0, Math.PI * 2);
      c.fill();
      if (pt.soft) c.globalCompositeOperation = 'source-over';
    }
    c.globalAlpha = 1;
  };

  Game.prototype._drawVignette = function (c, w, h) {
    var g = c.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.32, w / 2, h / 2, Math.max(w, h) * 0.78);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(0,0,0,0.55)');
    c.fillStyle = g;
    c.fillRect(0, 0, w, h);
  };

  Game.prototype._drawEdgeWarning = function (c, w, h) {
    if (!this.self) return;
    var head = this._selfHead(nowMs() - RENDER_DELAY);
    var d = Math.sqrt(head.x * head.x + head.y * head.y) / WORLD_R;
    if (d < 0.92) return;
    var a = clamp((d - 0.92) / 0.08, 0, 1);
    var g = c.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.3, w / 2, h / 2, Math.max(w, h) * 0.72);
    g.addColorStop(0, 'rgba(255,40,80,0)');
    g.addColorStop(1, 'rgba(255,40,80,' + (0.4 * a).toFixed(3) + ')');
    c.fillStyle = g;
    c.fillRect(0, 0, w, h);
  };

  Game.prototype._drawLabels = function (c, s) {
    var w = this.w, h = this.h;
    var rt = nowMs() - RENDER_DELAY;
    c.textAlign = 'center';
    c.textBaseline = 'bottom';
    c.font = '800 13px Inter, system-ui, sans-serif';
    this.players.forEach(function (p) {
      if (!p.name) return;
      var head = this._wormHead(p, rt);
      if (!head) return;
      var sx = (head.x - this.cam.x) * s + w / 2;
      var sy = (head.y - this.cam.y) * s + h / 2;
      if (sx < -80 || sx > w + 80 || sy < -40 || sy > h + 40) return;
      var radius = bodySpacing(p.kb) * 2.3 * s;
      var offset = Math.max(16, radius + 13);
      c.fillStyle = 'rgba(4,2,8,0.7)';
      c.fillText(p.name, sx + 1.5, sy - offset + 1.5);
      c.fillStyle = p.role >= 1 ? '#ffd18a' : '#efe6ff';
      c.fillText(p.name, sx, sy - offset);
    }, this);
  };

  // ── HUD ─────────────────────────────────────────────────────────────────
  Game.prototype._hud = function (t) {
    if (!this.el || t - this.lastHud < 90) return;
    this.lastHud = t;
    var kb = this.self ? this.self.kb : 0;
    this.el.score.textContent = String(Math.floor(kb * SCORE_PER_KB));
    this.el.mass.textContent = 'Mass ' + kb.toFixed(1);

    var inArena = this.players.size + (this.self ? 1 : 0);
    this.el.online.textContent = inArena + ' in arena';

    var entries = this.entries || [];
    var html = '';
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      var p = this.players.get(e.id);
      var name = (p && p.name) || (e.id === this.selfId && this.profile && this.profile.username) || 'Worm';
      var me = e.id === this.selfId ? ' class="wd-me"' : '';
      html += '<li' + me + '><span class="wd-board-name">' + escapeHtml(name) +
        '</span><span class="wd-board-score">' + Math.floor(e.score) + '</span></li>';
    }
    if (!html) html = '<li class="wd-empty"><span class="wd-board-name">Waiting for players…</span></li>';
    if (html !== this._lastBoardHtml) {
      this.el.list.innerHTML = html;
      this._lastBoardHtml = html;
    }

    var abilities = (this.self && this.self.abilities) || [];
    var abHtml = '';
    for (var a = 0; a < abilities.length; a++) {
      var info = ABILITY_INFO[abilities[a].type] || ABILITY_INFO[7];
      abHtml += '<div class="wd-ability"><i style="background:' + info.color + '">' +
        info.glyph + '</i>' + abilityName(abilities[a].type) + '</div>';
    }
    if (abHtml !== this._lastAbHtml) {
      this.el.abilities.innerHTML = abHtml;
      this._lastAbHtml = abHtml;
    }

    this._minimap();
  };

  function abilityName(type) {
    return ['Speed', 'Flex', 'Magnet', 'x2', 'x5', 'x10', 'Slow', '?'][type] || 'Power';
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  Game.prototype._minimap = function () {
    var cv = this.el.map, c = this.mapCtx;
    var W = cv.width, cx = W / 2, R = W / 2 - 5;
    c.clearRect(0, 0, W, W);

    c.beginPath();
    c.arc(cx, cx, R, 0, Math.PI * 2);
    c.fillStyle = 'rgba(10, 6, 20, 0.92)';
    c.fill();
    c.lineWidth = 2;
    c.strokeStyle = 'rgba(255, 82, 214, 0.5)';
    c.stroke();

    c.strokeStyle = 'rgba(160, 130, 255, 0.12)';
    c.lineWidth = 1;
    for (var k = 1; k <= 2; k++) {
      c.beginPath();
      c.arc(cx, cx, R * k / 3, 0, Math.PI * 2);
      c.stroke();
    }
    c.beginPath();
    c.moveTo(cx, cx - R); c.lineTo(cx, cx + R);
    c.moveTo(cx - R, cx); c.lineTo(cx + R, cx);
    c.stroke();

    function project(x, y) {
      var px = cx + (x / WORLD_R) * (R - 4);
      var py = cx + (y / WORLD_R) * (R - 4);
      var dx = px - cx, dy = py - cx;
      var d = Math.sqrt(dx * dx + dy * dy);
      if (d > R - 4) { px = cx + dx / d * (R - 4); py = cx + dy / d * (R - 4); }
      return [px, py];
    }

    this.players.forEach(function (p) {
      if (!p.snaps.length) return;
      var segs = p.snaps[p.snaps.length - 1].segs;
      var pos = project(segs[0], segs[1]);
      c.beginPath();
      c.arc(pos[0], pos[1], 2.6, 0, Math.PI * 2);
      c.fillStyle = p.color;
      c.globalAlpha = 0.9;
      c.fill();
      c.globalAlpha = 1;
    });

    if (this.self) {
      var head = this._selfHead(nowMs() - RENDER_DELAY);
      var sp = project(head.x, head.y);
      c.beginPath();
      c.arc(sp[0], sp[1], 5.5, 0, Math.PI * 2);
      c.fillStyle = 'rgba(255, 170, 60, 0.28)';
      c.fill();
      c.beginPath();
      c.arc(sp[0], sp[1], 3.2, 0, Math.PI * 2);
      c.fillStyle = '#ffc46b';
      c.fill();
      c.lineWidth = 1.4;
      c.strokeStyle = '#fff6e6';
      c.stroke();
    }
  };

  // ── Boot ────────────────────────────────────────────────────────────────
  var game = new Game();

  window.WormdoceGame = {
    start: function () { return game.start(); },
    stop: function () { game.goHome(); },
    restart: function () { game.restart(); },
    state: function () {
      var g = game;
      var head = g.self ? g._selfHead(nowMs() - RENDER_DELAY) : null;
      return {
        running: g.running,
        ready: g.ready,
        dead: g.dead,
        selfId: g.selfId,
        kb: g.self ? g.self.kb : 0,
        score: g.self ? Math.floor(g.self.kb * SCORE_PER_KB) : 0,
        head: head,
        players: g.players.size,
        food: g.food.size,
        rank: g.rank,
        online: g.online,
        boosting: !!(g.self && g.self.boosting),
        cam: { x: g.cam.x, y: g.cam.y, scale: g.cam.scale },
        abilities: g.self ? g.self.abilities.slice() : [],
        board: (g.entries || []).map(function (e) {
          var p = g.players.get(e.id);
          return { id: e.id, name: p ? p.name : '', score: e.score };
        })
      };
    },
    game: game
  };

  // The menu's own play/replay buttons are handled in the capture phase so the
  // legacy in-page engine never starts a second, conflicting session.
  document.addEventListener('click', function (e) {
    var el = e.target && e.target.closest
      ? e.target.closest('.play-game-btn, .replay-btn, #result-play-again, #result-continue')
      : null;
    if (!el) return;

    if (el.id === 'result-play-again') {
      e.preventDefault();
      e.stopPropagation();
      game.restart();
      return;
    }
    if (el.id === 'result-continue') {
      e.preventDefault();
      e.stopPropagation();
      game.goHome();
      return;
    }
    // Logged-out visitors keep the site's own sign-in flow: only take over
    // the button once a session token exists.
    if (!readToken()) return;
    e.preventDefault();
    e.stopPropagation();
    game.start();
  }, true);

  window.addEventListener('beforeunload', function () {
    if (game.ws) { try { game.ws.close(1000, 'unload'); } catch (err) {} }
  });
})();
