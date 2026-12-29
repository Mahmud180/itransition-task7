export const PAGE_W = 1920;
export const PAGE_H = 1080;
export const PAGE_BG = '#fffdf8';
export const TEXT_FONT = "'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif";

export const PALETTE = [
  { name: 'Ink', value: '#2b2a28' },
  { name: 'Vermilion', value: '#d6492f' },
  { name: 'Ochre', value: '#d99a1e' },
  { name: 'Moss', value: '#5b7f4b' },
  { name: 'Teal', value: '#1f7a7a' },
  { name: 'Indigo', value: '#3a5ba0' },
  { name: 'Plum', value: '#7b4b8a' },
  { name: 'Slate', value: '#7a756c' },
];

export const STROKE_WIDTHS = [3, 6, 12, 20];
export const TEXT_SIZES = [
  { label: 'S', value: 36 },
  { label: 'M', value: 52 },
  { label: 'L', value: 76 },
  { label: 'XL', value: 112 },
];

const measureCanvas = document.createElement('canvas');
const mctx = measureCanvas.getContext('2d');

export function textLines(data) {
  return String(data.text ?? '').split('\n');
}

export function textBounds(data) {
  const size = data.size || 48;
  mctx.font = `500 ${size}px ${TEXT_FONT}`;
  const lines = textLines(data);
  let w = 0;
  for (const line of lines) w = Math.max(w, mctx.measureText(line || ' ').width);
  return { x: data.x, y: data.y, w: Math.max(w, 4), h: Math.max(lines.length, 1) * size * 1.25 };
}

