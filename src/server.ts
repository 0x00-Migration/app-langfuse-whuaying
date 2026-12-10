// Langfuse on Dopame OS 的应用后端。
//
// 这个窗口应用的一切都在这里发生：
//   1. 按顺序拉起随包的四个服务（PostgreSQL、ClickHouse、Redis、MinIO），首次启动在应用数据目录里初始化；
//   2. 用上游镜像里自带的 prisma CLI 与 golang-migrate 把两套库表推到最新；
//   3. 拉起 Langfuse 的网页（Next.js standalone 的 server.js）和 worker —— 两个进程，同一个应用；
//   4. 把窗口的请求转给网页进程（acde.config.jsonc 的 entry 是 "/"，页面由后端给），
//      另外自己给出 /__test（测试上报页）、/__health、/__logs、/__toolbar.js 这四个。
//
// 数据一律写在 ACDE_APP_DATA；服务只绑 127.0.0.1，端口在启动时向系统要空闲的。
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

import { freePort, logDir, sleep, start, stopAll, waitFor, type Child } from './lib/process';
import { createDatabase, migrateClickHouse, migratePostgres, type MigrationOptions } from './lib/migrate';
import { proxyTo } from './lib/proxy';
import { ensureBucket } from './lib/s3';
import { APP, DATA, RUNTIME, SOCKETS, WORKER, data, runtime } from './lib/paths';
import { ensureExecutables, startNode } from './lib/exec';
import {
  startClickHouse,
  startMinio,
  startPostgres,
  startRedis,
  type Logs,
  type Ports,
} from './lib/services';
import { errorPage, textPage, waitingPage } from './pages/status';
import { testPage } from './pages/test';
import { toolbarScript } from './pages/toolbar';

// ---------------------------------------------------------------- 运行状态

type State = 'starting' | 'ready' | 'error';

type Status = {
  state: State;
  stage: string;
  log: string[];
  error?: string;
  startedAt: string;
};

const status: Status = { state: 'starting', stage: '准备中', log: [], startedAt: new Date().toISOString() };

const logs: Logs = {
  dir: logDir(DATA),
  file: (name: string) => join(logDir(DATA), `${name}.log`),
  say: (line: string) => {
    status.log.push(line);
    if (status.log.length > 400) status.log.shift();
    console.log(line);
  },
};

function progress(stage: string, line?: string) {
  status.stage = stage;
  if (line) logs.say(line);
}

// ---------------------------------------------------------------- 密钥与配置

type Secrets = {
  minioUser: string;
  minioPassword: string;
  // ClickHouse 的 default 用户密码。不能留空：Langfuse 读配置时会把空字符串当成"没设置"，
  // 直接报 CLICKHOUSE_PASSWORD 缺失（ZodError）起不来，所以这里生成一个随机密码，
  // 同时写进给 ClickHouse 自己的 config.xml。
  clickhousePassword: string;
  nextAuthSecret: string;
  salt: string;
  encryptionKey: string;
};

function writeSecrets(file: string, value: Secrets) {
  writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* Windows 上忽略 */
  }
}

function loadSecrets(): Secrets {
  const file = data('config.json');
  const defaults: Secrets = {
    minioUser: 'langfuse',
    minioPassword: randomBytes(18).toString('hex'),
    clickhousePassword: randomBytes(18).toString('hex'),
    nextAuthSecret: randomBytes(32).toString('hex'),
    salt: randomBytes(16).toString('hex'),
    // Langfuse 要求正好 64 个字符的十六进制
    encryptionKey: randomBytes(32).toString('hex'),
  };
  if (!existsSync(file)) {
    writeSecrets(file, defaults);
    return defaults;
  }
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Partial<Secrets>;
    const merged = { ...defaults, ...saved };
    // 老版本的 config.json 里没有后来才加的字段：补上并写回，否则每次启动都会换一个新的
    // （ClickHouse 的密码一换，网页就连不上了）
    if (Object.keys(defaults).some((key) => saved[key as keyof Secrets] === undefined)) {
      writeSecrets(file, merged);
    }
    return merged;
  } catch {
    logs.say('[配置] config.json 读不动，改用新生成的一份');
    writeSecrets(file, defaults);
    return defaults;
  }
}

