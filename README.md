# Langfuse for Dopame OS

把 [Langfuse](https://github.com/langfuse/langfuse)（大模型应用可观测平台：调用链、提示词、数据集、评分）
搬进 Dopame OS。网页与 worker 由同一个应用拉起，它要的 PostgreSQL / ClickHouse / Redis / MinIO
**四个服务随包带上**，装好就能用，数据全部留在应用数据目录里，不往系统里装任何东西。

## 原项目

- 地址：https://github.com/langfuse/langfuse
- 版本：`v3.172.0`（`scripts/build.mjs` 里的 `V.langfuse`，取的就是这个标签的发布产物）
- 许可证：MIT Expat（见根目录 `LICENSE`）。`ee/`、`web/src/ee/`、`worker/src/ee/` 下的内容按
  `ee/LICENSE` 授权，本应用**不启用**其中任何需要商业授权的功能。

## 改了什么

**没有改动上游源码（零补丁）。** 网页、worker、两套数据库结构都按上游发布的产物原样使用，
所有适配都在应用层：

| 位置 | 做了什么、为什么 |
| --- | --- |
| `acde.config.jsonc` | 应用形态：`framework: "none"` + `entry: "/"`，窗口的每个请求都由应用后端给出，后端再把它们转给 Langfuse 的网页进程。上游靠 docker-compose 编排六个进程，这里换成"一个应用拉起所有进程" |
| `src/server.ts` | 应用后端：按顺序拉起四个随包服务 → 建库 → 跑两套迁移 → 建 S3 桶 → 拉起网页与 worker；同时给出 `/__test`（测试上报页）、`/__health`、`/__logs`、`/__toolbar.js` |
| `src/lib/process.ts` | 子进程与端口：服务都是前台进程，端口启动时向系统要空闲的；停应用时按进程组退出，不留孤儿进程 |
| `src/lib/exec.ts` | 随包程序的执行位与 `soname` 符号链接：跨文件系统搬运会丢执行位，Windows 上解包会丢 `.so` 的符号链接，启动前都补上（否则是 EACCES 与 "cannot open shared object file"） |
| `src/lib/migrate.ts` | 迁移：和上游 `web/entrypoint.sh` 用同一套工具（prisma CLI 的 `migrate deploy`、golang-migrate 的 `up`），只是把 shell 脚本换成后端直接调命令 |
| `src/lib/s3.ts` | 首次启动给 MinIO 建 `langfuse` 桶（只用 SigV4 的 PUT Bucket，不值得为它带一整套 AWS SDK） |
| `src/lib/proxy.ts` | 把窗口的请求转给网页进程（页面、`/_next` 静态资源、`/api` 接口、登录跳转），并在 HTML 里注入一行工具条脚本 |
| `src/pages/test.ts` | 应用自带的测试上报页，原项目没有（见「新功能」） |
| `scripts/build.mjs` | 构建：取四个服务的 Linux x86_64 可执行文件、Node 运行时，以及 Langfuse 的 web / worker 发布产物，按上游镜像里的布局装进 `runtime/` |

上游源码没改，所以 `patches/` 是空的；以后要改上游，补丁放这里并在 `scripts/build.mjs` 里 `git apply`
（见 `patches/README.md`）。

### 为什么取上游镜像里的产物，而不是在本机构建

Langfuse 的 web 是 Next.js standalone，worker 是 tsc 产物，两者都带着 Linux 原生依赖
（Prisma 查询引擎、libvips、musl 的 node）。在 Windows / macOS 上 `next build` 会把**宿主**的原生
二进制打进包，装到 Dopame OS 上一跑就崩。上游自己发布的 `linux/amd64` 镜像就是"在 Linux 里编好的那一次"，
结构也和它的 Dockerfile 一模一样，所以构建脚本直接取镜像里的 `/app`（`scripts/lib/oci.mjs` 从 ghcr.io
匿名拉层并解开，不需要 Docker）。

### 运行期注入的配置

- `NEXTAUTH_URL=http://acde.local`：页面来源就是窗口的源，登录回调与 CSRF 按这个算
- `DATABASE_URL` / `CLICKHOUSE_URL` / `REDIS_CONNECTION_STRING` / `LANGFUSE_S3_*_ENDPOINT`：
  指向本机随机端口上随包启动的四个服务
- `TELEMETRY_ENABLED=false`：不往 langfuse.com 上报遥测
- `NEXTAUTH_SECRET` / `SALT` / `ENCRYPTION_KEY` / MinIO 口令 / ClickHouse 口令：首次启动随机生成，
  存进应用数据目录的 `config.json`（权限 600），之后每次都用这一份（ClickHouse 的口令同时写进
  它自己的 `config.xml`；留空是不行的，Langfuse 会把空字符串当成"没设置"直接拒启动）
- `PRISMA_QUERY_ENGINE_LIBRARY` / `PRISMA_SCHEMA_ENGINE_BINARY`：把 Prisma 的引擎指死到
  `runtime/engines/` 下的两份 musl 产物（运行期跑的是 musl 的 node 装在 glibc 系统上，
  让它自己按平台猜会猜错）

## 服务

全部**随包带上**，现场不需要装任何东西：

| 服务 | 版本（程序自报） | 怎么跑、怎么连 |
| --- | --- | --- |
| PostgreSQL | 17.12（`@embedded-postgres/linux-x64` 的原生包） | 后端直接跑 `postgres` 前台进程，只绑 `127.0.0.1`、端口启动时取空闲的；首次启动 `initdb` 到应用数据目录。ICU 的 `soname` 链接由 `ensureExecutables()` 补 |
| ClickHouse | 24.8.14.39（官方 static 包） | `clickhouse server --config-file=<数据目录>/clickhouse/config.xml`；HTTP 与 TCP 两个端口都只绑 `127.0.0.1`，`default` 用户的口令是首次启动随机生成的 |
| Redis | 7.2.11（Alpine 包，musl） | 用随包的 musl 加载器启动，只绑 `127.0.0.1`，不开 AOF/RDB（数据都在 Postgres / ClickHouse 里，缓存丢了不影响正确性） |
| MinIO | RELEASE.2025-10-15T17-29-55Z（Homebrew 的社区版 bottle） | `minio server <数据目录>/minio --address 127.0.0.1:<空端口>`，控制台关闭；首次启动建 `langfuse` 桶 |
| Node.js | 24.15.0（上游镜像自带，musl） | 跑网页（`web/server.js`）和 worker（`worker/dist/index.js`），用 `runtime/node/lib/ld-musl-x86_64.so.1` 启动 |

- 网页和 worker 由**同一个应用后端**拉起，关窗口 / 停应用时整个进程组一起退出；
  它们半路意外退出时后端会自己把它们拉起来（最多 3 次，见「新功能」第 3 条）。
- 数据目录：`$ACDE_APP_DATA`（Postgres 数据、ClickHouse 数据、MinIO 数据、`config.json`、`logs/`），
  不往安装目录写任何东西。
- 首次启动要初始化（`initdb` + 391 份 PostgreSQL 迁移 + 34 份 ClickHouse 迁移），
  硬件加速的客户机上约 40 秒到 1 分钟，之后是秒级；纯软件模拟（TCG）的客户机慢一个数量级，
  实测 396 秒 / 352 秒（见「验证记录」）。启动进度在窗口上逐条显示，
  也可以直接看 `/__health` 或 `/__logs`。
- 随包的第三方程序与各自许可证见 `THIRD-PARTY-NOTICES.md`。

## 怎么构建、怎么装

```bash
node scripts/build.mjs     # 把 runtime/ 拉齐（四个服务 + node + web + worker），约 2.4 GB
acdev build                # 打包成 .acde/
acdev install              # 装进 Dopame OS
```

`framework` 是 `"none"`（原因见下一节），所以 acdev **不会**替我们跑构建脚本：打包前必须先
`node scripts/build.mjs`。`.github/workflows/check.yml` 就是按这个顺序跑的。

### 不许悄悄换依赖 / 换版本

`node scripts/guard-deps.mjs`（CI 第一步，几秒）会核对四件事：

- `package.json` 没有 `dependencies`，`devDependencies` 只有 `@acde/api`（`file:./.acde-sdk`），
  版本里不许出现 `^` / `~` / `*` / `latest`，包管理器钉成 `bun@x.y.z`；
- `scripts/build.mjs` 里 `const V` 的十个 pin（Langfuse、Node、ClickHouse、PostgreSQL、Alpine、
  Redis、pnpm、MinIO 及其 bottle 地址与 sha256）与 `scripts/pinned-versions.json` 快照一一对应；
- CI 的 `ACDEV_VERSION` 是精确版本、`bun install` 带 `--frozen-lockfile`；
- 仓库里没有把 `runtime/`、`.acde/` 的产物提交进来。

真要升级，必须同时 `node scripts/guard-deps.mjs --update` 并在 README 里写清为什么 ——
这样版本变动在 diff 里就藏不住（快照文件会跟着变），也不会出现"本地能跑、CI 打出来的包是另一版"。

为什么是 `framework: "none"`：`script` / `next` 两条路都会在**构建机**上跑框架构建并把产物当静态站点，
而这个应用的页面来自后端（后端要按启动进度决定给什么），并且 web 的产物不能在非 Linux 上现编。

## 核心功能怎么验

1. **注册登录并建项目，拿到密钥**
   打开应用 → 启动进度页变成 Langfuse → `Sign up` 填邮箱 / 姓名 / 密码（至少 8 位）→ 建 Organization
   （随便起名）→ 建 Project → 左边 `Settings → Project → API Keys`，能看到 `pk-lf-…` / `sk-lf-…`。
2. **从测试页上报一条调用链，界面里出现**
   点右下角工具条的「测试上报」→ 填上刚拿到的 Public Key / Secret Key → 「上报一条调用链」→
   先显示 `HTTP 207 · 已上报，正在等它入库…`，几秒后变成 `HTTP 207 · 已上报，并且已经入库` →
   点「← 回到 Langfuse」→ 左边 `Tracing → Traces`，最上面就是刚上报的那条（名字默认
   `acde-smoke-test`），点开能看到里面的 generation 与输入输出（走的是公开接口
   `/api/public/ingestion`，和 SDK 同一条路；入库确认读的是 `/api/public/traces/<id>`）。
3. **新建提示词并发布第二个版本**
   `Prompts → New prompt` → 名字 `welcome`、类型 Text、内容随便写 → Create → 打开 `welcome` →
   `New version` → 改内容 → Save：版本号变成 2，`Versions` 下拉里能选 v1 / v2。
4. **建数据集并给一条追踪打分**
   `Datasets → New dataset` → 名字 `dopame-dataset` → Create → 加一条 dataset item（input / output 随便填）→
   回到 `Tracing → Traces` 打开第 2 步那条 trace → 右上 `Annotate`（或 `Add score`）→ 名字 `quality`、
   值 `0.9` → Save：trace 的 Scores 里出现这条打分。

## 新功能

1. **测试上报页**（`src/pages/test.ts`，右下角工具条的「测试上报」）
   原项目的 Quickstart 只给代码片段，没有能在应用里直接点的页面。这一页填上 Key 就能按公开接口
   上报一条 trace + 一个 generation（可选带一个评分），并显示 HTTP 状态、trace id 和服务端回应，
   用来验证"上报 → 界面里出现"。上报成功后会继续用公开接口轮询这条 trace（最多 30 秒），
   确认它**真的入库**了才显示"已经入库"——因为 `207` 只代表收下了，worker 还没写进 ClickHouse 时
   切回界面是看不到的，这一点最容易被当成失败。清空按钮会清掉本机存的 Key。
2. **运行状态页与日志入口**（`src/pages/status.ts`、`src/server.ts` 的 `/__logs`）
   首次启动要初始化数据库，原项目是命令行等日志。这里把每一步（启动 PostgreSQL、跑迁移、启动网页…）
   逐条显示在窗口上，失败时把错误原文和最后几行日志摆在页面上；`/__logs` 能一次看到四个服务 +
   web + worker 的日志尾巴，不用去翻应用数据目录。
3. **网页与 worker 的进程守护**（`src/server.ts` 的 `supervise()`）
   这两个进程不持有数据（数据在 Postgres / ClickHouse / S3 里），所以半路退出重启是安全的。
   后端盯着它们的退出：意外退出就按 1.5 秒、3 秒、4.5 秒退避重启，最多 3 次；再退才把状态置为
   `error` 并在页面上说明"连续退出、已停止自动重启、日志见 `/__logs`"。
   实测把这个网页进程 `kill -9` 之后，应用自己把它拉回来了（`/` 重新 200），不用重开窗口。
4. **一键诊断包**（`/__diagnostics`，右下角工具条的「诊断」）
   出问题时不用让人去翻应用数据目录：这个地址直接下一个 `langfuse-diagnostics.json`，里面有
   当时的状态与阶段、四个服务和网页的端口、每个服务日志的最后 120 行、Node 版本，以及
   `config.json` 里各项的名字和长度——**密钥只留长度、内容全部打码**（`*** 已隐藏（36 字符）`），
   能判断"有没有被改过、长度对不对"，但拿不到值。日志页底部也会指到这个地址。

## 总管

### 总管能调用：动作 → 核心任务 → 测试数据 → 预期结果

三条动作声明在 `acde.config.jsonc` 的 `actions`，处理函数在 `src/pages/toolbar.ts` 注册
（随 `/__toolbar.js` 注入每个页面，用的是 Langfuse 自己的公开接口，和 SDK 同一条路）。

| 动作 | 对应哪项核心任务 | 测试数据 | 预期结果 | 删改数据 |
| --- | --- | --- | --- | --- |
| `get_status` | 启动可见性（上面四条功能的前置：判断能不能开始操作） | 无参数 | `{"state":"ready","stage":"…","ports":{"postgres":…,"clickhouse":…,"redis":…,"minio":…,"web":…},"error":null}`。还在装库时 `state:"starting"`；起不来时 `state:"error"` 且 `error` 是原文 | 只读 |
| `report_trace` | ② 上报一条调用链，并在界面里出现 | `{"publicKey":"pk-lf-…","secretKey":"sk-lf-…","name":"agent-smoke","input":"你好","output":"世界","score":0.9}` | 返回 `{"traceId":"<uuid>","httpStatus":207,"response":"…"}`；用这个 id 请求 `/api/public/traces/<traceId>` 能查到 `name: agent-smoke`、`input: 你好`。带 `score` 时 `/api/public/scores?name=agent-score` 多一条 `value: 0.9` | 只新增 trace / score，不改已有数据 |
| `open_test_page` | ② 的前台入口（人点的那条路） | 无参数 | 窗口跳到 `/__test`，出现「测试上报」表单（Public key / Secret key / 名字 / 输入 / 输出 / 模型 / 附带的评分 / 上报一条调用链） | 不写数据 |

`get_status` 是 `readOnly: true`；另外两条会写数据，`report_trace` 只往上加，不删不改。

**这两条写动作是怎么验的**：`report_trace` 内部发的就是 `POST /api/public/ingestion`（207）和
`POST /api/public/scores`，这条路径在客户机里由 `scripts/dev/e2e-all.sh` 用同样的参数跑过
（见「验证记录」第 ② ④ 行，返回的 trace 能在 `/api/public/traces` 查到）。
唯一没在 Dopame OS 之外跑过的部分是 `acde:actions` 的注册与调用本身——它依赖 acdev 的
app 运行时，只能在装好的应用里由总管触发，开发机侧的 QEMU 客户机没有那条通道。

### 总管能操作：控件名字与操作路径

测试上报页（`/__test`）是手写原生表单，每个输入框都有 `label` 关联，读屏/语义树里拿到的就是
label 文本：

| 页面 | 控件（语义树里的名字） | 怎么用 |
| --- | --- | --- |
| `/__test` | 文本框 `Public key`、`Secret key` | 填入项目密钥（`Settings → Project → API Keys`） |
| `/__test` | 文本框 `名字`（默认 `acde-smoke-test`）、`输入`、`输出`、`模型`（默认 `gpt-4o-mini`） | 不改也能直接上报 |
| `/__test` | 下拉框 `附带的评分`（`不评分` / `1（好）` / `0.5` / `0（差）`） | 选一项就多打一个分 |
| `/__test` | 按钮 `上报一条调用链` | 点了之后结果区（`role="status"`）先显示「HTTP 207 · 已上报，正在等它入库…」，入库后变「…并且已经入库」 |
| `/__test` | 按钮 `清空密钥`、链接 `← 回到 Langfuse` | 清本机存的 Key / 回主界面 |
| 任意页 | 右下角按钮 `测试上报`、`日志`、`诊断` | 打开测试页 / 看服务日志 / 下载诊断信息（密钥已打码） |

Langfuse 本体是 Radix UI，按钮、输入框、列表项都有可读名字与 role；主路径是
`Sign up` → `Create organization` → `Create project` → 左侧 `Settings` / `Tracing` / `Prompts` / `Datasets`。

## AI 工具

- 迁移、构建脚本与首版 README 由 WorkBuddy（Claude）完成；2026-12-07 的复核、进程守护、
  测试页入库确认、e2e 判定化与第三方许可证清单由豆包（Doubao）接力补上。
- 随包程序的排错全部在 Dopame OS 客户机里实测出来的（见「验证记录」），没有凭文档猜的部分。

## 验证记录

验证环境：`acdev 1.2.3-ces.2` + Dopame OS 客户机（`Dopame 7.3.5-1-ackernel`，x86_64，4 核 / 8 GB）。
这一步是必须的：随包的全是 **Linux x86_64** 程序，Windows 开发机上只能构建、不能运行。

2026-12-10：主办方把 `ces-adapt` 合进了这个仓库，CI 改用 **`acdev 1.2.3-ces.7`**（CES 分发源
`https://dl.0x00.community/ces/acdev`）。同一份代码在 ces.7 上从零 `acdev check` / `acdev build` 通过，
包完整性断言也过（见 CI）；本机客户机里的功能验证是用 ces.2 打的包做的，两个 CLI 的产物没有逐字节比对过。

本轮（2026-12-07）复核用的是 QEMU 11.1 **纯软件模拟（TCG）**：这台开发机的 WHPX 拿不到 AVX2，
`acdev vm start` 直接拒绝，所以延续了手工起 QEMU + 串口/QGA 登录客户机的做法。代价是 CPU 密集的
操作慢 5–10 倍，所以下表的启动耗时按环境分开写，别把它当成应用自身的性能。

验证方式：把打好的包整棵推到客户机，用包里自带的 musl 加载器起后端（`scripts/dev/serve-http.mjs`
干的就是 acdev 运行时干的事：把窗口的请求交给后端的 `fetch`），再用 `scripts/dev/e2e-all.sh`
把四条核心功能从头走一遍。这个脚本现在**自己判定**：每项打 PASS/FAIL，全过退出码 0，
有一项不过退出码 1（可以直接进 CI，也可以当验收现场的自检）。

| 检查 | 实测结果（2026-12-07，QEMU TCG） |
| --- | --- |
| 四个随包程序能不能执行 | `postgres --version` → 17.12；`clickhouse --version` → 24.8.14.39；`redis-server --version` → 7.2.11；`minio --version` → RELEASE.2025-10-15T17-29-55Z（AGPLv3）；`bin/migrate -version` → dev；`node -v` → v24.15.0 |
| 四个服务能不能起来 | PostgreSQL / ClickHouse / Redis / MinIO 依次就绪，都只监听 `127.0.0.1` 上的随机端口 |
| 全新安装首次启动 | **396 秒**到 `ready`（`initdb` + 391 份 PostgreSQL 迁移 + 34 份 ClickHouse 迁移 + 建 S3 桶 + 网页 + worker）；同一数据目录第二次 **352 秒**。上一次在硬件加速的客户机上记的是 42 秒 / 8 秒，差距来自纯软件模拟 |
| 网页 | `/` → 200，HTML 里注入了 `/__toolbar.js`；`/api/public/health?failIfDatabaseUnavailable=true` → `{"status":"OK","version":"3.172.0"}` |
| ① 注册 / 登录 / 建项目 / 拿密钥 | `signup` → 200 `{"message":"User created"}`（第二次跑是 "已存在，直接用"）；`login` → 200（NextAuth session 里有 user id）；`organizations.create` → OWNER；`projects.create` → 项目 id；`projectApiKeys.create` → `pk-lf-92a336c3-…` / `sk-lf-…`（42 字符） |
| ② 上报调用链并查得到 | `/api/public/ingestion` → **207**（trace + generation 两条）；`/api/public/traces` 第 2 次轮询命中，返回里 `input:你好 / output:世界 / tags:[dopame]` |
| ③ 提示词两个版本 | `POST /api/public/v2/prompts` 两次 → 201，`version:1` 与 `version:2`；`?version=1` 取回 v1 原文，不带版本参数取回 v2（"不超过三句"） |
| ④ 数据集 + 打分 | `POST /api/public/v2/datasets` → 200；`POST /api/public/dataset-items` → 200；`POST /api/public/scores` → 200；`GET /api/public/scores?name=quality` **第 2 次轮询**命中 `value:0.9`；`GET /api/public/dataset-items?datasetName=dopame-dataset` 命中 1 条 |
| 进程守护 | `kill -9` 掉网页进程 → 日志出现 `[守护] Langfuse 网页 意外退出（退出码 null）…`，后端自动重启，`/` 从 502 回到 **200**，窗口不用重开 |
| 重复验证（数据不丢） | 同一个 `/tmp/lfdata` 停掉再起、再跑一遍 `e2e-all.sh`：**22 项全 PASS、0 FAIL**，老账号、老项目、老 trace 都还在 |
| 打包 | `node scripts/build.mjs` → `runtime/` **2286 MB**；`acdev build` 本轮增量 **319 秒**（时间几乎全花在把 2.3 GB 的 runtime 搬进 `.acde/`，首次 529 秒）；`acdev check --platform linux` 通过 |

### 4 GiB 内存上限下的实测（2026-12-10）

官方评测镜像是 `acdes-app-memory-4g`，应用的整棵进程树要活在 **4 GiB** 里。这一条以前没验过，
所以在本机客户机上用 cgroup v2 把限额压到 4 GiB（`memory.max=4294967296`、`memory.swap.max=0`、
`memory.oom.group=1`），进程树整个挂在里面重跑了一遍：

| 检查 | 结果（QEMU TCG，4 GiB 上限） |
| --- | --- |
| 全新数据目录首次启动 | **420 秒**到 `ready`（8 GB 下是 396 秒，都在纯软件模拟的噪声里）；期间无重启、无降级 |
| 启动阶段内存峰值 | **1.39 GiB**（`memory.peak` = 1,453,273,088 B），离 4 GiB 上限还有 2.6 GiB |
| 四条核心功能 + 打分 + 数据集 + 诊断包 | `e2e-all.sh` **27 项全 PASS、0 FAIL**（当时是 22 项；加诊断包那节后复跑 27 项全过，trace `e2e-trace-223758`，pk `pk-lf-5523ceec-…`） |
| 跑完 e2e 的内存峰值 | **2.03 GiB**（2,179,227,648 B）——ClickHouse 查询 + 网页渲染都算在里面的最坏值 |
| OOM | `memory.events` 里 `oom 0`、`oom_kill 0`、`max 0`，全程没有一次撞上限 |

结论：**四个服务 + 网页 + worker 在 4 GiB 里跑得下，而且还有一半余量**。清单里因此没有写 `heapMb`
（不写＝默认 1 GiB 堆、沙箱上限 4 GiB，正是评测环境给的那个数）。

纯软件模拟的客户机上 worker 会打一串 `ioredis ... Socket timeout ... 30000ms`（CPU 被迁移和
ClickHouse 抢走，Redis 回包超过 30 秒），任务会自己重试，e2e 仍然全过；这不是内存上限引起的，
硬件加速的客户机上没有出现。

### 本轮（2026-12-07）补了什么

- **进程守护**：网页 / worker 半路退出自动重启（最多 3 次，退避 1.5 / 3 / 4.5 秒），连退才置 `error`。
- **测试上报页会等入库**：`207` 之后继续轮询 `/api/public/traces/<id>`，确认能查到才说"已经入库"。
- **`scripts/dev/e2e-all.sh` 改成可判定**：22 项检查逐条 PASS/FAIL（后来加诊断包那节变成 27 项），全是轮询而不是睡固定秒数
  （慢机器上"还没写完"不再被当成"功能坏了"），全过退出码 0。
- **构建脚本的 MinIO 解包修复**：bottle 里的 `minio` 是只读的 0555，`fixInterpreter()` 写回前先放开写权限。
- **`THIRD-PARTY-NOTICES.md`**：随包六个程序 + 两个工具链的版本、许可证、来源，以及 MinIO 的 AGPL 说明。

### 在客户机里实测出来的几个坑（都已修）

这些问题在 Windows 开发机上看不出来，只有把包装到 Dopame OS 上跑才会现形：

1. **Set-Cookie 多条会被折成一行**：代理用 `for...of upstream.headers` 搬响应头时，多条 `Set-Cookie`
   会被合并成逗号分隔的一行，客户端只认第一条。NextAuth 登录一次要下 `csrf-token` 和 `callback-url`
   两个 cookie，丢了就反复登不上（表现为 `signin?csrf=true`）。改成 `headers.getSetCookie()` 逐条搬。
2. **代理不能流式转发请求体**：上游（Next）在 401/404 时会先回响应再关连接，边写边转发会让
   `fetch` 直接抛 `fetch failed`，外面看到的是 502 而不是真正的 401。改成先读完请求体（回环上
   不值得省这点内存）再转发，并重算 `content-length`。
3. **ClickHouse 的密码不能留空**：Langfuse 读环境变量时把空字符串当成"没设置"，
   `CLICKHOUSE_PASSWORD=""` 会让网页起不来（`ZodError: expected string, received undefined`）。
   现在首次启动生成随机密码写进 `config.json`，同时写进 ClickHouse 自己的 `config.xml`。
4. **Prisma 的 schema-engine 是 musl 程序**：它的 ELF 解释器是 `/lib/ld-musl-x86_64.so.1`，
   glibc 的 Dopame OS 上没有这个文件，直接 spawn 就是 ENOENT。现在在数据目录里生成一个 sh 包装，
   用包里的 musl 加载器把它跑起来（`PRISMA_SCHEMA_ENGINE_BINARY` 指向这个包装）。
5. **强杀之后 `postmaster.pid` 会让下一次启动失败**：启动前检查里面那个 pid 还在不在，
   不在就清掉（顺带解决了"崩溃一次就再也起不来"）。
6. **BSdtar 打的 tar 会把符号链接弄坏**：Windows 自带的 `tar.exe` 给别人打出来的链接带着
   `LIBARCHIVE.symlinktype` 扩展头，客户机的 GNU tar 不认，pnpm 那几千个链接整片消失
   （`Cannot find module '@next/env'`）。开发用的推包脚本因此改用 GNU tar —— 这一条只影响
   `scripts/dev/` 下的验证工具，不影响交付物。
7. **MinIO 必须是社区版那个 bottle**（2026-12-10 踩到）：为了绕过 ghcr 的慢下载，曾经拿一个旧包里
   265 MB 的 `minio` 顶上，结果它建桶时回 `403 AccessDenied: No license is installed ...
   'mc license update'`——那是要授权的商业版。现在随包的是 Homebrew bottle 里 **107 MB** 的社区版
   （`RELEASE.2025-10-15T17-29-55Z`），`minio --version` 正常、建桶正常。CI 里加了一步"六个随包
   程序都在不在"，就是为了让这种东西在打包阶段而不是验收现场暴露。

### 本轮（2026-12-10）补了什么

- **README 里补上「动作 → 核心任务 → 测试数据 → 预期结果」**（见「总管」一节），以及测试上报页的
  控件名字与操作路径。
- **CI 增加包完整性断言**：`acdev build` 之后逐个检查 PostgreSQL / ClickHouse / MinIO / Redis /
  Node / web 的 `server.js` / worker 的 `dist/index.js` 在不在，缺一个就 `::error::` 失败退出。
- **网页就绪等待可配置**：默认仍是 180 秒，慢十倍的纯软件模拟机器上可以用 `ACDE_WEB_READY_MS`
  临时放宽（本次 4 GiB 实测用到）。默认行为没变。
- **4 GiB 上限实测**：见上面那张表。


## 已知问题

- **包很大**（`runtime/` 约 2.3 GB = 2286 MB）：worker 的 `node_modules` 903 MB、ClickHouse 单文件 487 MB、
  Langfuse 的 web 产物 442 MB、MinIO 107 MB、Node 运行时 129 MB、Prisma CLI 118 MB。这是"四个服务 +
  网页 + worker 都随包"的直接代价，`acdev build` 会据此打一条 `backend is 2286 MB` 的警告。
- **首次启动耗时看客户机有没有硬件加速**：硬件加速约 40 秒–1 分钟，之后是秒级；
  纯软件模拟（TCG）实测 396 秒 / 352 秒，压在 4 GiB 上限里是 420 秒。期间窗口一直在显示进度，不是卡死。
- **在 Windows 上构建会把执行位弄丢**：交付物应当在 Linux（CI）上构建；万一拿 Windows 上的
  `.acde/` 去装，后端启动时会 `chmod` 补齐（`src/lib/exec.ts`），但如果连"用来起后端的 musl 加载器"
  都没有执行位，它自己就跑不起来——开发用的推包脚本因此要手工 `chmod 755` 一遍。
- **MinIO 只能从 Homebrew 的 bottle 取**：MinIO 从 2026 年起只发商业版（AIStor），`dl.min.io` 上的社区版
  二进制全部 410，而 AIStor 不带 license 会拒绝所有 S3 请求（实测 `403 AccessDenied. No license is installed`）。
  构建脚本因此取 Homebrew 的社区版 bottle：地址写死成 ghcr 上按内容哈希的 blob（`scripts/build.mjs` 的
  `V.minioBottle` / `V.minioSha256`，下载后校验 sha256），不走 formulae.brew.sh 的 API。
  这条链路慢（实测几十 KB/s），所以用 `curl` 断点续传 + 8 次重试 —— 早先走 `fetch` 时断一次就
  抛 `terminated`，在 CI 上表现为一句没有上下文的 exit code 1。冷启动构建请留足时间。
- **不传 AVX2 的宿主上跑不动**：Dopame 内核要求 x86-64-v3。开发机是 Windows 10 + WHPX，客户机
  拿不到 AVX2（`acdev vm start` 直接拒绝），所以本次验证是手工起 QEMU、用串口登录客户机做的；
  `acdev vm provision/push` 那套流程没有走通。顺带一个发现：这个 CPU 下 **Dragonfly 起不来**
  （`An attempt to execute an instruction failed`），所以随包的是真 Redis。
- **媒体直传会被 CSP 拦住**：`LANGFUSE_S3_MEDIA_UPLOAD_*` 指向 `http://127.0.0.1:<随机端口>`，而上游
  `next.config.mjs` 的 CSP 在**构建时**就固定了允许的 connect-src，里面没有这个端口，
  所以"在 Dataset 里挂图片/音频"这类浏览器直传会被拦；trace / span / score / prompt / dataset
  这些核心功能不走这条路径。
- **没有 `acdev test` 形态的 e2e**：`acdev test` 要在 acdev 运行时里跑起这四个服务，只有 Dopame OS
  上才成立，而客户机这边的 acdev 通道没走通（见上一条）。仓库里带的是客户机里实测过的
  `scripts/dev/e2e-all.sh`：逐项 PASS/FAIL、退出码可判定，验收现场可以直接当自检脚本用。
- 上游 `ee/`（企业版）目录不在产物里被启用，相关界面按未授权处理。
