import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scryptSync } from 'crypto';

/*
 * magic(6) version(1) kdfSalt(16) objectSalt(16) nonce(12) tag(16) ciphertext
 *
 * scrypt is slow on purpose, so it runs once per kdfSalt and every object gets
 * its own key from it through HKDF with a random salt.
 */
const MAGIC = Buffer.from('SPSYNC');
const VERSION = 1;
const HEADER = MAGIC.length + 1 + 16 + 16 + 12;
const TAG = 16;

export function isEncrypted(data: Buffer): boolean {
  return data.subarray(0, MAGIC.length).equals(MAGIC);
}

/** The object's name is authenticated too, so a server cannot swap two objects. */
export class Sealer {
  private masters = new Map<string, Buffer>();
  private kdfSalt?: Buffer;

  constructor(private passphrase: string) {}

  seal(name: string, plain: Buffer): Buffer {
    this.kdfSalt ??= randomBytes(16);
    const objectSalt = randomBytes(16);
    const nonce = randomBytes(12);
    const header = Buffer.concat([MAGIC, Buffer.from([VERSION]), this.kdfSalt, objectSalt, nonce]);
    const cipher = createCipheriv('aes-256-gcm', this.key(this.kdfSalt, objectSalt), nonce);
    cipher.setAAD(Buffer.concat([header, Buffer.from(name)]));
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([header, cipher.getAuthTag(), body]);
  }

  open(name: string, data: Buffer): Buffer {
    if (!isEncrypted(data)) {
      throw new Error(`${name} is not encrypted, but a passphrase was given. Unset SESSIONPORT_PASSPHRASE to use an unencrypted endpoint.`);
    }
    if (data[MAGIC.length] !== VERSION) {
      throw new Error(`${name} uses encryption format ${data[MAGIC.length]}. Update sessionport to read it.`);
    }
    if (data.length < HEADER + TAG) throw new Error(`${name} is truncated.`);
    const header = data.subarray(0, HEADER);
    const kdfSalt = Buffer.from(header.subarray(7, 23));
    const decipher = createDecipheriv('aes-256-gcm', this.key(kdfSalt, header.subarray(23, 39)), header.subarray(39), {
      authTagLength: TAG,
    });
    decipher.setAAD(Buffer.concat([header, Buffer.from(name)]));
    decipher.setAuthTag(data.subarray(HEADER, HEADER + TAG));
    let plain: Buffer;
    try {
      plain = Buffer.concat([decipher.update(data.subarray(HEADER + TAG)), decipher.final()]);
    } catch {
      throw new Error(`Cannot decrypt ${name}: wrong SESSIONPORT_PASSPHRASE, or the data was altered.`);
    }
    // Reusing a salt that has authenticated keeps the whole endpoint at one scrypt run.
    this.kdfSalt ??= kdfSalt;
    return plain;
  }

  private key(kdfSalt: Buffer, objectSalt: Buffer): Buffer {
    const id = kdfSalt.toString('hex');
    let master = this.masters.get(id);
    if (!master) {
      master = scryptSync(this.passphrase, kdfSalt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 });
      this.masters.set(id, master);
    }
    return Buffer.from(hkdfSync('sha256', master, objectSalt, 'sessionport-sync', 32));
  }
}
