const $ = id => document.getElementById(id);
const video = $('video');
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

let session, email, tokenClient;
let access = null;      // { token, expires }
let current = null;     // { id, size, mimeType, duration }
let saved = [];         // ranges the server already has
let dirty = false;

const say = text => { $('status').textContent = text; };

function initGoogle() {
  google.accounts.id.initialize({ client_id: CONFIG.CLIENT_ID, hd: CONFIG.SCHOOL_DOMAIN, callback: onSignIn });
  google.accounts.id.renderButton($('signin'), { theme: 'outline', size: 'large' });
}

async function logger(body, extra = {}) {
  // text/plain avoids a CORS preflight, which Apps Script cannot answer.
  const res = await fetch(CONFIG.LOGGER_URL, {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body), ...extra,
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error);
  return data;
}

async function onSignIn({ credential }) {
  try {
    say('Checking the class roster...');
    const data = await logger({ action: 'login', idToken: credential });
    ({ session, email } = data);
    $('signin').hidden = true;
    renderList(data.videos);
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: CONFIG.CLIENT_ID, scope: SCOPE, hint: email, hd: CONFIG.SCHOOL_DOMAIN,
      callback: onToken, error_callback: () => say('The permission window was closed. Try again.'),
    });
    askForAccess();
  } catch (err) { say(err.message); }
}

function askForAccess() {
  $('allow').hidden = false;
  say('One more step: allow access so the video can play.');
}
$('allow').onclick = () => tokenClient.requestAccessToken({ prompt: '' });

async function onToken(res) {
  if (res.error || !google.accounts.oauth2.hasGrantedAllScopes(res, SCOPE)) {
    return say('Drive access was not granted, so the video cannot play.');
  }
  access = { token: res.access_token, expires: Date.now() + (res.expires_in - 60) * 1000 };
  $('allow').hidden = true;
  $('list').hidden = false;
  if (current) reload(); else say('Pick a video.');
}

function renderList(videos) {
  $('list').replaceChildren(...videos.map(v => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.textContent = `${v.title} (${v.complete ? 'complete' : Math.floor(v.fraction * 100) + '% watched'})`;
    b.onclick = () => openVideo(v);
    li.append(b);
    return li;
  }));
}

navigator.serviceWorker.register('sw.js');
navigator.serviceWorker.addEventListener('message', e => {
  if (e.data.type === 'need-token') {
    const ok = current && access && Date.now() < access.expires && e.data.fileId === current.id;
    e.ports[0].postMessage(ok ? { token: access.token, size: current.size, mimeType: current.mimeType,
                                  drive: CONFIG.DRIVE_API } : null);
    if (!ok && current) expired();
  } else if (e.data.type === 'drive-error') {
    if (e.data.status === 401) expired();
    else say(`Drive refused the video (error ${e.data.status}). Tell your teacher.`);
  }
});

function expired() {
  access = null;
  video.pause();
  askForAccess();
}

async function swReady() {
  await navigator.serviceWorker.ready;
  if (navigator.serviceWorker.controller) return;
  await new Promise(r => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
}

async function openVideo(v) {
  try {
    if (!access || Date.now() >= access.expires) return expired();
    if (current) await save();
    current = null;
    video.removeAttribute('src'); video.load();
    say('Loading...');
    const base = CONFIG.DRIVE_API || 'https://www.googleapis.com/drive/v3/files/';
    const res = await fetch(`${base}${encodeURIComponent(v.id)}?fields=size,mimeType&supportsAllDrives=true`,
                            { headers: { Authorization: `Bearer ${access.token}` } });
    if (!res.ok) throw new Error(`Cannot open this file (Drive error ${res.status}). Is it shared with you?`);
    const meta = await res.json();
    const progress = await logger({ action: 'open', session, fileId: v.id });
    saved = progress.ranges;
    dirty = false;
    current = { id: v.id, size: Number(meta.size), mimeType: meta.mimeType, duration: progress.duration };
    $('title').textContent = v.title;
    $('player').hidden = false;
    show(progress.fraction);
    await swReady();
    video.querySelectorAll('track').forEach(t => t.remove());
    for (const [lang, label] of [['en', 'English'], ['es', 'Español']]) {
      if (!v[lang]) continue;
      const r = await fetch(`${base}${encodeURIComponent(v[lang])}?alt=media&supportsAllDrives=true`,
                            { headers: { Authorization: `Bearer ${access.token}` } });
      if (!r.ok) continue;
      const track = document.createElement('track');
      track.kind = 'subtitles';
      track.label = label;
      track.srclang = lang;
      track.src = URL.createObjectURL(new Blob([await r.text()], { type: 'text/vtt' }));
      video.append(track);
    }
    start(firstGap());
    say('');
  } catch (err) { say(err.message); }
}

function start(at) {
  video.src = `media/${current.id}`;
  video.addEventListener('loadedmetadata', () => { video.currentTime = at; }, { once: true });
}

// A new token arrived mid-video: keep what was played, then reload the player.
function reload() {
  const at = video.currentTime || firstGap();
  saved = watched();
  start(at);
  say('');
}

function merge(ranges) {
  return ranges.slice().sort((a, b) => a[0] - b[0]).reduce((out, [s, e]) => {
    const last = out[out.length - 1];
    if (last && s <= last[1] + 0.5) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
    return out;
  }, []);
}

function watched() {
  const r = saved.map(x => x.slice());
  for (let i = 0; i < video.played.length; i++) r.push([video.played.start(i), video.played.end(i)]);
  return merge(r);
}

function firstGap() {
  const [first] = saved;
  if (!first || first[0] > 1) return 0;
  return first[1] < current.duration - 2 ? first[1] : 0;
}

function show(fraction) {
  $('bar').value = fraction;
  $('pct').textContent = fraction >= 0.95 ? 'Complete' : `${Math.floor(fraction * 100)}% watched`;
}

async function save(extra) {
  if (!current || !dirty) return;
  const fileId = current.id;
  dirty = false;
  try {
    const data = await logger({ action: 'save', session, fileId, ranges: watched() }, extra);
    if (current && current.id === fileId) show(data.fraction);
  } catch (err) {
    dirty = true;
    say(`Progress not saved: ${err.message}`);
  }
}

video.addEventListener('timeupdate', () => { if (!video.paused) dirty = true; });
video.addEventListener('ratechange', () => {
  if (video.playbackRate > CONFIG.MAX_RATE) video.playbackRate = CONFIG.MAX_RATE;
});
video.addEventListener('pause', () => save());
video.addEventListener('ended', () => save());
setInterval(() => save(), CONFIG.SAVE_EVERY_SEC * 1000);
addEventListener('pagehide', () => save({ keepalive: true }));
