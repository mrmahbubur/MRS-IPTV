export type CheckoutCurrencyTab = 'bd' | 'intl';

export type CheckoutPaymentChannel =
  | 'bkash'
  | 'nagad'
  | 'binance'
  | 'skrill'
  | 'payoneer';

export interface SavedCheckoutPrefs {
  currencyTab: CheckoutCurrencyTab;
  paymentChannel: CheckoutPaymentChannel;
  customerName: string;
  email: string;
  mobileOrWhatsapp: string;
  updatedAt: string;
}

export const CHECKOUT_PREFS_STORAGE_KEY = 'mrs_checkout_prefs_v1';

const BD_CHANNELS: ReadonlySet<CheckoutPaymentChannel> = new Set([
  'bkash',
  'nagad',
  'binance',
]);

const INTL_CHANNELS: ReadonlySet<CheckoutPaymentChannel> = new Set([
  'binance',
  'skrill',
  'payoneer',
]);

export function normalizePaymentChannelForCurrency(
  currencyTab: CheckoutCurrencyTab,
  channel?: unknown
): CheckoutPaymentChannel {
  const raw = typeof channel === 'string' ? channel.trim().toLowerCase() : '';
  if (currencyTab === 'bd') {
    if (BD_CHANNELS.has(raw as CheckoutPaymentChannel)) {
      return raw as CheckoutPaymentChannel;
    }
    return 'bkash';
  }
  if (INTL_CHANNELS.has(raw as CheckoutPaymentChannel)) {
    return raw as CheckoutPaymentChannel;
  }
  return 'binance';
}

function sanitizeString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

export function loadCheckoutPrefs(storage?: Pick<Storage, 'getItem'> | null): SavedCheckoutPrefs | null {
  try {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return null;
    const raw = store.getItem(CHECKOUT_PREFS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;

    const currencyTab: CheckoutCurrencyTab = parsed.currencyTab === 'intl' ? 'intl' : 'bd';
    const paymentChannel = normalizePaymentChannelForCurrency(currencyTab, parsed.paymentChannel);
    const customerName = sanitizeString(parsed.customerName, 80);
    const email = sanitizeString(parsed.email, 160);
    const mobileOrWhatsapp = sanitizeString(parsed.mobileOrWhatsapp, 48);
    const updatedAt = sanitizeString(parsed.updatedAt, 48) || new Date().toISOString();

    return {
      currencyTab,
      paymentChannel,
      customerName,
      email,
      mobileOrWhatsapp,
      updatedAt,
    };
  } catch {
    return null;
  }
}

export interface SaveCheckoutPrefsInput {
  currencyTab?: CheckoutCurrencyTab;
  paymentChannel?: string | null;
  customerName?: string;
  email?: string;
  mobileOrWhatsapp?: string;
}

export function saveCheckoutPrefs(
  input: SaveCheckoutPrefsInput,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): SavedCheckoutPrefs | null {
  try {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return null;

    const existing = loadCheckoutPrefs(store);
    const currencyTab: CheckoutCurrencyTab =
      input.currencyTab === 'intl' || input.currencyTab === 'bd'
        ? input.currencyTab
        : existing?.currencyTab || 'bd';

    const requestedChannel =
      typeof input.paymentChannel === 'string' && input.paymentChannel !== 'email'
        ? input.paymentChannel
        : existing?.paymentChannel;
    const paymentChannel = normalizePaymentChannelForCurrency(currencyTab, requestedChannel);

    const customerName =
      input.customerName !== undefined
        ? sanitizeString(input.customerName, 80)
        : existing?.customerName || '';
    const email =
      input.email !== undefined
        ? sanitizeString(input.email, 160)
        : existing?.email || '';
    const mobileOrWhatsapp =
      input.mobileOrWhatsapp !== undefined
        ? sanitizeString(input.mobileOrWhatsapp, 48)
        : existing?.mobileOrWhatsapp || '';

    // Security invariant: never persist transaction IDs or uploaded receipts
    const payload: SavedCheckoutPrefs = {
      currencyTab,
      paymentChannel,
      customerName,
      email,
      mobileOrWhatsapp,
      updatedAt: new Date().toISOString(),
    };

    store.setItem(CHECKOUT_PREFS_STORAGE_KEY, JSON.stringify(payload));
    return payload;
  } catch {
    return null;
  }
}

export function clearCheckoutPrefs(storage?: Pick<Storage, 'removeItem'> | null): void {
  try {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    store?.removeItem(CHECKOUT_PREFS_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors
  }
}

export interface GroupBulkPassQuote {
  passCount: number;
  months: 6 | 12;
  currencyTab: CheckoutCurrencyTab;
  totalDevices: number;
  unitPriceLabel: string;
  totalPriceLabel: string;
  totalSavingsTk: number;
  totalSavingsLabel: string;
}

export function calculateGroupBulkPassQuote({
  passCount = 2,
  months = 6,
  currencyTab = 'bd',
}: {
  passCount?: number;
  months?: 6 | 12;
  currencyTab?: CheckoutCurrencyTab;
}): GroupBulkPassQuote {
  const safeCount = Math.min(5, Math.max(2, Math.round(Number(passCount) || 2)));
  const safeMonths: 6 | 12 = Number(months) === 12 ? 12 : 6;
  const safeCurrency: CheckoutCurrencyTab = currencyTab === 'intl' ? 'intl' : 'bd';

  const unitBd = safeMonths === 12 ? 1220 : 610;
  const unitUsd = safeMonths === 12 ? 12 : 6;
  const unitSavingsTk = safeMonths === 12 ? 100 : 50;
  const totalSavingsTk = unitSavingsTk * safeCount;

  const unitPriceLabel = safeCurrency === 'bd' ? `${unitBd} TK` : `$${unitUsd}`;
  const totalPriceLabel =
    safeCurrency === 'bd'
      ? `${(unitBd * safeCount).toLocaleString()} TK`
      : `$${unitUsd * safeCount}`;

  return {
    passCount: safeCount,
    months: safeMonths,
    currencyTab: safeCurrency,
    totalDevices: safeCount * 2,
    unitPriceLabel,
    totalPriceLabel,
    totalSavingsTk,
    totalSavingsLabel: `Save ${totalSavingsTk} TK`,
  };
}

export function buildBulkPassWhatsAppUrl({
  whatsappPhone = '8801810853282',
  passCount = 2,
  months = 6,
  currencyTab = 'bd',
  email = '',
}: {
  whatsappPhone?: string;
  passCount?: number;
  months?: 6 | 12;
  currencyTab?: CheckoutCurrencyTab;
  email?: string;
}): string {
  const cleanPhone = String(whatsappPhone || '8801810853282').replace(/[^\d]/g, '') || '8801810853282';
  const quote = calculateGroupBulkPassQuote({ passCount, months, currencyTab });
  const lines = [
    `Hello Admin, I want to order a Group / Watch-Party Bulk VIP Bundle (${quote.passCount} passes × ${quote.months} Months).`,
    `📺 Coverage: ${quote.passCount} separate codes (up to ${quote.totalDevices} devices total)`,
    `💳 Total Estimate: ${quote.totalPriceLabel} (${quote.totalSavingsLabel})`,
    email && email.trim() ? `✉️ Delivery Email: ${email.trim()}` : '',
    `Please share payment confirmation details so we can activate together.`,
  ].filter(Boolean);
  return `https://wa.me/${cleanPhone}?text=${encodeURIComponent(lines.join('\n'))}`;
}

