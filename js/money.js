/**
 * Money formatting shared by the queue manager and the player app.
 * The currency is an ISO 4217 code kept in settings (badminton_settings.currency).
 */
const Money = (() => {
  const DEFAULT_CURRENCY = 'PHP';

  // Offered in Settings. Any valid ISO code saved in the cloud still works.
  const CURRENCIES = [
    { code: 'PHP', label: 'Philippine peso (₱)' },
    { code: 'USD', label: 'US dollar ($)' },
    { code: 'EUR', label: 'Euro (€)' },
    { code: 'GBP', label: 'British pound (£)' },
    { code: 'SGD', label: 'Singapore dollar (S$)' },
    { code: 'MYR', label: 'Malaysian ringgit (RM)' },
    { code: 'IDR', label: 'Indonesian rupiah (Rp)' },
    { code: 'THB', label: 'Thai baht (฿)' },
    { code: 'VND', label: 'Vietnamese dong (₫)' },
    { code: 'INR', label: 'Indian rupee (₹)' },
    { code: 'JPY', label: 'Japanese yen (¥)' },
    { code: 'AUD', label: 'Australian dollar (A$)' },
    { code: 'CAD', label: 'Canadian dollar (C$)' },
    { code: 'AED', label: 'UAE dirham (AED)' },
  ];

  const cache = new Map();

  function formatter(code) {
    if (!cache.has(code)) {
      let f;
      try {
        f = new Intl.NumberFormat(undefined, { style: 'currency', currency: code, currencyDisplay: 'narrowSymbol' });
      } catch {
        f = null; // unknown code
      }
      cache.set(code, f);
    }
    return cache.get(code);
  }

  function normalize(code) {
    const c = String(code || '').trim().toUpperCase();
    return /^[A-Z]{3}$/.test(c) && formatter(c) ? c : DEFAULT_CURRENCY;
  }

  /** format(5, 'PHP') → "₱5.00"; format(-5, 'USD') → "-$5.00" */
  function format(amount, code) {
    const n = Number(amount) || 0;
    return formatter(normalize(code)).format(n);
  }

  /** Symbol alone, e.g. "₱", for input labels. */
  function symbol(code) {
    const part = formatter(normalize(code)).formatToParts(0).find(p => p.type === 'currency');
    return part ? part.value : normalize(code);
  }

  /** Smallest step for amount inputs: 1 for JPY/VND/IDR-style currencies, else 0.01. */
  function step(code) {
    const digits = formatter(normalize(code)).resolvedOptions().maximumFractionDigits;
    return digits > 0 ? Math.pow(10, -digits) : 1;
  }

  return { DEFAULT_CURRENCY, CURRENCIES, format, symbol, step, normalize };
})();
