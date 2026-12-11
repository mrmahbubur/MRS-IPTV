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
