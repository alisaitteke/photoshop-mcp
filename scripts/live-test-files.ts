import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

type Rgb = [number, number, number];

/** 48 x 48 pixels, a circle on a transparent background. */
export const TRANSPARENT_WEBP = Buffer.from(
  'UklGRioBAABXRUJQVlA4WAoAAAAQAAAALwAALwAAQUxQSFcAAAABDzD/ERHCVWzbTnPSP5EUaS/SkIKM9JVCBwER/RcIEBSQkck+yx82Sc0paaiSK+fkSUne6BDYXGDXpoZTmwaq9dBf1F/abh+48aS0X7W/dR4mbNpvxxsAVlA4IKwAAABwBwCdASowADAAPrVKnkq/pD+hqrqtU/AWiWQArDMOOuktm36EbB/zk2ip9+WsIhw/2NOFKQ6pEkpOwlaDhRm6B+VDAAD+2z6MRx/7o23GoxVv/XAf/BJ/8gz4RVQdlETPO1gsLm/vXDcaWVX9b4gErQK8lrdGqkx/UlJnyyfii8Pq50hcEL1l43aWFVW4ZA6sbBeUc3sL3U5uA/O9+qgAfQo+qqdpS3RxggAA',
  'base64'
);

/** 48 x 48 pixels, three frames. */
export const ANIMATED_WEBP = Buffer.from(
  'UklGRsgBAABXRUJQVlA4WAoAAAACAAAALwAALwAAQU5JTQYAAAD/////AABBTk1GhAAAAAAAAAAAAC8AAC8AAMgAAAJWUDggbAAAADAFAJ0BKjAAMAA+7WyqTz+/o6IqtV1T8B2JQA8XcNLn9O/YLLSzzKAchUdSJpWtsZYgAP7u5GMdRv//47bzee7TJx/UYKjixxxrvI47Dk0sgdJeZj6U87YiqAMQruWxoY3YtCR2oxGEEYAAAEFOTUaCAAAAAAAAAAAALwAALwAAyAAAAFZQOCBqAAAA9AQAnQEqMAAwAD7tbKpPgqtV1QAB2JQBlcdXkO3+gHtk74VtuIeSNqvwnR/YsWUAAP7pnaNlkX/j2mnOidfak0JkN+kd7LwmDo4uheicDz/t7SZEcWQ+D4xXUbgR42LdKFuropDmrMAAAEFOTUaGAAAAAAAAAAAALwAALwAAyAAAAFZQOCBuAAAAtAQAnQEqMAAwAD7taKpNgqrVAAHYlAGQJ8Ln+BoRP/lK6nm/Auo2NUhQVhJeAAD+zewKZNv1EmzghzP/xvHxBfStjI17rv2BD+/tLC8rQOYdQgYBtGSZzn922yIH2gZdiYlAfleeduP8AA0sAAA=',
  'base64'
);

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

export function writePng(
  path: string,
  width: number,
  height: number,
  colorAt: (x: number, y: number) => Rgb
): void {
  const rows = Buffer.alloc(height * (1 + width * 3));
  let offset = 0;
  for (let y = 0; y < height; y++) {
    rows[offset++] = 0;
    for (let x = 0; x < width; x++) for (const value of colorAt(x, y)) rows[offset++] = value;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  writeFileSync(
    path,
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(rows)),
      chunk('IEND', Buffer.alloc(0)),
    ])
  );
}

/** Reads the size from the start-of-frame segment of a JPEG. */
export function jpegSize(jpeg: Buffer): { width: number; height: number } {
  let offset = 2;
  while (offset < jpeg.length) {
    const marker = jpeg[offset + 1];
    if (marker >= 0xc0 && marker <= 0xc3) {
      return { width: jpeg.readUInt16BE(offset + 7), height: jpeg.readUInt16BE(offset + 5) };
    }
    offset += 2 + jpeg.readUInt16BE(offset + 2);
  }
  throw new Error('No size found in the JPEG');
}
