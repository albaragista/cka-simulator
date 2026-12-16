import http from 'node:http';
import assert from 'node:assert/strict';
import WebSocket, { WebSocketServer } from 'ws';

const ORIGIN = 'https://cka.example.test';
const REFERER = `${ORIGIN}/terminal`;
const sessions = new Map([['session-a', 'csrf-a'], ['session-b', 'csrf-b']]);
const tickets = new Map();
let attached = 0;
let nextTicket = 1;

function cookieValue(header, name) {
  return header?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
}

function issue(session, csrf, expiresAt = Date.now() + 30_000) {
  const ticket = `ticket-${nextTicket++}`;
  tickets.set(ticket, { session, csrf, expiresAt, used: false });
  return ticket;
}

function authorizedUpgrade(request, ticket) {
  const session = cookieValue(request.headers.cookie, 'cka_session');
  const csrf = cookieValue(request.headers.cookie, 'cka_csrf');
  const record = tickets.get(ticket);
  return request.headers.origin === ORIGIN && request.headers.referer === REFERER &&
    sessions.get(session) === csrf && record && !record.used && record.session === session &&
    record.csrf === csrf && record.expiresAt > Date.now();
}

const server = http.createServer((request, response) => {
  if (request.url !== '/api/wss/ticket' || request.method !== 'POST') {
    response.writeHead(404).end();
    return;
  }
  const session = cookieValue(request.headers.cookie, 'cka_session');
  const csrf = cookieValue(request.headers.cookie, 'cka_csrf');
  if (request.headers.origin !== ORIGIN || request.headers.referer !== REFERER || sessions.get(session) !== csrf || request.headers['x-csrf-token'] !== csrf) {
    response.writeHead(403).end();
    return;
  }
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ ticket: issue(session, csrf) }));
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (request, socket, head) => {
  wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
});
wss.on('connection', (ws, request) => {
  ws.once('message', (raw) => {
    let payload;
    try { payload = JSON.parse(raw); } catch { ws.close(1008); return; }
    if (payload.type !== 'ticket' || !authorizedUpgrade(request, payload.ticket)) { ws.close(1008); return; }
    tickets.get(payload.ticket).used = true;
    attached += 1;
    ws.send(JSON.stringify({ type: 'attached' }));
    ws.close(1000);
  });
});

const address = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address())));
const url = `ws://127.0.0.1:${address.port}`;

async function ticket({ session = 'session-a', csrf = sessions.get(session), origin = ORIGIN, referer = REFERER, csrfHeader = csrf } = {}) {
  const response = await fetch(`http://127.0.0.1:${address.port}/api/wss/ticket`, {
    method: 'POST', headers: { Origin: origin, Referer: referer, Cookie: `cka_session=${session}; cka_csrf=${csrf}`, 'X-CSRF-Token': csrfHeader },
  });
  assert.equal(response.status, 200);
  return (await response.json()).ticket;
}

function rejected({ session = 'session-a', csrf = sessions.get(session), origin = ORIGIN, referer = REFERER, ticket: value }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Origin: origin, Referer: referer, Cookie: `cka_session=${session}; cka_csrf=${csrf}` } });
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('timeout waiting for rejection')); }, 1000);
    ws.once('open', () => ws.send(JSON.stringify({ type: 'ticket', ticket: value })));
    ws.once('close', () => { clearTimeout(timer); resolve(); });
    ws.once('error', () => {});
  });
}

const good = await ticket();
await new Promise((resolve, reject) => {
  const ws = new WebSocket(url, { headers: { Origin: ORIGIN, Referer: REFERER, Cookie: 'cka_session=session-a; cka_csrf=csrf-a' } });
  ws.once('open', () => ws.send(JSON.stringify({ type: 'ticket', ticket: good })));
  ws.once('message', (raw) => { assert.deepEqual(JSON.parse(raw), { type: 'attached' }); });
  ws.once('close', (code) => code === 1000 ? resolve() : reject(new Error(`happy path closed ${code}`)));
  ws.once('error', reject);
});
assert.equal(attached, 1);
const assertNoAttach = (label) => assert.equal(attached, 1, `${label} must not attach a PTY`);

const wrongOriginTicket = issue('session-a', 'csrf-a');
await rejected({ origin: 'https://evil.example.test', ticket: wrongOriginTicket });
assertNoAttach('wrong Origin');
const csrfTicket = await ticket();
await rejected({ csrf: 'csrf-wrong', ticket: csrfTicket });
assertNoAttach('wrong CSRF');
const foreignTicket = issue('session-a', 'csrf-a');
await rejected({ session: 'session-b', ticket: foreignTicket });
assertNoAttach('foreign session');
const expiredTicket = issue('session-a', 'csrf-a', Date.now() - 1);
await rejected({ ticket: expiredTicket });
assertNoAttach('expired ticket');
await rejected({ ticket: good });
assertNoAttach('replayed ticket');

await new Promise((resolve) => server.close(resolve));
console.log('WSS authorization contract passed: happy path plus origin, CSRF, foreign-session, expired, and replay rejection before PTY attach.');
