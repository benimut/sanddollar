import { jsonResponse, type Env, type WorkerRoute } from "./types";

type SupportedImageMimeType = 'image/jpeg' | 'image/png' | 'image/webp';

/** 支援之 Gemini 模型白名單 */
type SupportedModelId =
  | 'gemini-3.6-flash'
  | 'gemini-helium'
  | 'gemini-3.8-flash'
  | 'gemini-3.5-flash-lite'
  | 'gemini-4-hydrogen';

type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

type MediaResolution = 'low' | 'medium' | 'high';

interface ParseInvoiceJsonBody {
  imageBase64?: unknown;
  mimeType?: unknown;
  categories?: unknown;
  qrContext?: unknown;
  model?: unknown;
  thinkingLevel?: unknown;
  mediaResolution?: unknown;
}

interface ParsedQrContext {
  invoiceNumber: string;
  date: string;
  randomCode: string;
  totalAmount: number;
  items: NormalizedInvoiceItem[];
}

interface ExtractedInvoiceRequest {
  imageBase64: string;
  mimeType: SupportedImageMimeType;
  imageBytes: number;
  categories: string[];
  qrContext: ParsedQrContext | null;
  model: SupportedModelId;
  thinkingLevel: ThinkingLevel;
  mediaResolution: MediaResolution;
}

interface NormalizedInvoiceItem {
  name: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  category: string;
}

interface NormalizedInvoiceDiscount {
  name: string;
  amount: number;
  category: string;
}

interface NormalizedPaperInvoiceResult {
  merchant: string;
  invoiceNumber: string;
  date: string;
  randomCode: string;
  totalAmount: number;
  items: NormalizedInvoiceItem[];
  discounts: NormalizedInvoiceDiscount[];
  source: 'paper';
}

interface ParseInvoiceMeta {
  model: SupportedModelId;
  thinkingLevel: ThinkingLevel;
  mediaResolution: MediaResolution;
  aiDurationMs: number;
  workerDurationMs: number;
  imageBytes: number;
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
}

/** Gemini Interactions REST API 回應內容部分結構 */
interface InteractionContentPart {
  type?: string;
  text?: string;
}

/** Gemini Interactions REST API 回應步驟結構（2026-05-20 修訂） */
interface InteractionStep {
  type?: string;
  content?: InteractionContentPart[];
}

/** Gemini Interactions REST API Token 使用量統計結構 */
interface InteractionUsage {
  total_input_tokens?: number;
  total_output_tokens?: number;
  total_thought_tokens?: number;
  total_tokens?: number;
}

/** Gemini Interactions REST API 回應主體 */
interface InteractionApiResponse {
  status?: string;
  steps?: InteractionStep[];
  output_text?: string;
  outputs?: Array<{ type?: string; text?: string }>;
  usage?: InteractionUsage;
  error?: { message?: string; status?: string; code?: number };
}

/** Gemini Interactions REST API 端點 */
const GEMINI_INTERACTIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';

/** Gemini Interactions API 修訂版本標頭（啟用新版 steps 與 response_format 結構） */
const GEMINI_API_REVISION = '2026-05-20';

export const DEFAULT_DAILY_PARSE_INVOICE_LIMIT = 50;

export const PARSE_INVOICE_QUOTA_KV_PREFIX = 'quota:parse_invoice:';

const PARSE_INVOICE_QUOTA_TTL_SECONDS = 172800;

