/* Liga-shim: faz o jogo falar com ESTE servidor em vez do serviço da Claude.
   Implementa claude.use('room' | 'db' | 'user') com o mesmo formato que o jogo espera. */
(function () {
  'use strict';
  var SS = null, LS = null;
  try { SS = window.sessionStorage; } catch (e) {}
  try { LS = window.localStorage; } catch (e) {}
  var mem = {};
  function sget(k) { try { return SS ? SS.getItem(k) : mem[k] || null; } catch (e) { return mem[k] || null; } }
  function sset(k, v) { try { if (SS) SS.setItem(k, v); else mem[k] = v; } catch (e) { mem[k] = v; } }

  // Chave de administrador (?admin=CHAVE no endereço), guardada só neste separador
  try {
    var q = new URLSearchParams(location.search).get('admin');
    if (q) sset('liga-admin', q);
  } catch (e) {}
  var adminKey = function () { return sget('liga-admin') || ''; };

  // Identificador por separador (permite testar com 2 separadores no mesmo browser)
  var myId = sget('liga-id');
  if (!myId) { myId = 'u' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); sset('liga-id', myId); }

  function api(path, opt) {
    opt = opt || {};
    opt.headers = Object.assign({ 'x-admin-key': adminKey() }, opt.headers || {});
    return fetch(path, opt).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || ('http ' + r.status)); e.code = j.code || 'http_error'; throw e; }
        return j;
      });
    });
  }

  /* ---------- user ---------- */
  var userSvc = {
    id: function () { return Promise.resolve(myId); },
    canEdit: function () { return api('/api/me').then(function (j) { return !!j.canEdit; }).catch(function () { return false; }); }
  };

  /* ---------- db ---------- */
  var dbSvc = {
    doc: function (path) {
      var url = '/api/db/' + String(path).split('/').map(encodeURIComponent).join('/');
      return {
        get: function () {
          return api(url).then(function (j) {
            return { exists: !!j.exists, data: function () { return j.data; } };
          });
        },
        set: function (data) {
          return api(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
        }
      };
    }
  };

  /* ---------- room (WebSocket) ---------- */
  var ws = null, wsReady = null, rooms = {}, reqId = 0, pending = {}, retry = 0, closing = false, hadConn = false;

  function wsUrl() { return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws'; }

  function rawSend(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }

  function connect() {
    if (wsReady) return wsReady;
    wsReady = new Promise(function (resolve, reject) {
      var s = new WebSocket(wsUrl()), opened = false;
      ws = s;
      s.onopen = function () {
        opened = true; retry = 0;
        // reconexão: volta a entrar nas salas abertas ANTES de libertar os pedidos em espera
        if (hadConn) Object.keys(rooms).forEach(function (n) { rooms[n]._rejoin(); });
        hadConn = true;
        resolve();
      };
      s.onmessage = function (ev) {
        var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.t === 'ack' || m.t === 'err') {
          var p = pending[m.id]; if (!p) return; delete pending[m.id];
          if (m.t === 'ack') p.res(m); else { var e = new Error(m.error || 'erro'); e.code = m.code; p.rej(e); }
          return;
        }
        var r = rooms[m.room]; if (r) r._onMsg(m);
      };
      s.onclose = function () {
        if (ws === s) { ws = null; wsReady = null; }
        Object.keys(pending).forEach(function (k) { var p = pending[k]; delete pending[k]; var e = new Error('desligado'); e.code = 'disconnected'; p.rej(e); });
        if (!opened) { reject(new Error('sem ligação')); return; }
        if (closing) return;
        var wait = Math.min(5000, 500 * Math.pow(1.6, retry++));
        setTimeout(function () { if (Object.keys(rooms).length) connect().catch(function () {}); }, wait);
      };
      s.onerror = function () {};
    });
    wsReady.catch(function () {});
    return wsReady;
  }

  function sendReq(o) {
    return new Promise(function (res, rej) {
      var id = ++reqId; o.id = id; pending[id] = { res: res, rej: rej };
      if (!ws || ws.readyState !== 1) { delete pending[id]; var e = new Error('desligado'); e.code = 'disconnected'; return rej(e); }
      ws.send(JSON.stringify(o));
      setTimeout(function () { if (pending[id]) { delete pending[id]; var e2 = new Error('tempo esgotado'); e2.code = 'timeout'; rej(e2); } }, 10000);
    });
  }
  function call(o) { return connect().then(function () { return sendReq(o); }); }

  function makeRoom(name) {
    var peerId = null, token = null, peers = [], presence = {}, handlers = {}, peerCbs = [], left = false;
    var room = {
      _onMsg: function (m) {
        if (m.t === 'peers') {
          peers = (m.peers || []).map(function (p) { return { peer: p.peer, kind: 'viewer', presence: p.presence || {}, isMe: p.peer === peerId }; });
          peerCbs.slice().forEach(function (f) { try { f(peers.slice()); } catch (e) { console.error(e); } });
        } else if (m.t === 'ev') {
          (handlers[m.type] || []).slice().forEach(function (f) { try { f({ peer: m.peer, kind: 'viewer', type: m.type, data: m.data, isMe: m.peer === peerId }); } catch (e) { console.error(e); } });
        }
      },
      _join: function (direct) {
        var f = direct ? sendReq : call;
        return f({ t: 'join', room: name, peer: peerId, tok: token, presence: presence }).then(function (a) { peerId = a.peer; token = a.tok; room._onMsg({ t: 'peers', peers: a.peers }); });
      },
      _rejoin: function () { if (!left) room._join(true).catch(function () {}); },
      peers: function () { return peers.slice(); },
      presence: function (obj) {
        presence = obj || {};
        // atualiza já a cópia local para o jogo ver logo a sua própria presença
        peers = peers.map(function (p) { return p.peer === peerId ? Object.assign({}, p, { presence: presence }) : p; });
        return call({ t: 'presence', room: name, data: presence }).then(function () {});
      },
      emit: function (type, data) { return call({ t: 'emit', room: name, type: String(type), data: data }).then(function () {}); },
      on: function (type, fn) {
        (handlers[type] = handlers[type] || []).push(fn);
        return function () { handlers[type] = (handlers[type] || []).filter(function (f) { return f !== fn; }); };
      },
      onPeers: function (fn) {
        peerCbs.push(fn);
        return function () { peerCbs = peerCbs.filter(function (f) { return f !== fn; }); };
      },
      leave: function () {
        left = true; delete rooms[name]; handlers = {}; peerCbs = [];
        if (ws && ws.readyState === 1) rawSend({ t: 'leave', room: name });
        return Promise.resolve();
      }
    };
    return room;
  }

  var roomSvc = {
    join: function (name) {
      name = String(name);
      if (rooms[name]) { try { rooms[name].leave(); } catch (e) {} }
      var r = makeRoom(name); rooms[name] = r;
      return r._join().then(function () { return r; }, function (e) { delete rooms[name]; throw e; });
    }
  };

  window.addEventListener('beforeunload', function () { closing = true; });

  window.claude = {
    use: function (name) {
      if (name === 'room') return Promise.resolve(roomSvc);
      if (name === 'db') return Promise.resolve(dbSvc);
      if (name === 'user') return Promise.resolve(userSvc);
      return Promise.resolve(null);
    }
  };
})();
