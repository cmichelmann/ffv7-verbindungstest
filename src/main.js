/**
 * Verbindungstest für final_final_v7: Finden sich zwei Rechner über einen öffentlichen Treffpunkt,
 * und können sie sich dann direkt verbinden (WebRTC)? Drei Treffpunkte laufen gleichzeitig, einer reicht.
 * Danach misst die Seite Reaktionszeit, Weg und Gleichmäßigkeit bei Spieltempo (60 Päckchen pro Sekunde).
 */
import { joinRoom as joinNostr, getRelaySockets as socksNostr } from '@trystero-p2p/nostr';
import { joinRoom as joinMqtt, getRelaySockets as socksMqtt } from '@trystero-p2p/mqtt';
import { joinRoom as joinTorrent, getRelaySockets as socksTorrent } from '@trystero-p2p/torrent';

const APP = 'ffv7-verbindungstest';
/** Adress-Auskunft (STUN) für Verbindungen übers Internet; im selben Netz braucht es sie nicht */
const RTC = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun2.l.google.com:19302'] }] };
const TAKT_HZ = 60;
const TAKT_SEK = 6;
const TAKT_BYTES = 700;
/** so lange darf ein Treffpunkt brauchen, bevor er als gesperrt gilt */
const RELAY_WAIT = 12;

const WEGE = [
  { id: 'nostr', name: 'Treffpunkt 1', tech: 'Nostr', join: joinNostr, socks: socksNostr },
  { id: 'mqtt', name: 'Treffpunkt 2', tech: 'MQTT', join: joinMqtt, socks: socksMqtt },
  { id: 'torrent', name: 'Treffpunkt 3', tech: 'BitTorrent', join: joinTorrent, socks: socksTorrent },
];

const $ = (id) => document.getElementById(id);
const codeEl = $('code');
const goEl = $('go');
const verdictEl = $('verdict');
const taktEl = $('takt');
const copyEl = $('copy');
const tbody = document.querySelector('#rows tbody');

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const params = new URLSearchParams(location.search);
codeEl.value = (params.get('code') ?? Array.from({ length: 4 }, () => LETTERS[Math.floor(Math.random() * LETTERS.length)]).join('')).toUpperCase();

function device() {
  const ua = navigator.userAgent;
  const os = /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'unbekanntes System';
  const edge = ua.match(/Edg\/(\d+)/)?.[1];
  const chrome = ua.match(/Chrome\/(\d+)/)?.[1];
  const ff = ua.match(/Firefox\/(\d+)/)?.[1];
  const safari = !chrome && ua.match(/Version\/(\d+).*Safari/)?.[1];
  const br = edge ? `Edge ${edge}` : chrome ? `Chrome ${chrome}` : ff ? `Firefox ${ff}` : safari ? `Safari ${safari}` : 'unbekannter Browser';
  return `${os} · ${br}`;
}
const DEVICE = device();
$('me').textContent = `Dieser Rechner: ${DEVICE}`;

let code = '';
let startedAt = 0;
const elapsed = () => (performance.now() - startedAt) / 1000;

/** Zustand pro Weg */
const wege = WEGE.map((w) => ({ ...w, room: null, takt: null, peers: new Map(), errors: [], cells: [], recv: null }));
/** Takt-Test: läuft einmal, über den ersten Weg, der steht */
const taktOut = { way: null, sent: 0, done: false };

function peerOf(w, id) {
  let p = w.peers.get(id);
  if (!p) {
    p = { connected: false, failed: false, left: false, route: null, pings: [] };
    w.peers.set(id, p);
  }
  return p;
}

// Tabelle
for (const w of wege) {
  const tr = document.createElement('tr');
  for (let i = 0; i < 5; i++) w.cells.push(tr.appendChild(document.createElement('td')));
  w.cells[0].innerHTML = `<b>${w.name}</b><small>${w.tech}</small>`;
  tbody.appendChild(tr);
}

function cell(td, cls, text, small = '') {
  td.className = cls;
  td.innerHTML = '';
  td.append(text);
  if (small) {
    const s = document.createElement('small');
    s.textContent = small;
    td.append(s);
  }
}

