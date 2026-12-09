// 둘만 이모티콘 100종 — 직접 그린 SVG 캐릭터 4종 × 25개
//   말랑이(노란 말랑이) · 토토(토끼) · 곰도리(곰) · 냥냥(고양이)
// 메시지에는 번호만 담기므로 아주 가볍고, 받은 쪽에서 똑같이 그려집니다.

const CHARS = {
  mallang: { name: '말랑이', fill: '#FFD84D', line: '#8A6A00', cheek: '#FF9E7A' },
  toto: { name: '토토', fill: '#FFD3DE', line: '#B0607A', cheek: '#FF7E9D' },
  bear: { name: '곰도리', fill: '#C99C6E', line: '#5E3F22', cheek: '#FF8C7A' },
  cat: { name: '냥냥', fill: '#C9D3E3', line: '#55627A', cheek: '#FF9DB1' },
};

// [문구, 캐릭터, 눈, 입, 소품, 움직임]
const LIST = [
  // 말랑이 — 인사·기본
  ['안녕!', 'mallang', 'dot', 'smile', 'flower', 'bounce'],
  ['반가워', 'mallang', 'happy', 'open', 'sparkle', 'bounce'],
  ['굿모닝', 'mallang', 'happy', 'smile', 'sun', 'float'],
  ['잘자', 'mallang', 'sleepy', 'smile', 'moon', 'float'],
  ['졸려…', 'mallang', 'sleepy', 'wavy', 'zzz', 'float'],
  ['고마워', 'mallang', 'happy', 'smile', 'hearts', 'pulse'],
  ['미안해', 'mallang', 'worried', 'frown', 'sweat', 'shake'],
  ['ㅋㅋㅋ', 'mallang', 'happy', 'big', 'none', 'shake'],
  ['ㅠㅠ', 'mallang', 'cry', 'frown', 'tears', 'shake'],
  ['헐', 'mallang', 'surprise', 'o', 'exclaim', 'shake'],
  ['뭐해?', 'mallang', 'dot', 'cat', 'question', 'wiggle'],
  ['오케이', 'mallang', 'wink', 'smile', 'check', 'bounce'],
  ['노노', 'mallang', 'x', 'flat', 'nope', 'shake'],
  ['최고!', 'mallang', 'sparkle', 'grin', 'star', 'pulse'],
  ['좋아', 'mallang', 'happy', 'open', 'heart', 'bounce'],
  ['싫어', 'mallang', 'angry', 'frown', 'anger', 'shake'],
  ['배고파', 'mallang', 'worried', 'wavy', 'rice', 'wiggle'],
  ['밥먹자', 'mallang', 'happy', 'open', 'rice', 'bounce'],
  ['커피?', 'mallang', 'dot', 'smile', 'coffee', 'float'],
  ['음…', 'mallang', 'dot', 'flat', 'bubble', 'float'],
  ['아이디어!', 'mallang', 'sparkle', 'open', 'bulb', 'pulse'],
  ['축하해', 'mallang', 'happy', 'big', 'cake', 'bounce'],
  ['힘내!', 'mallang', 'dot', 'grin', 'fire', 'pulse'],
  ['수고했어', 'mallang', 'happy', 'smile', 'sparkle', 'float'],
  ['끄덕끄덕', 'mallang', 'closed', 'smile', 'none', 'nod'],
  // 토토 — 사랑
  ['사랑해', 'toto', 'heart', 'smile', 'hearts', 'pulse'],
  ['보고싶어', 'toto', 'cry', 'frown', 'heart', 'float'],
  ['뽀뽀', 'toto', 'closed', 'kiss', 'heart', 'wiggle'],
  ['안아줘', 'toto', 'sparkle', 'smile', 'hearts', 'bounce'],
  ['심쿵', 'toto', 'heart', 'o', 'heart', 'pulse'],
  ['부끄', 'toto', 'closed', 'smile', 'shy', 'wiggle'],
  ['좋아해', 'toto', 'happy', 'smile', 'heart', 'float'],
  ['내꺼야', 'toto', 'wink', 'tongue', 'heart', 'bounce'],
  ['기다릴게', 'toto', 'dot', 'smile', 'flower', 'float'],
  ['빨리와', 'toto', 'angry', 'open', 'exclaim', 'shake'],
  ['어디야?', 'toto', 'worried', 'o', 'question', 'wiggle'],
  ['집에가자', 'toto', 'happy', 'smile', 'home', 'bounce'],
  ['데이트?', 'toto', 'sparkle', 'cat', 'question', 'float'],
  ['예쁘다', 'toto', 'sparkle', 'open', 'sparkle', 'pulse'],
  ['멋져', 'toto', 'star', 'grin', 'sparkle', 'bounce'],
  ['질투나', 'toto', 'angry', 'frown', 'anger', 'shake'],
  ['흥!', 'toto', 'angry', 'flat', 'none', 'wiggle'],
  ['화풀어', 'toto', 'worried', 'smile', 'heart', 'float'],
  ['미안해요', 'toto', 'cry', 'wavy', 'sweat', 'shake'],
  ['영원히', 'toto', 'happy', 'smile', 'hearts', 'float'],
  ['너뿐이야', 'toto', 'heart', 'smile', 'heart', 'pulse'],
  ['토닥토닥', 'toto', 'closed', 'smile', 'sparkle', 'wiggle'],
  ['기념일!', 'toto', 'happy', 'big', 'cake', 'bounce'],
  ['선물이야', 'toto', 'happy', 'open', 'gift', 'bounce'],
  ['하트뿅', 'toto', 'wink', 'smile', 'hearts', 'pulse'],
  // 곰도리 — 일상
  ['출근중', 'bear', 'worried', 'wavy', 'sweat', 'float'],
  ['퇴근!', 'bear', 'sparkle', 'big', 'star', 'bounce'],
  ['야근ㅠ', 'bear', 'cry', 'frown', 'coffee', 'shake'],
  ['점심?', 'bear', 'dot', 'cat', 'rice', 'wiggle'],
  ['맛있다', 'bear', 'happy', 'tongue', 'rice', 'bounce'],
  ['운동가자', 'bear', 'dot', 'grin', 'fire', 'bounce'],
  ['다이어트', 'bear', 'worried', 'flat', 'sweat', 'shake'],
  ['비온다', 'bear', 'worried', 'o', 'rain', 'float'],
  ['날씨좋다', 'bear', 'happy', 'smile', 'sun', 'bounce'],
  ['쇼핑!', 'bear', 'sparkle', 'open', 'gift', 'bounce'],
  ['월급날', 'bear', 'sparkle', 'big', 'money', 'pulse'],
  ['텅장', 'bear', 'cry', 'frown', 'money', 'shake'],
  ['전화해', 'bear', 'dot', 'open', 'phone', 'wiggle'],
  ['바빠!', 'bear', 'x', 'wavy', 'sweat', 'shake'],
  ['쉬는중', 'bear', 'closed', 'smile', 'coffee', 'float'],
  ['집콕', 'bear', 'happy', 'cat', 'home', 'float'],
  ['청소중', 'bear', 'dot', 'flat', 'sparkle', 'wiggle'],
  ['생일축하', 'bear', 'happy', 'big', 'cake', 'bounce'],
  ['여행가자', 'bear', 'sparkle', 'grin', 'sun', 'bounce'],
  ['아파…', 'bear', 'dizzy', 'wavy', 'sweat', 'shake'],
  ['괜찮아?', 'bear', 'worried', 'o', 'question', 'float'],
  ['약챙겨', 'bear', 'dot', 'smile', 'check', 'float'],
  ['조심히와', 'bear', 'dot', 'smile', 'heart', 'float'],
  ['도착!', 'bear', 'happy', 'open', 'check', 'bounce'],
  ['집중!', 'bear', 'angry', 'flat', 'fire', 'pulse'],
  // 냥냥 — 리액션
  ['ㅇㅋ', 'cat', 'wink', 'smile', 'check', 'bounce'],
  ['ㄴㄴ', 'cat', 'x', 'flat', 'nope', 'shake'],
  ['대박', 'cat', 'surprise', 'big', 'exclaim', 'pulse'],
  ['와우', 'cat', 'sparkle', 'o', 'sparkle', 'bounce'],
  ['진짜?', 'cat', 'surprise', 'o', 'question', 'wiggle'],
  ['응!', 'cat', 'happy', 'cat', 'none', 'nod'],
  ['아니', 'cat', 'angry', 'flat', 'nope', 'shake'],
  ['몰라~', 'cat', 'dot', 'tongue', 'none', 'wiggle'],
  ['흥칫뿡', 'cat', 'angry', 'frown', 'anger', 'shake'],
  ['메롱', 'cat', 'wink', 'tongue', 'none', 'wiggle'],
  ['짜증', 'cat', 'angry', 'wavy', 'anger', 'shake'],
  ['감동', 'cat', 'cry', 'smile', 'sparkle', 'pulse'],
  ['웃겨', 'cat', 'x', 'big', 'none', 'shake'],
  ['멍…', 'cat', 'dot', 'flat', 'bubble', 'float'],
  ['깜짝', 'cat', 'surprise', 'o', 'exclaim', 'shake'],
  ['칭찬해', 'cat', 'happy', 'cat', 'star', 'bounce'],
  ['박수', 'cat', 'happy', 'open', 'sparkle', 'bounce'],
  ['파이팅', 'cat', 'dot', 'grin', 'fire', 'pulse'],
  ['그래서?', 'cat', 'dot', 'flat', 'question', 'wiggle'],
  ['인정', 'cat', 'closed', 'smile', 'check', 'nod'],
  ['ㅎㅎ', 'cat', 'happy', 'cat', 'note', 'bounce'],
  ['헉', 'cat', 'surprise', 'o', 'sweat', 'shake'],
  ['할말없음', 'cat', 'dot', 'flat', 'bubble', 'float'],
  ['굿밤', 'cat', 'sleepy', 'cat', 'moon', 'float'],
  ['바이바이', 'cat', 'wink', 'smile', 'note', 'wiggle'],
];

