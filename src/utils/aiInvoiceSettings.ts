
/** 支援之紙本發票辨識 Gemini 模型代碼 */
export type AiInvoiceModelId =
  | 'gemini-3.6-flash'
  | 'gemini-3.8-flash'
  | 'gemini-3.5-flash-lite'
  | 'gemini-4-hydrogen'
  | 'gemini-helium';

export type AiThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export type AiMediaResolution = 'low' | 'medium' | 'high';

export interface AiInvoiceSettings {
  /** 選用之 Gemini 模型代碼 */
  model: AiInvoiceModelId;
  thinkingLevel: AiThinkingLevel;
  mediaResolution: AiMediaResolution;
}

export interface AiInvoiceModelOption {
  id: AiInvoiceModelId;
  label: string;
  description: string;
  supportedThinkingLevels: readonly AiThinkingLevel[];
  defaultThinkingLevel: AiThinkingLevel;
}

export interface AiThinkingLevelOption {
  value: AiThinkingLevel;
  label: string;
  description: string;
}

export interface AiMediaResolutionOption {
  value: AiMediaResolution;
  label: string;
  description: string;
}

export const AI_INVOICE_SETTINGS_STORAGE_KEY = 'sanddollar_ai_invoice_settings';

/** 支援的 Gemini 模型與合法思考層級對照清單 */
export const AI_INVOICE_MODELS: readonly AiInvoiceModelOption[] = [
  {
    id: 'gemini-3.6-flash',
    label: 'Gemini 3.6 Flash（推薦平衡）',
    description: '支援極簡思考，兼顧辨識速度與中文明細準確率，免費層配額穩定',
    supportedThinkingLevels: ['minimal', 'low', 'medium', 'high'],
    defaultThinkingLevel: 'minimal',
  },
  {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash-Lite（極速輕量）',
    description: '高吞吐量結構化抽取最速模型，適合快速辨識清晰發票',
    supportedThinkingLevels: ['minimal', 'low', 'medium', 'high'],
    defaultThinkingLevel: 'minimal',
  },
  {
    id: 'gemini-3.8-flash',
    label: 'Gemini 3.8 Flash（高精度）',
    description: '較高推理能力與版面理解度；不支援 minimal，最低為 low',
    supportedThinkingLevels: ['low', 'medium', 'high'],
    defaultThinkingLevel: 'low',
  },
  {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen（新一代模型）',
    description: '預設思考較深、回應較久，適合極複雜版面發票對比實測',
    supportedThinkingLevels: ['low', 'medium', 'high'],
    defaultThinkingLevel: 'low',
  },
  {
    id: 'gemini-helium',
    label: 'Gemini Helium（支援極簡思考，對比 3.6 Flash）',
    description: '支援 minimal 思考，可與 Gemini 3.6 Flash 於相同設定下對比速度與準確率',
    supportedThinkingLevels: ['minimal', 'low', 'medium', 'high'],
    defaultThinkingLevel: 'minimal',
  },
] as const;

export const AI_THINKING_LEVEL_OPTIONS: readonly AiThinkingLevelOption[] = [
  {
    value: 'minimal',
    label: 'minimal（極簡，最快）',
    description: '幾乎不產生額外內部推理，大幅縮短等待時間',
  },
  {
    value: 'low',
    label: 'low（低度思考）',
    description: '輕量推理，適合長清單折扣核對或 gemini-3.8 / 4 模型最低設定',
  },
  {
    value: 'medium',
    label: 'medium（中度思考）',
    description: '多模型預設平衡點，等待時間明顯較長',
  },
  {
    value: 'high',
    label: 'high（高度思考，最慢）',
    description: '最深度的推理檢查，僅建議於模糊或極難辨識發票時使用',
  },
] as const;

export const AI_MEDIA_RESOLUTION_OPTIONS: readonly AiMediaResolutionOption[] = [
  {
    value: 'low',
    label: 'low（280 tokens，最快）',
    description: '視覺輸入最少、延遲最低，適合字體較大且單純的收據',
  },
  {
    value: 'medium',
    label: 'medium（560 tokens，推薦平衡）',
    description: '視覺 token 砍半且多數發票細字已達準確率飽和',
  },
  {
    value: 'high',
    label: 'high（1,120 tokens，高細節）',
    description: '保留最多微小字元細節，適合長清單或反光皺摺熱感紙',
  },
] as const;

export const DEFAULT_AI_INVOICE_SETTINGS: AiInvoiceSettings = {
  model: 'gemini-3.6-flash',
  thinkingLevel: 'minimal',
  mediaResolution: 'medium',
};

const VALID_MODEL_MAP = new Map<string, AiInvoiceModelOption>(
  AI_INVOICE_MODELS.map((item) => [item.id, item])
);

const VALID_RESOLUTIONS = new Set<AiMediaResolution>(['low', 'medium', 'high']);

/**
 * 取得指定模型官方支援的思考層級清單
 *
 * @param model - Gemini 模型代碼
 * @returns 合法的思考層級陣列
 */
export function getSupportedThinkingLevels(model: AiInvoiceModelId): AiThinkingLevel[] {
  const matched = VALID_MODEL_MAP.get(model);
  return matched ? [...matched.supportedThinkingLevels] : ['minimal', 'low', 'medium', 'high'];
}

export function normalizeAiInvoiceSettings(
  raw?: Partial<AiInvoiceSettings> | null
): AiInvoiceSettings {
  const modelKey = typeof raw?.model === 'string' ? raw.model.trim() : '';
  const modelOption =
    VALID_MODEL_MAP.get(modelKey) || VALID_MODEL_MAP.get(DEFAULT_AI_INVOICE_SETTINGS.model)!;

  const rawThinking = typeof raw?.thinkingLevel === 'string' ? raw.thinkingLevel.trim() : '';
  const thinkingLevel = modelOption.supportedThinkingLevels.includes(rawThinking as AiThinkingLevel)
    ? (rawThinking as AiThinkingLevel)
    : modelOption.defaultThinkingLevel;

  const rawResolution = typeof raw?.mediaResolution === 'string' ? raw.mediaResolution.trim() : '';
  const mediaResolution = VALID_RESOLUTIONS.has(rawResolution as AiMediaResolution)
    ? (rawResolution as AiMediaResolution)
    : DEFAULT_AI_INVOICE_SETTINGS.mediaResolution;

  return {
    model: modelOption.id,
    thinkingLevel,
    mediaResolution,
  };
}

import { readLocalStorage, writeLocalStorage } from '@/storage/browserStorage';

export function loadAiInvoiceSettings(): AiInvoiceSettings {
  try {
    const rawText = readLocalStorage(AI_INVOICE_SETTINGS_STORAGE_KEY);
    if (!rawText) {
      return { ...DEFAULT_AI_INVOICE_SETTINGS };
    }
    const parsed = JSON.parse(rawText) as Partial<AiInvoiceSettings> | null;
    return normalizeAiInvoiceSettings(parsed);
  } catch {
    return { ...DEFAULT_AI_INVOICE_SETTINGS };
  }
}

export function saveAiInvoiceSettings(settings: Partial<AiInvoiceSettings>): AiInvoiceSettings {
  const normalized = normalizeAiInvoiceSettings(settings);
  writeLocalStorage(AI_INVOICE_SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
  return normalized;
}