/** Welchen Weg nimmt die Verbindung? (ohne Adressen anzuzeigen) */
async function routeOf(pc, sameNet) {
  const stats = await pc.getStats();
  let pair = null;
  stats.forEach((s) => {
    if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId) ?? pair;
  });
  if (!pair) {
    stats.forEach((s) => {
      if (!pair && s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || s.selected)) pair = s;
    });
  }
  if (!pair) return null;
  const loc = stats.get(pair.localCandidateId);
  const rem = stats.get(pair.remoteCandidateId);
  const types = [loc?.candidateType ?? '?', rem?.candidateType ?? '?'];
  const proto = (loc?.protocol ?? rem?.protocol ?? '').toUpperCase();
  const detail = `${types.join('↔')}${proto ? ` · ${proto}` : ''}`;
  if (types.includes('relay')) return { kind: 'relay', text: 'über eine Weiterleitung', detail };
  const addr = String(rem?.address ?? rem?.ip ?? '');
  const isPrivate = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|127\.|fd|fe80|::1)/i.test(addr) || addr.endsWith('.local');
  // Chrome versteckt manche Adressen; dann entscheidet der Vergleich der öffentlichen Adressen beider Rechner
  const lan = sameNet === true || isPrivate || (!addr && types.every((t) => t === 'host'));
  return { kind: lan ? 'lan' : 'internet', text: lan ? 'direkt im selben Netz (oder über VPN)' : 'direkt übers Internet', detail: sameNet === true ? `${detail} · gleicher Anschluss` : detail };
}

/**
 * Eigene öffentliche Adresse(n) über die Adress-Auskunft ermitteln. Sie geht nur verschlüsselt an den anderen Rechner
 * (zum Vergleich: gleiche Adresse = gleicher Internet-Anschluss = selbes Netz) und wird nirgends angezeigt.
 */
const myPublic = (async () => {
  const ips = new Set();
  try {
    const pc = new RTCPeerConnection(RTC);
    pc.createDataChannel('x');
    pc.onicecandidate = (e) => {
      const c = e.candidate;
      if (c && c.type === 'srflx' && c.address) ips.add(c.address);
    };
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((r) => {
      const t = setTimeout(r, 4000);
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') {
          clearTimeout(t);
          r();
        }
      };
    });
    pc.close();
  } catch {
    /* keine Auskunft */
  }
  return [...ips];
})();

/** true: gleicher Anschluss, false: verschieden, null: weiß nicht */
function sameNet(p) {
  if (!p.theirPublic || !p.myPublic || !p.theirPublic.length || !p.myPublic.length) return null;
  return p.theirPublic.some((a) => p.myPublic.includes(a));
}

async function measure(w, id) {
  const p = w.peers.get(id);
  if (!p || p.left || !w.room) return;
  try {
    const ms = await w.room.ping(id);
    if (Number.isFinite(ms)) {
      p.pings.push(ms);
      if (p.pings.length > 10) p.pings.shift();
    }
  } catch {
    /* Partner weg */
  }
  try {
    const pc = w.room.getPeers()[id]?.connection;
    if (pc) p.route = (await routeOf(pc, sameNet(p))) ?? p.route;
  } catch {
    /* egal */
  }
  setTimeout(() => void measure(w, id), 2000);
}

/** Zeitgeber in einem Worker: Chrome bremst ihn nicht, auch wenn das Fenster im Hintergrund liegt */
function workerTimer(hz, fn) {
  const src = `let t = setInterval(() => postMessage(0), ${1000 / hz}); onmessage = () => clearInterval(t);`;
  const worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  worker.onmessage = fn;
  return () => {
    worker.postMessage(0);
    worker.terminate();
  };
}

function startTakt(w, id) {
  if (taktOut.way) return;
  taktOut.way = w;
  const buf = new Uint8Array(TAKT_BYTES);
  const view = new DataView(buf.buffer);
  const total = TAKT_HZ * TAKT_SEK;
  const stop = workerTimer(TAKT_HZ, () => {
    if (taktOut.sent >= total || w.peers.get(id)?.left) {
      stop();
      taktOut.done = true;
      return;
    }
    view.setUint32(0, taktOut.sent);
    void w.takt.send(buf, { target: id }).catch(() => {});
    taktOut.sent++;
  });
}

function recvTakt(w) {
  const now = performance.now();
  const r = (w.recv ??= { n: 0, first: now, last: now, gaps: [] });
  if (r.n > 0) r.gaps.push(now - r.last);
  r.last = now;
  r.n++;
}

