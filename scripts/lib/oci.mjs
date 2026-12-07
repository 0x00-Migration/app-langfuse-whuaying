// 直接从镜像仓库（registry，走 OCI Distribution 的匿名 pull 流程）取一个镜像的某一层文件。
// 这里只用了匿名 token：GHCR 与 Docker Hub 都支持 GET /token?scope=repository:<repo>:pull，
// 拿到的 token 放进 Authorization 就能读 manifest 与 blob（blob 会 307 到签名 URL，必须跟随重定向）。
//
// 之所以走镜像而不是在构建机上源码编译：上游的 linux/amd64 发布产物已经是在 Linux 里编好的，
// 里面带的是 Linux 的原生依赖（Prisma 引擎、libvips 等）。在 Windows/macOS 上编出来的
// standalone 会把宿主平台的原生二进制打进包，装到 Dopame OS 上一跑就崩。
import { createWriteStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { ensureDir, size, untar, clearDir } from './tools.mjs';

const PLATFORM = { os: 'linux', architecture: 'amd64' };

async function getToken(registry, repo) {
  const url = `https://${registry}/token?scope=repository:${repo}:pull&service=${registry}`;
  const response = await fetch(url, { headers: { 'user-agent': 'acdev-build' } });
  // Docker Hub 的 token 端点在 auth.docker.io 上，registry 自身会 404；此时退回 /v2/ 的挑战解析
  if (!response.ok) {
    const probe = await fetch(`https://${registry}/v2/`, { headers: { 'user-agent': 'acdev-build' } });
    const challenge = probe.headers.get('www-authenticate') ?? '';
    const realm = /realm="([^"]+)"/.exec(challenge)?.[1];
    if (!realm) throw new Error(`${registry} 不给匿名 token（${response.status}）`);
    const realmUrl = new URL(realm);
    realmUrl.searchParams.set('scope', `repository:${repo}:pull`);
    realmUrl.searchParams.set('service', realmUrl.searchParams.get('service') ?? registry);
    const second = await fetch(realmUrl, { headers: { 'user-agent': 'acdev-build' } });
    const json = await second.json();
    return json.token ?? json.access_token;
  }
  const json = await response.json();
  return json.token ?? json.access_token;
}

export async function fetchManifest({ registry = 'ghcr.io', repo, tag }) {
  const token = await getToken(registry, repo);
  const accept = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
  ].join(',');
  const response = await fetch(`https://${registry}/v2/${repo}/manifests/${tag}`, {
    headers: { authorization: `Bearer ${token}`, accept, 'user-agent': 'acdev-build' },
  });
  if (!response.ok) throw new Error(`取 ${repo}:${tag} 的 manifest 失败：HTTP ${response.status}`);
  const body = await response.json();

  if (Array.isArray(body.manifests)) {
    const match = body.manifests.find(
      (m) => m.platform?.os === PLATFORM.os && m.platform?.architecture === PLATFORM.architecture,
    );
    if (!match) throw new Error(`${repo}:${tag} 没有 ${PLATFORM.os}/${PLATFORM.architecture} 的清单`);
    return fetchManifestByDigest({ registry, repo, digest: match.digest, token });
  }
  return body;
}

async function fetchManifestByDigest({ registry, repo, digest, token }) {
  const accept = 'application/vnd.docker.distribution.manifest.v2+json,application/vnd.oci.image.manifest.v1+json';
  const response = await fetch(`https://${registry}/v2/${repo}/manifests/${digest}`, {
    headers: { authorization: `Bearer ${token}`, accept, 'user-agent': 'acdev-build' },
  });
  if (!response.ok) throw new Error(`取 ${digest} 的 manifest 失败：HTTP ${response.status}`);
  return response.json();
}

export async function downloadBlob({ registry, repo, digest, dest, token }) {
  if (existsSync(dest) && size(dest) > 0) return dest;
  const response = await fetch(`https://${registry}/v2/${repo}/blobs/${digest}`, {
    headers: { authorization: `Bearer ${token}`, 'user-agent': 'acdev-build' },
    redirect: 'follow',
  });
  if (!response.ok) throw new Error(`下载 blob ${digest} 失败：HTTP ${response.status}`);
  ensureDir(join(dest, '..'));
  await pipeline(Readable.fromWeb(response.body), createWriteStream(dest));
  return dest;
}

// 依层序解开成一个 rootfs（后层覆盖前层）。层里的 .wh. 白障只影响镜像里被删掉的文件，
// 我们要的 /app 与 node 运行时不会被删，解开后顺手把 .wh. 标记文件清掉即可。
export async function extractLayers(layers, dest) {
  clearDir(dest);
  ensureDir(dest);
  for (const layer of layers) untar(layer, dest, { strip: 0, flags: '-xzf' });
  return dest;
}

export async function pullImage({ registry = 'ghcr.io', repo, tag, layerDir }) {
  const token = await getToken(registry, repo);
  const manifest = await fetchManifest({ registry, repo, tag });
  ensureDir(layerDir);
  const files = [];
  for (const layer of manifest.layers) {
    const dest = join(layerDir, `${layer.digest.replace(/^sha256:/, '')}.tgz`);
    await downloadBlob({ registry, repo, digest: layer.digest, dest, token });
    files.push(dest);
  }
  return files;
}
