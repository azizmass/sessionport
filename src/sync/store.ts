import { createHash, createHmac, randomUUID } from 'crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

export interface Store {
  /** undefined when the object does not exist; any other failure throws. */
  get(key: string): Promise<Buffer | undefined>;
  put(key: string, data: Buffer): Promise<void>;
  /** Keys under a prefix such as 'manifests/', relative to the endpoint. */
  list(prefix: string): Promise<string[]>;
}

export interface StoreOptions {
  /** S3-compatible server for s3:// and gs:// endpoints, addressed path-style. */
  s3Endpoint?: string;
  /** The caller encrypts what it stores, so plain http is acceptable. */
  encrypted?: boolean;
}

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

interface Request {
  method: 'GET' | 'PUT';
  url: URL;
  headers?: Record<string, string>;
  body?: Buffer;
}

type Sign = (request: Request) => Record<string, string>;

const RETRY_DELAYS_MS = [200, 400, 800];

export function openStore(endpoint: string, options: StoreOptions = {}): Store {
  const scheme = /^([a-z0-9]+):\/\//.exec(endpoint)?.[1];
  switch (scheme) {
    case 's3':
    case 'gs':
      return s3Store(endpoint, scheme, options);
    case 'https':
    case 'http':
      return httpStore(endpoint, options);
    case 'file':
      return fileStore(endpoint);
    default:
      throw new Error('Sync endpoint must start with s3://, gs://, https:// or file://');
  }
}

// Keys also arrive from the remote side, so anything that could leave the endpoint's folder is refused.
// A leading dot is not a key either: that is how the file store marks its temp files.
const isKey = (key: string): boolean => /^[\w-]+\/[\w-][\w.-]*$/.test(key);

function checkKey(key: string): string {
  if (!isKey(key)) throw new Error(`Invalid sync key: ${JSON.stringify(key)}`);
  return key;
}

function checkPrefix(prefix: string): string {
  if (!/^[\w-]+\/$/.test(prefix)) throw new Error(`Invalid sync prefix: ${JSON.stringify(prefix)}`);
  return prefix;
}

const keysUnder = (prefix: string, keys: string[]): string[] =>
  keys.filter((key) => key.startsWith(prefix) && isKey(key));

// ---- s3:// and gs://

function s3Store(endpoint: string, scheme: 's3' | 'gs', options: StoreOptions): Store {
  // Not new URL(): the prefix is a literal object name, not a percent-encoded path.
  const match = /^\w+:\/\/([a-z0-9][a-z0-9._-]*)(?:\/([^?#]*))?$/.exec(endpoint);
  if (!match) {
    throw new Error(`Sync endpoint must look like ${scheme}://bucket/prefix, without credentials, "?" or "#"`);
  }
  const bucket = match[1];
  const prefix = (match[2] ?? '').replace(/\/+$/, '');
  // URL parsers resolve these segments even when percent-encoded, which would address another object.
  if (prefix.split('/').some((part) => part === '.' || part === '..')) {
    throw new Error('Sync endpoint prefix must not contain "." or ".." segments');
  }
  const root = prefix && `${prefix}/`;

  const { env } = process;
  const google = scheme === 'gs';
  const credentials = google
    ? readCredentials('GCS_ACCESS_KEY_ID', 'GCS_SECRET_ACCESS_KEY')
    : { ...readCredentials('AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'), sessionToken: env.AWS_SESSION_TOKEN };
  const region = google ? 'auto' : env.AWS_REGION || env.AWS_DEFAULT_REGION || 'us-east-1';

  let base: string;
  if (options.s3Endpoint) base = `${httpBase(options.s3Endpoint, options)}/${bucket}`;
  else if (google) base = `https://storage.googleapis.com/${bucket}`;
  // The wildcard TLS certificate does not cover bucket names with dots.
  else if (bucket.includes('.')) base = `https://s3.${region}.amazonaws.com/${bucket}`;
  else base = `https://${bucket}.s3.${region}.amazonaws.com`;

  const sign: Sign = (request) => signV4(request, credentials, region);
  const objectUrl = (key: string) =>
    new URL(`${base}/${(root + checkKey(key)).split('/').map(uriEncode).join('/')}`);

  return {
    ...objectAccess(objectUrl, sign),
    async list(listPrefix) {
      const fullPrefix = root + checkPrefix(listPrefix);
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const query = `list-type=2&prefix=${uriEncode(fullPrefix)}`;
        const page = token === undefined ? '' : `&continuation-token=${uriEncode(token)}`;
        const url = new URL(`${base}/?${query}${page}`);
        const xml = (await send({ method: 'GET', url }, sign)).body.toString('utf8');
        if (!xml.includes('<ListBucketResult')) throw new Error(`${url.host} did not return an S3 object list`);
        for (const [, key] of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) {
          const name = decodeXml(key);
          if (name.startsWith(root)) keys.push(name.slice(root.length));
        }
        const previous = token;
        token = undefined;
        if (/<IsTruncated>\s*true\s*</.test(xml)) {
          const next = /<NextContinuationToken>([^<]+)</.exec(xml)?.[1];
          token = next && decodeXml(next);
          if (!token || token === previous) throw new Error(`${url.host} returned an incomplete object list`);
        }
      } while (token !== undefined);
      return keysUnder(listPrefix, keys);
    },
  };
}

function readCredentials(idName: string, secretName: string): Credentials {
  const accessKeyId = process.env[idName];
  const secretAccessKey = process.env[secretName];
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(`Missing credentials: set ${idName} and ${secretName} in the environment`);
  }
  return { accessKeyId, secretAccessKey };
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXml(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hex, decimal, name) =>
    name ? XML_ENTITIES[name.toLowerCase()] : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(decimal))
  );
}

