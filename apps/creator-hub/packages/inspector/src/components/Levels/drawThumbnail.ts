import { PICTURE_BACKDROP } from '../../lib/sdk/levels';
import { PICTURE_SIZE, toJpeg } from './motion';

/** Some custom items were given a picture before their model had loaded, with nothing on it. */
function isBlank(context: CanvasRenderingContext2D): boolean {
  const { data } = context.getImageData(0, 0, PICTURE_SIZE, PICTURE_SIZE);
  return data.every((value, index) => index % 4 !== 3 || value === 0);
}

/**
 * The picture of a custom item, which can have any size and no background, as one of a level, or
 * null when it shows nothing.
 */
export async function drawThumbnail(thumbnail: Uint8Array): Promise<Uint8Array | null> {
  const image = await createImageBitmap(new Blob([new Uint8Array(thumbnail)]));
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = PICTURE_SIZE;
  const context = canvas.getContext('2d');
  if (!context) return null;
  const scale = PICTURE_SIZE / Math.max(image.width, image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, (PICTURE_SIZE - width) / 2, (PICTURE_SIZE - height) / 2, width, height);
  image.close();
  if (isBlank(context)) return null;
  context.globalCompositeOperation = 'destination-over';
  context.fillStyle = PICTURE_BACKDROP;
  context.fillRect(0, 0, PICTURE_SIZE, PICTURE_SIZE);
  return toJpeg(canvas);
}
