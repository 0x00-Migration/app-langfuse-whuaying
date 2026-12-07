#!/bin/sh
# 客户机里跑：四条核心功能一次走完，每一步都把请求和返回打出来（抄进 README 的验证记录）。
# 事先要有一个干净的数据目录（/tmp/lfdata 删掉重来），这样连首次安装的迁移也一起验了。
BASE=http://127.0.0.1:4399
JAR=/tmp/cookies.txt
EMAIL=admin@example.com
PASS='Passw0rd!2345'
STAMP=$(date +%H%M%S)
TRACE=e2e-trace-$STAMP

show() { head -c "${2:-300}" "$1"; echo; }

echo "================ 1. 注册 / 登录 / 建项目 / 拿密钥"
curl -s -o /tmp/r.json -w 'signup HTTP %{http_code} ' -X POST "$BASE/api/auth/signup" \
  -H 'content-type: application/json' \
  --data "{\"name\":\"Admin\",\"email\":\"$EMAIL\",\"password\":\"$PASS\"}"
show /tmp/r.json 120

rm -f $JAR
CSRF=$(curl -s -c $JAR "$BASE/api/auth/csrf" | sed 's/.*"csrfToken":"\([^"]*\)".*/\1/')
curl -s -o /tmp/login.json -w 'login HTTP %{http_code} ' -b $JAR -c $JAR \
  -X POST "$BASE/api/auth/callback/credentials" \
  -H 'content-type: application/x-www-form-urlencoded' \
  -H 'X-Auth-Return-Redirect: 1' \
  --data "csrfToken=$CSRF&email=$EMAIL&password=$PASS&json=true&callbackUrl=$BASE/"
show /tmp/login.json 160
curl -s -b $JAR "$BASE/api/auth/session" -o /tmp/session.json
echo -n 'session: '; show /tmp/session.json 200

curl -s -b $JAR -X POST "$BASE/api/trpc/organizations.create?batch=1" \
  -H 'content-type: application/json' --data '{"0":{"json":{"name":"Dopame Org"}}}' -o /tmp/org.json
ORG_ID=$(sed -n 's/.*"id":"\([^"]*\)".*/\1/p' /tmp/org.json | head -1)
echo "org: $ORG_ID"; show /tmp/org.json 200

curl -s -b $JAR -X POST "$BASE/api/trpc/projects.create?batch=1" \
  -H 'content-type: application/json' \
  --data "{\"0\":{\"json\":{\"orgId\":\"$ORG_ID\",\"name\":\"Dopame Project\"}}}" -o /tmp/proj.json
PROJECT_ID=$(sed -n 's/.*"id":"\([^"]*\)".*/\1/p' /tmp/proj.json | head -1)
echo "project: $PROJECT_ID"; show /tmp/proj.json 200

curl -s -b $JAR -X POST "$BASE/api/trpc/projectApiKeys.create?batch=1" \
  -H 'content-type: application/json' \
  --data "{\"0\":{\"json\":{\"projectId\":\"$PROJECT_ID\",\"note\":\"dopame-e2e\"}}}" -o /tmp/key.json
PK=$(sed -n 's/.*"publicKey":"\([^"]*\)".*/\1/p' /tmp/key.json | head -1)
SK=$(sed -n 's/.*"secretKey":"\([^"]*\)".*/\1/p' /tmp/key.json | head -1)
echo "pk: $PK"; echo "sk: ${SK:0:10}… 长度 ${#SK}"; show /tmp/key.json 260
echo "$PK" > /tmp/pk.txt; echo "$SK" > /tmp/sk.txt