const ALLOWED_MIME_TYPES = new Set<SupportedImageMimeType>([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

const MAX_REQUEST_BYTES = 3 * 1024 * 1024;

const MAX_BASE64_LENGTH = 2_800_000;

const MAX_CATEGORIES_COUNT = 60;

const MAX_CATEGORY_NAME_LENGTH = 40;

const DEFAULT_MODEL: SupportedModelId = 'gemini-3.6-flash';
const DEFAULT_MEDIA_RESOLUTION: MediaResolution = 'medium';

const MODEL_THINKING_RULES: Record<
  SupportedModelId,
  { allowed: readonly ThinkingLevel[]; defaultLevel: ThinkingLevel }
> = {
  'gemini-3.6-flash': {
    allowed: ['minimal', 'low', 'medium', 'high'],
    defaultLevel: 'minimal',
  },
  'gemini-helium': {
    allowed: ['minimal', 'low', 'medium', 'high'],
    defaultLevel: 'minimal',
  },
  'gemini-3.5-flash-lite': {
    allowed: ['minimal', 'low', 'medium', 'high'],
    defaultLevel: 'minimal',
  },
  'gemini-3.8-flash': {
    allowed: ['low', 'medium', 'high'],
    defaultLevel: 'low',
  },
  'gemini-4-hydrogen': {
    allowed: ['low', 'medium', 'high'],
    defaultLevel: 'low',
  },
};

const ALLOWED_RESOLUTIONS = new Set<MediaResolution>(['low', 'medium', 'high']);

const PAPER_INVOICE_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    merchant: {
      type: 'string',
      description: '照片實際印出之店家名稱；未顯示則回傳空字串。',
    },
    invoiceNumber: {
      type: 'string',
      description: '統一發票號碼（2大寫英文+8數字，去連字號）；無則回傳空字串。',
    },
    date: {
      type: 'string',
      description: '西元開立日期 YYYY-MM-DD；僅有期別無日或無法辨識則回傳空字串。',
    },
    randomCode: {
      type: 'string',
      description: '4碼數字隨機碼；無則回傳空字串。',
    },
    totalAmount: {
      type: 'number',
      description: '最終實付總計整數金額（非負數）。',
    },
    items: {
      type: 'array',
      description: '正向購買商品明細（不含獨立折扣）。',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '商品名稱' },
          quantity: { type: 'number', description: '數量（大於 0）' },
          unitPrice: { type: 'number', description: '單價（非負數）' },
          subtotal: { type: 'number', description: '品項實計小計（非負數）' },
          category: { type: 'string', description: '支出分類名稱或空字串' },
        },
        required: ['name', 'quantity', 'unitPrice', 'subtotal', 'category'],
      },
    },
    discounts: {
      type: 'array',
      description: '獨立折扣、滿額折或點數折抵項目。',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '折扣名稱，未印出則回傳空字串' },
          amount: { type: 'number', description: '折抵正數金額' },
          category: { type: 'string', description: '對應分類名稱或空字串' },
        },
        required: ['name', 'amount', 'category'],
      },
    },
  },
  required: ['merchant', 'invoiceNumber', 'date', 'randomCode', 'totalAmount', 'items', 'discounts'],
};

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';

  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...chunk);
  }

  return btoa(binary);
}

function sanitizeAiParams(
  rawModel: unknown,
  rawThinkingLevel: unknown,
  rawMediaResolution: unknown
): {
  model: SupportedModelId;
  thinkingLevel: ThinkingLevel;
  mediaResolution: MediaResolution;
} {
  const modelCandidate = typeof rawModel === 'string' ? rawModel.trim() : '';
  const model: SupportedModelId =
    modelCandidate in MODEL_THINKING_RULES ? (modelCandidate as SupportedModelId) : DEFAULT_MODEL;

  const rule = MODEL_THINKING_RULES[model];
  const thinkingCandidate = typeof rawThinkingLevel === 'string' ? rawThinkingLevel.trim() : '';
  const thinkingLevel: ThinkingLevel = rule.allowed.includes(thinkingCandidate as ThinkingLevel)
    ? (thinkingCandidate as ThinkingLevel)
    : rule.defaultLevel;

  const resolutionCandidate =
    typeof rawMediaResolution === 'string' ? rawMediaResolution.trim() : '';
  const mediaResolution: MediaResolution = ALLOWED_RESOLUTIONS.has(
    resolutionCandidate as MediaResolution
  )
    ? (resolutionCandidate as MediaResolution)
    : DEFAULT_MEDIA_RESOLUTION;

  return { model, thinkingLevel, mediaResolution };
}

function sanitizeCategories(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const cleaned = entry.trim().slice(0, MAX_CATEGORY_NAME_LENGTH);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
    if (result.length >= MAX_CATEGORIES_COUNT) break;
  }

  return result;
}

