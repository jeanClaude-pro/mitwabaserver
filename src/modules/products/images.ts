import express, { Router, type Request } from 'express';
import { AppError } from '../../lib/errors.js';
import { limiter, LIMITS } from '../../lib/rate-limit.js';
import { randomToken } from '../../lib/util.js';
import { Image } from '../../models/index.js';

/** The browser resizes to 800px WebP before upload; this limit keeps the collection small whatever the client sends. */
export const MAX_IMAGE_BYTES = 400_000;
export const imageBody = express.raw({ type: ['image/webp', 'image/jpeg', 'image/png'], limit: MAX_IMAGE_BYTES });

function sniff(b: Buffer): string | null {
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}
export async function storeImage(req: Request): Promise<string> {
  const data: unknown = req.body;
  const contentType = Buffer.isBuffer(data) ? sniff(data) : null;
  if (!Buffer.isBuffer(data) || !contentType) throw new AppError('UNSUPPORTED_FILE');
  const key = randomToken(24);
  await Image.create({ key, contentType, data, size: data.length });
  return key;
}
export const deleteImage = async (key: string | null) => { if (key) await Image.deleteOne({ key }); };

/** <img> cannot send a bearer token, so images are addressed by an unguessable 192-bit key instead. */
export const imageRouter = Router();
imageRouter.get('/:key', limiter(LIMITS.IMAGES), async (req, res, next) => {
  try {
    const { key } = req.params;
    const img = typeof key === 'string' && /^[A-Za-z0-9_-]{32}$/.test(key) ? await Image.findOne({ key }) : null;
    if (!img) throw new AppError('NOT_FOUND');
    res.set({ 'Content-Type': img.contentType, 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin' }).send(img.data);
  } catch (e) { next(e); }
});
