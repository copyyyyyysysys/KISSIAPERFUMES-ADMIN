import heic2any from 'heic2any';

export interface ConvertedWebpResult {
  blob: Blob;
  byteSize: number;
  width: number;
  height: number;
  ratioLabel: string;
  previewUrl: string;
}

const MAX_BYTES = 800 * 1024;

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
      reject(new Error('Não foi possível ler a imagem.'));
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

/**
 * Converts JPG, PNG, WebP, or HEIC (iPhone) in the browser to a fixed 3:4
 * EXIF-free WebP image under 800 KB, iteratively reducing quality or size.
 */
export async function convertFileToFixedWebp(file: File): Promise<ConvertedWebpResult> {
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
  ];
  const qualitySteps = [0.86, 0.76, 0.66, 0.56, 0.46];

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
      if (webpBlob.size <= MAX_BYTES) {
        return {
          blob: webpBlob,
          byteSize: webpBlob.size,
          width: dim.w,
          height: dim.h,
          ratioLabel: '3:4',
          previewUrl: URL.createObjectURL(webpBlob),
        };
      }
    }
  }

  throw new Error('Não foi possível comprimir esta foto abaixo de 800 KB.');
}
