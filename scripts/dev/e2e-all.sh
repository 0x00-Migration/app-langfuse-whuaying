#!/bin/sh
# 客户机里跑：四条核心功能一次走完，每条都判定通过/失败，最后给出退出码。
# 事先不需要准备什么（后端没起来会等它）；数据目录默认 /tmp/lfdata，删掉重来就是"首次安装"。
#
#   BASE=http://127.0.0.1:4399 sh /tmp/e2e-all.sh
#
# 退出码：0 四条全过；1 有失败（哪条失败会逐条打出来）。
set -u

BASE=${BASE:-http://127.0.0.1:4399}
WORK=${WORK:-/tmp/lf-e2e}
JAR=$WORK/cookies.txt
EMAIL=${EMAIL:-admin@example.com}
PASS=${PASS:-'Passw0rd!2345'}
STAMP=$(date +%H%M%S)
TRACE=e2e-trace-$STAMP
FAILED=0

mkdir -p "$WORK"

pass() { echo "  PASS  $1"; }
fail() { echo "  FAIL  $1"; FAILED=$((FAILED + 1)); }

# check_eq 名字 实际 期望
check_eq() {
  if [ "$2" = "$3" ]; then pass "$1（$2）"; else fail "$1（实际 $2，期望 $3）"; fi
}

# check_has 名字 文件 片段
check_has() {
  if grep -q "$3" "$2" 2>/dev/null; then pass "$1"; else fail "$1（返回里找不到 $3）"; fi
}

http() { # http 文件 url [curl 额外参数...]
  out=$1; url=$2; shift 2
  curl -s -o "$out" -w '%{http_code}' -m 60 "$@" "$url"
}

# ---------------------------------------------------------------- 0. 等就绪
echo "== 0. 等后端就绪"
STATE=''
i=0
while [ "$i" -lt 160 ]; do
  STATE=$(curl -s -m 5 "$BASE/__health" | sed -n 's/.*"state":"\([a-z]*\)".*/\1/p')
  [ "$STATE" = 'ready' ] && break
  if [ "$STATE" = 'error' ]; then
    echo "  启动失败，日志尾部："
    curl -s -m 10 "$BASE/__logs" | tail -30
    exit 1
  fi
  i=$((i + 1))
  sleep 3
done
if [ "$STATE" = 'ready' ]; then pass "后端就绪（轮询 $i 次）"; else fail "等了 $i 次还没就绪"; echo; echo "失败 $FAILED 条"; exit 1; fi

# ---------------------------------------------------------------- 1. 注册登录建项目拿密钥
echo "== 1. 注册 / 登录 / 建项目 / 拿密钥"
CODE=$(http "$WORK/signup.json" "$BASE/api/auth/signup" -X POST -H 'content-type: application/json' \
  --data "{\"name\":\"Admin\",\"email\":\"$EMAIL\",\"password\":\"$PASS\"}")
if [ "$CODE" = '200' ]; then
  pass "注册（HTTP 200）"
elif grep -qi 'already' "$WORK/signup.json" 2>/dev/null; then
  pass "注册（这个邮箱已经存在，直接用）"
else
  fail "注册（HTTP $CODE）"; head -c 200 "$WORK/signup.json"; echo
fi

rm -f "$JAR"
CSRF=$(curl -s -c "$JAR" "$BASE/api/auth/csrf" | sed 's/.*"csrfToken":"\([^"]*\)".*/\1/')
[ -n "$CSRF" ] && pass "拿到 CSRF token" || fail "没拿到 CSRF token"

CODE=$(http "$WORK/login.json" "$BASE/api/auth/callback/credentials" -b "$JAR" -c "$JAR" \
  -X POST -H 'content-type: application/x-www-form-urlencoded' -H 'X-Auth-Return-Redirect: 1' \
  --data "csrfToken=$CSRF&email=$EMAIL&password=$PASS&json=true&callbackUrl=$BASE/")
check_eq "登录" "$CODE" '200'

curl -s -b "$JAR" -m 30 "$BASE/api/auth/session" -o "$WORK/session.json"
check_has "会话里有用户 id" "$WORK/session.json" '"id"'

http "$WORK/org.json" "$BASE/api/trpc/organizations.create?batch=1" -b "$JAR" \
  -X POST -H 'content-type: application/json' --data '{"0":{"json":{"name":"Dopame Org"}}}' >/dev/null
ORG_ID=$(sed -n 's/.*"id":"\([^"]*\)".*/\1/p' "$WORK/org.json" | head -1)
[ -n "$ORG_ID" ] && pass "建组织（$ORG_ID）" || { fail "建组织"; head -c 200 "$WORK/org.json"; echo; }

http "$WORK/project.json" "$BASE/api/trpc/projects.create?batch=1" -b "$JAR" \
  -X POST -H 'content-type: application/json' \
  --data "{\"0\":{\"json\":{\"orgId\":\"$ORG_ID\",\"name\":\"Dopame Project\"}}}" >/dev/null
PROJECT_ID=$(sed -n 's/.*"id":"\([^"]*\)".*/\1/p' "$WORK/project.json" | head -1)
[ -n "$PROJECT_ID" ] && pass "建项目（$PROJECT_ID）" || { fail "建项目"; head -c 200 "$WORK/project.json"; echo; }

http "$WORK/key.json" "$BASE/api/trpc/projectApiKeys.create?batch=1" -b "$JAR" \
  -X POST -H 'content-type: application/json' \
  --data "{\"0\":{\"json\":{\"projectId\":\"$PROJECT_ID\",\"note\":\"dopame-e2e\"}}}" >/dev/null
PK=$(sed -n 's/.*"publicKey":"\([^"]*\)".*/\1/p' "$WORK/key.json" | head -1)
SK=$(sed -n 's/.*"secretKey":"\([^"]*\)".*/\1/p' "$WORK/key.json" | head -1)
case "$PK" in pk-lf-*) pass "public key（$PK）" ;; *) fail "public key（$PK）" ;; esac
[ ${#SK} -eq 42 ] && pass "secret key（42 字符）" || fail "secret key（${#SK} 字符）"

if [ -z "$PK" ] || [ -z "$SK" ]; then echo; echo "失败 $FAILED 条"; exit 1; fi

# ---------------------------------------------------------------- 2. 上报调用链并查得到
echo "== 2. 上报一条调用链，能从查询接口查到"
NOW=$(date -Is)
CODE=$(http "$WORK/ingest.json" "$BASE/api/public/ingestion" -u "$PK:$SK" \
  -X POST -H 'content-type: application/json' \
  --data "{\"batch\":[{\"id\":\"ev-t-$STAMP\",\"type\":\"trace-create\",\"timestamp\":\"$NOW\",\"body\":{\"id\":\"$TRACE\",\"name\":\"dopame-e2e-trace\",\"input\":\"你好\",\"output\":\"世界\",\"tags\":[\"dopame\"]}},{\"id\":\"ev-g-$STAMP\",\"type\":\"generation-create\",\"timestamp\":\"$NOW\",\"body\":{\"id\":\"e2e-gen-$STAMP\",\"traceId\":\"$TRACE\",\"name\":\"e2e-generation\",\"model\":\"gpt-4o-mini\",\"input\":\"你好\",\"output\":\"世界\",\"startTime\":\"$NOW\",\"endTime\":\"$NOW\"}}]}")
check_eq "上报（ingestion）" "$CODE" '207'

i=0
HIT=0
while [ "$i" -lt 20 ]; do
  curl -s -u "$PK:$SK" -m 30 "$BASE/api/public/traces?limit=5" -o "$WORK/traces.json"
  if grep -q "$TRACE" "$WORK/traces.json"; then HIT=1; break; fi
  i=$((i + 1)); sleep 3
done
if [ "$HIT" = '1' ]; then pass "查到刚上报的 trace（第 $i 次轮询命中）"; else fail "20 次轮询都没查到 $TRACE"; fi

# ---------------------------------------------------------------- 3. 提示词两个版本
echo "== 3. 新建提示词并发布第二个版本"
CODE=$(http "$WORK/p1.json" "$BASE/api/public/v2/prompts" -u "$PK:$SK" \
  -X POST -H 'content-type: application/json' \
  --data '{"name":"dopame-prompt","type":"text","prompt":"你是一个严谨的助手。","labels":["production"],"config":{},"commitMessage":"v1"}')
check_eq "提示词 v1" "$CODE" '201'
check_has "v1 的版本号是 1" "$WORK/p1.json" '"version":1'

CODE=$(http "$WORK/p2.json" "$BASE/api/public/v2/prompts" -u "$PK:$SK" \
  -X POST -H 'content-type: application/json' \
  --data '{"name":"dopame-prompt","type":"text","prompt":"你是一个严谨、简洁的助手，回答不超过三句。","labels":["production"],"config":{},"commitMessage":"v2 更简洁"}')
check_eq "提示词 v2" "$CODE" '201'
check_has "v2 的版本号是 2" "$WORK/p2.json" '"version":2'

curl -s -u "$PK:$SK" -m 30 "$BASE/api/public/v2/prompts/dopame-prompt?version=1" -o "$WORK/p1get.json"
check_has "按 version=1 取回的是第一版" "$WORK/p1get.json" '严谨的助手。'
curl -s -u "$PK:$SK" -m 30 "$BASE/api/public/v2/prompts/dopame-prompt" -o "$WORK/p2get.json"
check_has "不带版本号取回最新版" "$WORK/p2get.json" '不超过三句'

# ---------------------------------------------------------------- 4. 数据集 + 打分
echo "== 4. 建数据集并给这条追踪打分"
CODE=$(http "$WORK/ds.json" "$BASE/api/public/v2/datasets" -u "$PK:$SK" \
  -X POST -H 'content-type: application/json' \
  --data '{"name":"dopame-dataset","description":"Dopame 验证用数据集"}')
check_eq "建数据集" "$CODE" '200'

CODE=$(http "$WORK/dsi.json" "$BASE/api/public/dataset-items" -u "$PK:$SK" \
  -X POST -H 'content-type: application/json' \
  --data '{"datasetName":"dopame-dataset","input":"今天天气怎么样","expectedOutput":"晴","metadata":{"source":"e2e"}}')
check_eq "加一条 dataset item" "$CODE" '200'

CODE=$(http "$WORK/score.json" "$BASE/api/public/scores" -u "$PK:$SK" \
  -X POST -H 'content-type: application/json' \
  --data "{\"traceId\":\"$TRACE\",\"name\":\"quality\",\"value\":0.9,\"dataType\":\"NUMERIC\",\"comment\":\"Dopame e2e\"}")
check_eq "给 trace 打分" "$CODE" '200'

# 打分和 dataset item 都是异步落库的（worker 写 ClickHouse / Postgres），慢机器上 8 秒不够：
# 轮询到看见为止，最多 90 秒，避免把"还没写完"当成"功能坏了"。
wait_for() { # wait_for 名字 文件 片段 请求…
  name=$1; file=$2; needle=$3; shift 3
  i=0
  while [ "$i" -lt 30 ]; do
    curl -s -m 30 "$@" -o "$file"
    if grep -q "$needle" "$file" 2>/dev/null; then pass "$name（第 $i 次轮询命中）"; return 0; fi
    i=$((i + 1)); sleep 3
  done
  fail "$name（90 秒内没查到）"
  head -c 200 "$file"; echo
}

wait_for "按名字查到打分（值 0.9）" "$WORK/scores.json" '"value":0.9' \
  -u "$PK:$SK" "$BASE/api/public/scores?name=quality&limit=5"
wait_for "数据集里查到这条 item" "$WORK/dsitems.json" '今天天气怎么样' \
  -u "$PK:$SK" "$BASE/api/public/dataset-items?datasetName=dopame-dataset&limit=5"

# ---------------------------------------------------------------- 5. 诊断包（应用自己给的入口）
echo "== 5. 诊断包"
DIAG_CODE=$(http "$WORK/diag.json" "$BASE/__diagnostics")
check_eq "诊断包能下载（200）" "$DIAG_CODE" 200
check_has "诊断包里有当时的阶段" "$WORK/diag.json" '"stage"'
check_has "诊断包里的密钥是打码的" "$WORK/diag.json" '已隐藏'
check_has "诊断包里有各服务的日志尾巴" "$WORK/diag.json" '"postgres"'
if grep -q '"nextAuthSecret": "[0-9a-f]\{64\}"' "$WORK/diag.json"; then
  fail "诊断包把密钥原文带出来了"
else
  pass "诊断包里没有密钥原文"
fi

# ---------------------------------------------------------------- 汇总
echo
if [ "$FAILED" -eq 0 ]; then
  echo "四条核心功能全部通过（trace $TRACE，pk $PK）"
  exit 0
fi
echo "有 $FAILED 条没通过（trace $TRACE）"
exit 1