function start() {
  code = codeEl.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length < 3) {
    verdict('warn', 'Bitte einen Code mit mindestens 3 Zeichen eintragen.');
    return;
  }
  codeEl.value = code;
  codeEl.disabled = goEl.disabled = true;
  copyEl.disabled = false;
  history.replaceState(null, '', `?code=${code}`);
  startedAt = performance.now();
  for (const w of wege) {
    try {
      const room = w.join({ appId: APP, password: `ffv7-${code}`, identity: 'none', rtcConfig: RTC, relayConfig: { warnOnRelayFailure: false } }, `test-${code}`);
      w.room = room;
      w.takt = room.makeAction('takt');
      w.takt.onMessage(() => recvTakt(w));
      w.netz = room.makeAction('netz');
      w.netz.onMessage((data, { peerId }) => {
        if (Array.isArray(data?.pub)) peerOf(w, peerId).theirPublic = data.pub.filter((x) => typeof x === 'string').slice(0, 4);
      });
      room.onPeerJoin(({ peerId }) => {
        const p = peerOf(w, peerId);
        p.connected = true;
        p.left = false;
        void myPublic.then((pub) => {
          p.myPublic = pub;
          void w.netz.send({ pub }, { target: peerId }).catch(() => {});
        });
        void measure(w, peerId);
        startTakt(w, peerId);
      });
      room.onPeerLeave(({ peerId }) => {
        const p = w.peers.get(peerId);
        if (p) p.left = true;
      });
      room.onError((e) => {
        w.errors.push(e.code);
        if (e.peerId && (e.code === 'peer-connect-failed' || e.code === 'handshake-failed')) peerOf(w, e.peerId).failed = true;
      });
    } catch (e) {
      w.errors.push(String(e?.message ?? e));
    }
  }
  tick();
  setInterval(tick, 500);
}

function relayState(w) {
  let socks = [];
  try {
    socks = Object.values(w.socks() ?? {});
  } catch {
    /* noch keine */
  }
  const open = socks.filter((s) => s && s.readyState === 1).length;
  return { open, total: socks.length };
}

/** Zahl mit einer Nachkommastelle, deutsch */
const komma = (x) => x.toFixed(1).replace('.', ',');

const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
};

function wayStatus(w) {
  const relay = relayState(w);
  const peers = [...w.peers.values()];
  const live = peers.find((p) => p.connected && !p.left) ?? null;
  const failed = peers.some((p) => p.failed) && !live;
  const ping = live ? median(live.pings) : null;
  return { relay, found: peers.length > 0, live, failed, ping };
}

function verdict(cls, html) {
  verdictEl.className = `verdict ${cls}`;
  verdictEl.innerHTML = html;
}

