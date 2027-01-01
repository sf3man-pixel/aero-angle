import { LANGS, t } from '/i18n.js';

const $ = (id) => document.getElementById(id);
const show = (id) => ['home', 'lobby', 'call', 'done'].forEach((s) => { $(s).hidden = s !== id; });
const fillLangs = (select, chosen) => {
  for (const [code, name] of Object.entries(LANGS)) select.add(new Option(name, code, false, code === chosen));
};
const roomId = location.pathname.match(/^\/c\/([\w-]+)$/)?.[1];
if (roomId) lobby(); else home();

// ---------- Home: make a room and send the link ----------
function home() {
  show('home');
  fillLangs($('friendLang'), 'en');
  $('friendLang').querySelector('[value=ko]').remove();
  $('create').onsubmit = async (e) => {
    e.preventDefault();
    $('homeError').textContent = '';
    try {
      const res = await fetch('/api/rooms', { method: 'POST', body: JSON.stringify({ password: $('password').value }) });
      if (!res.ok) {
        $('homeError').textContent = { 403: '비밀번호가 달라요.', 429: '너무 많이 틀렸어요. 1분 뒤에 다시 해 주세요.' }[res.status]
          || '방을 만들지 못했어요. 잠시 뒤 다시 해 주세요.';
        return;
      }
      const { room, translation } = await res.json();
      const friend = $('friendLang').value;
      const url = `${location.origin}/c/${room}`;
      $('link').value = `${url}?lang=${friend}`;
      $('whatsapp').href = `https://wa.me/?text=${encodeURIComponent(`${t(friend, 'invite')} ${$('link').value}`)}`;
      $('enter').href = `${url}?lang=ko`;
      $('invite').hidden = false;
      if (!translation) $('homeError').textContent = '아직 OpenAI 열쇠가 없어서 통역 없이 영상통화만 돼요.';
    } catch {
      $('homeError').textContent = '서버에 연결하지 못했어요. 인터넷을 확인해 주세요.';
    }
  };
}

// ---------- Lobby: pick a language, agree, allow the camera ----------
function lobby() {
  const wanted = [new URLSearchParams(location.search).get('lang'), navigator.language.slice(0, 2)];
  const initial = wanted.find((l) => Object.hasOwn(LANGS, l)) || 'en';
  fillLangs($('myLang'), initial);
  const paint = () => {
    const lang = $('myLang').value;
    document.documentElement.lang = lang;
    document.querySelectorAll('[data-t]').forEach((el) => { el.textContent = t(lang, el.dataset.t); });
  };
  $('myLang').onchange = paint;
  paint();
  show('lobby');
  $('join').onclick = async () => {
    $('join').disabled = true;
    $('lobbyError').textContent = '';
    const lang = $('myLang').value;
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 } },
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      call(lang, media);
    } catch {
      $('lobbyError').textContent = t(lang, 'mediaError');
      $('join').disabled = false;
    }
  };
}

// ---------- Captions ----------
function captionLane(mine) {
  let bubble;
  let last = 0;
  return (kind, text) => {
    const now = Date.now();
    const full = bubble && /[.?!。？！]\s*$/.test(bubble.dst.textContent) && bubble.dst.textContent.length > 80;
    if (!bubble || now - last > 2500 || (kind === 'dst' && full)) {
      const el = document.createElement('div');
      el.className = mine ? 'bubble mine' : 'bubble';
      bubble = { src: document.createElement('div'), dst: document.createElement('div') };
      bubble.src.className = 'src';
      bubble.dst.className = 'dst';
      el.append(bubble.src, bubble.dst);
      $('captions').append(el);
      while ($('captions').children.length > 60) $('captions').firstChild.remove();
    }
    last = now;
    bubble[kind].textContent += text;
    $('captions').scrollTop = $('captions').scrollHeight;
  };
}

