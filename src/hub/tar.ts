/** A ustar entry for one file: header, content, and padding to a multiple of 512 bytes. */
export function tarEntry(name: string, content: Buffer, modifiedAt: number): Buffer[] {
  const header = Buffer.alloc(512);
  if (Buffer.byteLength(name) > 100) throw new Error(`Name too long for a tar file: ${name}`);
  const octal = (value: number, offset: number, length: number) =>
    header.write(Math.trunc(value).toString(8).padStart(length - 1, '0'), offset, 'latin1');
  header.write(name, 0);
  octal(0o600, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(content.length, 124, 12);
  octal(Math.max(0, modifiedAt || 0) / 1000, 136, 12);
  header.write('        0', 148); // the checksum counts its own field as spaces; type 0 is a file
  header.write('ustar\x0000', 257);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return [header, content, Buffer.alloc((512 - (content.length % 512)) % 512)];
}

/** Two empty blocks end the archive. */
export const TAR_END = Buffer.alloc(1024);
