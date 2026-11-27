// 生成 README 封面（深色 / 浅色两版）：node scripts/make-cover.mjs
// 工具数量、版本号写死在下面的文字里，变了要同步改
import { writeFileSync } from 'node:fs';

const out = process.argv[2] ?? new URL('../docs/assets', import.meta.url).pathname;

// 可复现的伪随机，保证两版波形一致
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

function wave(x, y, w, h, density = 2) {
  // 上下对称的波形，包络有起伏，看起来像对白/环境声
  const top = [], bot = [];
  const n = Math.floor(w / density);
  const phase = rnd() * 6;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const env = 0.35 + 0.65 * Math.abs(Math.sin(t * 5.2 + phase)) * (0.6 + 0.4 * rnd());
    const edge = Math.min(1, t * 12, (1 - t) * 12);
    const a = (h / 2 - 3) * env * edge * (0.55 + 0.45 * rnd());
    const px = (x + i * density).toFixed(1);
    top.push(`${px} ${(y + h / 2 - a).toFixed(1)}`);
    bot.push(`${px} ${(y + h / 2 + a).toFixed(1)}`);
  }
  return `M${top.join('L')}L${bot.reverse().join('L')}Z`;
}

const themes = {
  dark: {
    bg: '#131416', win: '#1b1c1f', winHead: '#212226', ruler: '#18191c', row: '#1b1c1f', rowAlt: '#1e1f22',
    line: 'rgba(255,255,255,0.07)', text: '#ecebe6', text2: '#a3a29c', muted: '#6d6c68',
    accent: '#c6e07a', accentInk: '#c6e07a', onAccent: '#16180f', clipAlpha: 0.9, waveInk: 'rgba(10,12,14,0.55)',
    hl: 'rgba(198,224,122,0.08)', hlLine: 'rgba(198,224,122,0.35)', shadow: 'rgba(0,0,0,0.45)'
  },
  light: {
    bg: '#f4f3ef', win: '#ffffff', winHead: '#f7f6f3', ruler: '#fafaf8', row: '#ffffff', rowAlt: '#fbfbf9',
    line: 'rgba(20,20,22,0.09)', text: '#1b1c1e', text2: '#56565a', muted: '#8b8a86',
    accent: '#c6e07a', accentInk: '#56701c', onAccent: '#16180f', clipAlpha: 0.85, waveInk: 'rgba(10,12,14,0.42)',
    hl: 'rgba(110,140,40,0.07)', hlLine: 'rgba(86,112,28,0.35)', shadow: 'rgba(30,30,20,0.12)'
  }
};

const sans = `'PingFang SC','Hiragino Sans GB','Noto Sans CJK SC','Microsoft YaHei',-apple-system,'Segoe UI',sans-serif`;
const mono = `'SF Mono',Menlo,Consolas,'Liberation Mono',monospace`;

// 轨道：名称、颜色、片段 [起点, 长度]
const tracks = [
  { name: 'DX_A', color: '#6f98d8', clips: [[0, 150], [168, 96], [282, 120]] },
  { name: 'DX_B', color: '#6f98d8', clips: [[44, 110], [214, 170]] },
  { name: 'AMB_Street_01', old: 'AMB 1', color: '#62b394', clips: [[0, 404]], focus: true },
  { name: 'FX_Door', color: '#d99257', clips: [[96, 40], [250, 52]] },
  { name: 'MX_Stem', color: '#a58bd6', clips: [[120, 284]] }
];