// ---------- The call ----------
function call(lang, media) {
  show('call');
  $('local').srcObject = media;
  const clientId = sessionStorage.clientId ||= crypto.randomUUID();
  const theirs = captionLane(false);
  const mine = captionLane(true);
  let ws;
  let peer; // connection to the other person
  let side; // connection to the translator
  let over = false;
  let retry = 0;
  let base = 'connecting';
  let holdTimer;
  let voiceOn = true;
  let origLoud = false;

  const status = (key) => { base = key; if (!holdTimer) $('status').textContent = t(lang, key); };

  // The other person is still hearing my words translated, so suggest a pause.
  const hold = () => {
    clearTimeout(holdTimer);
    $('status').textContent = t(lang, 'hold');
    holdTimer = setTimeout(() => { holdTimer = null; status(base); }, 1500);
  };

  // Original voice stays quietly underneath the translation. iPhones ignore
  // `volume`, so there it is silenced instead.
  const mix = () => {
    const level = !side?.live || !voiceOn || origLoud ? 1 : 0.15;
    const el = $('remote');
    el.volume = level;
    el.muted = level < 1 && Math.abs(el.volume - level) > 0.01;
    $('translated').muted = !voiceOn;
  };

  const send = (data) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(data));

  function stopTranslator() {
    if (!side) return;
    clearTimeout(side.timer);
    side.stopped = true;
    side.pc?.close();
    side = null;
    $('translated').srcObject = null;
    mix();
  }

  function stopPeer() {
    stopTranslator();
    peer?.pc.close();
    peer = null;
    $('remote').srcObject = null;
  }

  function finish(key) {
    if (over) return;
    over = true;
    clearTimeout(holdTimer);
    stopPeer();
    ws?.close();
    media.getTracks().forEach((track) => track.stop());
    $('doneText').textContent = t(lang, key);
    show('done');
  }

  // ----- person to person -----
  function startPeer({ initiator, peerLang, iceServers }) {
    stopPeer();
    status('connecting');
    const pc = new RTCPeerConnection({ iceServers });
    const me = { pc, queue: [], remote: new MediaStream() };
    peer = me;
    media.getTracks().forEach((track) => pc.addTrack(track, media));
    me.captions = pc.createDataChannel('captions', { negotiated: true, id: 0 });
    me.captions.onmessage = ({ data }) => {
      const { kind, text } = JSON.parse(data);
      if (kind !== 'src' && kind !== 'dst') return;
      mine(kind, String(text));
      if (kind === 'dst') hold();
    };
    pc.onicecandidate = ({ candidate }) => candidate && send({ type: 'signal', data: { candidate } });
    pc.ontrack = ({ track }) => {
      me.remote.addTrack(track);
      $('remote').srcObject = me.remote;
      $('remote').play().catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (peer !== me) return;
      if (pc.connectionState === 'connected' && !side) {
        if (peerLang === lang) status('sameLanguage');
        else startTranslator(me);
      }
      // Rejoining makes the server pair the two browsers again from scratch.
      if (pc.connectionState === 'failed') { status('reconnecting'); if (initiator) ws.close(); }
    };
    if (initiator) {
      pc.createOffer().then((o) => pc.setLocalDescription(o)).then(() => send({ type: 'signal', data: { sdp: pc.localDescription } }));
    }
  }

  async function onSignal({ sdp, candidate }) {
    const me = peer;
    if (!me) return;
    if (candidate) {
      if (me.pc.remoteDescription) await me.pc.addIceCandidate(candidate);
      else me.queue.push(candidate);
      return;
    }
    await me.pc.setRemoteDescription(sdp);
    for (const c of me.queue.splice(0)) await me.pc.addIceCandidate(c);
    if (sdp.type === 'offer') {
      await me.pc.setLocalDescription(await me.pc.createAnswer());
      send({ type: 'signal', data: { sdp: me.pc.localDescription } });
    }
  }

  // ----- translator: the other person's voice goes in, my language comes out -----
  function startTranslator(me, attempt = 0) {
    side = { me, attempt };
    send({ type: 'token' });
  }

  function translatorLost(s) {
    if (s.stopped || side !== s) return;
    stopTranslator();
    status('noTranslation');
    if (s.attempt >= 5) return;
    const next = { stopped: false };
    next.timer = setTimeout(() => { if (side === next) startTranslator(s.me, s.attempt + 1); }, 1000 * 2 ** s.attempt);
    side = next;
  }

  async function onToken({ value, error }) {
    const s = side;
    if (!s?.me || s.pc) return;
    if (error === 'no_key' || error === 'limit') { side = null; return status('noTranslation'); }
    if (error) return translatorLost(s);
    try {
      const pc = new RTCPeerConnection();
      s.pc = pc;
      const [voice] = s.me.remote.getAudioTracks();
      pc.addTrack(voice, new MediaStream([voice]));
      pc.ontrack = ({ track }) => {
        $('translated').srcObject = new MediaStream([track]);
        $('translated').play().catch(() => {});
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') translatorLost(s);
        if (pc.connectionState === 'connected' && side === s) { s.live = true; status('live'); mix(); }
      };
      const events = pc.createDataChannel('oai-events');
      events.onclose = () => translatorLost(s);
      events.onmessage = ({ data }) => {
        const event = JSON.parse(data);
        if (event.type === 'error') return console.error('translator', event.error);
        if (event.type === 'session.closed') return translatorLost(s);
        const kind = { 'session.input_transcript.delta': 'src', 'session.output_transcript.delta': 'dst' }[event.type];
        if (!kind) return;
        s.attempt = 0;
        theirs(kind, event.delta);
        // Let the speaker see what was heard and how it was translated.
        if (s.me.captions.readyState === 'open') s.me.captions.send(JSON.stringify({ kind, text: event.delta }));
      };
      await pc.setLocalDescription(await pc.createOffer());
      const res = await fetch('https://api.openai.com/v1/realtime/translations/calls', {
        method: 'POST',
        headers: { Authorization: `Bearer ${value}`, 'Content-Type': 'application/sdp' },
        body: pc.localDescription.sdp,
      });
      if (!res.ok) throw new Error(`translator ${res.status}`);
      await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    } catch (err) {
      console.error(err);
      translatorLost(s);
    }
  }

  // ----- server connection -----
  function connect() {
    const sock = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws`);
    ws = sock;
    sock.onopen = () => send({ type: 'join', room: roomId, lang, clientId });
    sock.onmessage = ({ data }) => {
      if (ws !== sock || over) return;
      const msg = JSON.parse(data);
      retry = 0;
      if (msg.type === 'waiting') { stopPeer(); status('waiting'); }
      if (msg.type === 'ready') startPeer(msg);
      if (msg.type === 'signal') onSignal(msg.data).catch(console.error);
      if (msg.type === 'token') onToken(msg);
      if (msg.type === 'peer-left') { stopPeer(); status('waiting'); }
      if (msg.type === 'refused') finish(msg.reason === 'full' ? 'full' : 'expired');
    };
    sock.onclose = () => {
      if (over || ws !== sock) return;
      status('reconnecting');
      setTimeout(connect, Math.min(1000 * 2 ** retry++, 10_000));
    };
  }

  const toggle = (id, fn) => {
    $(id).onclick = () => {
      const on = $(id).getAttribute('aria-pressed') !== 'true';
      $(id).setAttribute('aria-pressed', on);
      fn(on);
    };
  };
  toggle('mic', (on) => media.getAudioTracks().forEach((x) => { x.enabled = on; }));
  toggle('cam', (on) => media.getVideoTracks().forEach((x) => { x.enabled = on; }));
  toggle('voice', (on) => { voiceOn = on; mix(); });
  toggle('orig', (on) => { origLoud = on; mix(); });
  $('end').onclick = () => finish('ended');
  window.addEventListener('pagehide', () => finish('ended'));

  // Free hosting sleeps after 15 quiet minutes, which would cut a long call.
  const awake = setInterval(() => (over ? clearInterval(awake) : send({ type: 'ping' })), 4 * 60_000);

  status('connecting');
  connect();
}
