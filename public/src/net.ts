// Talking to the Devdeck server: JSON API calls and the live WebSocket.
import type { ClientMsg, ServerMsg } from '../../types.ts';
import { $, toast } from './util.ts';

export async function api<T = any>(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 401) { location.href = '/login.html'; throw Object.assign(new Error('Signed out'), { status: 401 }); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data as T;
}

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
let lastOfflineToast = 0;
export const send = (msg: ClientMsg) => {
  if (ws?.readyState === WebSocket.OPEN) return ws.send(JSON.stringify(msg));
  // Typing in a terminal would otherwise toast on every key.
  if (Date.now() - lastOfflineToast > 3000) { lastOfflineToast = Date.now(); toast('Offline, not sent. Waiting to reconnect.', true); }
};

export function connect(onMessage: (msg: ServerMsg) => void) {
  const current = ++generation;
  clearTimeout(reconnectTimer);
  ws?.close();
  const active = () => current === generation;
  let attempt = 0;
  const retry = () => {
    if (!active()) return;
    reconnectTimer = setTimeout(async () => {
      try {
        await api('GET', '/api/me');
        if (active()) open();
      } catch (error) {
        // Authentication failures redirect to login; a server restart or network outage keeps retrying.
        if ((error as { status?: number }).status !== 401) retry();
      }
    }, Math.min(1000 * 2 ** attempt++, 10000));
  };
  const open = () => {
    const socket = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
    socket.onopen = () => { if (active()) { attempt = 0; $('#offline').hidden = true; } };
    socket.onclose = () => { if (active()) { $('#offline').hidden = false; retry(); } };
    socket.onmessage = (e) => {
      if (!active()) return;
      let msg: ServerMsg;
      try { msg = JSON.parse(e.data) as ServerMsg; } catch { return; }
      onMessage(msg);
    };
  };
  open();
  return () => {
    if (!active()) return;
    generation++;
    clearTimeout(reconnectTimer);
    ws?.close();
    ws = null;
  };
}
