import heic2any from 'heic2any';

export interface ConvertedWebpResult {
  blob: Blob;
  byteSize: number;
  width: number;
  height: number;
  ratioLabel: string;
  previewUrl: string;
  sha256: string;
}

const MAX_INPUT_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_OUTPUT_BYTES = 800 * 1024; // 800 KB

function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Não foi possível ler a imagem selecionada.'));
    };
    img.src = url;
  });
}

function canvasToWebpBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (b) resolve(b);
        else reject(new Error('Falha ao converter para WebP.'));
      },
      'image/webp',
      quality
    );
  });
}

async function computeBlobSha256(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Accepts JPG, PNG, WebP, or HEIC (iPhone) up to 25 MB, crops to fixed 3:4,
 * strips EXIF via canvas re-encode, and compresses to WebP <= 800 KB.
 */
export async function convertFileToFixedWebp(file: File): Promise<ConvertedWebpResult> {
  if (file.size > MAX_INPUT_BYTES) {
    throw new Error('O arquivo selecionado ultrapassa o limite de 25 MB.');
  }

  const lowerName = file.name.toLowerCase();
  const isHeic =
    file.type === 'image/heic' ||
    file.type === 'image/heif' ||
    lowerName.endsWith('.heic') ||
    lowerName.endsWith('.heif');

  let sourceBlob: Blob = file;
  if (isHeic) {
    const converted = await heic2any({ blob: file, toType: 'image/jpeg', quality: 0.92 });
    sourceBlob = Array.isArray(converted) ? converted[0] : converted;
  }

  const img = await loadImageFromBlob(sourceBlob);
  const targetRatio = 3 / 4;
  const srcRatio = img.naturalWidth / img.naturalHeight;

  let sx = 0;
  let sy = 0;
  let sw = img.naturalWidth;
  let sh = img.naturalHeight;

  if (srcRatio > targetRatio) {
    sw = Math.round(img.naturalHeight * targetRatio);
    sx = Math.round((img.naturalWidth - sw) / 2);
  } else if (srcRatio < targetRatio) {
    sh = Math.round(img.naturalWidth / targetRatio);
    sy = Math.round((img.naturalHeight - sh) / 2);
  }

  const dimensionSteps = [
    { w: 900, h: 1200 },
    { w: 750, h: 1000 },
    { w: 600, h: 800 },
    { w: 480, h: 640 },
  ];
  const qualitySteps = [0.84, 0.74, 0.64, 0.54, 0.44, 0.36];

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas indisponível.');

  for (const dim of dimensionSteps) {
    canvas.width = dim.w;
    canvas.height = dim.h;
    ctx.clearRect(0, 0, dim.w, dim.h);
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dim.w, dim.h);

    for (const q of qualitySteps) {
      const webpBlob = await canvasToWebpBlob(canvas, q);
      if (webpBlob.size <= MAX_OUTPUT_BYTES && webpBlob.type === 'image/webp') {
        const sha256 = await computeBlobSha256(webpBlob);
        return {
          blob: webpBlob,
          byteSize: webpBlob.size,
          width: dim.w,
          height: dim.h,
          ratioLabel: '3:4',
          previewUrl: URL.createObjectURL(webpBlob),
          sha256,
        };
      }
    }
  }

  throw new Error('Não foi possível comprimir esta foto abaixo de 800 KB.');
}