// ---------------------------------------------------------------- 端口

let ports: Ports = {
  postgres: 0,
  clickhouseHttp: 0,
  clickhouseTcp: 0,
  redis: 0,
  minio: 0,
  minioConsole: 0,
  web: 0,
};

async function pickPorts(): Promise<Ports> {
  const taken = new Set<number>();
  const pick = async () => {
    for (;;) {
      const port = await freePort();
      if (!taken.has(port)) {
        taken.add(port);
        return port;
      }
    }
  };
  return {
    postgres: await pick(),
    clickhouseHttp: await pick(),
    clickhouseTcp: await pick(),
    redis: await pick(),
    minio: await pick(),
    minioConsole: await pick(),
    web: await pick(),
  };
}

// ---------------------------------------------------------------- 进程守护

let shuttingDown = false;
const MAX_RESTARTS = 3;

/** 网页 / worker 意外退出时自动拉起来（最多 3 次，逐次退避）；再退就停下并说明原因。 */
function supervise(label: string, launch: () => Child, first: Child): void {
  let restarts = 0;
  const watch = (child: Child) => {
    child.exited.then((code) => {
      if (shuttingDown) return;
      restarts += 1;
      if (restarts > MAX_RESTARTS) {
        status.state = 'error';
        status.error = `${label} 连续退出 ${restarts} 次（最后一次退出码 ${code}），已经停止自动重启；日志见 /__logs`;
        logs.say(`[守护] ${label} 连续退出，停止重启`);
        return;
      }
      const wait = 1500 * restarts;
      logs.say(`[守护] ${label} 意外退出（退出码 ${code}），${wait / 1000} 秒后第 ${restarts} 次重启`);
      setTimeout(() => {
        if (shuttingDown) return;
        watch(launch());
      }, wait);
    });
  };
  watch(first);
}

// ---------------------------------------------------------------- 启动

