/** Decimal-safe money as scaled integers. USD uses 8 decimal places; INR uses 6. */

export const USD_SCALE = 100_000_000n;
export const INR_SCALE = 1_000_000n;
export const DEFAULT_USD_TO_INR_RATE = 97;

const asBigInt = (value) => {
  if (typeof value === 'bigint') return value < 0n ? 0n : value;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0n;
  return BigInt(Math.floor(numeric));
};

export const usdPerMillionToScaled = (usdPerMillion) => {
  const numeric = Number(usdPerMillion);
  if (!Number.isFinite(numeric) || numeric < 0) return 0n;
  return BigInt(Math.round(numeric * Number(USD_SCALE)));
};

export const fxRateToScaled = (rate) => {
  const numeric = Number(rate);
  if (!Number.isFinite(numeric) || numeric <= 0) return DEFAULT_USD_TO_INR_RATE * INR_SCALE;
  return BigInt(Math.round(numeric * Number(INR_SCALE)));
};

/** tokens / 1_000_000 * usdPerMillion, returned as USD scaled by 1e8. */
export const tokenCostUsdScaled = (tokens, usdPerMillion) => {
  const rate = usdPerMillionToScaled(usdPerMillion);
  return (asBigInt(tokens) * rate) / 1_000_000n;
};

export const inrFromUsdScaled = (usdScaled, fxRate = DEFAULT_USD_TO_INR_RATE) => {
  const usd = asBigInt(usdScaled);
  const fx = fxRateToScaled(fxRate);
  return (usd * fx) / USD_SCALE;
};

export const scaledToFixed = (scaled, scale, fractionDigits) => {
  const value = asBigInt(scaled);
  const scaleNumber = typeof scale === 'bigint' ? scale : BigInt(scale);
  const whole = value / scaleNumber;
  const fraction = value % scaleNumber;
  const width = String(scaleNumber).length - 1;
  const padded = fraction.toString().padStart(width, '0').slice(0, fractionDigits);
  return `${whole.toString()}.${padded.padEnd(fractionDigits, '0')}`;
};

export const formatUsdScaled = (usdScaled) => {
  const value = asBigInt(usdScaled);
  if (value === 0n) return '$0.00';
  if (value < 10_000n) return `< $0.0001`;
  if (value < USD_SCALE / 100n) return `$${scaledToFixed(value, USD_SCALE, 6)}`;
  return `$${scaledToFixed(value, USD_SCALE, 2)}`;
};

export const formatInrScaled = (inrScaled) => {
  const value = asBigInt(inrScaled);
  if (value === 0n) return '₹0.00';
  if (value < 100n) return '< ₹0.0001';
  if (value < INR_SCALE) return `₹${scaledToFixed(value, INR_SCALE, 4)}`;
  return `₹${scaledToFixed(value, INR_SCALE, 2)}`;
};

export const toSafeNumber = (scaled) => {
  const value = asBigInt(scaled);
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  return Number(value > max ? max : value);
};