function sanitizeQrContext(raw: unknown): ParsedQrContext | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;

  const invoiceNumber = normalizeInvoiceNumber(obj.invoiceNumber);
  const date = normalizeValidDate(obj.date);
  const randomCode = normalizeRandomCode(obj.randomCode);
  const parsedTotal = Number(obj.totalAmount);
  const totalAmount =
    Number.isFinite(parsedTotal) && parsedTotal > 0 ? Math.round(parsedTotal) : 0;

  const items: NormalizedInvoiceItem[] = [];
  if (Array.isArray(obj.items)) {
    for (const entry of obj.items) {
      if (!entry || typeof entry !== 'object') continue;
      const itemObj = entry as Record<string, unknown>;
      const name = typeof itemObj.name === 'string' ? itemObj.name.trim().slice(0, 80) : '';
      if (!name) continue;

      const parsedQty = Number(itemObj.quantity);
      const quantity = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1;
      const parsedUnitPrice = Number(itemObj.unitPrice);
      const parsedSubtotal = Number(itemObj.subtotal);
      let unitPrice =
        Number.isFinite(parsedUnitPrice) && parsedUnitPrice >= 0 ? parsedUnitPrice : 0;
      const subtotal =
        Number.isFinite(parsedSubtotal) && parsedSubtotal >= 0
          ? Math.round(parsedSubtotal)
          : Math.round(quantity * unitPrice);

      if (unitPrice === 0 && subtotal > 0 && quantity > 0) {
        unitPrice = Math.round((subtotal / quantity) * 100) / 100;
      }

      items.push({
        name,
        quantity,
        unitPrice,
        subtotal,
        category: '',
      });
      if (items.length >= 40) break;
    }
  }

  if (!invoiceNumber && totalAmount <= 0 && items.length === 0) {
    return null;
  }

  return {
    invoiceNumber,
    date,
    randomCode,
    totalAmount,
    items,
  };
}

