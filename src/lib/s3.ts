// 只做一件事：给随包的 MinIO 建好 Langfuse 要用的桶。不想为此带一整套 AWS SDK，
// 所以这里手写 S3 的 SigV4 签名（服务端只认这个）。
import { createHash, createHmac } from 'node:crypto';

export type Creds = { accessKey: string; secretKey: string; endpoint: string; region: string };

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const hmac = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest();

function encodeSegment(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function signed(
  creds: Creds,
  method: string,
  path: string,
  query: string,
  payloadHash: string,
): { authorization: string; amzDate: string } {
  const url = new URL(creds.endpoint);
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const headers: Record<string, string> = {
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };

  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((key) => `${key}:${headers[key]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [method, path, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');

  const scope = `${dateStamp}/${creds.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${creds.secretKey}`, dateStamp), creds.region), 's3'),
    'aws4_request',
  );
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    amzDate,
  };
}

export async function ensureBucket(creds: Creds, bucket: string, timeoutMs = 90_000): Promise<void> {
  // MinIO 的健康检查一过就说明进程起来了，但"服务可用"还要再等一会儿：这期间它的 S3 接口
  // 会回 503 XMinioServerNotInitialized。所以这里重试到成功或超时，而不是一上来就判失败。
  const deadline = Date.now() + timeoutMs;
  let last = '未知原因';
  for (;;) {
    try {
      await attemptBucket(creds, bucket);
      return;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
      if (Date.now() > deadline) throw new Error(last);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

async function attemptBucket(creds: Creds, bucket: string): Promise<void> {
  const path = `/${encodeSegment(bucket)}`;

  const head = await fetch(`${creds.endpoint}${path}`, { method: 'HEAD' });
  if (head.status === 200) return;

  const payloadHash = sha256('');
  const { authorization, amzDate } = signed(creds, 'PUT', path, '', payloadHash);
  const res = await fetch(`${creds.endpoint}${path}`, {
    method: 'PUT',
    headers: {
      authorization,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    },
  });

  // 409 = 桶已经在了（HEAD 也可能因为权限回 403，这种情况照样试一次 PUT）
  if (res.ok || res.status === 409) return;

  const body = await res.text().catch(() => '');
  throw new Error(`建 S3 桶 ${bucket} 失败：${res.status} ${body.slice(0, 200)}`);
}