async function boot(): Promise<void> {
  logs.say(`运行目录：${RUNTIME}`);
  logs.say(`数据目录：${DATA}`);

  // 随包带的是 Linux x86_64 的可执行文件（Dopame OS 上跑的就是它们）。
  // 在 macOS / Windows 上 `acdev dev` 看不到界面，这里直接说清楚原因，不要甩一串 ENOEXEC。
  if (process.platform !== 'linux') {
    throw new Error(
      `这个应用带的是 Linux 版的服务（PostgreSQL、ClickHouse、MinIO、Node），` +
        `当前是 ${process.platform}，跑不起来。请装到 Dopame OS（Linux）上再打开。`,
    );
  }

  for (const dir of ['pg', 'clickhouse', 'redis', 'minio', 'tmp']) mkdirSync(data(dir), { recursive: true });
  mkdirSync(SOCKETS, { recursive: true });

  // 打包时执行位可能在半路丢掉（构建机不是 Linux 就会），先把随包的程序补齐
  ensureExecutables();

  const secrets = loadSecrets();
  ports = await pickPorts();

  // ---- 四个随包服务 ----------------------------------------------------
  progress('启动 PostgreSQL', '启动 PostgreSQL…');
  await startPostgres(ports.postgres, logs);

  progress('启动 ClickHouse', '启动 ClickHouse…');
  await startClickHouse(ports.clickhouseHttp, ports.clickhouseTcp, secrets.clickhousePassword, logs);

  progress('启动 Redis', '启动 Redis…');
  await startRedis(ports.redis, logs);

  progress('启动 MinIO', '启动 MinIO…');
  await startMinio(
    ports.minio,
    ports.minioConsole,
    { user: secrets.minioUser, password: secrets.minioPassword },
    logs,
  );

  // ---- 库表 ------------------------------------------------------------
  const env = langfuseEnv(secrets);
  const migration: MigrationOptions = {
    databaseUrl: env.DATABASE_URL,
    clickhouseTcpPort: ports.clickhouseTcp,
    logFile: logs.file('migrate'),
    onLine: logs.say,
    env,
  };

  progress('建库与迁移', '建库：PostgreSQL 里准备 langfuse 库');
  await createDatabase(migration, data('tmp'));
  logs.say('  数据库 langfuse 就绪');

  progress('PostgreSQL 迁移', '跑 PostgreSQL 迁移（prisma migrate deploy）…');
  await migratePostgres(migration);

  progress('ClickHouse 迁移', '跑 ClickHouse 迁移（golang-migrate）…');
  await migrateClickHouse(migration);

  progress('准备对象存储', '建 S3 桶…');
  for (const bucket of ['langfuse']) {
    await ensureBucket(
      {
        accessKey: secrets.minioUser,
        secretKey: secrets.minioPassword,
        endpoint: `http://127.0.0.1:${ports.minio}`,
        region: 'auto',
      },
      bucket,
    );
  }
  logs.say('  S3 桶已就绪');

  // ---- 网页与 worker ---------------------------------------------------
  progress('启动 Langfuse 网页', '启动 Langfuse 网页…');
  const launchWeb = () =>
    startNode('web', join(APP, 'web', 'server.js'), ['--keepAliveTimeout', '110000'], {
      cwd: APP,
      env: { ...env, PORT: String(ports.web), HOSTNAME: '127.0.0.1', KEEP_ALIVE_TIMEOUT: '110000' },
      logFile: logs.file('web'),
      onLine: logs.say,
    });
  const web = launchWeb();
  await waitFor(
    'Langfuse 网页',
    async () => {
      const response = await fetch(
        `http://127.0.0.1:${ports.web}/api/public/health?failIfDatabaseUnavailable=true`,
      );
      if (response.status >= 500) throw new Error(`HTTP ${response.status}`);
    },
    // 默认 180 秒：硬件加速的机器上网页十秒级就起来，这个余量是给"四个服务刚灌完库就抢 CPU"的。
    // 只有在纯软件模拟（TCG）那种慢十倍的机器上才需要放宽，用环境变量临时顶一下，不改默认。
    Number(process.env.ACDE_WEB_READY_MS || 180_000),
  );
  logs.say('  网页已响应');

  progress('启动 Langfuse worker', '启动 Langfuse worker…');
  const launchWorker = () =>
    startNode('worker', join(WORKER, 'dist', 'index.js'), [], {
      cwd: WORKER,
      env,
      logFile: logs.file('worker'),
      onLine: logs.say,
    });
  const worker = launchWorker();

  // 网页和 worker 都不持有数据（数据在 Postgres / ClickHouse / S3 里），半路退出直接重来就是安全的：
  // 用户最怕的是"窗口还在、点了没反应"，这里让它自己站起来；连退 3 次才认输并给出日志入口。
  supervise('Langfuse 网页', launchWeb, web);
  supervise('Langfuse worker', launchWorker, worker);

  await sleep(1200);
  status.state = 'ready';
  progress('已就绪', '已就绪：Langfuse 在本机运行（PostgreSQL、ClickHouse、Redis、MinIO 都在应用里）。');
}

// ---------------------------------------------------------------- Langfuse 的运行环境

