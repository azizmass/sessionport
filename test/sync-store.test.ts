import { createHash, createHmac } from 'crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, readBody as readLimited, signV4 } from '../src/sync/store.js';

const ENV = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'GCS_ACCESS_KEY_ID',
  'GCS_SECRET_ACCESS_KEY',
  'SESSIONPORT_TOKEN',
];
const savedEnv = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
const realFetch = globalThis.fetch;
let servers: Server[] = [];

beforeEach(() => ENV.forEach((name) => delete process.env[name]));
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  servers.forEach((server) => server.close());
  servers = [];
});

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html
// "Examples: Signature Calculations"
describe('signV4 against the published S3 examples', () => {
  const credentials = {
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  };
  const host = 'https://examplebucket.s3.amazonaws.com';

  it.each([
    {
      name: 'GET object',
      request: { method: 'GET' as const, url: new URL(`${host}/test.txt`), headers: { range: 'bytes=0-9' } },
      signedHeaders: 'host;range;x-amz-content-sha256;x-amz-date',
      signature: 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    },
    {
      name: 'PUT object',
      request: {
        method: 'PUT' as const,
        url: new URL(`${host}/test$file.text`),
        headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
        body: Buffer.from('Welcome to Amazon S3.'),
      },
      signedHeaders: 'date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class',
      signature: '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd',
    },
    {
      name: 'list objects',
      request: { method: 'GET' as const, url: new URL(`${host}/?max-keys=2&prefix=J`) },
      signedHeaders: 'host;x-amz-content-sha256;x-amz-date',
      signature: '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7',
    },
  ])('$name', ({ request, signedHeaders, signature }) => {
    const headers = signV4(request, credentials, 'us-east-1', new Date('2013-05-24T00:00:00Z'));
    expect(headers.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`
    );
  });
});

/** Minimal S3: verifies the signature from the raw request, without using the code under test. */
async function fakeS3(expected: { secret: string; region: string; token?: string; pageSize?: number }) {
  const objects = new Map<string, Buffer>();
  const seen: string[] = [];
  const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
  const mac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();
  const escapeXml = (text: string) =>
    text.replace(/[&<>"'\x00-\x1f]/g, (c) => (c === '&' ? '&amp;' : `&#${c.charCodeAt(0)};`));

  const url = await serve(async (req, res) => {
    const body = await readBody(req);
    seen.push(req.url!);
    const fail = (status: number, code: string) =>
      res.writeHead(status).end(`<Error><Code>${code}</Code><Message>LONG BODY</Message></Error>`);

    const auth = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(.+), SignedHeaders=(.+), Signature=(\w+)$/.exec(
      req.headers.authorization ?? ''
    );
    if (!auth) return fail(403, 'AccessDenied');
    const [, , scope, names, signature] = auth;
    const amzDate = String(req.headers['x-amz-date']);
    const day = amzDate.slice(0, 8);
    // The client must send the path and query already in canonical form.
    const [path, query = ''] = req.url!.split('?');
    const canonical =
      `${req.method}\n${path}\n${query.split('&').sort().join('&')}\n` +
      names.split(';').map((name) => `${name}:${req.headers[name]}\n`).join('') +
      `\n${names}\n${hash(body)}`;
    const key = mac(mac(mac(mac(`AWS4${expected.secret}`, day), expected.region), 's3'), 'aws4_request');
    const wanted = mac(key, `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${hash(canonical)}`).toString('hex');
    if (
      signature !== wanted ||
      scope !== `${day}/${expected.region}/s3/aws4_request` ||
      !names.split(';').includes('host') ||
      req.headers['x-amz-content-sha256'] !== hash(body) ||
      /[^\w\-.~%/]/.test(path) ||
      /[^\w\-.~%=&]/.test(query)
    ) {
      return fail(403, 'SignatureDoesNotMatch');
    }
    if (req.headers['x-amz-security-token'] !== expected.token) return fail(403, 'InvalidToken');

    const [, bucket, ...rest] = path.split('/');
    if (bucket !== 'my-bucket') return fail(404, 'NoSuchBucket');
    const name = decodeURIComponent(rest.join('/'));
    if (req.method === 'PUT') {
      objects.set(name, body);
      return res.end();
    }
    if (name) {
      const found = objects.get(name);
      return found ? res.end(found) : fail(404, 'NoSuchKey');
    }
    const params = new URLSearchParams(query);
    const matching = [...objects.keys()].sort().filter((k) => k.startsWith(params.get('prefix')!));
    const start = Number((params.get('continuation-token') ?? 't&/+=0').slice(5));
    const end = start + (expected.pageSize ?? 1000);
    const more = end < matching.length;
    res.end(
      `<?xml version="1.0"?><ListBucketResult><IsTruncated>${more}</IsTruncated>` +
        matching.slice(start, end).map((k) => `<Contents><Key>${escapeXml(k)}</Key></Contents>`).join('') +
        (more ? `<NextContinuationToken>${escapeXml(`t&/+=${end}`)}</NextContinuationToken>` : '') +
        `</ListBucketResult>`
    );
  });
  return { url, objects, seen };
}

describe('s3:// and gs://', () => {
  const awsEnv = () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKID';
    process.env.AWS_SECRET_ACCESS_KEY = 'top/secret+key';
  };

  it('round-trips with a special-character prefix, pagination and a session token', async () => {
    awsEnv();
    process.env.AWS_SESSION_TOKEN = 'session/token==';
    process.env.AWS_REGION = 'eu-west-3';
    const s3 = await fakeS3({ secret: 'top/secret+key', region: 'eu-west-3', token: 'session/token==', pageSize: 2 });
    const prefix = `my team/é&<b>"'+%20 (1)!*$@:=,;~\n日本/x`;
    const store = openStore(`s3://my-bucket/${prefix}/`, { s3Endpoint: `${s3.url}/` });

    expect(await store.get('manifests/a0.json')).toBeUndefined();
    expect(await store.list('manifests/')).toEqual([]);
    const data = Buffer.from([0, 255, 10, 13]);
    const keys = [0, 1, 2, 3, 4].map((i) => `manifests/a${i}.json`);
    for (const key of keys) await store.put(key, data);
    await store.put('objects/1-2-3', Buffer.alloc(0));

    expect([...s3.objects.keys()]).toContain(`${prefix}/manifests/a0.json`);
    expect(await store.get('manifests/a0.json')).toEqual(data);
    expect(await store.get('objects/1-2-3')).toEqual(Buffer.alloc(0));
    expect(await store.list('manifests/')).toEqual(keys);
    expect(await store.list('objects/')).toEqual(['objects/1-2-3']);
  });

  it('works at the bucket root and with GCS keys', async () => {
    process.env.GCS_ACCESS_KEY_ID = 'GOOGID';
    process.env.GCS_SECRET_ACCESS_KEY = 'gcs-secret';
    const s3 = await fakeS3({ secret: 'gcs-secret', region: 'auto' });
    const store = openStore('gs://my-bucket', { s3Endpoint: s3.url });
    await store.put('manifests/a.json', Buffer.from('x'));
    expect([...s3.objects.keys()]).toEqual(['manifests/a.json']);
    expect(await store.list('manifests/')).toEqual(['manifests/a.json']);
  });

  it('reports 403 once, by status and code, without secrets or the body', async () => {
    awsEnv();
    const s3 = await fakeS3({ secret: 'another secret', region: 'us-east-1' });
    const error = await openStore('s3://my-bucket/p', { s3Endpoint: s3.url })
      .get('objects/1')
      .catch((e: Error) => e);
    expect(String(error)).toContain('HTTP 403 (SignatureDoesNotMatch)');
    expect(String(error)).not.toMatch(/AKID|top\/secret|LONG BODY/);
    expect(s3.seen).toHaveLength(1);
  });

  it('does not mistake a missing bucket for a missing object', async () => {
    awsEnv();
    const s3 = await fakeS3({ secret: 'top/secret+key', region: 'us-east-1' });
    const store = openStore('s3://other-bucket', { s3Endpoint: s3.url });
    await expect(store.get('objects/1')).rejects.toThrow('HTTP 404 (NoSuchBucket)');
  });

  it('ignores listed keys outside the prefix and refuses broken lists', async () => {
    awsEnv();
    let body =
      '<ListBucketResult><IsTruncated>false</IsTruncated>' +
      ['p/manifests/ok.json', 'q/manifests/a.json', 'p/manifests/../objects/x', 'p/objects/x', 'p/manifests/']
        .map((key) => `<Contents><Key>${key}</Key></Contents>`)
        .join('') +
      '</ListBucketResult>';
    const url = await serve((_, res) => res.end(body));
    const store = openStore('s3://my-bucket/p', { s3Endpoint: url });
    expect(await store.list('manifests/')).toEqual(['manifests/ok.json']);
    body = '<html>captive portal</html>';
    await expect(store.list('manifests/')).rejects.toThrow('did not return an S3 object list');
    body = '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>';
    await expect(store.list('manifests/')).rejects.toThrow('incomplete');
    body =
      '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t</NextContinuationToken></ListBucketResult>';
    await expect(store.list('manifests/')).rejects.toThrow('incomplete');
  });

  it('addresses AWS and GCS by the right URL', async () => {
    awsEnv();
    process.env.GCS_ACCESS_KEY_ID = 'GOOGID';
    process.env.GCS_SECRET_ACCESS_KEY = 'gcs-secret';
    process.env.AWS_DEFAULT_REGION = 'eu-north-1';
    const urls: string[] = [];
    globalThis.fetch = (async (url: URL) => {
      urls.push(url.href);
      return new Response('');
    }) as typeof fetch;
    for (const endpoint of ['s3://plain/p', 's3://dotted.name/p', 'gs://plain/p']) {
      await openStore(endpoint).get('objects/1');
    }
    expect(urls).toEqual([
      'https://plain.s3.eu-north-1.amazonaws.com/p/objects/1',
      'https://s3.eu-north-1.amazonaws.com/dotted.name/p/objects/1',
      'https://storage.googleapis.com/plain/p/objects/1',
    ]);
  });

  it('names the missing variables', () => {
    expect(() => openStore('s3://bucket')).toThrow(/AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/);
    expect(() => openStore('gs://bucket')).toThrow(/GCS_ACCESS_KEY_ID and GCS_SECRET_ACCESS_KEY/);
  });
});

describe('https:// protocol', () => {
  it('round-trips with a bearer token', async () => {
    process.env.SESSIONPORT_TOKEN = 'tok-123';
    const objects = new Map<string, Buffer>();
    const url = await serve(async (req, res) => {
      const body = await readBody(req);
      if (req.headers.authorization !== 'Bearer tok-123') return res.writeHead(401).end('tok-123?');
      const { pathname, searchParams } = new URL(req.url!, 'http://x');
      const key = pathname.replace('/base/', '');
      if (req.method === 'PUT') return objects.set(key, body), res.writeHead(201).end();
      if (key) return objects.has(key) ? res.end(objects.get(key)) : res.writeHead(404).end();
      const keys = [...objects.keys()].filter((k) => k.startsWith(searchParams.get('prefix')!));
      res.end(JSON.stringify([...keys, 'elsewhere/x', 'manifests/../../etc']));
    });
    const store = openStore(`${url}/base/`);
    expect(await store.get('manifests/a.json')).toBeUndefined();
    await store.put('manifests/a.json', Buffer.from('hi'));
    expect((await store.get('manifests/a.json'))?.toString()).toBe('hi');
    expect(await store.list('manifests/')).toEqual(['manifests/a.json']);

    process.env.SESSIONPORT_TOKEN = 'wrong-token';
    const error = await openStore(`${url}/base`).get('objects/1').catch((e: Error) => e);
    expect(String(error)).toMatch(/HTTP 401$/);
  });

  it.each(['{"keys":[]}', '[1]', 'secret page'])('refuses a list that is %s', async (body) => {
    const url = await serve((_, res) => res.end(body));
    await expect(openStore(url).list('manifests/')).rejects.toThrow(/did not return a JSON array of keys$/);
  });

  it('retries 503, 429 and dropped connections, and gives up eventually', async () => {
    let calls = 0;
    const url = await serve(async (req, res) => {
      const body = await readBody(req);
      calls++;
      if (calls === 1) return res.writeHead(503).end();
      if (calls === 2) return res.writeHead(429).end();
      if (calls === 3) return req.socket.destroy();
      res.writeHead(body.toString() === 'data' ? 200 : 400).end();
    });
    await openStore(url).put('objects/1', Buffer.from('data'));
    expect(calls).toBe(4);

    calls = 0;
    const down = await serve((_, res) => (calls++, res.writeHead(503).end()));
    await expect(openStore(down).get('objects/1')).rejects.toThrow('HTTP 503');
    expect(calls).toBe(4);
  });

  it('stops reading an answer that is too large', async () => {
    expect((await readLimited(new Response('12345'), 5)).toString()).toBe('12345');
    await expect(readLimited(new Response('123456'), 5)).rejects.toThrow('too large');
  });

  it('does not follow redirects', async () => {
    let followed = false;
    const target = await serve((_, res) => ((followed = true), res.end()));
    const url = await serve((_, res) => res.writeHead(302, { location: target }).end());
    await expect(openStore(url).get('objects/1')).rejects.toThrow('unexpected redirect');
    expect(followed).toBe(false);
  });

  it('never quotes an unusable token', async () => {
    process.env.SESSIONPORT_TOKEN = 'hush\nhush';
    const url = await serve((_, res) => res.end());
    const error = await openStore(url).get('objects/1').catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain('hush');
  });
});

describe('endpoint rules', () => {
  it('refuses plain http unless local or encrypted', () => {
    process.env.AWS_ACCESS_KEY_ID = process.env.AWS_SECRET_ACCESS_KEY = 'x';
    expect(() => openStore('http://nas.lan/x')).toThrow(/plain http/);
    expect(() => openStore('http://localhost.evil.com')).toThrow(/plain http/);
    expect(() => openStore('s3://bucket', { s3Endpoint: 'http://nas.lan:9000' })).toThrow(/plain http/);
    for (const host of ['localhost', '127.0.0.1:9', '[::1]:9']) openStore(`http://${host}`);
    openStore('http://nas.lan/x', { encrypted: true });
    openStore('s3://bucket', { s3Endpoint: 'http://nas.lan:9000', encrypted: true });
  });

  it('rejects userinfo, query, hash and unknown schemes without quoting them', () => {
    process.env.AWS_ACCESS_KEY_ID = process.env.AWS_SECRET_ACCESS_KEY = 'x';
    for (const endpoint of [
      'https://user:hunter2@host/x',
      'https://hunter2@host/x',
      'https://host/x?hunter2',
      'https://host/x#hunter2',
      'https://user:hunter2@bad host',
      's3://user:hunter2@bucket/x',
      's3://bucket/x?hunter2',
      's3://bucket/../hunter2',
      'file:///tmp?hunter2',
      'file://hunter2/tmp',
      'ftp://hunter2',
      'hunter2',
    ]) {
      let message = '';
      try {
        openStore(endpoint);
      } catch (error) {
        message = String(error);
      }
      expect(message, endpoint).toContain('Sync endpoint');
      expect(message).not.toContain('hunter2');
    }
    expect(() => openStore('s3://bucket', { s3Endpoint: 'https://a:hunter2@host' })).toThrow(/must not contain/);
  });
});

describe('file://', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'sync store é#-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('round-trips, replaces atomically and ignores temp leftovers', async () => {
    const store = openStore(pathToFileURL(dir).href);
    expect(await store.get('manifests/a.json')).toBeUndefined();
    expect(await store.list('manifests/')).toEqual([]);
    await store.put('manifests/a.json', Buffer.from('one'));
    chmodSync(join(dir, 'manifests/a.json'), 0o644);
    await store.put('manifests/a.json', Buffer.from('two'));
    expect((await store.get('manifests/a.json'))?.toString()).toBe('two');
    if (process.platform !== 'win32') expect(statSync(join(dir, 'manifests/a.json')).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, 'manifests'))).toEqual(['a.json']);
    writeFileSync(join(dir, 'manifests/.tmp-left'), '');
    expect(await store.list('manifests/')).toEqual(['manifests/a.json']);
  });

  it('fails, and creates nothing, when the folder is missing', async () => {
    const gone = join(dir, 'unmounted');
    const store = openStore(pathToFileURL(gone).href);
    await expect(store.get('objects/1')).rejects.toThrow('does not exist');
    await expect(store.list('objects/')).rejects.toThrow('does not exist');
    await expect(store.put('objects/1', Buffer.from('x'))).rejects.toThrow('does not exist');
    expect(existsSync(gone)).toBe(false);
  });

  it.each(['../x', 'objects/../../x', 'objects/..', '/etc/passwd', 'objects\\x', 'x'])(
    'refuses the key %s',
    async (key) => {
      const store = openStore(pathToFileURL(dir).href);
      await expect(store.get(key)).rejects.toThrow('Invalid sync key');
      await expect(store.put(key, Buffer.from('x'))).rejects.toThrow('Invalid sync key');
    }
  );
});