async function extractParseInvoiceRequest(
  request: Request
): Promise<{ ok: true; data: ExtractedInvoiceRequest } | { ok: false; response: Response }> {
  const contentType = (request.headers.get('content-type') || '').toLowerCase();

  if (contentType.includes('multipart/form-data')) {
    const contentLengthHeader = request.headers.get('content-length');
    if (contentLengthHeader && Number(contentLengthHeader) > MAX_REQUEST_BYTES) {
      return {
        ok: false,
        response: jsonResponse({ error: '上傳影像體積過大，請重新框選較小範圍或重拍。' }, 413),
      };
    }

    let formData: FormData;
    try {
      formData = await request.formData();
    } catch {
      return {
        ok: false,
        response: jsonResponse({ error: '無法讀取表單影像資料，請重試。' }, 400),
      };
    }

    const imageEntry = formData.get('image');
    if (
      !imageEntry ||
      typeof imageEntry !== 'object' ||
      typeof (imageEntry as Blob).arrayBuffer !== 'function'
    ) {
      return {
        ok: false,
        response: jsonResponse({ error: '缺少發票影像資料' }, 400),
      };
    }

    const imageBlob = imageEntry as Blob;
    if (imageBlob.size <= 0) {
      return {
        ok: false,
        response: jsonResponse({ error: '缺少發票影像資料' }, 400),
      };
    }

    if (imageBlob.size > MAX_IMAGE_BYTES) {
      return {
        ok: false,
        response: jsonResponse({ error: '裁切後影像仍超過 2MB 上限，請縮小選取範圍後重試。' }, 413),
      };
    }

    const fallbackMime = formData.get('mimeType');
    const rawMime = (
      imageBlob.type || (typeof fallbackMime === 'string' ? fallbackMime : '')
    )
      .trim()
      .toLowerCase();
    if (!ALLOWED_MIME_TYPES.has(rawMime as SupportedImageMimeType)) {
      return {
        ok: false,
        response: jsonResponse({ error: '不支援的影像格式，僅支援 JPEG、PNG 或 WebP。' }, 400),
      };
    }

    let rawCategories: unknown = [];
    const categoriesEntry = formData.get('categories');
    if (typeof categoriesEntry === 'string' && categoriesEntry.trim()) {
      try {
        rawCategories = JSON.parse(categoriesEntry);
      } catch {
        rawCategories = [];
      }
    }

    let rawQrContext: unknown = null;
    const qrContextEntry = formData.get('qrContext');
    if (typeof qrContextEntry === 'string' && qrContextEntry.trim()) {
      try {
        rawQrContext = JSON.parse(qrContextEntry);
      } catch {
        rawQrContext = null;
      }
    }

    const buffer = await imageBlob.arrayBuffer();
    const imageBase64 = arrayBufferToBase64(buffer);
    const { model, thinkingLevel, mediaResolution } = sanitizeAiParams(
      formData.get('model'),
      formData.get('thinkingLevel'),
      formData.get('mediaResolution')
    );

    return {
      ok: true,
      data: {
        imageBase64,
        mimeType: rawMime as SupportedImageMimeType,
        imageBytes: imageBlob.size,
        categories: sanitizeCategories(rawCategories),
        qrContext: sanitizeQrContext(rawQrContext),
        model,
        thinkingLevel,
        mediaResolution,
      },
    };
  }

  if (contentType.includes('application/json')) {
    const contentLengthHeader = request.headers.get('content-length');
    if (contentLengthHeader && Number(contentLengthHeader) > MAX_REQUEST_BYTES) {
      return {
        ok: false,
        response: jsonResponse({ error: '上傳影像體積過大，請重新框選較小範圍或重拍。' }, 413),
      };
    }

    let rawText: string;
    try {
      rawText = await request.text();
    } catch {
      return { ok: false, response: jsonResponse({ error: '無法讀取請求內容' }, 400) };
    }

    if (rawText.length > MAX_REQUEST_BYTES) {
      return {
        ok: false,
        response: jsonResponse({ error: '上傳影像體積過大，請重新框選較小範圍或重拍。' }, 413),
      };
    }

    let body: ParseInvoiceJsonBody;
    try {
      body = JSON.parse(rawText) as ParseInvoiceJsonBody;
    } catch {
      return { ok: false, response: jsonResponse({ error: '無效的 JSON 請求格式' }, 400) };
    }

    const imageBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : '';
    const mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim().toLowerCase() : '';

    if (!imageBase64) {
      return { ok: false, response: jsonResponse({ error: '缺少發票影像資料' }, 400) };
    }

    if (imageBase64.length > MAX_BASE64_LENGTH) {
      return {
        ok: false,
        response: jsonResponse({ error: '裁切後影像仍超過 2MB 上限，請縮小選取範圍後重試。' }, 413),
      };
    }

    if (!ALLOWED_MIME_TYPES.has(mimeType as SupportedImageMimeType)) {
      return {
        ok: false,
        response: jsonResponse({ error: '不支援的影像格式，僅支援 JPEG、PNG 或 WebP。' }, 400),
      };
    }

    const { model, thinkingLevel, mediaResolution } = sanitizeAiParams(
      body.model,
      body.thinkingLevel,
      body.mediaResolution
    );

    return {
      ok: true,
      data: {
        imageBase64,
        mimeType: mimeType as SupportedImageMimeType,
        imageBytes: Math.floor((imageBase64.length * 3) / 4),
        categories: sanitizeCategories(body.categories),
        qrContext: sanitizeQrContext(body.qrContext),
        model,
        thinkingLevel,
        mediaResolution,
      },
    };
  }

  return {
    ok: false,
    response: jsonResponse({ error: '請求格式必須為 multipart/form-data 或 application/json' }, 415),
  };
}

function normalizeValidDate(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return '';

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return '';
  }

  const testDate = new Date(Date.UTC(year, month - 1, day));
  if (
    testDate.getUTCFullYear() !== year ||
    testDate.getUTCMonth() !== month - 1 ||
    testDate.getUTCDate() !== day
  ) {
    return '';
  }

  return trimmed;
}

function normalizeInvoiceNumber(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z]{2}\d{8}$/.test(cleaned) ? cleaned : '';
}

function normalizeRandomCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim();
  return /^\d{4}$/.test(cleaned) ? cleaned : '';
}