function build(t) {
  const W = 1200, H = 560;
  // 编辑窗口
  const wx = 556, wy = 76, ww = 600, wh = 408;
  const headH = 40, rulerH = 30, nameW = 184, rowH = 58;
  const laneX = wx + nameW, laneW = ww - nameW - 16;
  const scale = laneW / 404;
  const rowsY = wy + headH + rulerH;
  const playX = laneX + 236 * scale;

  let s = '';
  s += `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="t d">`;
  s += `<title id="t">Pro Tools MCP Control</title>`;
  s += `<desc id="d">一个 Pro Tools 编辑窗口示意图：轨道 AMB 1 被改名为 AMB_Street_01，并标注读回一致。</desc>`;
  s += `<defs><filter id="sh" x="-10%" y="-10%" width="120%" height="130%"><feDropShadow dx="0" dy="12" stdDeviation="18" flood-color="${t.shadow}"/></filter>`;
  s += `<clipPath id="win"><rect x="${wx}" y="${wy}" width="${ww}" height="${wh}" rx="14"/></clipPath></defs>`;
  s += `<rect width="${W}" height="${H}" rx="20" fill="${t.bg}"/>`;

  // 左侧文字
  s += `<g font-family="${sans}">`;
  s += `<text x="64" y="128" fill="${t.muted}" font-size="19" font-family="${mono}" letter-spacing="0.5">Pro Tools · MCP · 本机</text>`;
  s += `<text x="62" y="214" fill="${t.text}" font-size="66" font-weight="600" letter-spacing="-1">先看清工程，</text>`;
  s += `<text x="62" y="294" fill="${t.text}" font-size="66" font-weight="600" letter-spacing="-1">再动手<tspan fill="${t.accentInk}">。</tspan></text>`;
  s += `<text x="64" y="356" fill="${t.text2}" font-size="24">让 AI 客户端读写 Pro Tools 工程，</text>`;
  s += `<text x="64" y="392" fill="${t.text2}" font-size="24">每改一处，都把结果读回来对一遍</text>`;
  // 流程：读取 → 方案 → 你确认 → 写入 → 读回
  const steps = ['读取', '方案', '你确认', '写入', '读回'];
  let fx = 64;
  steps.forEach((label, i) => {
    const last = i === steps.length - 1;
    const w = label.length * 18 + 30;
    if (last) {
      s += `<rect x="${fx}" y="436" width="${w + 20}" height="38" rx="10" fill="${t.accent}"/>`;
      s += `<path d="M${fx + 14} 455.5l4.5 4.5 8.5-9" fill="none" stroke="${t.onAccent}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
      s += `<text x="${fx + 33}" y="461.5" fill="${t.onAccent}" font-size="18" font-weight="500">${label}</text>`;
    } else {
      s += `<rect x="${fx + 0.5}" y="436.5" width="${w - 1}" height="37" rx="10" fill="none" stroke="${t.line}"/>`;
      s += `<text x="${fx + 15}" y="461.5" fill="${t.text2}" font-size="18">${label}</text>`;
      s += `<path d="M${fx + w + 5} 455h9m-4-4 4 4-4 4" fill="none" stroke="${t.muted}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    fx += w + 19;
  });
  s += `<text x="64" y="520" fill="${t.muted}" font-size="17" font-family="${mono}">58 个工具 · stdio · macOS · Pro Tools 26.4 / 26.11</text>`;
  s += `</g>`;

  // 编辑窗口
  s += `<g filter="url(#sh)"><rect x="${wx}" y="${wy}" width="${ww}" height="${wh}" rx="14" fill="${t.win}"/></g>`;
  s += `<g clip-path="url(#win)" font-family="${sans}">`;
  s += `<rect x="${wx}" y="${wy}" width="${ww}" height="${headH}" fill="${t.winHead}"/>`;
  ['#ec6a5e', '#f4bf4f', '#61c554'].forEach((c, i) => { s += `<circle cx="${wx + 20 + i * 18}" cy="${wy + 20}" r="6" fill="${c}" opacity="0.85"/>`; });
  s += `<text x="${wx + ww / 2}" y="${wy + 25.5}" fill="${t.text2}" font-size="15" text-anchor="middle">编辑：EP03_Mix_v12</text>`;
  s += `<line x1="${wx}" y1="${wy + headH}" x2="${wx + ww}" y2="${wy + headH}" stroke="${t.line}"/>`;
  // 标尺
  s += `<rect x="${wx}" y="${wy + headH}" width="${ww}" height="${rulerH}" fill="${t.ruler}"/>`;
  const tcs = ['01:00:00:00', '01:00:04:00', '01:00:08:00'];
  tcs.forEach((tc, i) => {
    const x = laneX + i * 120 * scale;
    s += `<line x1="${x}" y1="${wy + headH + 21}" x2="${x}" y2="${wy + headH + rulerH}" stroke="${t.muted}" opacity="0.6"/>`;
    s += `<text x="${x + 5}" y="${wy + headH + 19}" fill="${t.muted}" font-size="12.5" font-family="${mono}">${tc}</text>`;
  });
  s += `<line x1="${wx}" y1="${rowsY}" x2="${wx + ww}" y2="${rowsY}" stroke="${t.line}"/>`;
  // 轨道
  tracks.forEach((tr, i) => {
    const y = rowsY + i * rowH;
    s += `<rect x="${wx}" y="${y}" width="${ww}" height="${rowH}" fill="${tr.focus ? t.hl : (i % 2 ? t.rowAlt : t.row)}"/>`;
    s += `<rect x="${wx}" y="${y}" width="4" height="${rowH}" fill="${tr.color}"/>`;
    if (tr.focus) {
      s += `<text x="${wx + 18}" y="${y + 23}" fill="${t.muted}" font-size="14" font-family="${mono}" text-decoration="line-through">${tr.old}</text>`;
      s += `<text x="${wx + 18}" y="${y + 44}" fill="${t.text}" font-size="16" font-family="${mono}" font-weight="500">${tr.name}</text>`;
    } else {
      s += `<text x="${wx + 18}" y="${y + 34.5}" fill="${t.text2}" font-size="16" font-family="${mono}">${tr.name}</text>`;
    }
    tr.clips.forEach(([st, len]) => {
      const cx = laneX + st * scale, cw = len * scale - 3, cy = y + 7, ch = rowH - 14;
      s += `<rect x="${cx.toFixed(1)}" y="${cy}" width="${cw.toFixed(1)}" height="${ch}" rx="4" fill="${tr.color}" opacity="${t.clipAlpha}"/>`;
      s += `<path d="${wave(cx + 4, cy + 4, cw - 8, ch - 8)}" fill="${t.waveInk}"/>`;
    });
    s += `<line x1="${wx}" y1="${y + rowH}" x2="${wx + ww}" y2="${y + rowH}" stroke="${t.line}"/>`;
  });
  s += `<line x1="${laneX}" y1="${rowsY}" x2="${laneX}" y2="${rowsY + tracks.length * rowH}" stroke="${t.line}"/>`;
  // 走带指针
  s += `<line x1="${playX}" y1="${wy + headH}" x2="${playX}" y2="${rowsY + tracks.length * rowH}" stroke="${t.text}" stroke-width="1.5" opacity="0.85"/>`;
  s += `<path d="M${playX - 6} ${wy + headH}h12l-6 8z" fill="${t.text}" opacity="0.85"/>`;
  // 底部日志
  const logY = rowsY + tracks.length * rowH;
  s += `<rect x="${wx}" y="${logY}" width="${ww}" height="${wh - (logY - wy)}" fill="${t.winHead}"/>`;
  s += `<text x="${wx + 18}" y="${logY + 30}" font-size="14" font-family="${mono}"><tspan fill="${t.muted}">rename_track</tspan><tspan fill="${t.text2}" dx="10">AMB 1 → AMB_Street_01</tspan></text>`;
  s += `</g>`;
  // 读回标记（签名细节）
  const by = logY + 11, bx = wx + ww - 128;
  s += `<rect x="${bx}" y="${by}" width="110" height="28" rx="7" fill="${t.accent}"/>`;
  s += `<path d="M${bx + 12} ${by + 14}l4 4 7.5-8" fill="none" stroke="${t.onAccent}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`;
  s += `<text x="${bx + 32}" y="${by + 19}" fill="${t.onAccent}" font-size="15" font-family="${sans}" font-weight="500">读回一致</text>`;
  s += `</svg>\n`;
  return s;
}

for (const name of Object.keys(themes)) {
  seed = 7;
  writeFileSync(`${out}/cover-${name}.svg`, build(themes[name]));
}
console.log('ok');
