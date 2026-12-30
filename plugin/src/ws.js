'use strict';
// Just enough RFC 6455 for the dashboard: the server pushes JSON text frames;
// from the browser it only needs to understand ping and close.

const crypto = require('node:crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  return Buffer.concat([header, data]);
}

class WsClient {
  constructor(socket) {
    this.socket = socket;
    this.alive = true;
    this.buf = Buffer.alloc(0);
    this.onclose = null;
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('close', () => this.closed());
    socket.on('error', () => this.closed());
  }

  send(obj) {
    if (!this.alive) return;
    try { this.socket.write(encodeFrame(0x1, JSON.stringify(obj))); } catch { this.closed(); }
  }

  ping() {
    if (!this.alive) return;
    try { this.socket.write(encodeFrame(0x9, '')); } catch { this.closed(); }
  }

  close() {
    if (!this.alive) return;
    try { this.socket.end(encodeFrame(0x8, '')); } catch { /* ignore */ }
    this.closed();
  }

  closed() {
    if (!this.alive) return;
    this.alive = false;
    try { this.socket.destroy(); } catch { /* ignore */ }
    if (this.onclose) this.onclose();
  }

  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      if (len > 1 << 20) { this.close(); return; } // the browser never sends big frames
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < off + maskLen + len) return;
      const mask = masked ? this.buf.subarray(off, off + 4) : null;
      const payload = Buffer.from(this.buf.subarray(off + maskLen, off + maskLen + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      this.buf = this.buf.subarray(off + maskLen + len);
      if (opcode === 0x8) { this.close(); return; }
      if (opcode === 0x9) { try { this.socket.write(encodeFrame(0xA, payload)); } catch { /* ignore */ } }
      // Text frames from the browser are ignored: actions go through REST.
    }
  }
}

// Completes the handshake and returns a WsClient, or null if the request is
// not a valid WebSocket upgrade.
function acceptUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') return null;
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '', '',
  ].join('\r\n'));
  socket.setNoDelay(true);
  return new WsClient(socket);
}

module.exports = { acceptUpgrade, encodeFrame };
