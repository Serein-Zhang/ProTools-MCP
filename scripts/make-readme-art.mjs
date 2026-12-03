// 生成 README 用的全部插图（每张出深色 / 浅色两版，中英各一套）：node scripts/make-readme-art.mjs [输出目录]
// 中文写到 docs/assets/，英文写到 docs/assets/en/。文案用 L(中文, 英文) 写在排版代码旁边，改一处记得看另一种语言放不放得下。
// 图里的工具数量、命令条数、验证状态是写死的，变了要在这里同步改。
import { writeFileSync, mkdirSync } from 'node:fs';

const OUT = process.argv[2] ?? new URL('../docs/assets', import.meta.url).pathname;

let lang = 'zh';
const L = (zh, en) => (lang === 'en' ? en : zh);

const SANS_ZH = `'PingFang SC','Hiragino Sans GB','Noto Sans CJK SC','Microsoft YaHei',-apple-system,'Segoe UI',sans-serif`;
const SANS_EN = `-apple-system,BlinkMacSystemFont,'Segoe UI','Helvetica Neue',Helvetica,Arial,sans-serif`;
let SANS = SANS_ZH;
const MONO = `'SF Mono',Menlo,Consolas,'Liberation Mono','PingFang SC','Microsoft YaHei',monospace`;

const THEMES = {
  dark: {
    bg: '#131416', panel: '#1b1c1f', panel2: '#232428', line: 'rgba(255,255,255,0.08)', line2: 'rgba(255,255,255,0.16)',
    text: '#ecebe6', text2: '#a8a7a1', muted: '#73726d', accent: '#c6e07a', accentInk: '#c6e07a', onAccent: '#16180f',
    accentSoft: 'rgba(198,224,122,0.13)', warn: '#ea8a6a', warnSoft: 'rgba(234,138,106,0.14)',
    shadow: 'rgba(0,0,0,0.45)', wave: 'rgba(10,12,14,0.55)', clipAlpha: 0.9, ink: '236,235,230'
  },
  light: {
    bg: '#f4f3ef', panel: '#ffffff', panel2: '#f6f5f1', line: 'rgba(20,20,22,0.10)', line2: 'rgba(20,20,22,0.20)',
    text: '#1b1c1e', text2: '#55555a', muted: '#8c8b86', accent: '#c6e07a', accentInk: '#56701c', onAccent: '#16180f',
    accentSoft: 'rgba(110,140,40,0.13)', warn: '#c2553a', warnSoft: 'rgba(194,85,58,0.10)',
    shadow: 'rgba(30,30,20,0.12)', wave: 'rgba(10,12,14,0.42)', clipAlpha: 0.85, ink: '27,28,30'
  }
};
const C = { dx: '#6f98d8', amb: '#62b394', fx: '#d99257', mx: '#a58bd6' };

// 粗估文字宽度：中日韩字符算一个字号宽，其余按 0.56 个字号
const textW = (s, size) => [...String(s)].reduce((w, ch) => w + (/[\u2e80-\uffff]/.test(ch) ? size : size * 0.56), 0);

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const n = (v) => Number(v.toFixed(1));

let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

function wave(x, y, w, h, density = 2) {
  const top = [], bot = [];
  const count = Math.max(2, Math.floor(w / density));
  const phase = rnd() * 6;
  for (let i = 0; i <= count; i++) {
    const p = i / count;
    const env = 0.35 + 0.65 * Math.abs(Math.sin(p * 5.2 + phase)) * (0.6 + 0.4 * rnd());
    const edge = Math.min(1, p * 12, (1 - p) * 12);
    const a = (h / 2 - 3) * env * edge * (0.55 + 0.45 * rnd());
    const px = n(x + i * density);
    top.push(`${px} ${n(y + h / 2 - a)}`);
    bot.push(`${px} ${n(y + h / 2 + a)}`);
  }
  return `M${top.join('L')}L${bot.reverse().join('L')}Z`;
}

