// Geometria e colori di scripts/make-icon.mjs; le intersezioni con la stessa miscela (media × 0,8 + 40).
const C = { claude: '#d97757', codex: '#4c6ef5', orca: '#20b28c', cc: '#9d84ad', co: '#8c9f83', xo: '#539bc2', all: '#7f95a6' }
const TOP = { cx: 50, cy: 36 }
const LEFT = { cx: 36, cy: 62 }
const RIGHT = { cx: 64, cy: 62 }
const R = 27

const eye = (x: number, y: number, d: number) => `
  <g class="eye" style="--d:${d}s">
    <g class="open"><ellipse cx="${x}" cy="${y}" rx="4.4" ry="5.4" fill="#fff"/><circle class="pupil" cx="${x}" cy="${y + 0.4}" r="2.5" fill="#1b1f2a"/></g>
    <path class="happy" d="M${x - 3.6} ${y + 1.4} Q${x} ${y - 3.8} ${x + 3.6} ${y + 1.4}" fill="none" stroke="#1b1f2a" stroke-width="2" stroke-linecap="round"/>
  </g>`

const circle = (c: { cx: number; cy: number }, fill: string, clip = '') => `<circle cx="${c.cx}" cy="${c.cy}" r="${R}" fill="${fill}"${clip ? ` clip-path="url(#${clip})"` : ''}/>`

export const polySvg = (still = false) => `
<svg xmlns="http://www.w3.org/2000/svg" class="poly" viewBox="0 0 100 104" aria-label="Poly">
  ${still ? '<style>.happy,.lens{display:none}</style>' : ''}
  <defs>
    <clipPath id="kTop">${circle(TOP, '#000')}</clipPath>
    <clipPath id="kLeft">${circle(LEFT, '#000')}</clipPath>
    <clipPath id="kRight">${circle(RIGHT, '#000')}</clipPath>
    <clipPath id="kTopLeft"><circle cx="${LEFT.cx}" cy="${LEFT.cy}" r="${R}" clip-path="url(#kTop)"/></clipPath>
  </defs>
  <ellipse class="shadow" cx="50" cy="98" rx="30" ry="3.6" fill="rgba(0,0,0,.25)"/>
  <g class="body">
    ${circle(TOP, C.claude)}${circle(LEFT, C.codex)}${circle(RIGHT, C.orca)}
    ${circle(LEFT, C.cc, 'kTop')}${circle(RIGHT, C.co, 'kTop')}${circle(RIGHT, C.xo, 'kLeft')}
    ${circle(RIGHT, C.all, 'kTopLeft')}
    ${eye(42, 26, 0)}${eye(58, 26, 0)}
    ${eye(25, 69, 0.35)}${eye(36, 69, 0.35)}
    ${eye(64, 69, 0.7)}${eye(75, 69, 0.7)}
    <g class="lens"><circle cx="88" cy="38" r="6.5" fill="rgba(255,255,255,.28)" stroke="#e9edf4" stroke-width="2.2"/><path d="M83.5 43 L78 49" stroke="#e9edf4" stroke-width="3" stroke-linecap="round"/></g>
  </g>
</svg>`
