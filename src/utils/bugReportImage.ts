/**
 * @file bugReportImage.ts
 * @description 問題回報附圖前端壓縮、等比縮放與隱私中繼資料剝除工具
 *
 * 核心職責：
 * 1. 驗證上傳檔案格式白名單（JPEG / PNG / WebP）與空檔案防呆。
 * 2. 透過離屏 Canvas 等比縮小長邊（預設上限 1600px）並重新繪製，自動剝除 EXIF／GPS 等隱私中繼資料。
 * 3. 優先壓縮為 WebP（必要時安全降級為 JPEG 與縮小至 1200px），確保每張圖片皆低於 2 MB 並回傳對應副檔名的新 File 物件。
 */

/** 問題回報單次最多附帶截圖張數 */
export const MAX_BUG_REPORT_IMAGES = 3;

/** 問題回報單張附圖壓縮後最大位元組數（2 MB） */
export const MAX_BUG_REPORT_IMAGE_BYTES = 2 * 1024 * 1024;

/** 問題回報附圖壓縮預設長邊像素上限 */
export const MAX_BUG_REPORT_IMAGE_EDGE = 1600;

/** 二次降級縮放之長邊像素上限 */
const FALLBACK_MAX_EDGE = 1200;

/** 支援之問題回報圖片 MIME 類型白名單 */
export const ALLOWED_BUG_REPORT_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export type AllowedBugReportImageMimeType = (typeof ALLOWED_BUG_REPORT_IMAGE_MIME_TYPES)[number];

const ALLOWED_MIME_SET = new Set<string>(ALLOWED_BUG_REPORT_IMAGE_MIME_TYPES);

/**
 * 依長邊上限計算等比縮放後的目標整數寬高
 * - 若原始長邊未超過 maxEdge，維持原始寬高。
 * - 任一邊長至少保留 1px，避免產生 0 寬高 Canvas。
 */
export function calculateTargetDimensions(
  width: number,
  height: number,
  maxEdge = MAX_BUG_REPORT_IMAGE_EDGE
): { width: number; height: number } {
  const safeWidth = Number.isFinite(width) && width > 0 ? Math.round(width) : 1;
  const safeHeight = Number.isFinite(height) && height > 0 ? Math.round(height) : 1;
  const safeMaxEdge = Number.isFinite(maxEdge) && maxEdge > 0 ? Math.round(maxEdge) : MAX_BUG_REPORT_IMAGE_EDGE;

  const longestEdge = Math.max(safeWidth, safeHeight);
  if (longestEdge <= safeMaxEdge) {
    return { width: safeWidth, height: safeHeight };
  }

  const scale = safeMaxEdge / longestEdge;
  return {
    width: Math.max(1, Math.round(safeWidth * scale)),
    height: Math.max(1, Math.round(safeHeight * scale)),
  };
}

/**
 * 替換檔案副檔名為符合實際輸出 MIME 類型的副檔名
 */
function buildCompressedFileName(originalName: string, mimeType: 'image/webp' | 'image/jpeg'): string {
  const ext = mimeType === 'image/webp' ? 'webp' : 'jpg';
  const trimmed = (originalName || '').trim();
  if (!trimmed) {
    return `screenshot.${ext}`;
  }
  const stem = trimmed.replace(/\.[^./\\]+$/, '').trim() || 'screenshot';
  return `${stem}.${ext}`;
}

/**
 * 透過 Object URL 載入瀏覽器影像元件並回傳原始寬高（函式結束必釋放 Object URL）
 */
async function loadImageFromFile(file: File): Promise<HTMLImageElement> {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new Error('目前瀏覽器環境不支援圖片處理，請更換瀏覽器後重試。');
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`無法讀取圖片「${file.name || '未命名檔案'}」，請確認檔案未損毀。`));
      img.src = objectUrl;
    });
  } finally {
    if (typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

/**
 * 將影像依指定尺寸繪製至離屏 Canvas（填充白底以支援透明 PNG 轉 JPEG 並剝除 EXIF 中繼資料）
 */
function renderImageToCanvas(
  img: HTMLImageElement,
  targetWidth: number,
  targetHeight: number
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('無法初始化圖片繪製畫布，請重新整理頁面後再試。');
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  ctx.drawImage(img, 0, 0, targetWidth, targetHeight);
  return canvas;
}

/**
 * 呼叫 canvas.toBlob 並嚴格核對輸出 MIME 類型與預期一致（防範部分瀏覽器不支援 WebP 時靜默退回 PNG）
 */
async function encodeCanvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: 'image/webp' | 'image/jpeg',
  quality: number
): Promise<Blob | null> {
  if (typeof canvas.toBlob !== 'function') {
    return null;
  }

  const blob = await new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((result) => resolve(result), mimeType, quality);
    } catch {
      resolve(null);
    }
  });

  if (!blob || blob.size <= 0) {
    return null;
  }

  // 若瀏覽器不支援指定編碼格式並回退為其他格式（例如 image/png），視為該編碼不可用
  const actualType = (blob.type || '').trim().toLowerCase();
  if (actualType !== mimeType) {
    return null;
  }

  return blob;
}

