// 临时用的验证工具：通过 QEMU 的 TCP 串口登录 Dopame OS 客户机并跑一串命令。
// 只在开发机上用，不参与打包（不写进安装包）。
//
//   node scripts/dev/guest-run.mjs "uname -a" "ip -br a"
//
// 串口一次只接一个客户端：一次跑完所有命令再断开，登录会话留在客户机里。
import { createConnection } from 'node:net';

const PORT = Number(process.env.SERIAL_PORT || 5599);
const USER = process.env.GUEST_USER || 'tester';
const PASSWORD = process.env.GUEST_PASSWORD || process.env.ACDEV_VM_PASSWORD || 'dopame-dev';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const socket = createConnection({ host: '127.0.0.1', port: PORT });
socket.setEncoding('utf8');

let text = '';
socket.on('data', (chunk) => {
  text += chunk;
});

async function until(pattern, timeout) {
  const started = Date.now();
  while (!pattern.test(text)) {
    if (Date.now() - started > timeout) return false;
    await sleep(150);
  }
  return true;
}

const PROMPT = /[\]$#] $/;
const LOGIN = /login: |登录：/;
const PASS = /密码|Password/i;

async function logIn() {
  await sleep(800);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (PROMPT.test(text)) {
      console.error('[登录] 已在会话里');
      return true;
    }
    if (LOGIN.test(text.slice(-400))) {
      text = '';
      socket.write(`${USER}\r`);
      if (!(await until(PASS, 20_000))) continue;
      text = '';
      socket.write(`${PASSWORD}\r`);
      await sleep(2500);
      if (PROMPT.test(text)) {
        console.error('[登录] 成功');
        return true;
      }
      continue;
    }
    text = '';
    socket.write('\r');
    await sleep(1200);
  }
  return PROMPT.test(text);
}

const commands = process.argv.slice(2);
let code = 0;

try {
  if (!(await logIn())) throw new Error(`登录失败：${JSON.stringify(text.slice(-400))}`);

  for (const [index, command] of commands.entries()) {
    const marker = `__END_${index}__`;
    text = '';
    socket.write(`${command}; echo "${marker}=$?"\r`);
    const matched = await until(new RegExp(`${marker}=(\\d+)`), 3_600_000);
    const raw = text
      .replace(/\u001b\][^\u001b]*\u001b\\/g, '')
      .replace(/\u001b\][^\u0007]*\u0007/g, '')
      .replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, '')
      .replace(/\r/g, '');
    const visible = raw
      .split('\n')
      .filter((line) => line.trim() !== '' && !new RegExp(`^${marker}=`).test(line.trim()))
      .join('\n')
      .trimEnd();
    if (visible) console.log(visible);
    if (!matched) {
      console.error(`[超时] ${command}`);
      code = 1;
      break;
    }
    const exit = Number(new RegExp(`${marker}=(\\d+)`).exec(text)[1]);
    if (exit !== 0) code = exit;
  }
} catch (error) {
  console.error(String(error.message || error));
  code = 1;
} finally {
  socket.end();
  code !== 0 ? (process.exitCode = code) : undefined;
  setTimeout(() => process.exit(process.exitCode ?? 0), 100);
}
