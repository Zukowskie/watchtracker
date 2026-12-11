// Turns <video> requests for ./media/<fileId> into authorized Drive range requests.
const CHUNK = 4 * 1024 * 1024;
const DRIVE = 'https://www.googleapis.com/drive/v3/files/';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  const prefix = new URL('media/', self.registration.scope).pathname;
  if (url.origin !== location.origin || !url.pathname.startsWith(prefix)) return;
  e.respondWith(serve(e, url.pathname.slice(prefix.length)));
});

// Ask the page each time: the browser may stop an idle worker and lose its memory.
async function askPage(clientId, fileId) {
  const client = await self.clients.get(clientId);
  if (!client) return null;
  return new Promise(resolve => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => resolve(null), 5000);
    ch.port1.onmessage = ev => { clearTimeout(timer); resolve(ev.data); };
    client.postMessage({ type: 'need-token', fileId }, [ch.port2]);
  });
}

async function serve(event, fileId) {
  const info = await askPage(event.clientId, fileId);
  if (!info) return new Response('Not signed in', { status: 401 });

  const m = /bytes=(\d+)-(\d*)/.exec(event.request.headers.get('range') || '');
  const start = m ? Number(m[1]) : 0;
  if (start >= info.size) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${info.size}` } });
  }
  const end = Math.min(m && m[2] ? Number(m[2]) : info.size - 1, start + CHUNK - 1, info.size - 1);

  const res = await fetch(
    `${info.drive || DRIVE}${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${info.token}`, Range: `bytes=${start}-${end}` } });

  if (res.status !== 206) {
    const client = await self.clients.get(event.clientId);
    // A 200 would mean the whole file came back, so treat it as an error too.
    client && client.postMessage({ type: 'drive-error', status: res.status });
    return new Response('Drive request failed', { status: res.status === 200 ? 502 : res.status });
  }
  const body = await res.arrayBuffer();
  return new Response(body, {
    status: 206,
    headers: {
      'Content-Type': info.mimeType,
      'Content-Length': String(body.byteLength),
      'Content-Range': `bytes ${start}-${start + body.byteLength - 1}/${info.size}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    },
  });
}
