'use strict';
// A network spy for the zero-network guarantee (G2). It patches every way node code reaches the network in this process:
// http.request / http.get, https.request / https.get, net.connect / net.createConnection, net.Socket#connect and global fetch.
// It records WHERE (host and port), not what. The harness's own servers and raw requests are not recorded as "the app":
// they are listeners or use functions captured before install(), which the spy never sees.

const http = require('http');
const https = require('https');
const net = require('net');

function hostPort(args) {
  const a = args[0];
  if (a && typeof a === 'object' && !(a instanceof URL)) return { host: String(a.hostname || a.host || 'localhost'), port: Number(a.port || (a.protocol === 'https:' ? 443 : 80)) };
  if (typeof a === 'string' || a instanceof URL) { try { const u = new URL(String(a)); return { host: u.hostname, port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)) }; } catch { return { host: String(a), port: 0 }; } }
  if (typeof a === 'number') return { host: String(args[1] && typeof args[1] === 'string' ? args[1] : 'localhost'), port: a };
  return { host: 'unknown', port: 0 };
}

function install() {
  const seen = [];
  const undo = [];
  const wrap = (obj, name, via, pick) => {
    const orig = obj[name]; if (typeof orig !== 'function') return;
    obj[name] = function (...args) { try { seen.push(Object.assign({ via }, pick(args, this))); } catch { seen.push({ via, host: 'unknown', port: 0 }); } return orig.apply(this, args); };
    undo.push(() => { obj[name] = orig; });
  };
  for (const [m, label] of [[http, 'http'], [https, 'https']]) { wrap(m, 'request', label + '.request', (a) => hostPort(a)); wrap(m, 'get', label + '.get', (a) => hostPort(a)); }
  wrap(net, 'connect', 'net.connect', (a) => hostPort(a));
  wrap(net, 'createConnection', 'net.createConnection', (a) => hostPort(a));
  // Socket#connect receives either (options), (port, host) or node's own pre-normalized array [options, cb]
  wrap(net.Socket.prototype, 'connect', 'socket.connect', (a) => {
    const o = Array.isArray(a[0]) ? a[0][0] : a[0];
    return o && typeof o === 'object' ? { host: String(o.host || 'localhost'), port: Number(o.port || 0) } : { host: String(a[1] || 'localhost'), port: Number(a[0] || 0) };
  });
  if (typeof global.fetch === 'function') wrap(global, 'fetch', 'fetch', (a) => hostPort([typeof a[0] === 'string' || a[0] instanceof URL ? a[0] : a[0] && a[0].url]));
  return { seen, restore: () => { while (undo.length) undo.pop()(); },
    ports: () => [...new Set(seen.map((s) => s.port))], hosts: () => [...new Set(seen.map((s) => s.host))] };
}

module.exports = { install };
