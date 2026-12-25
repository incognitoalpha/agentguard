export function truncateAddress(address: string, start = 6, end = 6): string {
  if (address.length <= start + end + 1) return address;
  return `${address.slice(0, start)}…${address.slice(-end)}`;
}

export function truncateMiddle(text: string, max = 48): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 18)}…${text.slice(-16)}`;
}

/** Formats a unix timestamp in seconds as a short local date-time. */
export function formatTs(tsSeconds: string | number): string {
  const ms = Number(tsSeconds) * 1000;
  if (!Number.isFinite(ms)) return String(tsSeconds);
  return new Date(ms).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatIsoLocal(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatEventTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** Converts unix seconds to the value format required by <input type="datetime-local">. */
export function tsToLocalInput(tsSeconds: string | number): string {
  const date = new Date(Number(tsSeconds) * 1000);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function localInputToTs(value: string): string {
  const ms = new Date(value).getTime();
  if (!Number.isFinite(ms)) throw new Error('Enter a valid expiry date and time');
  return String(Math.floor(ms / 1000));
}

/** Parses a positive decimal amount (max `decimals` places) into an atomic integer string. */
export function parseDecimalToAtomic(value: string, decimals: number, label: string): string {
  const text = value.trim();
  if (!new RegExp(`^(?:0|[1-9]\\d*)(?:\\.\\d{1,${decimals}})?$`).test(text)) {
    throw new Error(`${label} must be a positive decimal number with at most ${decimals} decimal places`);
  }
  const [whole, fraction = ''] = text.split('.');
  const atomic = BigInt(whole!) * 10n ** BigInt(decimals) + BigInt((fraction + '0'.repeat(decimals)).slice(0, decimals));
  if (atomic <= 0n) throw new Error(`${label} must be greater than zero`);
  return atomic.toString();
}

/** Formats 6-decimal atomic units as a trimmed decimal string (e.g. 20000 -> "0.02"). */
export function formatAtomic(value: string): string {
  const negative = value.startsWith('-');
  const digits = (negative ? value.slice(1) : value).padStart(7, '0');
  const whole = digits.slice(0, -6).replace(/^0+(?=\d)/, '');
  const fraction = digits.slice(-6).replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
