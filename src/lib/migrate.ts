// 首次启动把两个数据库建好、把表结构推到最新。
// 用的都是上游 web 镜像里自带的那两条路（见上游的 web/entrypoint.sh）：
//   1. prisma CLI：cleanup.sql → migrate deploy（PostgreSQL）
//   2. golang-migrate：clickhouse/migrations/unclustered 里的 up 文件（ClickHouse）
// 只是把"容器里由 shell 脚本串起来"换成由应用后端直接调这两条命令，省掉对 sh 的依赖。
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { APP, GOLANG_MIGRATE, PRISMA_CLI } from './paths';
import { runNode } from './exec';
import { runCapture } from './process';

export type MigrationOptions = {
  databaseUrl: string;
  clickhouseTcpPort: number;
  onLine: (line: string) => void;
  env: Record<string, string>;
};

const echo = (options: MigrationOptions, text: string) => {
  for (const line of text.trim().split('\n')) {
    if (line.trim()) options.onLine(`[migrate] ${line.trim()}`);
  }
};

function prisma(options: MigrationOptions, args: string[]) {
  return runNode(PRISMA_CLI, args, {
    cwd: APP,
    env: {
      ...options.env,
      DATABASE_URL: options.databaseUrl,
      DIRECT_URL: options.databaseUrl,
      PRISMA_HIDE_UPDATE_MESSAGE: '1',
      CHECKPOINT_DISABLE: '1',
    },
  });
}

export async function createDatabase(options: MigrationOptions, tmpDir: string): Promise<void> {
  // 用 prisma db execute 建库：既不带 psql，也不带 shell，和上游镜像是同一套工具
  const serverUrl = options.databaseUrl.replace(/\/[^/?]+(\?.*)?$/, '/postgres$1');
  const file = join(tmpDir, 'create-database.sql');
  writeFileSync(file, 'CREATE DATABASE "langfuse";\n');

  const result = await runNode(PRISMA_CLI, ['db', 'execute', '--url', serverUrl, '--file', file], {
    cwd: APP,
    env: { ...options.env, PRISMA_HIDE_UPDATE_MESSAGE: '1', CHECKPOINT_DISABLE: '1' },
  });
  // 库已经在了会报 already exists，那不是失败
  if (result.code !== 0 && !/already exists/i.test(result.out)) {
    throw new Error(`建库失败：\n${result.out.slice(-800)}`);
  }
}

export async function migratePostgres(options: MigrationOptions): Promise<void> {
  const prismaDir = join(APP, 'packages', 'shared', 'prisma');
  const cleanup = join(APP, 'packages', 'shared', 'scripts', 'cleanup.sql');

  // 上游 entrypoint.sh 的第一步：_prisma_migrations 里几条已知会重放失败的行先删掉
  const cleaned = await prisma(options, ['db', 'execute', '--url', options.databaseUrl, '--file', cleanup]);
  if (cleaned.code !== 0) {
    options.onLine(`[migrate] cleanup.sql 跳过（${cleaned.out.trim().split('\n').pop() ?? ''}）`);
  }

  const applied = await prisma(options, ['migrate', 'deploy', '--schema', join(prismaDir, 'schema.prisma')]);
  echo(options, applied.out);
  if (applied.code !== 0) {
    throw new Error(`PostgreSQL 迁移失败（退出码 ${applied.code}）：\n${applied.out.slice(-1500)}`);
  }
}

export async function migrateClickHouse(options: MigrationOptions): Promise<void> {
  const dir = join(APP, 'packages', 'shared', 'clickhouse', 'migrations', 'unclustered');
  const versions = readdirSync(dir).filter((name) => name.endsWith('.up.sql'));
  if (versions.length === 0) {
    options.onLine('[migrate] clickhouse 没有需要执行的迁移');
    return;
  }

  // 与上游 up.sh 交给 golang-migrate 的 DSN 一致：单机，多语句，版本表用 MergeTree
  // （密码跟着应用生成的那一份走，见 src/server.ts 的 loadSecrets）
  const password = encodeURIComponent(options.env.CLICKHOUSE_PASSWORD ?? '');
  const database =
    `clickhouse://127.0.0.1:${options.clickhouseTcpPort}` +
    `?username=default&password=${password}&database=default` +
    '&x-multi-statement=true&x-migrations-table-engine=MergeTree';

  const result = await runCapture(GOLANG_MIGRATE, ['-path', dir, '-database', database, 'up'], {
    cwd: APP,
    env: options.env,
  });
  echo(options, result.out);
  if (result.code !== 0) {
    throw new Error(`ClickHouse 迁移失败（退出码 ${result.code}）：\n${result.out.slice(-1500)}`);
  }
  options.onLine(`[migrate] clickhouse 迁移完成（${versions.length} 个版本）`);
}
