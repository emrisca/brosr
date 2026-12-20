import { formatAddress, isAllowedHost } from '../core/friends.mjs';

export const DEFAULT_RELAY_URL = 'https://hp-compaq-8000.tailde46b4.ts.net:8452';
const PROBE_MS = 650;

export function relayOrigin({ host = '127.0.0.1', port, protocol = 'http:' }) {
  return new URL(`${protocol}//${formatAddress(host === '0.0.0.0' ? '127.0.0.1' : host, port)}`);
}

export function relaySocket(origin, params) {
  const url = new URL('/room', origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams(params).toString();
  return url.toString();
}

export async function relayStatus(record) {
  try {
    const url = new URL('/status', relayOrigin(record));
    url.searchParams.set('room', record.room);
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(800) });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

function probe(origin, room) {
  return new Promise((resolve) => {
    const socket = new WebSocket(relaySocket(origin, { room, role: 'cursor' }));
    const finish = (ready) => {
      clearTimeout(timer);
      socket.close();
      resolve(ready);
    };
    const timer = setTimeout(() => finish(false), PROBE_MS);
    socket.addEventListener('open', () => finish(true), { once: true });
    socket.addEventListener('error', () => finish(false), { once: true });
  });
}

export async function dedicatedRelay(
  value = process.env.BROSR_RELAY_URL?.trim() || DEFAULT_RELAY_URL,
  room
) {
  if (value === 'local') return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Use an HTTPS relay origin or set the relay to local.');
  }
  if (
    url.protocol !== 'https:' || !isAllowedHost(url.hostname) ||
    url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
    url.port === '0'
  ) {
    throw new Error('Use an HTTPS relay origin on the local network or tailnet with no path or credentials.');
  }
  if (!(await probe(url, room))) return null;
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 443), protocol: url.protocol };
}
