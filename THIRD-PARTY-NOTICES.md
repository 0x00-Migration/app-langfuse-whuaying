# 随包第三方程序与许可证

这个应用把 Langfuse 的网页与 worker，以及它需要的四个服务一起装进包里（`runtime/`）。
下面这些是**原样使用、没有改动**的上游产物；各自的许可证跟着程序一起分发，源码地址一并列出。

| 程序 | 版本（程序自报） | 许可证 | 来源 |
| --- | --- | --- | --- |
| Langfuse（web、worker） | 3.172.0 | MIT Expat（`ee/` 下为商业授权，本应用不启用） | https://github.com/langfuse/langfuse |
| PostgreSQL | 17.12 | PostgreSQL License | https://www.postgresql.org/about/licence/ · 二进制取自 npm 包 `@embedded-postgres/linux-x64` |
| ClickHouse | 24.8.14.39 | Apache-2.0 | https://github.com/ClickHouse/ClickHouse |
| Redis | 7.2.11 | BSD-3-Clause | https://github.com/redis/redis · 二进制取自 Alpine 3.21 `community` 仓库 |
| MinIO | RELEASE.2025-10-15T17-29-55Z | AGPL-3.0 | https://github.com/minio/minio · 二进制取自 Homebrew 的社区版 bottle，未修改（只把 ELF 解释器的占位符换成系统装载器） |
| Node.js | 24.15.0 | MIT | https://github.com/nodejs/node · 取自 Langfuse 官方镜像 |
| Prisma CLI 与查询引擎 | 随 Langfuse 3.172.0 | Apache-2.0 | https://github.com/prisma/prisma |
| golang-migrate | 随 Langfuse 3.172.0 | MIT | https://github.com/golang-migrate/migrate |

## 本应用自己的代码

`src/`、`scripts/`、`acde.config.jsonc`、`README.md` 以 MIT Expat 发布（见根目录 `LICENSE`）。
上游源码一行没改（`patches/` 为空），所有适配都在应用层，所以这些改动不涉及上游的授权条款。

## 关于 MinIO 的 AGPL

MinIO 是 AGPL-3.0：随包分发二进制时，需要能让拿到这个应用的人取到对应源码。
这里是**未经修改的上游二进制**，对应源码就是上表里的仓库与 tag（`RELEASE.2025-10-15T17-29-55Z`）；
唯一动过的地方是 ELF 解释器占位符（Homebrew bottle 把 `/lib64/ld-linux-x86-64.so.2` 写成了
`@@HOMEBREW_PREFIX@@/lib/ld.so`，安装时由 brew 替换），这一步在 `scripts/build.mjs` 的
`fixInterpreter()` 里，属于打包适配，不改变程序行为。

## 本应用不启用的部分

- Langfuse 的 `ee/`、`web/src/ee/`、`worker/src/ee/`：企业版功能，按未授权处理，界面里也用不到。
- 任何需要联网的第三方服务：遥测关闭（`TELEMETRY_ENABLED=false`），对象存储用随包的 MinIO，
  数据库、缓存都随包，不往系统里装东西。