export const STICKER_COUNT = LIST.length;
export const STICKER_TABS = Object.entries(CHARS).map(([key, c]) => ({
  key, name: c.name, ids: LIST.map((s, i) => (s[1] === key ? i : -1)).filter((i) => i >= 0),
}));
export const stickerCaption = (id) => LIST[id]?.[0] ?? '';
export const stickerAnim = (id) => LIST[id]?.[5] ?? 'none';

// ───────────── 그리기 도구 ─────────────
const INK = '#2B2B2B';
const heart = (x, y, s, fill = '#FF4D6D') =>
  `<path d="M${x},${y + s * 0.42} C${x - s * 0.15},${y + s * 0.28} ${x - s * 0.55},${y + s * 0.05} ${x - s * 0.5},${y - s * 0.22} C${x - s * 0.45},${y - s * 0.5} ${x - s * 0.08},${y - s * 0.52} ${x},${y - s * 0.25} C${x + s * 0.08},${y - s * 0.52} ${x + s * 0.45},${y - s * 0.5} ${x + s * 0.5},${y - s * 0.22} C${x + s * 0.55},${y + s * 0.05} ${x + s * 0.15},${y + s * 0.28} ${x},${y + s * 0.42}Z" fill="${fill}"/>`;
function star(x, y, r, fill = '#FFC400', stroke = '#C79100') {
  const pts = [];
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5, rr = i % 2 ? r * 0.45 : r;
    pts.push(`${(x + rr * Math.cos(a)).toFixed(1)},${(y + rr * Math.sin(a)).toFixed(1)}`);
  }
  return `<polygon points="${pts.join(' ')}" fill="${fill}" stroke="${stroke}" stroke-width="3" stroke-linejoin="round"/>`;
}
const twinkle = (x, y, s, fill = '#FFD400') =>
  `<path d="M${x},${y - s} Q${x},${y} ${x + s},${y} Q${x},${y} ${x},${y + s} Q${x},${y} ${x - s},${y} Q${x},${y} ${x},${y - s}Z" fill="${fill}"/>`;
