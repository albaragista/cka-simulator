import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const ORIGIN = 'https://cka.example.test';
const REFERER = `${ORIGIN}/terminal`;
const sessions = new Map([['session-a', 'csrf-a'], ['session-b', 'csrf-b']]);
const tickets = new Map();
let attached = 0;
let nextTicket = 1;

function cookieValue(header, name) {
  return header?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
}

function encodeWsFrame(opcode, payload, masked) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const maskBit = masked ? 0x80 : 0x00;
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, maskBit | data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = maskBit | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    throw new Error('Test frame exceeds 65535 bytes');
  }
  if (!masked) return Buffer.concat([header, data]);
  const mask = crypto.randomBytes(4);
  const maskedData = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 1) maskedData[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, maskedData]);
}

function decodeWsFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let length = buffer[offset + 1] & 0x7f;
    let headerLen = 2;
    if (length === 126) {
      if (offset + 4 > buffer.length) break;
      length = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (length === 127) {
      throw new Error('64-bit frame length unsupported in contract test');
    }
    const maskLen = masked ? 4 : 0;
    if (offset + headerLen + maskLen + length > buffer.length) break;
    const payloadStart = offset + headerLen + maskLen;
    let payload = buffer.subarray(payloadStart, payloadStart + length);
    if (masked) {
      const mask = buffer.subarray(offset + headerLen, payloadStart);
      const unmasked = Buffer.alloc(length);
      for (let i = 0; i < length; i += 1) unmasked[i] = payload[i] ^ mask[i % 4];
      payload = unmasked;
    }
    frames.push({ opcode, payload });
    offset = payloadStart + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

function sendClose(socket, code, masked) {
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code, 0);
  socket.write(encodeWsFrame(0x8, payload, masked));
  socket.end();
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

server.on('upgrade', (request, socket, head) => {
  const key = request.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  let buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
  let handled = false;
  const processBuffer = () => {
    if (handled) return;
    const decoded = decodeWsFrames(buf);
    buf = decoded.rest;
    for (const frame of decoded.frames) {
      if (frame.opcode !== 0x1) continue;
      handled = true;
      let payload;
      try { payload = JSON.parse(frame.payload.toString('utf8')); } catch { sendClose(socket, 1008, false); return; }
      if (payload.type !== 'ticket' || !authorizedUpgrade(request, payload.ticket)) {
        sendClose(socket, 1008, false);
        return;
      }
      tickets.get(payload.ticket).used = true;
      attached += 1;
      socket.write(encodeWsFrame(0x1, JSON.stringify({ type: 'attached' }), false));
      sendClose(socket, 1000, false);
      return;
    }
  };
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    processBuffer();
  });
  processBuffer();
});

const address = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address())));

function wsExchange({ headers, firstFrame }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    const req = http.request({
      host: '127.0.0.1',
      port: address.port,
      path: '/',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    });
    const timer = setTimeout(() => { req.destroy(); reject(new Error('timeout waiting for WS response')); }, 2000);
    req.on('upgrade', (res, socket, head) => {
      assert.equal(res.headers['sec-websocket-accept'], expectedAccept);
      const messages = [];
      let closeCode = null;
      let buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
      const finish = () => {
        clearTimeout(timer);
        socket.destroy();
        resolve({ messages, closeCode });
      };
      const consume = () => {
        const decoded = decodeWsFrames(buf);
        buf = decoded.rest;
        for (const frame of decoded.frames) {
          if (frame.opcode === 0x1) messages.push(frame.payload.toString('utf8'));
          if (frame.opcode === 0x8) {
            closeCode = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005;
            finish();
            return;
          }
        }
      };
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        consume();
      });
      socket.on('end', () => finish());
      socket.on('error', () => finish());
      socket.write(encodeWsFrame(0x1, firstFrame, true));
      consume();
    });
    req.on('error', (error) => { clearTimeout(timer); reject(error); });
    req.end();
  });
}

async function ticket({ session = 'session-a', csrf = sessions.get(session), origin = ORIGIN, referer = REFERER, csrfHeader = csrf } = {}) {
  const response = await fetch(`http://127.0.0.1:${address.port}/api/wss/ticket`, {
    method: 'POST', headers: { Origin: origin, Referer: referer, Cookie: `cka_session=${session}; cka_csrf=${csrf}`, 'X-CSRF-Token': csrfHeader },
  });
  assert.equal(response.status, 200);
  return (await response.json()).ticket;
}

async function rejected({ session = 'session-a', csrf = sessions.get(session), origin = ORIGIN, referer = REFERER, ticket: value }) {
  const result = await wsExchange({
    headers: { Origin: origin, Referer: referer, Cookie: `cka_session=${session}; cka_csrf=${csrf}` },
    firstFrame: JSON.stringify({ type: 'ticket', ticket: value }),
  });
  assert.equal(result.messages.length, 0);
  assert.equal(result.closeCode, 1008);
}

const good = await ticket();
const happy = await wsExchange({
  headers: { Origin: ORIGIN, Referer: REFERER, Cookie: 'cka_session=session-a; cka_csrf=csrf-a' },
  firstFrame: JSON.stringify({ type: 'ticket', ticket: good }),
});
assert.equal(happy.messages.length, 1);
assert.deepEqual(JSON.parse(happy.messages[0]), { type: 'attached' });
assert.equal(happy.closeCode, 1000);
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