function langfuseEnv(secrets: Secrets): Record<string, string> {
  const databaseUrl = `postgresql://langfuse@127.0.0.1:${ports.postgres}/langfuse`;
  const s3 = {
    bucket: 'langfuse',
    region: 'auto',
    endpoint: `http://127.0.0.1:${ports.minio}`,
    accessKey: secrets.minioUser,
    secretKey: secrets.minioPassword,
  };

  return {
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    TELEMETRY_ENABLED: 'false',
    LANGFUSE_ENABLE_EXPERIMENTAL_FEATURES: 'false',

    // 页面就在这个源上：窗口的每个请求都先到应用后端，再由后端转给网页进程
    NEXTAUTH_URL: 'http://acde.local',
    NEXTAUTH_SECRET: secrets.nextAuthSecret,
    SALT: secrets.salt,
    ENCRYPTION_KEY: secrets.encryptionKey,

    DATABASE_URL: databaseUrl,
    DIRECT_URL: databaseUrl,

    CLICKHOUSE_URL: `http://127.0.0.1:${ports.clickhouseHttp}`,
    CLICKHOUSE_MIGRATION_URL: `clickhouse://default:${secrets.clickhousePassword}@127.0.0.1:${ports.clickhouseTcp}`,
    CLICKHOUSE_USER: 'default',
    CLICKHOUSE_PASSWORD: secrets.clickhousePassword,
    CLICKHOUSE_DB: 'default',
    CLICKHOUSE_CLUSTER_ENABLED: 'false',

    REDIS_CONNECTION_STRING: `redis://127.0.0.1:${ports.redis}`,
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: String(ports.redis),

    LANGFUSE_S3_EVENT_UPLOAD_BUCKET: s3.bucket,
    LANGFUSE_S3_EVENT_UPLOAD_REGION: s3.region,
    LANGFUSE_S3_EVENT_UPLOAD_ENDPOINT: s3.endpoint,
    LANGFUSE_S3_EVENT_UPLOAD_ACCESS_KEY_ID: s3.accessKey,
    LANGFUSE_S3_EVENT_UPLOAD_SECRET_ACCESS_KEY: s3.secretKey,
    LANGFUSE_S3_EVENT_UPLOAD_FORCE_PATH_STYLE: 'true',
    LANGFUSE_S3_EVENT_UPLOAD_PREFIX: 'events/',

    LANGFUSE_S3_MEDIA_UPLOAD_BUCKET: s3.bucket,
    LANGFUSE_S3_MEDIA_UPLOAD_REGION: s3.region,
    LANGFUSE_S3_MEDIA_UPLOAD_ENDPOINT: s3.endpoint,
    LANGFUSE_S3_MEDIA_UPLOAD_ACCESS_KEY_ID: s3.accessKey,
    LANGFUSE_S3_MEDIA_UPLOAD_SECRET_ACCESS_KEY: s3.secretKey,
    LANGFUSE_S3_MEDIA_UPLOAD_FORCE_PATH_STYLE: 'true',
    LANGFUSE_S3_MEDIA_UPLOAD_PREFIX: 'media/',

    LANGFUSE_S3_BATCH_EXPORT_ENABLED: 'false',

    ...prismaEngineEnv(),
  };
}

// Prisma 平时靠"当前系统是什么"去挑引擎文件的平台后缀。这里跑的是 musl 的 node 装在 glibc 的
// 系统上，自动挑有可能挑到包里没有的那个名字，所以直接把引擎指死（这两个文件由构建脚本
// 摊平到 runtime/engines/，见 scripts/build.mjs）。
function prismaEngineEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PRISMA_HIDE_UPDATE_MESSAGE: '1',
    CHECKPOINT_DISABLE: '1',
  };
  const schemaEngine = schemaEngineLauncher();
  if (schemaEngine) env.PRISMA_SCHEMA_ENGINE_BINARY = schemaEngine;
  const queryEngine = runtime('engines', 'query-engine.so.node');
  if (existsSync(queryEngine)) env.PRISMA_QUERY_ENGINE_LIBRARY = queryEngine;
  return env;
}

// schema-engine 是 Alpine（musl）的 Rust 程序，ELF 解释器写的是 /lib/ld-musl-x86_64.so.1 ——
// glibc 的系统上没有这个文件，直接 spawn 就是 ENOENT。所以包一层 sh：让它用包里带的 musl
// 加载器把自己跑起来（node 与 redis 也是这么起来的）。
function schemaEngineLauncher(): string | undefined {
  const binary = runtime('engines', 'schema-engine');
  const loader = runtime('node', 'lib', 'ld-musl-x86_64.so.1');
  if (!existsSync(binary) || !existsSync(loader)) return undefined;

  const script = data('tmp', 'schema-engine');
  writeFileSync(
    script,
    `#!/bin/sh\nexec "${loader}" --library-path "${runtime('node', 'lib')}" "${binary}" "$@"\n`,
    { mode: 0o755 },
  );
  try {
    chmodSync(script, 0o755);
  } catch {
    /* ignore */
  }
  return script;
}

// ---------------------------------------------------------------- HTTP 入口

