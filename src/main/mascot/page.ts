import { polySvg } from '@shared/poly'
import { lang, tr } from '@shared/i18n'

/**
 * La pagina di Poly: i tre cerchi dell'icona (Claude, Codex, Orca) con gli occhi, e un fumetto discreto.
 * Nessun preload e nessun accesso a Node: parla col main solo cambiando il titolo (hover, leave, open, close),
 * e il main la comanda con poly.set(stato, testo) e poly.leave().
 */

/** Nella lingua corrente: si costruisce a ogni finestra, non all'import (la lingua si sceglie dopo). */
export const mascotPage = (): string => `<!doctype html>
<html lang="${lang()}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Poly</title>
<style>
  html, body { margin: 0; height: 100%; background: transparent; overflow: hidden; user-select: none;
    font: 12.5px/1.4 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif; }
  .wrap { position: absolute; right: 16px; bottom: 2px; display: flex; align-items: flex-end; gap: 2px;
    opacity: 0; transform: translateY(18px); transition: opacity .35s ease, transform .5s cubic-bezier(.2, 1.5, .4, 1); }
  .wrap.in { opacity: 1; transform: none; }
  .wrap.out { opacity: 0; transform: translateY(12px); transition: opacity .3s ease, transform .3s ease; }
  .bubble { position: relative; max-width: 230px; margin-bottom: 52px; padding: 8px 12px; border-radius: 12px; cursor: pointer;
    background: rgba(22, 26, 34, .94); color: #cfd5e1; border: 1px solid rgba(255, 255, 255, .09); box-shadow: 0 6px 18px rgba(0, 0, 0, .3); }
  .bubble::after { content: ""; position: absolute; right: -6px; bottom: 12px; border: 6px solid transparent; border-right: 0;
    border-left-color: rgba(22, 26, 34, .94); }
  .bubble b { color: #fff; font-weight: 600; }
  .news .bubble { border-color: rgba(217, 119, 87, .55); }
  .dots span { opacity: .15; animation: dot 1.2s infinite; }
  .dots span:nth-child(2) { animation-delay: .2s; } .dots span:nth-child(3) { animation-delay: .4s; }
  @keyframes dot { 40% { opacity: 1; } }
  .x { position: absolute; top: -8px; left: -8px; width: 18px; height: 18px; border-radius: 50%; cursor: pointer; text-align: center;
    background: #2a303c; color: #aab2c0; border: 1px solid rgba(255, 255, 255, .14); font-size: 12px; line-height: 16px; opacity: 0; transition: opacity .15s; }
  .wrap:hover .x { opacity: 1; }
  .x:hover { color: #fff; }
  .poly { width: 132px; height: 137px; flex: none; cursor: pointer; overflow: visible; }
  .poly * { transform-box: fill-box; transform-origin: center; }
  .body { transform-origin: 50% 95% !important; }
  .happy, .lens { display: none; }
  /* Cerca: si dondola, gli occhi guardano in giro (ogni cerchio per conto suo), sbatte le palpebre, la lente oscilla. */
  .search .body { animation: sway 2.6s ease-in-out infinite; }
  .search .pupil { animation: look 2.9s ease-in-out infinite; animation-delay: var(--d); }
  .search .open { animation: blink 4.2s infinite; animation-delay: calc(var(--d) * 3); }
  .search .lens { display: inline; animation: lens 1.6s ease-in-out infinite; transform-origin: 30% 90% !important; }
  @keyframes sway { 0%, 100% { transform: translateY(0) rotate(0); } 25% { transform: translateY(-2.5px) rotate(-3deg); }
    50% { transform: translateY(0) rotate(0); } 75% { transform: translateY(-2.5px) rotate(3deg); } }
  @keyframes look { 0%, 100% { transform: translate(0, 0); } 15% { transform: translate(-1.8px, 0); } 32% { transform: translate(-1.4px, -1.1px); }
    50% { transform: translate(1.8px, 0); } 68% { transform: translate(1.4px, 1px); } 84% { transform: translate(0, -1.3px); } }
  @keyframes blink { 0%, 90%, 100% { transform: scaleY(1); } 94% { transform: scaleY(.08); } }
  @keyframes lens { 0%, 100% { transform: rotate(-10deg) translate(0, 0); } 50% { transform: rotate(8deg) translate(-2px, 2px); } }
  /* Finito: occhi felici e un saltello; con novità salta due volte. */
  .done .open, .news .open { display: none; }
  .done .happy, .news .happy { display: inline; }
  .done .body { animation: hop .7s ease-out 1; }
  .news .body { animation: hop .7s ease-out 2; }
  @keyframes hop { 0%, 100% { transform: translateY(0) scale(1); } 30% { transform: translateY(-9px) scale(1.02, .98); } 60% { transform: translateY(0) scale(1.04, .95); } }
  .error .pupil { transform: translate(0, 1.2px); }
  @media (prefers-reduced-motion: reduce) { .poly *, .wrap { animation: none !important; transition: none !important; } }
</style></head>
<body>
  <div class="wrap" id="wrap">
    <div class="bubble" id="bubble" title="${tr('Apri PolyContext', 'Open PolyContext')}">
      <div class="x" id="x" title="${tr('Nascondi. Per non vederlo più: Impostazioni › Background e avvio', 'Hide. To stop seeing it: Settings › Background and startup')}">×</div>
      <b>Poly</b> <span id="text"></span><span class="dots" id="dots"><span>.</span><span>.</span><span>.</span></span>
    </div>
    ${polySvg()}
  </div>
<script>
  let n = 0
  const tell = (c) => { document.title = c + '#' + (++n) }
  const $ = (id) => document.getElementById(id)
  const wrap = $('wrap')
  wrap.addEventListener('mouseenter', () => tell('hover'))
  wrap.addEventListener('mouseleave', () => tell('leave'))
  $('bubble').addEventListener('click', () => tell('open'))
  document.querySelector('.poly').addEventListener('click', () => tell('open'))
  $('x').addEventListener('click', (e) => { e.stopPropagation(); tell('close') })
  window.poly = {
    set(state, text) {
      wrap.className = 'wrap in ' + state
      $('text').textContent = text
      $('dots').hidden = state !== 'search'
    },
    leave() { wrap.classList.add('out') }
  }
</script>
</body></html>`
