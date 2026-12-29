// Admin "Gemini help": prompt / voice / photo -> editable draft -> publish
let gImg = '', gAud = '', gRec = null, gGen = false; // gGen: picture was made by AI

function geminiEditor() {
  gImg = gAud = ''; gGen = false;
  const full = 'style="flex:1 1 100%"';
  return `<h4>Gemini help</h4>
  <div class="row"><textarea id="gq" rows="3" ${full} placeholder="Tell Gemini what to write, in English or Urdu"></textarea></div>
  <div class="bar"><button id="gmic" onclick="gMic()">🎤 Record</button>
    <button onclick="$('#gcam').click()">📷 Take photo</button>
    <button onclick="$('#ggal').click()">🖼 Choose photo</button>
    <button onclick="gClear()">Clear</button></div>
  <input id="gcam" type="file" accept="image/*" capture="environment" hidden onchange="gPhoto(this)">
  <input id="ggal" type="file" accept="image/*" hidden onchange="gPhoto(this)">
  <div id="gprev"></div>
  <div class="bar"><button class="pri" id="ggo" onclick="gWrite()">Write draft</button></div>
  <div id="gmsg" role="status"></div>
  <div id="gdraft" hidden>
    <div id="gdimg"></div>
    <div class="bar"><button onclick="$('#ggal').click()">Change picture</button></div>
    <div class="row"><input id="get" placeholder="English title"></div>
    <div class="row"><textarea id="gex" rows="5" ${full} maxlength="1500"></textarea></div>
    <div class="row"><input id="gut" dir="rtl" placeholder="اردو سرخی"></div>
    <div class="row"><textarea id="gux" dir="rtl" rows="5" ${full} maxlength="1500"></textarea></div>
    <small id="gchk"></small>
    <div class="row"><select id="gcat"><option value="country">country</option><option value="international">international</option></select>
      <label><input type="checkbox" id="guse" checked> Show the photo with the story</label></div>
    <div class="bar"><button class="pri" id="gpub" onclick="gPublish()">Publish to True News</button></div>
  </div>`;
}

const gSay = t => { const e = $('#gmsg'); if (e) e.textContent = t; };

function gShow() {
  $('#gdimg').innerHTML = gImg ? `<img src="${gImg}" alt="Story picture" style="max-width:100%;max-height:260px;border-radius:6px">` : '';
  $('#gprev').innerHTML = (gImg ? `<img src="${gImg}" alt="Selected photo" style="width:96px;height:96px;object-fit:cover;border-radius:6px">` : '') +
    (gAud ? `<audio controls src="${gAud}" style="display:block;max-width:100%"></audio>` : '');
}

async function gPhoto(el) {
  gImg = await readImg(el.files[0]);
  gGen = false;
  el.value = '';
  gShow();
}

function gClear() {
  gImg = gAud = ''; gGen = false;
  $('#gq').value = '';
  $('#gdraft').hidden = true;
  gShow(); gSay('');
}

// phones record webm/mp4; convert to 16 kHz mono WAV, which Gemini accepts
async function toWav(blob) {
  const ac = new AudioContext();
  const src = await ac.decodeAudioData(await blob.arrayBuffer());
  ac.close();
  const off = new OfflineAudioContext(1, Math.ceil(src.duration * 16000), 16000);
  const node = off.createBufferSource();
  node.buffer = src; node.connect(off.destination); node.start();
  const pcm = (await off.startRendering()).getChannelData(0);
  const v = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  pcm.forEach((x, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x)) * 32767, true));
  return new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(new Blob([v], { type: 'audio/wav' })); });
}

async function gMic() {
  if (gRec) return gRec.stop();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const rec = new MediaRecorder(stream), parts = [];
    rec.ondataavailable = e => parts.push(e.data);
    const timer = setTimeout(() => rec.state === 'recording' && rec.stop(), 90000);
    rec.onstop = async () => {
      clearTimeout(timer); gRec = null;
      stream.getTracks().forEach(t => t.stop());
      $('#gmic').textContent = '🎤 Record';
      try { gAud = await toWav(new Blob(parts, { type: rec.mimeType })); gShow(); gSay('Voice note ready'); }
      catch (e) { gSay('Could not read the recording. Try again.'); }
    };
    rec.start(); gRec = rec;
    $('#gmic').textContent = '⏹ Stop';
    gSay('Recording (up to 90 seconds)');
  } catch (e) { gSay('Microphone blocked. Allow it in the browser’s site settings.'); }
}

async function gWrite() {
  if (gRec) return gSay('Stop the recording first');
  $('#ggo').disabled = true; gSay('Gemini is writing…');
  const j = await api('admin/gemini', { prompt: $('#gq').value, image: gGen ? '' : gImg, audio: gAud });
  $('#ggo').disabled = false;
  if (j.error) return gSay(j.error);
  const d = j.draft;
  [['get', d.en_title], ['gex', d.en_text], ['gut', d.ur_title], ['gux', d.ur_text]].forEach(([i, x]) => $('#' + i).value = x || '');
  $('#gchk').textContent = d.check ? 'Check before publishing: ' + [].concat(d.check).join('; ') : '';
  if (j.image) { gImg = j.image; gGen = true; gShow(); }
  $('#gdraft').hidden = false;
  gSay('Draft ready. Read and edit it, then publish.' + (j.imageError ? ' Picture failed: ' + j.imageError : ''));
}

async function gPublish() {
  const v = i => $('#' + i).value.trim();
  const en = { t: v('get'), s: v('gex') }, ur = { t: v('gut'), s: v('gux') };
  const main = en.t ? en : ur, other = en.t ? ur : null;
  if (!main.t) return gSay('A title is required');
  if (gGen && $('#guse').checked) { // tell readers the picture is not a photograph
    if (en.t) en.s = (en.s.slice(0, 1470) + '\n(AI illustration)').trim();
    if (ur.t) ur.s = (ur.s.slice(0, 1470) + '\n(تصویر: مصنوعی ذہانت)').trim();
  }
  $('#gpub').disabled = true; gSay('Publishing…');
  const j = await api('admin/post', { cat: v('gcat'), src: 'Editor', title: main.t, text: main.s, other, imgData: $('#guse').checked ? gImg : '' });
  $('#gpub').disabled = false;
  if (j.error) return gSay(j.error);
  gClear(); gSay('Published'); loadNews();
}