function open(W, H, t, title, desc, defs = '', css = '') {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="t d">` +
    `<title id="t">${esc(title)}</title><desc id="d">${esc(desc)}</desc>` +
    `<defs><filter id="sh" x="-10%" y="-10%" width="120%" height="130%"><feDropShadow dx="0" dy="12" stdDeviation="18" flood-color="${t.shadow}"/></filter>${defs}</defs>` +
    (css ? `<style>${css}@media (prefers-reduced-motion:reduce){*{animation:none!important}}</style>` : '') +
    `<rect width="${W}" height="${H}" rx="20" fill="${t.bg}"/>`;
}

const T = (x, y, s, o = {}) =>
  `<text x="${n(x)}" y="${n(y)}" fill="${o.fill}" font-size="${o.size ?? 16}" font-family="${o.mono ? MONO : SANS}"` +
  (o.weight ? ` font-weight="${o.weight}"` : '') + (o.anchor ? ` text-anchor="${o.anchor}"` : '') +
  (o.ls ? ` letter-spacing="${o.ls}"` : '') + (o.cls ? ` class="${o.cls}"` : '') + (o.op ? ` opacity="${o.op}"` : '') + `>${esc(s)}</text>`;

const check = (x, y, s, color, w = 2) =>
  `<path d="M${n(x)} ${n(y)}l${n(s * 0.36)} ${n(s * 0.36)} ${n(s * 0.68)}-${n(s * 0.72)}" fill="none" stroke="${color}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;

// 面板：带标题栏的卡片
function panel(t, x, y, w, h, left, right, rightWarn) {
  let s = `<g filter="url(#sh)"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="14" fill="${t.panel}"/></g>`;
  s += `<rect x="${x + 0.5}" y="${y + 0.5}" width="${w - 1}" height="${h - 1}" rx="14" fill="none" stroke="${t.line}"/>`;
  s += `<line x1="${x}" y1="${y + 44}" x2="${x + w}" y2="${y + 44}" stroke="${t.line}"/>`;
  s += T(x + 22, y + 28, left, { fill: t.text2, size: 15 });
  if (right) s += T(x + w - 22, y + 28, right, { fill: rightWarn ? t.warn : t.muted, size: 14, mono: true, anchor: 'end' });
  return s;
}

/* ---------- 首图（带动画） ---------- */
function hero(t) {
  seed = 7;
  const W = 1200, H = 600;
  const wx = 612, wy = 68, ww = 528, headH = 40, rulerH = 28, rowH = 58, footH = 46;
  const rows = [
    { name: 'DX_A', color: C.dx, clips: [[0, 118], [134, 88], [238, 62]] },
    { old: 'AMB 1', name: 'AMB_Street_01', color: C.amb, clips: [[0, 300]] },
    { old: 'amb 2 copy', name: 'AMB_Street_02', color: C.amb, clips: [[36, 214]] },
    { old: 'AMB room', name: 'AMB_Room_01', color: C.amb, clips: [[0, 148], [166, 134]] },
    { old: 'AMB rain NEW', name: 'AMB_Rain_01', color: C.amb, clips: [[92, 208]] },
    { name: 'FX_Door', color: C.fx, clips: [[66, 34], [188, 46]] }
  ];
  const wh = headH + rulerH + rows.length * rowH + footH;
  const nameW = 206, laneX = wx + nameW, laneW = ww - nameW - 14, sc = laneW / 300;
  const rowsY = wy + headH + rulerH, footY = rowsY + rows.length * rowH;

  // 动画时间轴：12 秒一轮。0.6–2.6s 打字，3.2s 起逐条改名，5.9s 出读回标记，11.5s 起复位
  const D = 12, pct = (sec) => n((sec / D) * 100);
  const starts = [3.2, 3.85, 4.5, 5.15];
  const prompt = L('把 AMB 轨道统一成 AMB_场景_序号', 'Rename AMB tracks to AMB_Scene_NN');
  const typeW = L(318, 332);
  let css = `.a{animation-duration:${D}s;animation-iteration-count:infinite;animation-timing-function:linear}`;
  css += `@keyframes cover{0%,${pct(0.6)}%{transform:translateX(0);animation-timing-function:steps(${[...prompt].length},end)}${pct(2.6)}%,100%{transform:translateX(${typeW}px)}}`;
  css += `@keyframes ptext{0%,96%{opacity:1}100%{opacity:0}}`;
  css += `.cover{transform:translateX(${typeW}px);animation-name:cover}.ptext{animation-name:ptext}`;
  starts.forEach((st, i) => {
    const a = pct(st), b = pct(st + 0.3), c = pct(st + 1.6);
    css += `@keyframes o${i}{0%,${a}%{opacity:1}${b}%,96%{opacity:0}100%{opacity:1}}`;
    css += `@keyframes n${i}{0%,${a}%{opacity:0;transform:translateY(5px)}${b}%,96%{opacity:1;transform:translateY(0)}100%{opacity:0;transform:translateY(0)}}`;
    css += `@keyframes h${i}{0%,${a}%{opacity:0}${b}%{opacity:1}${c}%,100%{opacity:0}}`;
    css += `.o${i}{opacity:0;animation-name:o${i}}.n${i}{animation-name:n${i}}.h${i}{opacity:0;animation-name:h${i}}`;
  });
  const bs = pct(5.9), be = pct(6.2);
  css += `@keyframes badge{0%,${bs}%{opacity:0;transform:translateY(4px)}${be}%,96%{opacity:1;transform:translateY(0)}100%{opacity:0}}.badge{animation-name:badge}`;
  css += `@keyframes logw{0%,${pct(3.1)}%{opacity:0}${pct(3.4)}%,96%{opacity:1}100%{opacity:0}}.logw{animation-name:logw}`;

  const px = 64, py = 410, pw = 452, ph = 58;
  const defs = `<clipPath id="win"><rect x="${wx}" y="${wy}" width="${ww}" height="${wh}" rx="14"/></clipPath>` +
    `<clipPath id="typ"><rect x="${px + 44}" y="${py + 8}" width="${typeW + 4}" height="${ph - 16}"/></clipPath>`;

  let s = open(W, H, t, 'Pro Tools MCP Control', L(
    '左侧输入一句话指令“把 AMB 轨道统一成 AMB_场景_序号”，右侧 Pro Tools 编辑窗口里四条 AMB 轨道依次被改名，最后显示读回一致。',
    'On the left, a one-line request: “Rename AMB tracks to AMB_Scene_NN”. On the right, four AMB tracks in the Pro Tools Edit window are renamed one by one, ending with a read-back match.'), defs, css);

  // 左侧
  s += T(px, 122, 'Pro Tools MCP Control', { fill: t.muted, size: 18, mono: true });
  const hs = 62;
  s += T(px - 2, 204, L('让 Pro Tools', 'Drag Pro Tools'), { fill: t.text, size: hs, weight: 600, ls: -1 });
  s += `<text x="${px - 2}" y="280" fill="${t.text}" font-size="${hs}" font-weight="600" letter-spacing="-1" font-family="${SANS}">${L('回到 21 世纪', 'into this century')}<tspan fill="${t.accentInk}">${L('。', '.')}</tspan></text>`;
  s += T(px, 336, L('给它配个 AI 助理。你说人话，它干杂活，', 'An AI assistant that takes plain requests,'), { fill: t.text2, size: 22 });
  s += T(px, 368, L('干完自己再检查一遍', 'does the chores, and checks its own work.'), { fill: t.text2, size: 22 });
  // 指令输入框
  s += `<rect x="${px}" y="${py}" width="${pw}" height="${ph}" rx="14" fill="${t.panel}"/>`;
  s += `<rect x="${px + 0.5}" y="${py + 0.5}" width="${pw - 1}" height="${ph - 1}" rx="14" fill="none" stroke="${t.line2}"/>`;
  s += `<path d="M${px + 20} ${py + 22}l7 7-7 7" fill="none" stroke="${t.muted}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
  s += `<g clip-path="url(#typ)">`;
  s += `<text class="a ptext" x="${px + 46}" y="${py + 36}" fill="${t.text}" font-size="18.5" font-family="${SANS}">${esc(prompt)}</text>`;
  s += `<rect class="a cover" x="${px + 44}" y="${py + 8}" width="${typeW + 8}" height="${ph - 16}" fill="${t.panel}"/>`;
  s += `</g>`;
  s += `<circle cx="${px + pw - 30}" cy="${py + ph / 2}" r="15" fill="${t.accent}"/>`;
  s += `<path d="M${px + pw - 30} ${py + ph / 2 + 6}v-12m-5 5 5-5 5 5" fill="none" stroke="${t.onAccent}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
  s += T(px, 528, L('70 个工具 · 只在本机运行 · macOS', '70 tools · runs locally · macOS'), { fill: t.muted, size: 16, mono: true });

  // 右侧编辑窗口
  s += `<g filter="url(#sh)"><rect x="${wx}" y="${wy}" width="${ww}" height="${wh}" rx="14" fill="${t.panel}"/></g>`;
  s += `<g clip-path="url(#win)">`;
  s += `<rect x="${wx}" y="${wy}" width="${ww}" height="${headH}" fill="${t.panel2}"/>`;
  ['#ec6a5e', '#f4bf4f', '#61c554'].forEach((c, i) => { s += `<circle cx="${wx + 22 + i * 19}" cy="${wy + 20}" r="6" fill="${c}" opacity="0.85"/>`; });
  s += T(wx + ww / 2, wy + 25.5, L('编辑：EP03_Mix_v12', 'Edit: EP03_Mix_v12'), { fill: t.text2, size: 15, anchor: 'middle' });
  s += `<line x1="${wx}" y1="${wy + headH}" x2="${wx + ww}" y2="${wy + headH}" stroke="${t.line}"/>`;
  ['01:00:00:00', '01:00:04:00', '01:00:08:00'].forEach((tc, i) => {
    const x = laneX + i * 104 * sc;
    s += `<line x1="${n(x)}" y1="${wy + headH + 19}" x2="${n(x)}" y2="${rowsY}" stroke="${t.muted}" opacity="0.6"/>`;
    s += T(x + 5, wy + headH + 18, tc, { fill: t.muted, size: 12, mono: true });
  });
  s += `<line x1="${wx}" y1="${rowsY}" x2="${wx + ww}" y2="${rowsY}" stroke="${t.line}"/>`;
  let ai = 0;
  rows.forEach((r, i) => {
    const y = rowsY + i * rowH;
    if (r.old) s += `<rect class="a h${ai}" x="${wx}" y="${y}" width="${ww}" height="${rowH}" fill="${t.accentSoft}"/>`;
    s += `<rect x="${wx}" y="${y}" width="4" height="${rowH}" fill="${r.color}"/>`;
    if (r.old) {
      s += T(wx + 20, y + 35, r.old, { fill: t.text2, size: 15.5, mono: true, cls: `a o${ai}` });
      s += `<g class="a n${ai}">` + T(wx + 20, y + 35, r.name, { fill: t.text, size: 15.5, mono: true, weight: 500 }) +
        check(wx + nameW - 30, y + 29, 14, t.accentInk, 2) + `</g>`;
      ai++;
    } else {
      s += T(wx + 20, y + 35, r.name, { fill: t.text2, size: 15.5, mono: true });
    }
    r.clips.forEach(([st, len]) => {
      const cx = laneX + st * sc, cw = len * sc - 3, cy = y + 8, ch = rowH - 16;
      s += `<rect x="${n(cx)}" y="${cy}" width="${n(cw)}" height="${ch}" rx="4" fill="${r.color}" opacity="${t.clipAlpha}"/>`;
      s += `<path d="${wave(cx + 4, cy + 4, cw - 8, ch - 8)}" fill="${t.wave}"/>`;
    });
    s += `<line x1="${wx}" y1="${y + rowH}" x2="${wx + ww}" y2="${y + rowH}" stroke="${t.line}"/>`;
  });
  s += `<line x1="${laneX}" y1="${rowsY}" x2="${laneX}" y2="${footY}" stroke="${t.line}"/>`;
  const playX = n(laneX + 176 * sc);
  s += `<line x1="${playX}" y1="${wy + headH}" x2="${playX}" y2="${footY}" stroke="${t.text}" stroke-width="1.5" opacity="0.8"/>`;
  s += `<path d="M${playX - 6} ${wy + headH}h12l-6 8z" fill="${t.text}" opacity="0.8"/>`;
  s += `<rect x="${wx}" y="${footY}" width="${ww}" height="${footH}" fill="${t.panel2}"/>`;
  s += `<g class="a logw">` + T(wx + 20, footY + 29, 'rename_track × 4', { fill: t.muted, size: 14, mono: true }) + `</g>`;
  s += `</g>`;
  const bx = wx + ww - 150, by = footY + 9;
  s += `<g class="a badge"><rect x="${bx}" y="${by}" width="132" height="28" rx="7" fill="${t.accent}"/>` + check(bx + 12, by + 14, 12, t.onAccent, 2) +
    T(bx + 32, by + 19, L('读回一致 4/4', 'Verified 4/4'), { fill: t.onAccent, size: 14.5, weight: 500 }) + `</g>`;
  return s + '</svg>\n';
}

/* ---------- 功能海报 ---------- */
function poster(t, o) {
  seed = o.seed ?? 11;
  const W = 1200, H = 420, pw = 616, ph = 324, py = 48;
  const textLeft = o.side !== 'right';
  const tx = textLeft ? 64 : 736, px = textLeft ? 520 : 64;
  let s = open(W, H, t, o.title, o.desc, o.defs ? o.defs(t) : '');
  s += T(tx, 96, o.tag, { fill: o.tagWarn ? t.warn : t.muted, size: 16, mono: true });
  s += `<text x="${tx}" y="131" fill="${t.muted}" font-size="18" font-family="${SANS}" text-decoration="line-through">${esc(o.was)}</text>`;
  let y = 188;
  o.h1.forEach((l) => { s += T(tx - 1, y, l, { fill: t.text, size: 42, weight: 600, ls: -0.5 }); y += 52; });
  y -= 8;
  o.body.forEach((l) => { s += T(tx, y, l, { fill: t.text2, size: 20 }); y += 32; });
  // 工具名小标签
  let cx = tx;
  o.tools.forEach((name) => {
    const w = Math.ceil(name.length * 8.5) + 22;
    s += `<rect x="${cx + 0.5}" y="${H - 77.5}" width="${w - 1}" height="29" rx="7" fill="none" stroke="${t.line2}"/>`;
    s += T(cx + 11, H - 58, name, { fill: t.muted, size: 14, mono: true });
    cx += w + 10;
  });
  s += o.draw(t, px, py, pw, ph);
  return s + '</svg>\n';
}

// 路由：轨道 → 总线连线图
function drawRouting(t, x, y, w, h) {
  let s = panel(t, x, y, w, h, L('主输出分配', 'Main output assignments'), L('6 条轨道 · 2 条未分配', '6 tracks · 2 unassigned'), true);
  const tracks = [
    { name: 'DX_A', color: C.dx, bus: 0 }, { name: 'DX_B', color: C.dx, bus: 0 },
    { name: 'AMB_Street_01', color: C.amb, bus: 1 }, { name: 'AMB_Room_01', color: C.amb, bus: -1 },
    { name: 'FX_Door', color: C.fx, bus: 2 }, { name: 'FX_Whoosh', color: C.fx, bus: -1 }
  ];
  const buses = ['DX Bus', 'AMB Bus', 'FX Bus'];
  const top = y + 44 + 18, rowH = (h - 44 - 36) / tracks.length;
  const lx = x + 24, nameW = 176, bw = 124, bx = x + w - 24 - bw;
  const ty = (i) => top + rowH * i + rowH / 2;
  const busY = [(ty(0) + ty(1)) / 2, ty(2) + 4, ty(4) - 4];
  tracks.forEach((tr, i) => {
    const cy = ty(i), sx = lx + nameW, miss = tr.bus < 0;
    s += `<rect x="${lx}" y="${n(cy - 17)}" width="${nameW}" height="34" rx="8" fill="${miss ? t.warnSoft : t.panel2}"/>`;
    s += `<rect x="${lx}" y="${n(cy - 17)}" width="4" height="34" rx="2" fill="${tr.color}"/>`;
    s += T(lx + 16, cy + 5, tr.name, { fill: miss ? t.text : t.text2, size: 14.5, mono: true });
    if (miss) {
      s += `<path d="M${sx} ${n(cy)}h96" fill="none" stroke="${t.warn}" stroke-width="2" stroke-dasharray="3 6" stroke-linecap="round"/>`;
      s += `<circle cx="${sx + 106}" cy="${n(cy)}" r="5" fill="none" stroke="${t.warn}" stroke-width="2"/>`;
      s += T(sx + 122, cy + 5, L('未分配', 'Unassigned'), { fill: t.warn, size: 14.5, weight: 500 });
    } else {
      const ex = bx, ey = busY[tr.bus], mx = (sx + ex) / 2;
      s += `<path d="M${sx} ${n(cy)}C${n(mx)} ${n(cy)} ${n(mx)} ${n(ey)} ${ex} ${n(ey)}" fill="none" stroke="${tr.color}" stroke-width="2.5" opacity="0.85"/>`;
      s += `<circle cx="${sx}" cy="${n(cy)}" r="4" fill="${tr.color}"/>`;
    }
  });
  buses.forEach((b, i) => {
    const cy = busY[i];
    s += `<rect x="${bx}" y="${n(cy - 19)}" width="${bw}" height="38" rx="9" fill="${t.panel2}"/>`;
    s += `<rect x="${bx + 0.5}" y="${n(cy - 18.5)}" width="${bw - 1}" height="37" rx="9" fill="none" stroke="${t.line2}"/>`;
    s += T(bx + bw / 2, cy + 5.5, b, { fill: t.text, size: 15, anchor: 'middle' });
  });
  return s;
}

// 改版对位：新旧两版时间线
function drawConform(t, x, y, w, h) {
  let s = panel(t, x, y, w, h, L('EDL 对比', 'EDL compare'), 'v3 → v4');
  const bx = x + 84, bw = w - 84 - 28, u = bw / 100, bh = 38;
  const y1 = y + 44 + 46, y2 = y1 + bh + 62;
  const neutral = (a) => `rgba(${t.ink},${a})`;
  const olds = [[0, 22, 'stay', '01'], [22, 36, 'del', '02'], [36, 58, 'move', '03'], [58, 80, 'move', '04'], [80, 100, 'move', '05']];
  const news = [[0, 22, 'stay', '01'], [22, 44, 'move', '03'], [44, 54, 'new', '06'], [54, 76, 'move', '04'], [76, 96, 'move', '05']];
  const pairs = [[0, 0], [2, 1], [3, 3], [4, 4]];
  s += T(x + 24, y1 + 25, L('旧版', 'Old'), { fill: t.text2, size: 15 });
  s += T(x + 24, y2 + 25, L('新版', 'New'), { fill: t.text2, size: 15 });
  // 连接带
  pairs.forEach(([a, b]) => {
    const o = olds[a], nw = news[b];
    s += `<path d="M${n(bx + o[0] * u + 1)} ${y1 + bh}L${n(bx + o[1] * u - 2)} ${y1 + bh}L${n(bx + nw[1] * u - 2)} ${y2}L${n(bx + nw[0] * u + 1)} ${y2}Z" fill="${neutral(o[2] === 'stay' ? 0.04 : 0.07)}"/>`;
  });
  const seg = (a, b, yy, kind) => {
    const sx = n(bx + a * u + 1), sw = n((b - a) * u - 3);
    if (kind === 'del') return `<rect x="${sx}" y="${yy}" width="${sw}" height="${bh}" rx="5" fill="url(#hatch)"/><rect x="${sx + 0.75}" y="${yy + 0.75}" width="${sw - 1.5}" height="${bh - 1.5}" rx="5" fill="none" stroke="${t.warn}" stroke-width="1.5"/>`;
    if (kind === 'new') return `<rect x="${sx}" y="${yy}" width="${sw}" height="${bh}" rx="5" fill="${t.accent}"/>`;
    return `<rect x="${sx}" y="${yy}" width="${sw}" height="${bh}" rx="5" fill="${neutral(kind === 'stay' ? 0.26 : 0.15)}"/>`;
  };
  const lab = (a, b, yy, k, id) => T(bx + ((a + b) / 2) * u - 1, yy + bh / 2 + 5, id, { fill: k === 'new' ? t.onAccent : k === 'del' ? t.warn : t.text, size: 14, mono: true, anchor: 'middle', op: k === 'move' ? 0.75 : 1 });
  olds.forEach(([a, b, k, id]) => { s += seg(a, b, y1, k) + lab(a, b, y1, k, id); });
  news.forEach(([a, b, k, id]) => { s += seg(a, b, y2, k) + lab(a, b, y2, k, id); });
  const mid = (a, b) => bx + ((a + b) / 2) * u - 1;
  s += T(mid(22, 36), y1 - 10, L('删除', 'Deleted'), { fill: t.warn, size: 14, anchor: 'middle', weight: 500 });
  s += T(mid(0, 22), y2 + bh + 22, L('保留', 'Kept'), { fill: t.text2, size: 14, anchor: 'middle' });
  s += T(mid(22, 44), y2 + bh + 22, L('前移 14 秒', '14 s earlier'), { fill: t.text2, size: 14, anchor: 'middle' });
  s += T(mid(44, 54), y2 + bh + 22, L('新增', 'Added'), { fill: t.accentInk, size: 14, anchor: 'middle', weight: 500 });
  s += T(mid(54, 96), y2 + bh + 22, L('前移 4 秒', '4 s earlier'), { fill: t.text2, size: 14, anchor: 'middle' });
  s += `<line x1="${x}" y1="${y + h - 46}" x2="${x + w}" y2="${y + h - 46}" stroke="${t.line}"/>`;
  s += T(x + 24, y + h - 18, L('保留 1 段 · 移动 3 段 · 删除 1 段 · 新增 1 段', '1 kept · 3 moved · 1 deleted · 1 added'), { fill: t.muted, size: 14, mono: true });
  return s;
}
const hatchDefs = (t) => `<pattern id="hatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="8" height="8" fill="${t.warnSoft}"/><line x1="0" y1="0" x2="0" y2="8" stroke="${t.warn}" stroke-width="2.5" opacity="0.55"/></pattern>`;

// 交付检查：响度点图
function drawQC(t, x, y, w, h) {
  let s = panel(t, x, y, w, h, L('交付检查 · EBU R128', 'Delivery QC · EBU R128'), L('5 个文件 · 1 个不通过', '5 files · 1 failed'), true);
  const files = [
    ['EP03_DX.wav', -23.2], ['EP03_MX.wav', -22.7], ['EP03_FX.wav', -19.6], ['EP03_ME.wav', -23.4], ['EP03_Mix_51.wav', -23.0]
  ];
  const lx = x + 24, plotX = x + 196, plotW = 250, min = -29, max = -17, u = plotW / (max - min);
  const top = y + 44 + 38, rowH = 36, vx = x + w - 24;
  const X = (v) => plotX + (v - min) * u;
  // 目标带
  s += `<rect x="${n(X(-23.5))}" y="${top - 12}" width="${n(u)}" height="${rowH * files.length + 14}" rx="4" fill="${t.accentSoft}"/>`;
  s += `<line x1="${n(X(-23))}" y1="${top - 12}" x2="${n(X(-23))}" y2="${top + rowH * files.length + 2}" stroke="${t.accentInk}" stroke-width="1.5" stroke-dasharray="4 4"/>`;
  [-27, -23, -19].forEach((v) => {
    s += T(X(v), top - 20, v === -23 ? L('目标 −23 LUFS', 'Target −23 LUFS') : String(v).replace('-', '−'), { fill: v === -23 ? t.accentInk : t.muted, size: 12.5, mono: true, anchor: 'middle' });
  });
  files.forEach(([name, v], i) => {
    const cy = top + rowH * i + rowH / 2 - 2, bad = v > -22.5 || v < -23.5;
    s += T(lx, cy + 5, name, { fill: bad ? t.text : t.text2, size: 14, mono: true });
    s += `<line x1="${plotX}" y1="${n(cy)}" x2="${plotX + plotW}" y2="${n(cy)}" stroke="${t.line}"/>`;
    if (bad) s += `<line x1="${n(X(-23))}" y1="${n(cy)}" x2="${n(X(v))}" y2="${n(cy)}" stroke="${t.warn}" stroke-width="2"/>`;
    s += `<circle cx="${n(X(v))}" cy="${n(cy)}" r="6" fill="${bad ? t.warn : t.text}"/>`;
    s += T(vx - 92, cy + 5, v.toFixed(1).replace('-', '−'), { fill: bad ? t.warn : t.text2, size: 14, mono: true, anchor: 'end' });
    if (bad) s += T(vx, cy + 5, L('超标 3.4 LU', '3.4 LU over'), { fill: t.warn, size: 14, anchor: 'end', weight: 500 });
    else s += check(vx - 46, cy, 13, t.accentInk, 2) + T(vx, cy + 5, L('通过', 'Pass'), { fill: t.muted, size: 14, anchor: 'end' });
  });
  s += `<line x1="${x}" y1="${y + h - 46}" x2="${x + w}" y2="${y + h - 46}" stroke="${t.line}"/>`;
  s += T(x + 24, y + h - 18, L('true peak · 头尾静音 · 格式 · 命名：其余全部通过', 'True peak · silence · format · naming: all pass'), { fill: t.muted, size: 14, mono: true });
  return s;
}

// 自动化：一格一格的手推曲线 vs 平滑曲线
function drawAutomation(t, x, y, w, h) {
  let s = panel(t, x, y, w, h, L('音量自动化 · AMB_Street_01', 'Volume automation · AMB_Street_01'), L('虚拟 HUI', 'Virtual HUI'));
  const gx = x + 70, gw = w - 70 - 28, gy = y + 44 + 26, gh = h - 44 - 26 - 50;
  [['0 dB', 0], ['−12', 0.5], ['−24', 1]].forEach(([l, p]) => {
    const yy = gy + gh * p;
    s += `<line x1="${gx}" y1="${n(yy)}" x2="${gx + gw}" y2="${n(yy)}" stroke="${t.line}"/>`;
    s += T(gx - 12, yy + 4.5, l, { fill: t.muted, size: 12.5, mono: true, anchor: 'end' });
  });
  const f = (p) => { const e = p * p * (3 - 2 * p); return gy + gh * (1 - 0.06) - gh * 0.86 * e; };
  // 手推：台阶 + 抖动
  let d = '';
  const steps = 7;
  let prev = f(0) + 4;
  d += `M${gx} ${n(prev)}`;
  for (let i = 1; i <= steps; i++) {
    const p = i / steps, xx = gx + gw * p;
    const jitter = (rnd() - 0.5) * 30;
    const yy = Math.min(gy + gh, Math.max(gy + 4, f(p - 0.5 / steps) + jitter));
    d += `V${n(yy)}H${n(xx)}`;
    prev = yy;
  }
  s += `<path d="${d}" fill="none" stroke="${t.muted}" stroke-width="2" stroke-linejoin="round" opacity="0.9"/>`;
  // 平滑
  let c = '';
  const pts = 60;
  for (let i = 0; i <= pts; i++) { const p = i / pts; c += `${i ? 'L' : 'M'}${n(gx + gw * p)} ${n(f(p))}`; }
  s += `<path d="${c}L${gx + gw} ${gy + gh}L${gx} ${gy + gh}Z" fill="${t.accentSoft}"/>`;
  s += `<path d="${c}" fill="none" stroke="${t.accentInk}" stroke-width="3" stroke-linecap="round"/>`;
  for (let i = 0; i <= 8; i++) { const p = i / 8; s += `<circle cx="${n(gx + gw * p)}" cy="${n(f(p))}" r="4.5" fill="${t.panel}" stroke="${t.accentInk}" stroke-width="2"/>`; }
  const ly = y + h - 20;
  s += `<line x1="${gx}" y1="${ly - 5}" x2="${gx + 26}" y2="${ly - 5}" stroke="${t.accentInk}" stroke-width="3" stroke-linecap="round"/>`;
  s += T(gx + 36, ly, L('交给它推', 'Let it ride'), { fill: t.text2, size: 14 });
  s += `<line x1="${gx + 122}" y1="${ly - 5}" x2="${gx + 148}" y2="${ly - 5}" stroke="${t.muted}" stroke-width="2"/>`;
  s += T(gx + 158, ly, L('手推', 'By hand'), { fill: t.text2, size: 14 });
  s += T(x + w - 28, ly, '01:02:10 → 01:02:18', { fill: t.muted, size: 12.5, mono: true, anchor: 'end' });
  return s;
}

/* ---------- 工作流程图 ---------- */
function flow(t) {
  const W = 1200, H = 400;
  let s = open(W, H, t, L('工作流程', 'How it works'), L(
    '你对 AI 智能体说话，智能体调用本机 MCP 服务；服务先核对工程，再通过 PTSL、界面桥、虚拟 HUI 操作 Pro Tools，或用离线工具处理 EDL 和音频文件，最后读回核对。',
    'You talk to an AI agent, which calls the local MCP server. The server first checks the session, then works on Pro Tools through PTSL, the UI bridge, or the virtual HUI, or processes EDLs and audio files with offline tools, and finally reads back to check the result.'));
  const cy = 200;
  const box = (x, y, w, h, fill, stroke) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="14" fill="${fill}"/><rect x="${x + 0.5}" y="${y + 0.5}" width="${w - 1}" height="${h - 1}" rx="14" fill="none" stroke="${stroke}"/>`;
  const arrow = (x1, y1, x2, y2, color = t.muted) => `<path d="M${x1} ${y1}L${x2 - 2} ${y2}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round"/><path d="M${x2 - 8} ${y2 - 5}l6 5-6 5" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
  // 你
  s += box(64, cy - 52, 132, 104, t.panel, t.line);
  s += T(130, cy - 6, L('你', 'You'), { fill: t.text, size: 26, weight: 600, anchor: 'middle' });
  s += T(130, cy + 24, L('说人话', 'Plain words'), { fill: t.text2, size: 16, anchor: 'middle' });
  s += arrow(204, cy, 240, cy);
  // 智能体
  s += box(248, cy - 52, 190, 104, t.panel, t.line);
  s += T(343, cy - 6, L('AI 智能体', 'AI agent'), { fill: t.text, size: 22, weight: 600, anchor: 'middle' });
  s += T(343, cy + 24, 'Claude Code · Codex', { fill: t.text2, size: 14.5, mono: true, anchor: 'middle' });
  s += arrow(446, cy, 482, cy);
  // MCP 服务
  const mx = 490, mw = 214, mh = 268, my = cy - mh / 2;
  s += `<g filter="url(#sh)"><rect x="${mx}" y="${my}" width="${mw}" height="${mh}" rx="14" fill="${t.panel}"/></g>`;
  s += `<rect x="${mx + 0.75}" y="${my + 0.75}" width="${mw - 1.5}" height="${mh - 1.5}" rx="14" fill="none" stroke="${t.accentInk}" stroke-width="1.5"/>`;
  s += T(mx + 24, my + 44, L('MCP 服务', 'MCP server'), { fill: t.text, size: 22, weight: 600 });
  s += T(mx + 24, my + 70, L('跑在你的 Mac 上', 'Runs on your Mac'), { fill: t.text2, size: 15 });
  s += `<line x1="${mx + 24}" y1="${my + 92}" x2="${mx + mw - 24}" y2="${my + 92}" stroke="${t.line}"/>`;
  [['1', L('核对工程', 'Check session'), L('开错工程就拒绝', 'Wrong one is refused')], ['2', L('执行', 'Execute'), L('一次只做一步', 'One step at a time')], ['3', L('读回', 'Read back'), L('对不上就报错', 'Errors on mismatch')]].forEach(([num, a, b], i) => {
    const yy = my + 128 + i * 50;
    s += `<circle cx="${mx + 36}" cy="${yy - 5}" r="12" fill="${i === 2 ? t.accent : 'none'}" stroke="${i === 2 ? t.accent : t.line2}" stroke-width="1.5"/>`;
    s += T(mx + 36, yy, num, { fill: i === 2 ? t.onAccent : t.text2, size: 13.5, mono: true, anchor: 'middle' });
    s += T(mx + 60, yy - 7, a, { fill: t.text, size: 16, weight: 500 });
    s += T(mx + 60, yy + 13, b, { fill: t.muted, size: 13.5 });
  });
  // 四条通道
  const chx = 760, chw = 236, chh = 54, gap = 14;
  const ch = [
    ['PTSL', L('读写工程、轨道、标记', 'Session, tracks, markers')],
    [L('界面桥', 'UI bridge'), L('129 条菜单命令', '129 menu commands')],
    [L('虚拟 HUI', 'Virtual HUI'), L('推子与音量自动化', 'Faders, volume automation')],
    [L('离线工具', 'Offline tools'), L('EDL 对比、响度 QC', 'EDL compare, loudness QC')]
  ];
  const total = ch.length * chh + (ch.length - 1) * gap, y0 = cy - total / 2;
  const tx = 1052, tw = 84;
  ch.forEach(([a, b], i) => {
    const yy = y0 + i * (chh + gap), mid = yy + chh / 2;
    s += `<path d="M${mx + mw} ${cy}C${mx + mw + 30} ${cy} ${chx - 30} ${mid} ${chx} ${mid}" fill="none" stroke="${t.line2}" stroke-width="1.5"/>`;
    s += box(chx, yy, chw, chh, t.panel, t.line);
    s += T(chx + 18, mid - 3, a, { fill: t.text, size: 16, weight: 500 });
    s += T(chx + 18, mid + 16, b, { fill: t.muted, size: 13.5 });
    s += arrow(chx + chw + 8, mid, tx - 8, mid, t.line2);
  });
  // Pro Tools 与文件
  const ptH = 3 * chh + 2 * gap;
  s += box(tx, y0, tw, ptH, t.panel2, t.line2);
  s += T(tx + tw / 2, y0 + ptH / 2 - 4, 'Pro', { fill: t.text, size: 20, weight: 600, anchor: 'middle' });
  s += T(tx + tw / 2, y0 + ptH / 2 + 20, 'Tools', { fill: t.text, size: 20, weight: 600, anchor: 'middle' });
  const fy = y0 + 3 * (chh + gap);
  s += box(tx, fy, tw, chh, t.panel2, t.line2);
  s += T(tx + tw / 2, fy + chh / 2 + 5.5, L('文件', 'Files'), { fill: t.text, size: 16, weight: 500, anchor: 'middle' });
  return s + '</svg>\n';
}

/* ---------- 验证覆盖图 ---------- */
function coverage(t) {
  const W = 1200, rowH = 46, top = 84;
  const rows = [
    [L('读取工程、轨道、片段、标记、播放列表与元素', 'Read session, tracks, clips, markers, playlists & elements'), 'half', 'na', L('名称原样交宿主；元素受私有 API 门控', 'Names passed as-is; elements API-gated')],
    [L('工程报告：离线文件、插件清单', 'Session report: offline files, plug-ins'), 'full', 'na', ''],
    [L('轨道新建、改名、删除、选择', 'Create, rename, delete, select tracks'), 'full', 'full', ''],
    [L('标记增删改、选区设置', 'Edit markers, set selections'), 'full', 'full', ''],
    [L('主输出读取与修改', 'Read and change main outputs'), 'full', 'full', L('只核对了输出 ID，声音走向要自己听', 'Output IDs checked; trust your ears')],
    [L('静音、独奏等轨道状态', 'Track states such as mute and solo'), 'full', 'half', L('开着编组时会连带其他轨道', 'Active groups pull other tracks along')],
    [L('界面命令（129 条菜单命令）', 'UI commands (129 menu commands)'), 'full', 'half', L('只实测了 RX Connect 的开关', 'Only the RX Connect toggle tested')],
    [L('剪辑、spot、导入导出', 'Editing, spot, import/export'), 'na', 'none', L('spot_clips 实机失败过一次', 'spot_clips failed once in a live test')],
    [L('虚拟 HUI：推子、自动化', 'Virtual HUI: faders, automation'), 'none', 'none', L('只过了原生自检', 'Native self-test only')],
    [L('EDL 对比、响度 QC、交付清单', 'EDL compare, loudness QC, delivery list'), 'na', 'na', L('离线工具，不经过 Pro Tools，有离线测试', 'Offline, no Pro Tools; has offline tests')]
  ];
  const H = top + rows.length * rowH + 84;
  let s = open(W, H, t, L('验证覆盖', 'Validation coverage'), L(
    '实机验证情况：读取类功能（播放列表元素除外）及轨道、标记、选区、主输出写入已验证；播放列表元素仍受宿主私有 API 门控；轨道状态和界面命令部分验证；剪辑、导入导出和虚拟 HUI 尚未实机验证。',
    'Live validation: reads (except playlist elements) and writes to tracks, markers, selections, and main outputs pass; playlist elements remain gated by the host private API; track states and UI commands are partly verified; editing, import/export, and virtual HUI are not yet live-tested.'));
  const lx = 64, c1 = 600, c2 = 730, nx = 820;
  s += T(c1, 60, L('实机读', 'Live read'), { fill: t.text2, size: 15, anchor: 'middle' });
  s += T(c2, 60, L('实机写', 'Live write'), { fill: t.text2, size: 15, anchor: 'middle' });
  s += T(nx, 60, L('备注', 'Notes'), { fill: t.text2, size: 15 });
  const dot = (cx, cy, k) => {
    if (k === 'full') return `<circle cx="${cx}" cy="${cy}" r="9" fill="${t.accent}"/>` + check(cx - 5, cy, 9, t.onAccent, 1.8);
    if (k === 'half') return `<circle cx="${cx}" cy="${cy}" r="8.25" fill="none" stroke="${t.accentInk}" stroke-width="1.5"/><path d="M${cx} ${cy - 9}a9 9 0 0 0 0 18z" fill="${t.accentInk}"/>`;
    if (k === 'none') return `<circle cx="${cx}" cy="${cy}" r="8.25" fill="none" stroke="${t.muted}" stroke-width="1.5" stroke-dasharray="3 3.5"/>`;
    return `<line x1="${cx - 6}" y1="${cy}" x2="${cx + 6}" y2="${cy}" stroke="${t.muted}" stroke-width="1.5" stroke-linecap="round" opacity="0.6"/>`;
  };
  rows.forEach(([name, a, b, note], i) => {
    const y = top + i * rowH, cy = y + rowH / 2;
    s += `<line x1="${lx}" y1="${y}" x2="${W - 64}" y2="${y}" stroke="${t.line}"/>`;
    s += T(lx, cy + 6, name, { fill: a === 'none' ? t.text2 : t.text, size: 17 });
    s += dot(c1, cy, a) + dot(c2, cy, b);
    if (note) s += T(nx, cy + 5.5, note, { fill: t.muted, size: 15 });
  });
  const by = top + rows.length * rowH;
  s += `<line x1="${lx}" y1="${by}" x2="${W - 64}" y2="${by}" stroke="${t.line}"/>`;
  let x = lx;
  [['full', L('实机验证过', 'Verified live')], ['half', L('部分验证', 'Partly verified')], ['none', L('还没上真机', 'Not yet live')], ['na', L('不适用', 'N/A')]].forEach(([k, label]) => {
    s += dot(x + 9, by + 40, k) + T(x + 28, by + 45.5, label, { fill: t.text2, size: 15 });
    x += 28 + textW(label, 15) + 34;
  });
  s += T(W - 64, by + 45.5, 'Pro Tools 26.4.1 / 26.11.1 · macOS', { fill: t.muted, size: 14, mono: true, anchor: 'end' });
  return s + '</svg>\n';
}

/* ---------- 痛点海报：凌晨 3:17 的锁屏 ---------- */
function pain(t) {
  const W = 1200, H = 600;
  let s = open(W, H, t, L('凌晨三点十七分', '3:17 a.m.'), L(
    '凌晨 3:17 的手机锁屏，四条微信消息：导演说明早 9 点听终混还想再改片头，助理把轨道叫成了 Audio 1.dup3，交付群里 QC 退回了响度超标的文件，制片说新 EDL 发来了。',
    'A phone lock screen at 3:17 a.m. with four chat messages: the director wants to hear the final mix at 9 and may tweak the opening, the assistant left tracks named Audio 1.dup3, QC rejected a file for being too loud, and the producer has sent a new EDL.'));
  const lx = 64, hs = 58;
  s += T(lx, 132, L('眼熟吗', 'Sound familiar?'), { fill: t.muted, size: 18, mono: true });
  s += T(lx - 2, 222, L('凌晨三点，', 'It’s 3 a.m. and'), { fill: t.text, size: hs, weight: 600, ls: -1 });
  s += T(lx - 2, 296, L('你在给第 47 条', 'you’re renaming'), { fill: t.text, size: hs, weight: 600, ls: -1 });
  s += `<text x="${lx - 2}" y="370" fill="${t.text}" font-size="${hs}" font-weight="600" letter-spacing="-1" font-family="${SANS}">${L('轨道改名', 'track 47')}<tspan fill="${t.warn}">${L('。', '.')}</tspan></text>`;
  s += T(lx, 436, L('你是做声音的，不是做这个的', 'You signed up for sound, not this.'), { fill: t.text2, size: 24 });
  s += T(lx, 528, L('规则你都懂，就是得一条条手动点', 'The rules are simple. The clicking never ends.'), { fill: t.muted, size: 17 });
  // 右侧锁屏
  const cx = 616, cw = 520;
  s += `<text x="${cx}" y="150" fill="${t.text}" font-size="92" font-weight="200" letter-spacing="-2" font-family="-apple-system,'SF Pro Display','Helvetica Neue','Segoe UI',sans-serif">03:17</text>`;
  s += T(cx + cw, 118, L('周四', 'Thursday'), { fill: t.text2, size: 20, anchor: 'end' });
  s += T(cx + cw, 148, L('距交付还有 5 小时 43 分', 'Delivery in 5 h 43 min'), { fill: t.warn, size: 17, anchor: 'end' });
  // 中文版是微信样式的通知，英文版换成通用聊天图标（都是示意画法）
  const cards = L([
    ['导演', '明早 9 点听终混。对了，片头我还想再动动'],
    ['助理 小陈', 'AMB 那几轨我先叫 Audio 1.dup3 了哈，你回头改下'],
    ['EP03 交付群', 'QC：EP03_FX.wav 响度超标 3.4 LU，退回重交'],
    ['制片 老周', '导演把片头又剪了 12 帧，新 EDL 发你了，今晚能对完吧？']
  ], [
    ['Director', 'Final mix review at 9. Might tweak the opening again'],
    ['Sam (assistant)', 'Left the AMB tracks as Audio 1.dup3, can you rename?'],
    ['EP03 Delivery', 'QC: EP03_FX.wav is 3.4 LU too loud. Rejected'],
    ['Joe (producer)', 'Opening lost 12 frames. New EDL sent, done tonight?']
  ]);
  const wx = (x, y, size) => `<g transform="translate(${x} ${y}) scale(${(size / 84).toFixed(4)})"><rect width="84" height="84" rx="20" fill="#07c160"/>` +
    `<path d="M34 19.5c-11.3 0-20.5 7.6-20.5 17 0 5.3 3 10 7.6 13.2l-1.9 6 7-3.5c2.5.7 5.1 1.2 7.8 1.2.6 0 1.3 0 1.9-.1-.4-1.3-.6-2.700-.6-4.100 0-8.800 8.500-16 19-16 .5 0 1 0 1.500.1-1.900-7.900-10.700-13.800-21.800-13.800z" fill="#fff"/>` +
    `<path d="M70.500 49.700c0-7.700-7.500-13.900-16.700-13.900s-16.700 6.200-16.700 13.900 7.500 13.900 16.700 13.900c2.100 0 4.100-.3 5.900-.9l5.400 2.900-1.500-4.800c4.200-2.500 6.900-6.500 6.900-11.100z" fill="#fff"/>` +
    `<circle cx="27.3" cy="31.800" r="2.600" fill="#07c160"/><circle cx="40.700" cy="31.800" r="2.600" fill="#07c160"/><circle cx="48.300" cy="46.300" r="2.200" fill="#07c160"/><circle cx="59.300" cy="46.300" r="2.200" fill="#07c160"/></g>`;
  const chat = (x, y, size) => `<g transform="translate(${x} ${y}) scale(${(size / 84).toFixed(4)})"><rect width="84" height="84" rx="20" fill="#34c759"/>` +
    `<path d="M42 19c-15 0-27 9.600-27 21.500 0 6.800 3.900 12.800 10.100 16.700l-2.600 9.300 10.100-5.400c3 .8 6.100 1.200 9.400 1.200 15 0 27-9.600 27-21.500S57 19 42 19z" fill="#fff"/></g>`;
  const icon = L(wx, chat);
  cards.forEach(([who, msg], i) => {
    const y = 188 + i * 92, h = 80;
    s += `<g filter="url(#sh)"><rect x="${cx}" y="${y}" width="${cw}" height="${h}" rx="20" fill="${t.panel}"/></g>`;
    s += `<rect x="${cx + 0.5}" y="${y + 0.5}" width="${cw - 1}" height="${h - 1}" rx="20" fill="none" stroke="${t.line}"/>`;
    s += icon(cx + 16, y + 16, 48);
    s += T(cx + 80, y + 34, who, { fill: t.text, size: 16.5, weight: 600 });
    s += T(cx + cw - 20, y + 34, L('现在', 'now'), { fill: t.muted, size: 14, anchor: 'end' });
    s += T(cx + 80, y + 58, msg, { fill: t.text2, size: 15.5 });
  });
  return s + '</svg>\n';
}

/* ---------- 输出 ---------- */
const posters = () => ({
  routing: {
    side: 'left', seed: 3, tag: L('路由', 'Routing'),
    was: L('以前：几十条轨道，一条条点开路由菜单', 'Before: opening routing menus, track by track'),
    h1: L(['谁没挂主输出？'], ['Which tracks have', 'no main output?']),
    body: L(['问一句，全工程的输出分配摊开给你看。', '挂错的，你点头，它逐条改好再读回。'],
      ['Ask once, see the whole session’s routing.', 'Say yes, and it fixes each one and reads back.']),
    tools: ['get_track_outputs', 'set_track_outputs'], draw: drawRouting,
    title: L('路由检查', 'Routing check'),
    desc: L('六条轨道连到三条总线的连线图，其中两条轨道标为未分配主输出。', 'Six tracks wired to three buses, with two tracks flagged as having no main output assigned.')
  },
  conform: {
    side: 'right', seed: 5, tag: L('改版对位', 'Conform'),
    was: L('以前：两版 EDL 并排，逐行对到眼花', 'Before: two EDLs side by side, line by line'),
    h1: L(['导演又双叒叕', '改版了。'], ['The director', 'recut it. Again.']),
    body: L(['两版 EDL 丢给它，还你一张变更清单：', '哪段留着，哪段挪了，哪段没了。'],
      ['Hand it both EDLs, get a change list back:', 'what stayed, what moved, what’s gone.']),
    tools: ['parse_edl', 'compare_edl'], draw: drawConform, defs: hatchDefs,
    title: L('EDL 改版对比', 'EDL recut comparison'),
    desc: L('新旧两版时间线对比：一段保留，三段前移，一段删除，一段新增。', 'Old and new timelines compared: one segment kept, three moved earlier, one deleted, one added.')
  },
  qc: {
    side: 'left', seed: 9, tag: L('交付检查', 'Delivery QC'),
    was: L('以前：交付前夜，一个个文件从头听', 'Before: playing every file start to finish'),
    h1: L(['交付前夜，', '你可以去睡觉。'], ['Delivery night?', 'Go to sleep.']),
    body: L(['响度、true peak、头尾静音、文件名，', '一次查完。Pro Tools 都不用开。'],
      ['Loudness, true peak, silence, file names,', 'all in one pass. No Pro Tools needed.']),
    tools: ['qc_audio_files', 'delivery_manifest'], draw: drawQC,
    title: L('交付响度检查', 'Delivery loudness check'),
    desc: L('五个交付文件的响度点图，目标 −23 LUFS，其中 EP03_FX.wav 为 −19.6，超标 3.4 LU。', 'Loudness dot plot of five delivery files against a −23 LUFS target; EP03_FX.wav measures −19.6, 3.4 LU over.')
  },
  automation: {
    side: 'right', seed: 21, tag: L('自动化 · 实验中，还没上过真机', 'Automation · experimental, not live-tested'), tagWarn: true,
    was: L('以前：便宜控台搓出来一串台阶', 'Before: a cheap controller gives you stairs'),
    h1: L(['这条淡入，', '让它来推。'], ['This fade-in?', 'Let it ride.']),
    body: L(['把曲线写成时间点，播放时它替你推', '推子，直接写进音量自动化。'],
      ['Give it the curve as points in time. On', 'playback it rides the fader into automation.']),
    tools: ['hui_write_fader_ramp'], draw: drawAutomation,
    title: L('音量自动化', 'Volume automation'),
    desc: L('一条平滑的音量淡入曲线，对比手推出来的台阶状曲线。', 'A smooth volume fade-in curve next to the stair-stepped curve you get riding a fader by hand.')
  }
});

for (const [l, dir, sans] of [['zh', OUT, SANS_ZH], ['en', `${OUT}/en`, SANS_EN]]) {
  lang = l;
  SANS = sans;
  mkdirSync(dir, { recursive: true });
  for (const [name, t] of Object.entries(THEMES)) {
    writeFileSync(`${dir}/cover-${name}.svg`, hero(t));
    writeFileSync(`${dir}/pain-${name}.svg`, pain(t));
    for (const [key, o] of Object.entries(posters())) writeFileSync(`${dir}/poster-${key}-${name}.svg`, poster(t, o));
    writeFileSync(`${dir}/flow-${name}.svg`, flow(t));
    writeFileSync(`${dir}/coverage-${name}.svg`, coverage(t));
  }
}
console.log('ok');