export function drawElement(ctx, el) {
  const d = el.data;
  if (!d) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (el.type === 'stroke') {
    const pts = d.points;
    ctx.strokeStyle = d.color;
    ctx.fillStyle = d.color;
    ctx.lineWidth = d.width || 4;
    if (!pts || pts.length === 0) {
      ctx.restore();
      return;
    }
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0], pts[0][1], (d.width || 4) / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    if (pts.length === 2) {
      ctx.lineTo(pts[1][0], pts[1][1]);
    } else {
      for (let i = 1; i < pts.length - 1; i++) {
        const mx = (pts[i][0] + pts[i + 1][0]) / 2;
        const my = (pts[i][1] + pts[i + 1][1]) / 2;
        ctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(last[0], last[1]);
    }
    ctx.stroke();
  } else if (el.type === 'line') {
    ctx.strokeStyle = d.color;
    ctx.lineWidth = d.width || 4;
    ctx.beginPath();
    ctx.moveTo(d.x1, d.y1);
    ctx.lineTo(d.x2, d.y2);
    ctx.stroke();
  } else if (el.type === 'rect') {
    const w = Math.abs(d.w);
    const h = Math.abs(d.h);
    const x = d.w < 0 ? d.x + d.w : d.x;
    const y = d.h < 0 ? d.y + d.h : d.y;
    if (d.fill === 'solid') {
      ctx.fillStyle = d.color;
      ctx.fillRect(x, y, w, h);
    } else if (d.fill === 'soft') {
      ctx.globalAlpha = 0.18;
      ctx.fillStyle = d.color;
      ctx.fillRect(x, y, w, h);
      ctx.globalAlpha = 1;
    }
    if ((d.width || 0) > 0) {
      ctx.strokeStyle = d.color;
      ctx.lineWidth = d.width;
      ctx.strokeRect(x, y, w, h);
    }
  } else if (el.type === 'ellipse') {
    const rx = Math.max(Math.abs(d.rx), 0.01);
    const ry = Math.max(Math.abs(d.ry), 0.01);
    ctx.beginPath();
    ctx.ellipse(d.cx, d.cy, rx, ry, 0, 0, Math.PI * 2);
    if (d.fill === 'solid') {
      ctx.fillStyle = d.color;
      ctx.fill();
    } else if (d.fill === 'soft') {
      ctx.globalAlpha = 0.18;
      ctx.fillStyle = d.color;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    if ((d.width || 0) > 0) {
      ctx.strokeStyle = d.color;
      ctx.lineWidth = d.width;
      ctx.stroke();
    }
  } else if (el.type === 'text') {
    const size = d.size || 48;
    ctx.fillStyle = d.color;
    ctx.textBaseline = 'top';
    ctx.font = `500 ${size}px ${TEXT_FONT}`;
    const lines = textLines(d);
    const lh = size * 1.25;
    lines.forEach((line, i) => ctx.fillText(line, d.x, d.y + i * lh));
  }

  ctx.restore();
}

export function boundsOf(el) {
  const d = el.data;
  if (!d) return { x: 0, y: 0, w: 0, h: 0 };
  if (el.type === 'stroke') {
    const pts = d.points || [];
    if (!pts.length) return { x: 0, y: 0, w: 0, h: 0 };
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    const pad = (d.width || 0) / 2;
    return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
  }
  if (el.type === 'line') {
    const pad = (d.width || 0) / 2;
    return {
      x: Math.min(d.x1, d.x2) - pad,
      y: Math.min(d.y1, d.y2) - pad,
      w: Math.abs(d.x2 - d.x1) + pad * 2,
      h: Math.abs(d.y2 - d.y1) + pad * 2,
    };
  }
  if (el.type === 'rect') {
    const pad = (d.width || 0) / 2;
    return { x: d.x - pad, y: d.y - pad, w: d.w + pad * 2, h: d.h + pad * 2 };
  }
  if (el.type === 'ellipse') {
    const pad = (d.width || 0) / 2;
    return { x: d.cx - d.rx - pad, y: d.cy - d.ry - pad, w: d.rx * 2 + pad * 2, h: d.ry * 2 + pad * 2 };
  }
  if (el.type === 'text') return textBounds(d);
  return { x: 0, y: 0, w: 0, h: 0 };
}

export function geometryBox(el) {
  const d = el.data;
  if (el.type === 'rect') return { x: d.x, y: d.y, w: d.w, h: d.h };
  if (el.type === 'ellipse') return { x: d.cx - d.rx, y: d.cy - d.ry, w: d.rx * 2, h: d.ry * 2 };
  return boundsOf(el);
}

export function handlesFor(el) {
  if (el.type === 'line') {
    return [
      { id: 'p1', x: el.data.x1, y: el.data.y1 },
      { id: 'p2', x: el.data.x2, y: el.data.y2 },
    ];
  }
  if (el.type === 'rect' || el.type === 'ellipse') {
    const { x, y, w, h } = geometryBox(el);
    const mx = x + w / 2;
    const my = y + h / 2;
    return [
      { id: 'nw', x, y },
      { id: 'n', x: mx, y },
      { id: 'ne', x: x + w, y },
      { id: 'e', x: x + w, y: my },
      { id: 'se', x: x + w, y: y + h },
      { id: 's', x: mx, y: y + h },
      { id: 'sw', x, y: y + h },
      { id: 'w', x, y: my },
    ];
  }
  return [];
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function hits(el, x, y, tol) {
  const d = el.data;
  const t = tol + (d.width || 0) / 2;
  switch (el.type) {
    case 'rect':
      return x >= d.x - t && x <= d.x + d.w + t && y >= d.y - t && y <= d.y + d.h + t;
    case 'ellipse': {
      const rx = Math.max(d.rx + t, 1);
      const ry = Math.max(d.ry + t, 1);
      const nx = (x - d.cx) / rx;
      const ny = (y - d.cy) / ry;
      return nx * nx + ny * ny <= 1;
    }
    case 'line':
      return distToSegment(x, y, d.x1, d.y1, d.x2, d.y2) <= t;
    case 'stroke': {
      const pts = d.points || [];
      if (!pts.length) return false;
      if (pts.length === 1) return Math.hypot(x - pts[0][0], y - pts[0][1]) <= t;
      for (let i = 0; i < pts.length - 1; i++) {
        if (distToSegment(x, y, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) <= t) return true;
      }
      return false;
    }
    case 'text': {
      const b = textBounds(d);
      return x >= b.x - tol && x <= b.x + b.w + tol && y >= b.y - tol && y <= b.y + b.h + tol;
    }
    default:
      return false;
  }
}

export function hitTest(elements, x, y, tol = 4) {
  for (let i = elements.length - 1; i >= 0; i--) {
    if (hits(elements[i], x, y, tol)) return elements[i];
  }
  return null;
}

export function snapToAngle(x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  const step = Math.PI / 4;
  const angle = Math.round(Math.atan2(dy, dx) / step) * step;
  return [x1 + Math.cos(angle) * len, y1 + Math.sin(angle) * len];
}

// Fit a list of elements onto a canvas of any size (thumbnails, export).
export function renderPageCanvas(canvas, elements, { width = 480, height = 270, background = PAGE_BG } = {}) {
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);
  ctx.save();
  ctx.scale(width / PAGE_W, height / PAGE_H);
  ctx.beginPath();
  ctx.rect(0, 0, PAGE_W, PAGE_H);
  ctx.clip();
  for (const el of elements) drawElement(ctx, el);
  ctx.restore();
}

// Geometry for resizing a shape with a handle. Returns new data or null.
export function resizeData(el, handleId, p, shiftKey) {
  const d = el.data;
  if (el.type === 'line') {
    let nx = p.x;
    let ny = p.y;
    if (shiftKey) {
      if (handleId === 'p2') [nx, ny] = snapToAngle(d.x1, d.y1, p.x, p.y);
      else [nx, ny] = snapToAngle(d.x2, d.y2, p.x, p.y);
    }
    return handleId === 'p1' ? { ...d, x1: nx, y1: ny } : { ...d, x2: nx, y2: ny };
  }
  if (el.type !== 'rect' && el.type !== 'ellipse') return null;

  const box = geometryBox(el);
  let left = box.x;
  let right = box.x + box.w;
  let top = box.y;
  let bottom = box.y + box.h;

  if (handleId.includes('w')) left = p.x;
  if (handleId.includes('e')) right = p.x;
  if (handleId.includes('n')) top = p.y;
  if (handleId.includes('s')) bottom = p.y;

  if (shiftKey && handleId.length === 2) {
    const w = right - left;
    const h = bottom - top;
    const side = Math.max(Math.abs(w), Math.abs(h));
    const newW = side * (w < 0 ? -1 : 1);
    const newH = side * (h < 0 ? -1 : 1);
    if (handleId.includes('w')) left = right - newW;
    else right = left + newW;
    if (handleId.includes('n')) top = bottom - newH;
    else bottom = top + newH;
  }

  const nx = Math.min(left, right);
  const ny = Math.min(top, bottom);
  const nw = Math.max(Math.abs(right - left), 1);
  const nh = Math.max(Math.abs(bottom - top), 1);

  if (el.type === 'rect') {
    return { ...d, x: nx, y: ny, w: nw, h: nh };
  }
  return { ...d, cx: nx + nw / 2, cy: ny + nh / 2, rx: nw / 2, ry: nh / 2 };
}