function normalizeModelOutput(
  raw: Record<string, unknown>,
  allowedCategories: string[],
  qrContext?: ParsedQrContext | null
): NormalizedPaperInvoiceResult {
  const categorySet = new Set(allowedCategories);

  const merchant = typeof raw.merchant === 'string' ? raw.merchant.trim() : '';
  const modelInvoiceNumber = normalizeInvoiceNumber(raw.invoiceNumber);
  const modelDate = normalizeValidDate(raw.date);
  const modelRandomCode = normalizeRandomCode(raw.randomCode);

  const invoiceNumber = qrContext?.invoiceNumber || modelInvoiceNumber;
  const date = qrContext?.date || modelDate;
  const randomCode = qrContext?.randomCode || modelRandomCode;

  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const parsedItems: NormalizedInvoiceItem[] = [];

  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!name) continue;

    const parsedQty = Number(obj.quantity);
    const quantity = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1;

    const parsedUnitPrice = Number(obj.unitPrice);
    const parsedSubtotal = Number(obj.subtotal);

    let unitPrice = Number.isFinite(parsedUnitPrice) && parsedUnitPrice >= 0 ? parsedUnitPrice : 0;
    const subtotal =
      Number.isFinite(parsedSubtotal) && parsedSubtotal >= 0
        ? Math.round(parsedSubtotal)
        : Math.round(quantity * unitPrice);

    if (unitPrice === 0 && subtotal > 0 && quantity > 0) {
      unitPrice = Math.round((subtotal / quantity) * 100) / 100;
    }

    const rawCat = typeof obj.category === 'string' ? obj.category.trim() : '';
    const category = categorySet.has(rawCat) ? rawCat : '';

    parsedItems.push({
      name,
      quantity,
      unitPrice,
      subtotal,
      category,
    });
  }

  const items =
    qrContext && qrContext.items.length > 0 && parsedItems.length === 0
      ? qrContext.items
      : parsedItems;

  const rawDiscounts = Array.isArray(raw.discounts) ? raw.discounts : [];
  const discounts: NormalizedInvoiceDiscount[] = [];

  for (const entry of rawDiscounts) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const rawAmount = Number(obj.amount);
    if (!Number.isFinite(rawAmount)) continue;
    const amount = Math.abs(Math.round(rawAmount));
    if (amount <= 0) continue;

    // 若照片未印折扣名稱，刻意保留空字串交由使用者於表單填寫
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    const rawCat = typeof obj.category === 'string' ? obj.category.trim() : '';
    const category = categorySet.has(rawCat) ? rawCat : '';

    discounts.push({
      name,
      amount,
      category,
    });
  }

  const parsedTotal = Number(raw.totalAmount);
  const computedFallbackTotal = Math.max(
    0,
    items.reduce((sum, it) => sum + it.subtotal, 0) -
      discounts.reduce((sum, d) => sum + d.amount, 0)
  );
  const modelTotalAmount =
    Number.isFinite(parsedTotal) && parsedTotal > 0
      ? Math.round(parsedTotal)
      : Math.round(computedFallbackTotal);
  const totalAmount =
    qrContext && qrContext.totalAmount > 0 ? qrContext.totalAmount : modelTotalAmount;

  return {
    merchant,
    invoiceNumber,
    date,
    randomCode,
    totalAmount,
    items,
    discounts,
    source: 'paper',
  };
}

/**
 * 建構提供予 Gemini 模型之精簡繁體中文發票解析指令
 * 若附帶電子發票 QR 上下文，切換為「QR 混合補強指令」由模型專注補出店家名稱、分類與缺漏明細折扣。
 */