/** AWS UriEncode: everything but A-Z a-z 0-9 - . _ ~ */
const uriEncode = (text: string): string =>
  encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const hmac = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest();
const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** AWS Signature Version 4 for S3. Returns every header to send; fetch adds the signed `host` itself. */
export function signV4(
  { method, url, headers = {}, body }: Request,
  { accessKeyId, secretAccessKey, sessionToken }: Credentials,
  region: string,
  date = new Date()
): Record<string, string> {
  const timestamp = date.toISOString().replace(/[-:]|\.\d+/g, '');
  const payloadHash = sha256(body ?? '');
  const sent: Record<string, string> = {
    ...headers,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': timestamp,
    ...(sessionToken && { 'x-amz-security-token': sessionToken }),
  };

  const signed = Object.entries({ ...sent, host: url.host })
    .map(([name, value]) => [name.toLowerCase(), value.trim()])
    .sort(byName);
  const signedNames = signed.map(([name]) => name).join(';');
  const path = url.pathname.split('/').map((part) => uriEncode(decodeURIComponent(part)));
  const query = [...url.searchParams].map((pair) => pair.map(uriEncode)).sort(byName);
  const canonicalRequest = [
    method,
    path.join('/'),
    query.map((pair) => pair.join('=')).join('&'),
    ...signed.map((pair) => pair.join(':')),
    '',
    signedNames,
    payloadHash,
  ].join('\n');

  const day = timestamp.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const signingKey = [day, region, 's3', 'aws4_request'].reduce<string | Buffer>(hmac, `AWS4${secretAccessKey}`);
  const signature = hmac(
    signingKey,
    ['AWS4-HMAC-SHA256', timestamp, scope, sha256(canonicalRequest)].join('\n')
  ).toString('hex');
  return {
    ...sent,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedNames}, Signature=${signature}`,
  };
}

const byName = ([a]: string[], [b]: string[]): number => (a < b ? -1 : a > b ? 1 : 0);

// ---- http(s)://

function httpStore(endpoint: string, options: StoreOptions): Store {
  const base = httpBase(endpoint, options);
  const token = process.env.SESSIONPORT_TOKEN;
  const sign: Sign = (): Record<string, string> => (token ? { authorization: `Bearer ${token}` } : {});
  return {
    ...objectAccess((key) => new URL(`${base}/${checkKey(key)}`), sign),
    async list(prefix) {
      const url = new URL(`${base}/?prefix=${uriEncode(checkPrefix(prefix))}`);
      const { body } = await send({ method: 'GET', url }, sign);
      let keys: unknown;
      try {
        keys = JSON.parse(body.toString('utf8'));
      } catch {
        // The shape check below reports it, without quoting the body.
      }
      if (!Array.isArray(keys) || !keys.every((key) => typeof key === 'string')) {
        throw new Error(`${url.host} did not return a JSON array of keys`);
      }
      return keysUnder(prefix, keys);
    },
  };
}

/** Validates an http(s) endpoint and returns it without a trailing slash. Never quotes it: it may hold a secret. */
function httpBase(endpoint: string, options: StoreOptions): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error('Sync endpoint is not a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Sync endpoint must be an https:// URL');
  }
  if (url.username || url.password || /[?#]/.test(endpoint)) {
    throw new Error('Sync endpoint must not contain credentials, "?" or "#"');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol === 'http:' && !local && !options.encrypted) {
    throw new Error('Refusing to sync over plain http without encryption: use https:// or enable encryption');
  }
  return url.href.replace(/\/+$/, '');
}

function objectAccess(objectUrl: (key: string) => URL, sign: Sign): Pick<Store, 'get' | 'put'> {
  return {
    async get(key) {
      const { status, body } = await send({ method: 'GET', url: objectUrl(key) }, sign, true);
      return status === 404 ? undefined : body;
    },
    async put(key, data) {
      await send({ method: 'PUT', url: objectUrl(key), body: data }, sign);
    },
  };
}

const MAX_BODY = 2 ** 31;

/** Counted while it arrives: fetch unpacks compressed answers, so their declared size means nothing. */
export async function readBody(response: Response, limit = MAX_BODY): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > limit) throw new Error('response too large', { cause: new Error('response too large') });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function send(
  request: Request,
  sign: Sign,
  allowMissing = false
): Promise<{ status: number; body: Buffer }> {
  const { method, url, body } = request;
  for (let attempt = 0; ; attempt++) {
    let problem: string;
    let retry = true;
    try {
      const response = await fetch(url, { method, headers: sign(request), body: body as BodyInit | undefined, redirect: 'error' });
      const { status } = response;
      const data = await readBody(response);
      if (response.ok) return { status, body: data };
      const code = /<Code>(\w{1,64})<\/Code>/.exec(data.toString('utf8'))?.[1];
      // A missing bucket is a wrong endpoint, not a missing object.
      if (status === 404 && allowMissing && code !== 'NoSuchBucket') return { status, body: data };
      problem = `HTTP ${status}${code ? ` (${code})` : ''}`;
      retry = status === 429 || status >= 500;
    } catch (error) {
      // Only the cause is safe to show: fetch's own messages can quote header values.
      const cause = (error as Error).cause as (Error & { code?: string }) | undefined;
      problem = cause?.code ?? cause?.message ?? 'request could not be sent';
      if (problem === 'response too large') retry = false;
      if (problem === 'unexpected redirect') {
        problem += ' (for S3, check AWS_REGION)';
        retry = false;
      }
    }
    if (!retry || attempt >= RETRY_DELAYS_MS.length) {
      throw new Error(`${method} ${url.host}${url.pathname} failed: ${problem}`);
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
  }
}

// ---- file://

function fileStore(endpoint: string): Store {
  if (/[?#]/.test(endpoint) || !endpoint.startsWith('file:///')) {
    throw new Error('Sync endpoint must look like file:///absolute/dir, without "?" or "#"');
  }
  const dir = fileURLToPath(endpoint);
  // Checked on every call: a missing folder is probably an unmounted drive, never an empty store.
  const checkDir = async () => {
    const found = await stat(dir).catch(() => undefined);
    if (!found?.isDirectory()) throw new Error(`Sync folder does not exist (is it mounted?): ${dir}`);
  };
  return {
    async get(key) {
      const path = join(dir, checkKey(key));
      await checkDir();
      return readFile(path).catch(ifMissing(undefined));
    },
    async put(key, data) {
      const path = join(dir, checkKey(key));
      await checkDir();
      const folder = dirname(path);
      // Not recursive, so it cannot recreate a sync folder that vanished meanwhile.
      await mkdir(folder, { mode: 0o700 }).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
      const temp = join(folder, `.tmp-${randomUUID()}`);
      try {
        await writeFile(temp, data, { mode: 0o600, flag: 'wx' });
        await rename(temp, path);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    },
    async list(prefix) {
      const folder = join(dir, checkPrefix(prefix));
      await checkDir();
      const names = await readdir(folder).catch(ifMissing<string[]>([]));
      return keysUnder(prefix, names.map((name) => prefix + name));
    },
  };
}

const ifMissing =
  <T>(value: T) =>
  (error: NodeJS.ErrnoException): T => {
    if (error.code === 'ENOENT') return value;
    throw error;
  };