/**
 * 在指定 Canvas 上依序嘗試多組壓縮品質，回傳第一個不超過 2 MB 的 Blob
 */
async function tryEncodeWithQualities(
  canvas: HTMLCanvasElement,
  mimeType: 'image/webp' | 'image/jpeg',
  qualities: readonly number[]
): Promise<Blob | null> {
  for (const quality of qualities) {
    const blob = await encodeCanvasToBlob(canvas, mimeType, quality);
    if (blob && blob.size <= MAX_BUG_REPORT_IMAGE_BYTES) {
      return blob;
    }
  }
  return null;
}

/**
 * 壓縮並清洗單張問題回報附圖：
 * - 驗證格式白名單（JPEG / PNG / WebP）與非空檔案
 * - 透過 Canvas 重繪自動移除 EXIF／GPS 等隱私中繼資料
 * - 依序嘗試 WebP（0.85/0.72/0.58）→ JPEG（0.85/0.72/0.58）→ 縮小至 1200px + JPEG（0.72/0.58）
 */
export async function compressBugReportImage(file: File): Promise<File> {
  const mimeType = (file?.type || '').trim().toLowerCase();
  if (!ALLOWED_MIME_SET.has(mimeType)) {
    throw new Error('僅支援上傳 JPEG、PNG 或 WebP 格式的圖片檔案。');
  }

  if (!file || file.size <= 0) {
    throw new Error(`圖片「${file?.name || '未命名檔案'}」內容為空，請重新選擇有效圖片。`);
  }

  const img = await loadImageFromFile(file);
  const srcWidth = img.naturalWidth || img.width;
  const srcHeight = img.naturalHeight || img.height;

  if (!srcWidth || !srcHeight || srcWidth <= 0 || srcHeight <= 0) {
    throw new Error(`無法解析圖片「${file.name || '未命名檔案'}」尺寸，請更換其他圖片。`);
  }

  // 第一階段：縮放至長邊上限 1600px，優先嘗試 WebP，其次 JPEG
  const primaryDim = calculateTargetDimensions(srcWidth, srcHeight, MAX_BUG_REPORT_IMAGE_EDGE);
  const primaryCanvas = renderImageToCanvas(img, primaryDim.width, primaryDim.height);

  const webpBlob = await tryEncodeWithQualities(primaryCanvas, 'image/webp', [0.85, 0.72, 0.58]);
  if (webpBlob) {
    return new File([webpBlob], buildCompressedFileName(file.name, 'image/webp'), {
      type: 'image/webp',
      lastModified: Date.now(),
    });
  }

  const primaryJpegBlob = await tryEncodeWithQualities(primaryCanvas, 'image/jpeg', [
    0.85,
    0.72,
    0.58,
  ]);
  if (primaryJpegBlob) {
    return new File([primaryJpegBlob], buildCompressedFileName(file.name, 'image/jpeg'), {
      type: 'image/jpeg',
      lastModified: Date.now(),
    });
  }

  // 第二階段：若 1600px 仍超過 2 MB，再縮小至長邊 1200px 並嘗試 JPEG（0.72 → 0.58）
  const fallbackDim = calculateTargetDimensions(srcWidth, srcHeight, FALLBACK_MAX_EDGE);
  const fallbackCanvas = renderImageToCanvas(img, fallbackDim.width, fallbackDim.height);
  const fallbackJpegBlob = await tryEncodeWithQualities(fallbackCanvas, 'image/jpeg', [0.72, 0.58]);
  if (fallbackJpegBlob) {
    return new File([fallbackJpegBlob], buildCompressedFileName(file.name, 'image/jpeg'), {
      type: 'image/jpeg',
      lastModified: Date.now(),
    });
  }

  throw new Error(`圖片「${file.name || '未命名檔案'}」壓縮後仍超過 2 MB 上限或無法轉檔，請裁切或更換較小圖片。`);
}