function tick() {
  const t = elapsed();
  const all = wege.map((w) => ({ w, st: wayStatus(w) }));
  for (const { w, st } of all) {
    const [, cRelay, cFound, cConn, cPing] = w.cells;
    if (st.relay.open > 0) cell(cRelay, 'ok', '✓ erreicht', `${st.relay.open} von ${st.relay.total} Servern`);
    else if (t > RELAY_WAIT) cell(cRelay, 'bad', '✗ nicht erreichbar', 'vermutlich gesperrt');
    else cell(cRelay, 'dim', 'verbinde …');
    if (st.found) cell(cFound, 'ok', '✓ ja');
    else cell(cFound, 'dim', st.relay.open > 0 ? 'warte …' : '–');
    if (st.live) cell(cConn, 'ok', '✓ steht', st.live.route ? `${st.live.route.text} (${st.live.route.detail})` : 'Weg wird ermittelt …');
    else if (st.failed) cell(cConn, 'bad', '✗ blockiert', 'die Rechner finden sich, kommen aber nicht durch');
    else if (st.found) cell(cConn, 'warn', 'baut auf …');
    else cell(cConn, 'dim', '–');
    if (st.ping != null) cell(cPing, st.ping < 30 ? 'ok' : st.ping < 100 ? 'warn' : 'bad', `${Math.round(st.ping)} ms`);
    else cell(cPing, 'dim', '–');
  }
  // Gesamturteil
  const live = all.filter((a) => a.st.live);
  const best = live.sort((a, b) => (a.st.ping ?? 999) - (b.st.ping ?? 999))[0];
  const anyRelay = all.some((a) => a.st.relay.open > 0);
  const anyFailed = all.some((a) => a.st.failed);
  if (best) {
    const r = best.st.live.route;
    const ms = best.st.ping != null ? `, Reaktionszeit <b>${Math.round(best.st.ping)} ms</b>` : '';
    verdict(r?.kind === 'relay' ? 'warn' : 'ok', `✅ <b>Klappt!</b> Direkte Verbindung ${r ? `<b>${r.text}</b>` : ''}${ms}, über ${live.length} von 3 Treffpunkten. Variante A geht auf diesen beiden Rechnern.`);
  } else if (anyFailed && t > 15) {
    verdict('warn', '⚠️ Die Rechner <b>finden sich</b>, aber die <b>direkte Verbindung kommt nicht zustande</b>. Das Netz blockiert sie. Dann braucht es eine Weiterleitung oder Variante B.');
  } else if (!anyRelay && t > RELAY_WAIT) {
    verdict('bad', '❌ <b>Kein Treffpunkt erreichbar.</b> Das Netz hier sperrt sie wohl. Dann geht Variante A an diesem Rechner nicht.');
  } else if (anyRelay) {
    const hint = t > 60 ? ' Steht auf dem anderen Rechner wirklich derselbe Code?' : '';
    verdict('wait', `⏳ Treffpunkt erreicht. Warte auf den zweiten Rechner mit Code <b>${code}</b> … (${Math.round(t)} s)${hint}`);
  } else {
    verdict('wait', `⏳ Verbinde mit den Treffpunkten … (${Math.round(t)} s)`);
  }
  // Takt-Test
  const recv = wege.find((w) => w.recv)?.recv ?? null;
  if (taktOut.way || recv) {
    taktEl.hidden = false;
    const total = TAKT_HZ * TAKT_SEK;
    const sent = `Gesendet: ${taktOut.sent} von ${total}${taktOut.done ? ' ✓' : ' …'}`;
    let got = 'Empfangen: noch nichts';
    let cls = 'dim';
    if (recv) {
      const dur = Math.max(0.001, (recv.last - recv.first) / 1000);
      const gaps = recv.gaps.slice(5);
      const mean = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : 0;
      const sd = gaps.length ? Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length) : 0;
      const maxGap = gaps.length ? Math.max(...gaps) : 0;
      const rate = recv.n / dur;
      const smooth = maxGap < 100 && sd < 15;
      cls = recv.n >= total * 0.95 ? (smooth ? 'ok' : 'warn') : 'dim';
      got = `Empfangen: ${recv.n} Päckchen in ${komma(dur)} s (${Math.round(rate)} pro Sekunde) · größte Lücke ${Math.round(maxGap)} ms · Schwankung ±${komma(sd)} ms${recv.n >= total * 0.95 ? (smooth ? ' · <b>läuft flüssig</b>' : ' · ungleichmäßig') : ''}`;
      taktOut.result = got.replace(/<[^>]+>/g, '');
    }
    taktEl.innerHTML = `<b>Takt-Test</b> (60 Päckchen pro Sekunde, wie im Spiel)<br>${sent}<br><span class="${cls}">${got}</span>`;
  }
}

function summary() {
  const lines = [`final_final_v7 Verbindungstest · Code ${code} · ${new Date().toLocaleString('de-DE')}`, `Dieser Rechner: ${DEVICE}`, `Ergebnis: ${verdictEl.textContent.trim()}`];
  for (const w of wege) {
    const st = wayStatus(w);
    const parts = [`Treffpunkt ${st.relay.open}/${st.relay.total}`];
    parts.push(st.found ? 'gefunden' : 'nicht gefunden');
    if (st.live) parts.push(`verbunden: ${st.live.route ? `${st.live.route.text} (${st.live.route.detail})` : 'Weg unbekannt'}`);
    else if (st.failed) parts.push('blockiert');
    if (st.ping != null) parts.push(`${Math.round(st.ping)} ms`);
    if (w.errors.length) parts.push(`Fehler: ${[...new Set(w.errors)].join(', ')}`);
    lines.push(`${w.name} (${w.tech}): ${parts.join(' · ')}`);
  }
  lines.push(`Takt: gesendet ${taktOut.sent}${taktOut.result ? ` · ${taktOut.result}` : ''}`);
  return lines.join('\n');
}

copyEl.addEventListener('click', async () => {
  const text = summary();
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  $('copied').textContent = 'Kopiert. Einfach in den Chat einfügen.';
  setTimeout(() => ($('copied').textContent = ''), 4000);
});

goEl.addEventListener('click', start);
codeEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') start();
});
addEventListener('pagehide', () => {
  for (const w of wege) void w.room?.leave();
});
// Mit Code in der Adresse geht es sofort los
if (params.get('code')) start();
// Für automatische Tests
window.__vt = { wege, taktOut, summary };