function buildPromptText(categories: string[], qrContext?: ParsedQrContext | null): string {
  const categoryGuide =
    categories.length > 0
      ? `支出分類清單：[${categories.map((c) => `"${c}"`).join(', ')}]，僅挑選完全一致字串，無合適則填 ""。`
      : '未提供分類清單，category 欄位一律填 ""。';

  if (qrContext) {
    const qrFacts: string[] = [];
    if (qrContext.invoiceNumber) qrFacts.push(`發票號碼=${qrContext.invoiceNumber}`);
    if (qrContext.date) qrFacts.push(`日期=${qrContext.date}`);
    if (qrContext.randomCode) qrFacts.push(`隨機碼=${qrContext.randomCode}`);
    if (qrContext.totalAmount > 0) qrFacts.push(`總金額=${qrContext.totalAmount}`);

    const qrItemsSummary =
      qrContext.items.length > 0
        ? `QR已解出品項：\n${qrContext.items
            .map((it) => `- ${it.name} × ${it.quantity} (單價 ${it.unitPrice}, 小計 ${it.subtotal})`)
            .join('\n')}`
        : 'QR未含商品明細（純金額碼或明細缺漏）。';

    return [
      '以下提供同一張台灣電子發票的「已離線解出 QR 權威資訊」與實拍照片，請結合兩者嚴格依 JSON Schema 輸出：',
      `已知 QR 欄位：${qrFacts.join('、') || '無'}`,
      qrItemsSummary,
      '規則如下：',
      '1. merchant：從照片上方或標題處辨識實際印出的店家／商號文字（含門市別），勿猜測杜撰，看不到填 ""。',
      '2. invoiceNumber / date / randomCode / totalAmount：一律沿用上方已知 QR 權威數值（無者依圖片補上）。',
      '3. items：若上方 QR 已有完整品項且照片沒有多出未列明細，請保留 QR 既有品項與金額並依分類清單補填 category；若照片下方連印交易明細且 QR 未包含或缺漏，請從照片補齊品項與分類；若 QR 無品項且照片亦無印明細，items 輸出空陣列 [] 勿杜撰。',
      '4. discounts：若照片交易明細有獨立折扣、滿額折或點數折抵，請拆至此處並填正數 amount（無名稱填 ""，勿補字）。',
      `5. category：${categoryGuide}`,
    ].join('\n');
  }

  return [
    '辨識台灣紙本發票或收據照片，嚴格依 JSON Schema 輸出：',
    '1. merchant：僅取照片實際印出店名，勿猜測改寫，看不到填 ""。',
    '2. date：西元 YYYY-MM-DD（民國年+1911，例 115/11/20 -> 2026-11-20）；僅印期別無確切日期填 ""。',
    '3. invoiceNumber：2碼英文+8碼數字（去連字號），無則 ""；randomCode：4碼數字，無則 ""。',
    '4. items：列出正向商品品名、數量、單價、小計；未分開標示時 quantity=1、unitPrice=subtotal。',
    '5. discounts：折扣、滿額折、點數折抵等負向項目拆至此處，amount 填正數；照片無名稱則填 ""，勿補字。',
    `6. category：${categoryGuide}`,
    '7. totalAmount：發票最終實付整數金額。',
  ].join('\n');
}

/**
 * 從 Interactions REST API 回應物件抽取模型文字輸出
 * 嚴格篩選 model_output 步驟，避免把內部 thought 步驟混入結構化 JSON。
 */
function extractInteractionOutputText(payload: InteractionApiResponse): string {
  if (Array.isArray(payload.steps)) {
    const modelChunks: string[] = [];
    for (const step of payload.steps) {
      if (step?.type !== 'model_output' || !Array.isArray(step.content)) continue;
      for (const part of step.content) {
        if (part?.type === 'text' && typeof part.text === 'string') {
          modelChunks.push(part.text);
        }
      }
    }
    const joined = modelChunks.join('').trim();
    if (joined) return joined;
  }

  if (typeof payload.output_text === 'string' && payload.output_text.trim()) {
    return payload.output_text.trim();
  }

  if (Array.isArray(payload.outputs)) {
    const legacyChunks = payload.outputs
      .filter((out) => typeof out?.text === 'string')
      .map((out) => out.text as string);
    const joined = legacyChunks.join('').trim();
    if (joined) return joined;
  }

  return '';
}

function toOptionalTokenCount(val: unknown): number | undefined {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    return undefined;
  }
  return Math.round(val);
}

/**
 * 安全解析 Gemini API 拋出或回傳之錯誤訊息，擷取狀態碼與摘要（絕不外洩 API Key）
 */
function extractSafeGeminiError(err: unknown): { status?: number; summary: string } {
  if (!err || typeof err !== 'object') {
    return { summary: String(err || '未知錯誤').slice(0, 200) };
  }

  const errObj = err as {
    statusCode?: unknown;
    status?: unknown;
    body?: unknown;
    message?: unknown;
  };

  const status =
    typeof errObj.statusCode === 'number'
      ? errObj.statusCode
      : typeof errObj.status === 'number'
        ? errObj.status
        : undefined;

  let detail = '';

  if (typeof errObj.body === 'string' && errObj.body.trim()) {
    try {
      const rawParsed = JSON.parse(errObj.body) as unknown;
      const parsed = (Array.isArray(rawParsed) ? rawParsed[0] : rawParsed) as {
        error?: { message?: string; status?: string; code?: number };
        message?: string;
      };
      if (parsed?.error?.message) {
        const codePart = parsed.error.status ? `${parsed.error.status}: ` : '';
        detail = `${codePart}${parsed.error.message}`;
      } else if (parsed?.message) {
        detail = parsed.message;
      } else {
        detail = errObj.body.trim();
      }
    } catch {
      detail = errObj.body.trim();
    }
  } else if (errObj.body && typeof errObj.body === 'object') {
    const bodyObj = errObj.body as { error?: { message?: string; status?: string } };
    if (bodyObj.error?.message) {
      detail = bodyObj.error.message;
    }
  }

  if (!detail && typeof errObj.message === 'string') {
    detail = errObj.message;
  }

  // 防禦性過濾：避免任何類似 Google API Key 字樣外洩到前端訊息
  const sanitized = detail.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]').slice(0, 240);
  return { status, summary: sanitized || '未知上游錯誤' };
}

