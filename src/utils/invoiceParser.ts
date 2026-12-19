
export interface ParsedInvoiceItem {
  name: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  category: string;
}

export interface ParsedInvoiceDiscount {
  name: string;
  amount: number;
  category: string;
}

export interface ParsedInvoiceResult {
  invoiceNumber: string;
  date: string;
  randomCode: string;
  totalAmount: number;
  items: ParsedInvoiceItem[];
  merchant?: string;
  discounts?: ParsedInvoiceDiscount[];
  source?: 'qr' | 'paper';
}

function parseItemDetails(raw: string): ParsedInvoiceItem[] {
  const items: ParsedInvoiceItem[] = [];

  const cleaned = raw.replace(/^[:*]+/, '');
  if (!cleaned) {
    return items;
  }

  const tokens = cleaned.split(':');

  for (let i = 0; i + 2 < tokens.length; i += 3) {
    const name = tokens[i]?.trim();
    const qtyStr = tokens[i + 1]?.trim();
    const priceStr = tokens[i + 2]?.trim();

    // 品名不得為空
    if (!name) {
      continue;
    }

    const quantity = Number(qtyStr);
    const unitPrice = Number(priceStr);

    if (Number.isNaN(quantity) || !Number.isFinite(quantity) || Number.isNaN(unitPrice) || !Number.isFinite(unitPrice)) {
      continue;
    }

    const subtotal = Math.round(quantity * unitPrice);

    items.push({
      name,
      quantity,
      unitPrice,
      subtotal,
      category: '未分類'
    });
  }

  return items;
}

export function parseTaiwanInvoice(leftCode: string, rightCode?: string): ParsedInvoiceResult {
  if (!leftCode || typeof leftCode !== 'string') {
    throw new Error('發票左碼格式錯誤或無效');
  }

  if (leftCode.length < 77) {
    throw new Error('發票左碼長度不足，至少需 77 碼');
  }

  const invoiceNumber = leftCode.slice(0, 10);
  if (!/^[A-Z]{2}\d{8}$/.test(invoiceNumber)) {
    throw new Error('發票號碼格式錯誤，需為 2 碼大寫英文加上 8 碼數字');
  }

  const dateRaw = leftCode.slice(10, 17);
  if (!/^\d{7}$/.test(dateRaw)) {
    throw new Error('發票開立日期格式錯誤');
  }

  const rocYear = parseInt(dateRaw.slice(0, 3), 10);
  const month = parseInt(dateRaw.slice(3, 5), 10);
  const day = parseInt(dateRaw.slice(5, 7), 10);

  const ceYear = rocYear + 1911;

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new Error('發票開立日期格式錯誤');
  }

  const testDate = new Date(ceYear, month - 1, day);
  if (
    testDate.getFullYear() !== ceYear ||
    testDate.getMonth() !== month - 1 ||
    testDate.getDate() !== day
  ) {
    throw new Error('發票開立日期格式錯誤');
  }

  const formattedDate = `${ceYear}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

  const randomCode = leftCode.slice(17, 21);

  const totalAmountHex = leftCode.slice(29, 37);
  if (!/^[0-9a-fA-F]{8}$/.test(totalAmountHex)) {
    throw new Error('發票總金額非有效16進位格式錯誤');
  }

  const totalAmount = parseInt(totalAmountHex, 16);
  if (Number.isNaN(totalAmount)) {
    throw new Error('發票總金額非有效16進位格式錯誤');
  }

  let items: ParsedInvoiceItem[] = [];

  if (leftCode.length > 77) {
    const leftItemRaw = leftCode.slice(77);
    items = items.concat(parseItemDetails(leftItemRaw));
  }

  if (rightCode && typeof rightCode === 'string' && rightCode.trim().length > 0) {
    items = items.concat(parseItemDetails(rightCode.trim()));
  }

  return {
    invoiceNumber,
    date: formattedDate,
    randomCode,
    totalAmount,
    items
  };
}

/** 別名導出以增強命名相容性 */
export const parseInvoiceQRCode = parseTaiwanInvoice;