const tailLogs = (): string => {
  const parts: string[] = [];
  for (const name of ['web', 'worker', 'migrate', 'postgres', 'clickhouse', 'redis', 'minio']) {
    const file = logs.file(name);
    if (!existsSync(file)) continue;
    const size = statSync(file).size;
    const text = readFileSync(file, 'utf8');
    const lines = text.split('\n');
    const keep = size > 400_000 ? lines.slice(-120) : lines.slice(-400);
    parts.push(`===== ${name} =====`, keep.join('\n').trimEnd());
  }
  parts.push('===== 启动过程 =====', status.log.join('\n'));
  parts.push('===== 想拿一份带配置和状态的排障文件：/__diagnostics =====');
  return parts.join('\n\n');
};

const healthPayload = () => ({
  state: status.state,
  stage: status.stage,
  error: status.error ?? null,
  startedAt: status.startedAt,
  ports,
  data: DATA,
  runtime: RUNTIME,
  log: status.log.slice(-40),
});

// 排障用：把"能说给人听"的东西一次拿走——当时的状态、端口、每个服务日志的尾巴、
// 配置里的密钥全部打码（只留名字和长度）。用户点状态页上的「下载诊断信息」拿到的就是这个，
// 支持的人不用再让人翻应用数据目录。
const diagnostics = () => {
  const tail: Record<string, string[]> = {};
  for (const name of ['web', 'worker', 'migrate', 'postgres', 'clickhouse', 'redis', 'minio']) {
    const file = logs.file(name);
    if (!existsSync(file)) continue;
    try {
      tail[name] = readFileSync(file, 'utf8').split('\n').slice(-120);
    } catch (error) {
      tail[name] = [`读不动这个日志：${error instanceof Error ? error.message : String(error)}`];
    }
  }

  let config: Record<string, string> = {};
  try {
    const secrets = loadSecrets();
    for (const [key, value] of Object.entries(secrets)) {
      // minioUser 不是秘密；其余一律只留长度，够判断"有没有变过"
      config[key] = key === 'minioUser' ? value : `*** 已隐藏（${String(value).length} 字符）`;
    }
  } catch {
    config = { error: 'config.json 读不动' };
  }

  return {
    generatedAt: new Date().toISOString(),
    app: { id: 'langfuse', entry: '/', acde: process.env.ACDE_VERSION ?? null, node: process.version },
    health: healthPayload(),
    config,
    logs: tail,
  };
};

const handler = async (request: Request): Promise<Response> => {
  const url = new URL(request.url);
  const path = url.pathname;

  // 自己的几个入口（应用自带的，不走网页进程）
  if (path === '/__health') {
    return Response.json(healthPayload(), { headers: { 'cache-control': 'no-store' } });
  }
  if (path === '/__test' || path === '/__test/') {
    return new Response(testPage, {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  if (path === '/__toolbar.js') {
    return new Response(toolbarScript, {
      headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  if (path === '/__logs') {
    return textPage(tailLogs());
  }
  if (path === '/__diagnostics') {
    return new Response(JSON.stringify(diagnostics(), null, 2), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': 'attachment; filename="langfuse-diagnostics.json"',
        'cache-control': 'no-store',
      },
    });
  }
  if (path.startsWith('/__')) {
    return textPage('没有这个入口', 404);
  }

  if (status.state === 'error') {
    return errorPage(status.error ?? '未知错误', status.log);
  }
  if (status.state !== 'ready') {
    return waitingPage(status.log);
  }

  try {
    return await proxyTo(request, ports.web);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return textPage(`后端转发失败：${message}`, 502);
  }
};

export default { fetch: handler };

// ---------------------------------------------------------------- 生命周期

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logs.say(`收到 ${signal}，正在停止随包服务…`);
  try {
    await stopAll();
  } finally {
    process.exit(0);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

boot().catch(async (error) => {
  const message = error instanceof Error ? error.message : String(error);
  // 启动中途失败时也要先关掉守护：否则停进程会被当成"意外退出"，守护又在后面把它拉起来
  shuttingDown = true;
  status.state = 'error';
  status.error = message;
  progress('启动失败', `启动失败：${message}`);
  await stopAll();
});
