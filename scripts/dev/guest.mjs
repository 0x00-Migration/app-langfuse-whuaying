// 临时用的验证工具：通过 QEMU guest agent（QGA，TCP）在 Dopame OS 虚机里执行命令、写文件。
// 只在开发机上用，不参与打包（不在 backend.files 里）。
//
//   node scripts/dev/guest.mjs ping
//   node scripts/dev/guest.mjs exec "uname -a"
//   node scripts/dev/guest.mjs put 本地文件 远端路径
import { createConnection } from 'node:net';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const PORT = Number(process.env.QGA_PORT || 5600);

function connect() {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: PORT }, () => resolve(socket));
    socket.once('error', reject);
  });
}

function makeClient(socket) {
  let buffer = '';
  const waiting = new Map();
  let id = 0;

  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const entry = waiting.get(message.id);
      if (!entry) continue;
      waiting.delete(message.id);
      if (message.error) entry.reject(new Error(`${message.error.class}: ${message.error.desc}`));
      else entry.resolve(message.return);
    }
  });

  return (execute, args = {}) =>
    new Promise((resolve, reject) => {
      const messageId = ++id;
      waiting.set(messageId, { resolve, reject });
      socket.write(JSON.stringify({ execute, arguments: args, id: messageId }) + '\n');
      setTimeout(() => {
        if (waiting.delete(messageId)) reject(new Error(`${execute} 超时`));
      }, 600_000);
    });
}

const [command, ...rest] = process.argv.slice(2);
const socket = await connect();
const call = makeClient(socket);

try {
  if (command === 'ping') {
    await call('guest-ping');
    console.log('guest agent 在');
  } else if (command === 'exec') {
    const script = rest.join(' ');
    const started = await call('guest-exec', {
      path: '/bin/sh',
      arg: ['-lc', script],
      'capture-output': true,
    });
    const pid = started.pid;
    for (;;) {
      const status = await call('guest-exec-status', { pid });
      if (status.exited) {
        const out = Buffer.from(status['out-data'] || '', 'base64').toString('utf8');
        const err = Buffer.from(status['err-data'] || '', 'base64').toString('utf8');
        if (out) process.stdout.write(out);
        if (err) process.stderr.write(err);
        process.exitCode = status.exitcode ?? 1;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  } else if (command === 'put') {
    const [local, remote] = rest;
    const data = readFileSync(local);
    const handle = await call('guest-file-open', { path: remote, mode: 'wb' });
    const chunk = 1 << 20;
    for (let offset = 0; offset < data.length; offset += chunk) {
      await call('guest-file-write', {
        handle,
        'buf-b64': data.subarray(offset, offset + chunk).toString('base64'),
      });
    }
    await call('guest-file-close', { handle });
    console.log(`${basename(local)} → ${remote}（${(data.length / 1048576).toFixed(1)} MB）`);
  } else {
    console.error('用法：guest.mjs ping|exec <命令>|put <本地> <远端>');
    process.exitCode = 2;
  }
} finally {
  socket.end();
}
