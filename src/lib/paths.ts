// 打包后后端在 <包>/backend/src/server.js，随包的运行时在 <包>/backend/runtime/
// （acde.config.jsonc 的 backend.files 按原相对路径把它拷进去）。所以这里一律相对后端文件本身
// 找路径，不用 process.cwd()：后端的工作目录是应用的数据目录。
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

export const RUNTIME = join(HERE, '..', 'runtime');
export const DATA = process.env.ACDE_APP_DATA || join(process.cwd(), 'app-data');
export const SOCKETS = process.env.ACDE_APP_SOCKETS || join(DATA, 'sockets');

export const runtime = (...parts: string[]) => join(RUNTIME, ...parts);
export const data = (...parts: string[]) => join(DATA, ...parts);

export const APP = runtime('app');
export const WORKER = runtime('worker');
export const PRISMA_CLI = runtime('prisma', 'build', 'index.js');
export const GOLANG_MIGRATE = runtime('bin', 'migrate');

// 随包的 node 是上游镜像里那一个（musl 版）：它的 ELF 解释器指向 /lib/ld-musl-x86_64.so.1，
// 而应用不能往系统目录里写东西，所以每次都显式用包里的加载器把它跑起来，库路径也指着包里
// 那一份。要跑 node 就用 NODE_ARGV 这个前缀。
const NODE_BIN = runtime('node', 'bin', 'node');
const NODE_LIB = runtime('node', 'lib');

export const NODE_ARGV = [join(NODE_LIB, 'ld-musl-x86_64.so.1'), '--library-path', NODE_LIB, NODE_BIN];

/** 跑一个 node 脚本的完整命令行（命令 + 参数）。 */
export function nodeCommand(script: string, args: string[] = []): { command: string; args: string[] } {
  return { command: NODE_ARGV[0], args: [...NODE_ARGV.slice(1), script, ...args] };
}
