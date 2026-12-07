// 四个随包服务（PostgreSQL / ClickHouse / Redis / MinIO）的启动与就绪检查。
// 四个都只绑 127.0.0.1，端口在启动时向系统要；数据放在 ACDE_APP_DATA 下。
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';

import { start, waitFor, type Child } from './process';
import { data, runtime } from './paths';

export type Ports = {
  postgres: number;
  clickhouseHttp: number;
  clickhouseTcp: number;
  redis: number;
  minio: number;
  minioConsole: number;
  web: number;
};

export type Logs = {
  dir: string;
  file: (name: string) => string;
  say: (line: string) => void;
};

const ldLibrary = (dir: string) =>
  [dir, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':');

/** 只探 TCP：服务在监听就算起来了，不依赖它自带的客户端。 */
export function probeTcp(port: number, host = '127.0.0.1'): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    const done = (error?: Error) => {
      socket.removeAllListeners();
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    socket.setTimeout(1500);
    socket.once('connect', () => done());
    socket.once('timeout', () => done(new Error('连接超时')));
    socket.once('error', (error) => done(error));
  });
}

// ---------------------------------------------------------------- PostgreSQL

/** 清掉上一次被强杀留下的 postmaster.pid（那个 pid 已经不在了才清，还在就让它自己报错）。 */
function clearStalePostmaster(dir: string, logs: Logs): void {
  const pidFile = join(dir, 'postmaster.pid');
  if (!existsSync(pidFile)) return;
  let pid = 0;
  try {
    pid = Number(readFileSync(pidFile, 'utf8').split('\n')[0].trim());
  } catch {
    return;
  }
  if (!Number.isFinite(pid) || pid <= 0) return;
  let alive = false;
  try {
    // 只看 /proc：pid 可能被系统重用，命令行对得上才算它还活着
    alive = readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('postgres');
  } catch {
    alive = false;
  }
  if (alive) return;
  try {
    unlinkSync(pidFile);
    logs.say('  清掉上次残留的 postmaster.pid（那个进程已经不在了）');
  } catch {
    /* 删不掉就让 postgres 自己去抱怨 */
  }
}

export async function startPostgres(port: number, logs: Logs): Promise<Child> {
  const bin = runtime('pg', 'bin');
  const dir = data('pg', 'data');
  const env = { LD_LIBRARY_PATH: ldLibrary(runtime('pg', 'lib')) };

  // 上一次如果被强杀（窗口崩溃、整机断电），postmaster.pid 会留在数据目录里，
  // 下次启动 postgres 直接 FATAL 拒绝启动 —— 先看看那个 pid 还在不在，不在就把锁清掉。
  clearStalePostmaster(dir, logs);

  if (!existsSync(join(dir, 'PG_VERSION'))) {
    logs.say('首次启动：初始化 PostgreSQL 数据目录');
    mkdirSync(dir, { recursive: true });
    await new Promise<void>((resolve, reject) => {
      const proc = start(
        'initdb',
        join(bin, 'initdb'),
        [
          '-D',
          dir,
          '-U',
          'langfuse',
          // 只监听回环，用 trust 就够；省掉密码在 URL 里的转义麻烦
          '--auth=trust',
          '--encoding=UTF8',
          '--locale=C',
        ],
        { cwd: data('pg'), env, logFile: logs.file('postgres'), onLine: logs.say },
      );
      proc.exited.then((code) => (code === 0 ? resolve() : reject(new Error(`initdb 退出码 ${code}`))));
    });
  }

  // 直接跑 postgres 前台进程，不用 pg_ctl start：pg_ctl 会把 postgres 放后台并脱离进程组，
  // 应用停下来时它就活成了孤儿（下次启动同一个数据目录会被它占着）。前台进程才跟着后端一起收尾。
  const child = start(
    'postgres',
    join(bin, 'postgres'),
    [
      '-D',
      dir,
      '-c',
      'listen_addresses=127.0.0.1',
      '-c',
      `port=${port}`,
      '-c',
      `unix_socket_directories=${data('pg')}`,
      // 单机单用户，宁可快：掉电最多丢最后一次提交
      '-c',
      'fsync=off',
      '-c',
      'synchronous_commit=off',
      '-c',
      'full_page_writes=off',
      '-c',
      'max_connections=200',
      // 容器/嵌入式场景常见的 shm 受限，用最小的共享内存起
      '-c',
      'shared_buffers=128MB',
      '-c',
      'dynamic_shared_memory_type=posix',
    ],
    { cwd: data('pg'), env, logFile: logs.file('postgres'), onLine: logs.say },
  );

  await waitFor('PostgreSQL', () => probeTcp(port), 120_000);
  logs.say('  PostgreSQL 已就绪');
  return child;
}

// ---------------------------------------------------------------- ClickHouse