const drop = (x, y, s, fill = '#6EC6FF') =>
  `<path d="M${x},${y - s} Q${x + s * 0.8},${y + s * 0.1} ${x},${y + s * 0.7} Q${x - s * 0.8},${y + s * 0.1} ${x},${y - s}Z" fill="${fill}" stroke="#2E8BC9" stroke-width="2"/>`;
const stroke = (d, w = 5, c = INK) => `<path d="${d}" fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
const text = (x, y, t, size, fill, extra = '') =>
  `<text x="${x}" y="${y}" font-size="${size}" font-weight="900" text-anchor="middle" fill="${fill}" font-family="'Apple SD Gothic Neo','Malgun Gothic','Noto Sans KR',sans-serif" ${extra}>${t}</text>`;

// ───────────── 캐릭터 몸통 ─────────────
function body(key, c) {
  let back = '', front = '';
  if (key === 'mallang') {
    back = `<path d="M120,46 Q108,18 86,22 Q100,40 120,46Z" fill="#7BC96F" stroke="#3E7D35" stroke-width="4" stroke-linejoin="round"/>
            <path d="M120,46 Q134,22 156,30 Q142,46 120,46Z" fill="#8FD883" stroke="#3E7D35" stroke-width="4" stroke-linejoin="round"/>`;
  } else if (key === 'toto') {
    back = `<g stroke="${c.line}" stroke-width="5"><ellipse cx="86" cy="42" rx="17" ry="40" transform="rotate(-12 86 42)" fill="${c.fill}"/>
            <ellipse cx="154" cy="42" rx="17" ry="40" transform="rotate(12 154 42)" fill="${c.fill}"/></g>
            <ellipse cx="86" cy="46" rx="7" ry="26" transform="rotate(-12 86 46)" fill="#FF9DB5"/>
            <ellipse cx="154" cy="46" rx="7" ry="26" transform="rotate(12 154 46)" fill="#FF9DB5"/>`;
  } else if (key === 'bear') {
    back = `<g stroke="${c.line}" stroke-width="5" fill="${c.fill}"><circle cx="58" cy="62" r="24"/><circle cx="182" cy="62" r="24"/></g>
            <circle cx="58" cy="62" r="12" fill="#E8C29A"/><circle cx="182" cy="62" r="12" fill="#E8C29A"/>`;
    front = `<ellipse cx="120" cy="138" rx="30" ry="22" fill="#EFD2B0"/><ellipse cx="120" cy="126" rx="9" ry="6" fill="${INK}"/>`;
  } else if (key === 'cat') {
    back = `<g stroke="${c.line}" stroke-width="5" stroke-linejoin="round" fill="${c.fill}">
              <path d="M50,92 L46,28 L102,52Z"/><path d="M190,92 L194,28 L138,52Z"/></g>
            <path d="M58,74 L56,42 L86,56Z" fill="#FFB7C8"/><path d="M182,74 L184,42 L154,56Z" fill="#FFB7C8"/>`;
    front = `<g stroke="${c.line}" stroke-width="3" stroke-linecap="round" opacity=".7">
              <line x1="36" y1="124" x2="66" y2="128"/><line x1="36" y1="140" x2="66" y2="136"/>
              <line x1="204" y1="124" x2="174" y2="128"/><line x1="204" y1="140" x2="174" y2="136"/></g>`;
  }
  return back +
    `<ellipse cx="120" cy="114" rx="88" ry="72" fill="${c.fill}" stroke="${c.line}" stroke-width="6"/>` +
    `<ellipse cx="92" cy="72" rx="22" ry="10" fill="#fff" opacity=".35" transform="rotate(-20 92 72)"/>` +
    front;
}

// ───────────── 눈 ─────────────
function eye(type, x, y, side) {
  switch (type) {
    case 'happy': return stroke(`M${x - 11},${y + 4} Q${x},${y - 11} ${x + 11},${y + 4}`);
    case 'closed': return stroke(`M${x - 11},${y} L${x + 11},${y}`);
    case 'sleepy': return stroke(`M${x - 11},${y} Q${x},${y + 8} ${x + 11},${y}`);
    case 'heart': return heart(x, y, 30);
    case 'star': return star(x, y, 15);
    case 'cry':
      return stroke(`M${x - 11},${y} Q${x},${y + 8} ${x + 11},${y}`) +
        `<rect x="${x - 5}" y="${y + 6}" width="10" height="32" rx="5" fill="#7FD0FF" opacity=".9"/>`;
    case 'wink': return side === 'L' ? eye('dot', x, y) : stroke(`M${x - 10},${y - 8} L${x + 6},${y} L${x - 10},${y + 8}`);
    case 'angry':
      return eye('dot', x, y + 3) + stroke(side === 'L' ? `M${x - 13},${y - 16} L${x + 10},${y - 7}` : `M${x + 13},${y - 16} L${x - 10},${y - 7}`);
    case 'worried':
      return eye('dot', x, y + 2) + stroke(side === 'L' ? `M${x - 12},${y - 8} L${x + 10},${y - 17}` : `M${x + 12},${y - 8} L${x - 10},${y - 17}`, 4);
    case 'surprise':
      return `<circle cx="${x}" cy="${y}" r="13" fill="#fff" stroke="${INK}" stroke-width="4"/><circle cx="${x}" cy="${y}" r="5" fill="${INK}"/>`;
    case 'sparkle':
      return `<circle cx="${x}" cy="${y}" r="14" fill="${INK}"/><circle cx="${x + 4}" cy="${y - 5}" r="5.5" fill="#fff"/><circle cx="${x - 5}" cy="${y + 5}" r="2.5" fill="#fff"/>`;
    case 'dizzy':
      return stroke(`M${x},${y} m-3,0 a3,3 0 1,1 6,0 a6,6 0 1,1 -12,0 a9,9 0 1,1 18,0`, 3.5);
    case 'x':
      return side === 'L' ? stroke(`M${x - 9},${y - 9} L${x + 8},${y} L${x - 9},${y + 9}`) : stroke(`M${x + 9},${y - 9} L${x - 8},${y} L${x + 9},${y + 9}`);
    default: // dot
      return `<circle cx="${x}" cy="${y}" r="9" fill="${INK}"/><circle cx="${x + 3}" cy="${y - 3}" r="3" fill="#fff"/>`;
  }
}

// ───────────── 입 ─────────────
function mouth(type) {
  const dark = '#7A2E2E';
  switch (type) {
    case 'open': return `<path d="M105,128 Q120,156 135,128Z" fill="${dark}" stroke="${INK}" stroke-width="4" stroke-linejoin="round"/><ellipse cx="120" cy="143" rx="7" ry="4" fill="#FF8FA3"/>`;
    case 'big': return `<path d="M100,126 Q120,170 140,126Z" fill="${dark}" stroke="${INK}" stroke-width="4" stroke-linejoin="round"/><ellipse cx="120" cy="152" rx="10" ry="6" fill="#FF8FA3"/>`;
    case 'cat': return stroke('M104,130 Q112,140 120,130 Q128,140 136,130', 4.5);
    case 'frown': return stroke('M106,142 Q120,128 134,142');
    case 'tongue': return stroke('M106,130 Q120,144 134,130') + `<path d="M118,137 Q118,154 127,152 Q134,150 131,136Z" fill="#FF6F8E" stroke="${INK}" stroke-width="3"/>`;
    case 'o': return `<ellipse cx="120" cy="138" rx="8" ry="10" fill="${dark}" stroke="${INK}" stroke-width="3.5"/>`;
    case 'flat': return stroke('M110,136 L130,136');
    case 'wavy': return stroke('M102,138 q4.5,-7 9,0 t9,0 t9,0 t9,0', 4);
    case 'grin': return `<path d="M100,126 L140,126 Q138,152 120,152 Q102,152 100,126Z" fill="#fff" stroke="${INK}" stroke-width="4" stroke-linejoin="round"/><line x1="101" y1="136" x2="139" y2="136" stroke="${INK}" stroke-width="2.5"/>`;
    case 'kiss': return stroke('M115,124 Q130,128 119,135 Q130,142 115,146', 4.5) + heart(146, 128, 14);
    default: return stroke('M106,130 Q120,144 134,130'); // smile
  }
}

// ───────────── 소품 ─────────────
function extra(type) {
  switch (type) {
    case 'heart': return heart(200, 54, 40);
    case 'hearts': return heart(200, 50, 34) + heart(36, 66, 22, '#FF7A93') + heart(214, 104, 18, '#FF9AAE');
    case 'sweat': return drop(186, 74, 15);
    case 'tears': return drop(52, 150, 11) + drop(190, 150, 11) + drop(40, 122, 8);
    case 'zzz': return text(176, 52, 'Z', 30, '#5B8DEF') + text(200, 34, 'z', 22, '#5B8DEF') + text(216, 20, 'z', 16, '#5B8DEF');
    case 'anger':
      return `<g stroke="#E8352E" stroke-width="6" stroke-linecap="round" fill="none">
        <path d="M180,40 Q188,48 180,56"/><path d="M204,40 Q196,48 204,56"/><path d="M184,36 Q192,44 200,36"/><path d="M184,60 Q192,52 200,60"/></g>`;
    case 'sparkle': return twinkle(200, 44, 18) + twinkle(34, 70, 12) + twinkle(214, 92, 9, '#FFE680');
    case 'star': return star(200, 48, 22);
    case 'note':
      return `<g fill="#7C5CFF" stroke="#7C5CFF" stroke-width="4"><ellipse cx="190" cy="62" rx="8" ry="6"/><line x1="197" y1="62" x2="197" y2="30"/><path d="M197,30 Q210,34 212,44" fill="none"/></g>` +
        `<g fill="#FF6FA5" stroke="#FF6FA5" stroke-width="3"><ellipse cx="34" cy="58" rx="6" ry="4.5"/><line x1="39" y1="58" x2="39" y2="36"/></g>`;
    case 'question': return text(200, 68, '?', 56, '#5B8DEF', 'stroke="#fff" stroke-width="6" paint-order="stroke"');
    case 'exclaim': return text(200, 68, '!', 60, '#FF5A3C', 'stroke="#fff" stroke-width="6" paint-order="stroke"');
    case 'nope':
      return `<circle cx="198" cy="52" r="22" fill="#fff" stroke="#E8352E" stroke-width="5"/>` + stroke('M188,42 L208,62 M208,42 L188,62', 6, '#E8352E');
    case 'check':
      return `<circle cx="198" cy="52" r="22" fill="#34C26B"/>` + stroke('M187,52 L195,60 L210,44', 6, '#fff');
    case 'flower': {
      let p = '';
      for (let i = 0; i < 5; i++) { const a = (i * 2 * Math.PI) / 5; p += `<circle cx="${(170 + 13 * Math.cos(a)).toFixed(1)}" cy="${(42 + 13 * Math.sin(a)).toFixed(1)}" r="10" fill="#FF8FB1"/>`; }
      return p + `<circle cx="170" cy="42" r="8" fill="#FFD84D"/>`;
    }
    case 'rice':
      return `<path d="M176,128 Q184,104 198,112 Q212,100 220,124" fill="#fff" stroke="#999" stroke-width="2"/>
        <path d="M172,128 L224,128 Q222,158 198,160 Q174,158 172,128Z" fill="#5B8DEF" stroke="#2F5FBF" stroke-width="3"/>` +
        stroke('M190,96 q-4,-8 0,-14 M204,94 q-4,-8 0,-14', 3, '#AAA');
    case 'coffee':
      return `<rect x="176" y="118" width="36" height="40" rx="6" fill="#fff" stroke="#6B4A2B" stroke-width="4"/>
        <path d="M212,126 q14,2 12,14 q-2,10 -12,8" fill="none" stroke="#6B4A2B" stroke-width="4"/>
        <rect x="180" y="124" width="28" height="10" fill="#8B5A2B"/>` + stroke('M188,108 q-4,-8 0,-14 M200,106 q-4,-8 0,-14', 3, '#AAA');
    case 'bulb':
      return `<circle cx="198" cy="44" r="20" fill="#FFE45C" stroke="#C79100" stroke-width="3"/><rect x="190" y="62" width="16" height="12" rx="3" fill="#999"/>` +
        stroke('M198,10 L198,2 M222,22 L228,16 M174,22 L168,16', 4, '#FFC400');
    case 'cake':
      return `<rect x="170" y="128" width="54" height="30" rx="5" fill="#FFD3DE" stroke="#B0607A" stroke-width="3"/>
        <path d="M170,136 q9,8 18,0 t18,0 t18,0" fill="none" stroke="#fff" stroke-width="4"/>
        <rect x="194" y="110" width="6" height="18" fill="#7FB8FF"/><path d="M197,98 q6,6 0,12 q-6,-6 0,-12Z" fill="#FF9F1C"/>`;
    case 'fire':
      return `<path d="M200,76 Q176,70 180,46 Q184,34 192,28 Q192,42 200,44 Q198,28 210,16 Q212,34 222,42 Q228,70 200,76Z" fill="#FF6A2B"/>
        <path d="M200,72 Q188,68 192,54 Q198,58 202,50 Q212,60 208,68 Q206,72 200,72Z" fill="#FFD23F"/>`;
    case 'sun': {
      let r = '';
      for (let i = 0; i < 8; i++) { const a = (i * Math.PI) / 4; r += `M${(198 + 26 * Math.cos(a)).toFixed(1)},${(46 + 26 * Math.sin(a)).toFixed(1)} L${(198 + 34 * Math.cos(a)).toFixed(1)},${(46 + 34 * Math.sin(a)).toFixed(1)} `; }
      return stroke(r, 5, '#FFB400') + `<circle cx="198" cy="46" r="18" fill="#FFD23F"/>`;
    }
    case 'moon': return `<path d="M206,20 A28,28 0 1,0 222,66 A22,22 0 1,1 206,20Z" fill="#FFE45C" stroke="#C79100" stroke-width="3"/>` + twinkle(176, 30, 7);
    case 'rain':
      return `<path d="M170,52 Q166,34 184,32 Q190,18 206,24 Q222,22 222,40 Q232,44 226,54Z" fill="#B9C6D6" stroke="#7A8BA3" stroke-width="3"/>` +
        stroke('M180,62 l-4,10 M198,62 l-4,10 M216,62 l-4,10', 4, '#5B8DEF');
    case 'gift':
      return `<rect x="174" y="122" width="46" height="36" rx="4" fill="#FF6F8E" stroke="#B0304F" stroke-width="3"/>
        <rect x="193" y="122" width="8" height="36" fill="#FFD23F"/><rect x="170" y="114" width="54" height="12" rx="3" fill="#FF8FA3" stroke="#B0304F" stroke-width="3"/>` +
        stroke('M197,114 q-14,-16 -18,-4 q2,6 18,4 q14,-16 18,-4 q-2,6 -18,4', 3.5, '#FFD23F');
    case 'money':
      return `<circle cx="198" cy="48" r="22" fill="#FFD23F" stroke="#C79100" stroke-width="4"/>` + text(198, 59, '₩', 28, '#9A6B00') +
        `<circle cx="36" cy="72" r="12" fill="#FFD23F" stroke="#C79100" stroke-width="3"/>`;
    case 'phone':
      return `<rect x="182" y="24" width="32" height="54" rx="7" fill="#3A3F4B"/><rect x="186" y="30" width="24" height="38" rx="2" fill="#9ED0FF"/>` +
        stroke('M170,30 q-6,10 0,20 M222,30 q6,10 0,20', 3.5, '#FF5A3C');
    case 'home':
      return `<path d="M176,58 L198,36 L220,58" fill="none" stroke="#B0304F" stroke-width="6" stroke-linejoin="round" stroke-linecap="round"/>
        <rect x="182" y="56" width="32" height="26" fill="#FFF3D6" stroke="#8A6A00" stroke-width="3"/><rect x="193" y="66" width="10" height="16" fill="#C99C6E"/>`;
    case 'bubble':
      return `<ellipse cx="198" cy="40" rx="30" ry="20" fill="#fff" stroke="#999" stroke-width="3"/><circle cx="172" cy="68" r="5" fill="#fff" stroke="#999" stroke-width="2"/>` +
        `<g fill="#888"><circle cx="186" cy="40" r="4"/><circle cx="198" cy="40" r="4"/><circle cx="210" cy="40" r="4"/></g>`;
    case 'shy':
      return stroke('M62,120 l-6,10 M72,120 l-6,10 M82,120 l-6,10 M162,120 l-6,10 M172,120 l-6,10 M182,120 l-6,10', 3, '#E8566F');
    default: return '';
  }
}

// ───────────── 조립 ─────────────
const cache = new Map();
export function stickerSVG(id) {
  if (cache.has(id)) return cache.get(id);
  const s = LIST[id];
  if (!s) return '';
  const [caption, key, eyes, m, ex] = s;
  const c = CHARS[key];
  const len = [...caption].length;
  const size = len <= 3 ? 38 : len === 4 ? 34 : 30;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240">` +
    body(key, c) +
    `<ellipse cx="70" cy="128" rx="14" ry="8" fill="${c.cheek}" opacity=".55"/><ellipse cx="170" cy="128" rx="14" ry="8" fill="${c.cheek}" opacity=".55"/>` +
    eye(eyes, 90, 104, 'L') + eye(eyes, 150, 104, 'R') +
    mouth(m) + extra(ex) +
    text(120, 226, caption, size, '#2B2B2B', `stroke="#fff" stroke-width="9" stroke-linejoin="round" paint-order="stroke"`) +
    `</svg>`;
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  cache.set(id, url);
  return url;
}
