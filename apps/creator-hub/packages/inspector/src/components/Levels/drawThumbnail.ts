import { PICTURE_BACKDROP } from '../../lib/sdk/levels';
import { PICTURE_SIZE, toJpeg } from './motion';

/** The picture of a custom item, which can have any size and no background, as one of a level. */
export async function drawThumbnail(thumbnail: Uint8Array): Promise<Uint8Array | null> {
  const image = await createImageBitmap(new Blob([new Uint8Array(thumbnail)]));
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = PICTURE_SIZE;
  const context = canvas.getContext('2d');
  if (!context) return null;
  const scale = PICTURE_SIZE / Math.max(image.width, image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  context.fillStyle = PICTURE_BACKDROP;
  context.fillRect(0, 0, PICTURE_SIZE, PICTURE_SIZE);
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, (PICTURE_SIZE - width) / 2, (PICTURE_SIZE - height) / 2, width, height);
  image.close();
  return toJpeg(canvas);
}