echo "================ 2. 上报一条调用链，界面里能查到"
curl -s -u "$PK:$SK" -X POST "$BASE/api/public/ingestion" -H 'content-type: application/json' \
  --data "{\"batch\":[{\"id\":\"ev-t-$STAMP\",\"type\":\"trace-create\",\"timestamp\":\"$(date -Is)\",\"body\":{\"id\":\"$TRACE\",\"name\":\"dopame-e2e-trace\",\"input\":\"你好\",\"output\":\"世界\",\"tags\":[\"dopame\"]}},{\"id\":\"ev-g-$STAMP\",\"type\":\"generation-create\",\"timestamp\":\"$(date -Is)\",\"body\":{\"id\":\"e2e-gen-$STAMP\",\"traceId\":\"$TRACE\",\"name\":\"e2e-generation\",\"model\":\"gpt-4o-mini\",\"input\":\"你好\",\"output\":\"世界\",\"startTime\":\"$(date -Is)\",\"endTime\":\"$(date -Is)\"}}]}" \
  -o /tmp/ingest.json -w 'ingestion HTTP %{http_code} '
show /tmp/ingest.json 200

i=0
while [ $i -lt 20 ]; do
  curl -s -u "$PK:$SK" "$BASE/api/public/traces?limit=5" -o /tmp/traces.json
  grep -q "$TRACE" /tmp/traces.json && break
  i=$((i + 1)); sleep 3
done
echo "第 $i 次查询命中（每 3 秒一次）"
show /tmp/traces.json 420

echo "================ 3. 建提示词，发布第二个版本"
curl -s -u "$PK:$SK" -X POST "$BASE/api/public/v2/prompts" -H 'content-type: application/json' \
  --data '{"name":"dopame-prompt","type":"text","prompt":"你是一个严谨的助手。","labels":["production"],"config":{},"commitMessage":"v1"}' \
  -o /tmp/p1.json -w 'v1 HTTP %{http_code} '
show /tmp/p1.json 260

curl -s -u "$PK:$SK" -X POST "$BASE/api/public/v2/prompts" -H 'content-type: application/json' \
  --data '{"name":"dopame-prompt","type":"text","prompt":"你是一个严谨、简洁的助手，回答不超过三句。","labels":["production"],"config":{},"commitMessage":"v2 更简洁"}' \
  -o /tmp/p2.json -w 'v2 HTTP %{http_code} '
show /tmp/p2.json 260

curl -s -u "$PK:$SK" "$BASE/api/public/v2/prompts/dopame-prompt?version=1" -o /tmp/p1get.json
echo -n 'version=1: '; show /tmp/p1get.json 300
curl -s -u "$PK:$SK" "$BASE/api/public/v2/prompts/dopame-prompt" -o /tmp/p2get.json
echo -n 'latest: '; show /tmp/p2get.json 300

echo "================ 4. 建数据集 + 给这条 trace 打分"
curl -s -u "$PK:$SK" -X POST "$BASE/api/public/v2/datasets" -H 'content-type: application/json' \
  --data '{"name":"dopame-dataset","description":"Dopame 验证用数据集"}' -o /tmp/ds.json -w 'dataset HTTP %{http_code} '
show /tmp/ds.json 240

curl -s -u "$PK:$SK" -X POST "$BASE/api/public/dataset-items" -H 'content-type: application/json' \
  --data '{"datasetName":"dopame-dataset","input":"今天天气怎么样","expectedOutput":"晴","metadata":{"source":"e2e"}}' \
  -o /tmp/dsi.json -w 'item HTTP %{http_code} '
show /tmp/dsi.json 240

curl -s -u "$PK:$SK" -X POST "$BASE/api/public/scores" -H 'content-type: application/json' \
  --data "{\"traceId\":\"$TRACE\",\"name\":\"quality\",\"value\":0.9,\"dataType\":\"NUMERIC\",\"comment\":\"Dopame e2e\"}" \
  -o /tmp/score.json -w 'score HTTP %{http_code} '
show /tmp/score.json 240

sleep 8
echo -n 'scores（按名字查，ClickHouse 落库要比写入慢一两秒）: '
curl -s -u "$PK:$SK" "$BASE/api/public/scores?name=quality&limit=5" -o /tmp/scores.json
show /tmp/scores.json 320
echo -n 'dataset items: '
curl -s -u "$PK:$SK" "$BASE/api/public/dataset-items?datasetName=dopame-dataset&limit=5" -o /tmp/dsitems.json
show /tmp/dsitems.json 320

echo "================ 结束 pk=$PK"
