# patches/

本轮迁移**没有改动上游源码**，所以这里是空的。

所有适配都在应用层完成（拉起服务、注入连接串、替代迁移用的 CLI、反向代理、启动页与测试上报页），
原因和位置见 README 的「改了什么」一节。

以后如果确实需要改 Langfuse 本身（比如它写死了路径、或者要新增一个接口），按选手指南的办法做：

1. 在 `upstream/` 指向的源码上改好（构建脚本从 `v3.172.0` 取源码，见 `scripts/build.mjs` 的 `fetchUpstream`）；
2. 把改动导出成一个补丁，一件事一个文件：

   ```sh
   # 在 langfuse 源码目录里
   git diff -- path/to/file > ../../patches/0001-<说清楚这件事>.patch
   ```

3. 在 `scripts/build.mjs` 里、`buildUpstream()` 之前把补丁打上：

   ```js
   for (const patch of readdirSync(join(ROOT, 'patches')).filter((f) => f.endsWith('.patch'))) {
     run('git', ['apply', '--whitespace=nowarn', join(ROOT, 'patches', patch)], { cwd: upstream });
   }
   ```

4. 在 README 的「改了什么」里补一行：改了什么、为什么、对应哪个补丁。
