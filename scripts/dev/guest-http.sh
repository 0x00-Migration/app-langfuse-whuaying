#!/bin/sh
# 客户机里的启动脚本（开发期验证用，不参与打包）：把后端当成 HTTP 服务跑起来，
# 输出全部进 /tmp/run.log，串口空出来做别的。端口默认 4399。
set -u

pkill -f 'runtime/node/bin/node /tmp/serve-http.mjs' 2>/dev/null
pkill -f 'runtime/node/bin/node /tmp/harness.mjs' 2>/dev/null
pkill -f 'runtime/pg/bin/postgres' 2>/dev/null
pkill -f 'runtime/clickhouse/clickhouse' 2>/dev/null
pkill -f 'runtime/redis/dragonfly' 2>/dev/null
pkill -f 'runtime/redis/redis-server' 2>/dev/null
pkill -f 'runtime/minio/minio' 2>/dev/null
pkill -f 'runtime/app/web/server.js' 2>/dev/null
pkill -f 'runtime/worker/dist/index.js' 2>/dev/null
sleep 2

cd /tmp/pkg/.acde/backend || exit 1
export ACDE_APP_DATA=/tmp/lfdata
echo "=== start $(date -Is) ==="
exec ./runtime/node/lib/ld-musl-x86_64.so.1 --library-path runtime/node/lib \
  runtime/node/bin/node /tmp/serve-http.mjs /tmp/pkg/.acde/backend/src/server.js /tmp/lfdata 4399
