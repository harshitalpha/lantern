'use strict';
// A minimal MCP client over stdio, standing in for Claude Code. Used by the
// MCP tests and by the fake Claude client.

const { spawn } = require('node:child_process');
const path = require('node:path');

const BIN = path.join(__dirname, '..', 'bin', 'lantern.js');

class McpClient {
  constructor({ cwd, env = {}, source = 'plugin' }) {
    this.child = spawn(process.execPath, [BIN, 'mcp', '--source', source], {
      cwd,
      env: { ...process.env, CLAUDE_PROJECT_DIR: cwd, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.responses = [];
    this.stderr = '';
    let buf = '';
    this.child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
          this.responses.push(msg);
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          p(msg);
        } else if (msg.method) this.notifications.push(msg);
        else this.responses.push(msg);
      }
    });
    this.child.stderr.on('data', (d) => { this.stderr += d; });
    this.exited = new Promise((r) => this.child.on('exit', r));
  }

  send(obj) {
    this.child.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method, params, { id } = {}) {
    const reqId = id || this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(reqId, resolve);
      this.send({ jsonrpc: '2.0', id: reqId, method, params });
    });
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  async initialize() {
    const r = await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } });
    this.notify('notifications/initialized', {});
    return r.result;
  }

  async listTools() {
    return (await this.request('tools/list', {})).result.tools;
  }

  // Returns {isError, text, data} where data is the parsed JSON result.
  async callTool(name, args = {}, meta) {
    const params = { name, arguments: args };
    if (meta) params._meta = meta;
    const r = await this.request('tools/call', params);
    const text = r.result.content.map((c) => c.text).join('\n');
    let data = null;
    try { data = JSON.parse(text); } catch { /* error text */ }
    return { isError: !!r.result.isError, text, data };
  }

  async close() {
    this.child.stdin.end();
    await Promise.race([this.exited, new Promise((r) => setTimeout(r, 3000))]);
    if (this.child.exitCode === null) this.child.kill();
  }
}

module.exports = { McpClient };