export async function startClickHouse(
  httpPort: number,
  tcpPort: number,
  password: string,
  logs: Logs,
): Promise<Child> {
  const root = data('clickhouse');
  mkdirSync(root, { recursive: true });
  const configFile = join(root, 'config.xml');

  const xml = `<?xml version="1.0"?>
<clickhouse>
  <logger>
    <level>warning</level>
    <log>${join(root, 'server.log')}</log>
    <errorlog>${join(root, 'server.err.log')}</errorlog>
    <size>50M</size>
    <count>2</count>
  </logger>
  <http_port>${httpPort}</http_port>
  <tcp_port>${tcpPort}</tcp_port>
  <listen_host>127.0.0.1</listen_host>
  <path>${join(root, 'data')}/</path>
  <tmp_path>${join(root, 'tmp')}/</tmp_path>
  <user_files_path>${join(root, 'user_files')}/</user_files_path>
  <format_schema_path>${join(root, 'format_schemas')}/</format_schema_path>
  <mark_cache_size>268435456</mark_cache_size>
  <max_server_memory_usage>3000000000</max_server_memory_usage>
  <max_concurrent_queries>100</max_concurrent_queries>
  <default_profile>default</default_profile>
  <default_database>default</default_database>
  <timezone>UTC</timezone>
  <users>
    <default>
      <password>${password}</password>
      <networks>
        <ip>127.0.0.1</ip>
        <ip>::1</ip>
      </networks>
      <profile>default</profile>
      <quota>default</quota>
      <access_management>1</access_management>
    </default>
  </users>
  <profiles>
    <default/>
  </profiles>
  <quotas>
    <default/>
  </quotas>
</clickhouse>
`;
  writeFileSync(configFile, xml);

  const child = start(
    'clickhouse',
    runtime('clickhouse', 'clickhouse'),
    ['server', `--config-file=${configFile}`],
    { cwd: root, logFile: logs.file('clickhouse'), onLine: logs.say },
  );

  await waitFor(
    'ClickHouse',
    async () => {
      const response = await fetch(`http://127.0.0.1:${httpPort}/ping`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    },
    120_000,
  );
  logs.say('  ClickHouse 已就绪');
  return child;
}

// ---------------------------------------------------------------- Redis

export async function startRedis(port: number, logs: Logs): Promise<Child> {
  // 随包的是 Alpine 的 redis-server（musl 版，见 scripts/build.mjs 里的说明），所以要和 node 一样
  // 用包里的 musl 加载器把它跑起来，库路径同时指 node 的 lib（musl 的 libc 与 libstdc++ 在那儿）。
  const dir = data('redis');
  mkdirSync(dir, { recursive: true });
  const libPath = [runtime('node', 'lib'), runtime('redis', 'lib')].join(':');
  const redisArgs = [
    '--bind',
    '127.0.0.1',
    '--port',
    String(port),
    '--dir',
    dir,
    '--save',
    '',
    '--appendonly',
    'no',
    '--daemonize',
    'no',
  ];

  const binary = runtime('redis', 'redis-server');
  const command = existsSync(binary) ? join(runtime('node', 'lib'), 'ld-musl-x86_64.so.1') : binary;
  const args = existsSync(binary)
    ? ['--library-path', libPath, binary, ...redisArgs]
    : ['--bind', '127.0.0.1', '--port', String(port), '--dir', dir, '--save', '', '--appendonly', 'no'];

  const child = start('redis', command, args, {
    cwd: dir,
    env: { LD_LIBRARY_PATH: libPath },
    logFile: logs.file('redis'),
    onLine: logs.say,
  });

  await waitFor('Redis', () => probeTcp(port), 60_000);
  logs.say('  Redis 已就绪');
  return child;
}

// ---------------------------------------------------------------- MinIO

export async function startMinio(
  port: number,
  consolePort: number,
  creds: { user: string; password: string },
  logs: Logs,
): Promise<Child> {
  const dir = data('minio');
  mkdirSync(dir, { recursive: true });

  const child = start(
    'minio',
    runtime('minio', 'minio'),
    ['server', dir, '--address', `127.0.0.1:${port}`, '--console-address', `127.0.0.1:${consolePort}`],
    {
      cwd: dir,
      env: {
        MINIO_ROOT_USER: creds.user,
        MINIO_ROOT_PASSWORD: creds.password,
        MINIO_BROWSER: 'off',
        MINIO_UPDATE: 'off',
        MINIO_PROMETHEUS_AUTH_TYPE: 'public',
      },
      logFile: logs.file('minio'),
      onLine: logs.say,
    },
  );

  await waitFor(
    'MinIO',
    async () => {
      const response = await fetch(`http://127.0.0.1:${port}/minio/health/live`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    },
    90_000,
  );
  logs.say('  MinIO 已就绪');
  return child;
}
