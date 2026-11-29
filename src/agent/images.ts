// Images the user attaches to an agent message (paste, drop, or the image button).
// Each one is decoded in the page and re-encoded at a size the model actually uses, so a 5K
// screenshot doesn't turn into megabytes of base64 in every request of the chat.

export interface Attachment {
  id: string;
  /** data: URL, sent to the model as-is */
  url: string;
  name: string;
}

/** Most images that can go with one message. */
export const MAX_ATTACHMENTS = 8;
/** Longest side and pixel budget the models look at (bigger is downscaled by the provider anyway). */
const MAX_SIDE = 1568;
const MAX_PIXELS = 1_150_000;
/** Past this many characters a PNG is re-encoded as JPEG. */
const PNG_BUDGET = 1_400_000;

const iid = () => Math.random().toString(36).slice(2, 10);

export const isImageFile = (f: File) => f.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(f.name);

function load(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('unreadable image'));
    img.src = src;
  });
}

/** Decode an image file and return it as a data URL sized for the model. */
export async function toAttachment(file: Blob, name = 'image'): Promise<Attachment> {
  const src = URL.createObjectURL(file);
  try {
    const img = await load(src);
    const w0 = img.naturalWidth || 800;
    const h0 = img.naturalHeight || 600;
    const k = Math.min(1, MAX_SIDE / Math.max(w0, h0), Math.sqrt(MAX_PIXELS / (w0 * h0)));
    const w = Math.max(1, Math.floor(w0 * k));
    const h = Math.max(1, Math.floor(h0 * k));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    let url = canvas.toDataURL('image/png');
    if (url.length > PNG_BUDGET) {
      // JPEG has no alpha: put transparent areas on white (as image viewers show them), not black
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      url = canvas.toDataURL('image/jpeg', 0.88);
    }
    return { id: iid(), url, name };
  } finally {
    URL.revokeObjectURL(src);
  }
}
