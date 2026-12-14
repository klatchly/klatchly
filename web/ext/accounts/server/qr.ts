import sharp from 'sharp';
import { encode } from 'uqr';

// A login's QR code as a picture, drawn here (uqr, MIT: the matrix; sharp: the PNG) so that the page gets an image,
// never the payload as text. Kept in memory only for the session that shows it; never logged, never cached by a
// browser (the routes answer no-store).

/** Pixels per module at most, and the picture's target width. */
const TARGET = 480;

/** The PNG (base64) of a QR code for this payload: black on white, a quiet zone of 4 modules. */
export async function qrPng(data: string): Promise<string> {
  const qr = encode(data, { ecc: 'M', border: 4 });
  const scale = Math.max(2, Math.floor(TARGET / qr.size));
  const px = qr.size * scale;
  const buf = Buffer.alloc(px * px, 255);
  for (let y = 0; y < qr.size; y++) {
    const row = qr.data[y]!;
    for (let x = 0; x < qr.size; x++) {
      if (!row[x]) continue;
      for (let dy = 0; dy < scale; dy++) buf.fill(0, (y * scale + dy) * px + x * scale, (y * scale + dy) * px + (x + 1) * scale);
    }
  }
  const png = await sharp(buf, { raw: { width: px, height: px, channels: 1 } })
    .png({ compressionLevel: 9, palette: true, colours: 2 })
    .toBuffer();
  return png.toString('base64');
}
