import WebSocket from 'ws';

const { WSS_SMOKE_URL, WSS_ORIGIN, WSS_REFERER, WSS_SESSION_COOKIE, WSS_FRAME } = process.env;
const ws = new WebSocket(WSS_SMOKE_URL, {
  headers: { Origin: WSS_ORIGIN, Referer: WSS_REFERER, Cookie: `cka_session=${WSS_SESSION_COOKIE}` },
});
const timer = setTimeout(() => { ws.terminate(); process.exit(1); }, 10000);
ws.once('open', () => ws.send(WSS_FRAME));
ws.once('error', () => { clearTimeout(timer); process.exit(1); });
ws.once('close', (code) => { clearTimeout(timer); process.exit(code === 1000 ? 0 : 1); });