function resolveDailyParseInvoiceLimit(rawLimit: string | undefined): number {
  if (typeof rawLimit !== 'string') {
    return DEFAULT_DAILY_PARSE_INVOICE_LIMIT;
  }
  const trimmed = rawLimit.trim();
  if (!/^\d+$/.test(trimmed)) {
    return DEFAULT_DAILY_PARSE_INVOICE_LIMIT;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_DAILY_PARSE_INVOICE_LIMIT;
}

function parseQuotaCount(rawValue: unknown): number {
  if (typeof rawValue !== 'string') {
    return 0;
  }
  const trimmed = rawValue.trim();
  if (!/^\d+$/.test(trimmed)) {
    return 0;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/**
 * 檢查並累計當日（UTC）紙本發票 AI 辨識呼叫額度
 * - 未綁定 MARKET_KV 時略過限額檢查以維持向下相容。
 * - KV 讀寫異常時安全降級放行，避免阻斷正常辨識服務。
 */
async function checkAndConsumeParseInvoiceQuota(
  env: Env
): Promise<{ allowed: true } | { allowed: false; limit: number }> {
  if (!env.MARKET_KV) {
    return { allowed: true };
  }

  const limit = resolveDailyParseInvoiceLimit(env.DAILY_PARSE_INVOICE_LIMIT);
  const quotaKey = `${PARSE_INVOICE_QUOTA_KV_PREFIX}${new Date().toISOString().slice(0, 10)}`;

  try {
    const rawCount = await env.MARKET_KV.get(quotaKey, 'text');
    const currentCount = parseQuotaCount(rawCount);
    if (currentCount >= limit) {
      return { allowed: false, limit };
    }
    await env.MARKET_KV.put(quotaKey, String(currentCount + 1), {
      expirationTtl: PARSE_INVOICE_QUOTA_TTL_SECONDS,
    });
    return { allowed: true };
  } catch {
    console.warn('[parse-invoice] KV 每日額度讀寫異常，已安全降級放行。');
    return { allowed: true };
  }
}

function resolveGeminiInteractionsEndpoint(rawBaseUrl?: string): string {
  if (typeof rawBaseUrl !== 'string') {
    return GEMINI_INTERACTIONS_ENDPOINT;
  }
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) {
    return GEMINI_INTERACTIONS_ENDPOINT;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return GEMINI_INTERACTIONS_ENDPOINT;
    }
  } catch {
    return GEMINI_INTERACTIONS_ENDPOINT;
  }
  const normalized = trimmed.replace(/\/+$/, '');
  if (normalized.endsWith('/v1beta/interactions')) {
    return normalized;
  }
  if (normalized.endsWith('/v1beta')) {
    return `${normalized}/interactions`;
  }
  return `${normalized}/v1beta/interactions`;
}

async function handleParseInvoice(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: '僅支援 POST 請求' }, 405);
  }

  const apiKey = typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '';
  if (!apiKey) {
    return jsonResponse(
      { error: '伺服器尚未設定 GEMINI_API_KEY，請先於 Cloudflare Worker Secrets 完成設定。' },
      503
    );
  }

  const reqStartMs = performance.now();
  const extracted = await extractParseInvoiceRequest(request);
  if (!extracted.ok) {
    return extracted.response;
  }

  const quotaCheck = await checkAndConsumeParseInvoiceQuota(env);
  if (!quotaCheck.allowed) {
    return jsonResponse(
      {
        error: `今日紙本發票 AI 辨識次數已達每日安全上限（${quotaCheck.limit} 次），請明日再試。`,
      },
      429
    );
  }

  const {
    imageBase64,
    mimeType,
    imageBytes,
    categories,
    qrContext,
    model,
    thinkingLevel,
    mediaResolution,
  } = extracted.data;
  const prepDurationMs = Math.max(0, Math.round(performance.now() - reqStartMs));

  const endpoint = resolveGeminiInteractionsEndpoint(env.GEMINI_API_BASE_URL);
  const cfAigToken = typeof env.CF_AIG_TOKEN === 'string' ? env.CF_AIG_TOKEN.trim() : '';
  const requestHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-goog-api-key': apiKey,
    'Api-Revision': GEMINI_API_REVISION,
  };
  if (cfAigToken && endpoint !== GEMINI_INTERACTIONS_ENDPOINT) {
    requestHeaders['cf-aig-authorization'] = `Bearer ${cfAigToken}`;
  }

  try {
    const aiStartMs = performance.now();
    const geminiResponse = await fetch(endpoint, {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify({
        model,
        store: false,
        system_instruction:
          '你是專精台灣發票與收據辨識的記帳助理，只根據圖片與已知權威資訊輸出嚴格合法 JSON，絕不杜撰不存在資訊。',
        generation_config: {
          thinking_level: thinkingLevel,
        },
        input: [
          { type: 'text', text: buildPromptText(categories, qrContext) },
          {
            type: 'image',
            data: imageBase64,
            mime_type: mimeType,
            resolution: mediaResolution,
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: PAPER_INVOICE_RESPONSE_SCHEMA,
        },
      }),
    });

    if (!geminiResponse.ok) {
      const errBodyText = await geminiResponse.text().catch(() => '');
      const { status, summary } = extractSafeGeminiError({
        statusCode: geminiResponse.status,
        body: errBodyText,
      });
      console.error('[parse-invoice] Gemini API 呼叫失敗:', status ?? 'unknown', summary);
      const statusLabel = status ? `HTTP ${status}` : '呼叫異常';
      return jsonResponse(
        { error: `紙本發票辨識失敗（${statusLabel}）：${summary}` },
        502
      );
    }

    const interaction = (await geminiResponse.json()) as InteractionApiResponse;
    const aiDurationMs = Math.max(0, Math.round(performance.now() - aiStartMs));
    const outputText = extractInteractionOutputText(interaction);

    if (!outputText) {
      return jsonResponse({ error: 'AI 未能回傳有效辨識內容，請確認照片清晰度後重拍。' }, 502);
    }

    let parsedJson: Record<string, unknown>;
    try {
      parsedJson = JSON.parse(outputText) as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: 'AI 回傳格式異常，請重新辨識。' }, 502);
    }

    const result = normalizeModelOutput(parsedJson, categories, qrContext);
    const workerDurationMs = Math.max(0, Math.round(performance.now() - reqStartMs));
    const meta: ParseInvoiceMeta = {
      model,
      thinkingLevel,
      mediaResolution,
      aiDurationMs,
      workerDurationMs,
      imageBytes,
      inputTokens: toOptionalTokenCount(interaction.usage?.total_input_tokens),
      outputTokens: toOptionalTokenCount(interaction.usage?.total_output_tokens),
      thoughtTokens: toOptionalTokenCount(interaction.usage?.total_thought_tokens),
    };

    const serverTiming = `prep;dur=${prepDurationMs}, gemini;dur=${aiDurationMs}, total;dur=${workerDurationMs}`;
    return jsonResponse({ result, meta }, 200, { 'Server-Timing': serverTiming });
  } catch (err: unknown) {
    const { status, summary } = extractSafeGeminiError(err);
    console.error('[parse-invoice] Gemini API 連線異常:', status ?? 'unknown', summary);
    const statusLabel = status ? `HTTP ${status}` : '連線異常';
    return jsonResponse(
      { error: `紙本發票辨識失敗（${statusLabel}）：${summary}` },
      502
    );
  }
}

export const invoiceRoute: WorkerRoute = {
  name: "parse-invoice",
  match: (pathname) => pathname === "/api/parse-invoice",
  handle: (request, _url, _pathname, env) => handleParseInvoice(request, env),
};
