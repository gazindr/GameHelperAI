'use strict';
/* global cgh */
const t = document.getElementById('t');
const bar = document.getElementById('bar');
let remaining = 0, started = 0, timer = null, closing = false;

function close() {
  if (closing) return;
  closing = true;
  t.classList.add('out');
  setTimeout(() => cgh.toastClose(), 220);
}

function run() {
  started = Date.now();
  timer = setTimeout(close, remaining);
  bar.animate([{ transform: `scaleX(${remaining / total})` }, { transform: 'scaleX(0)' }], { duration: remaining, fill: 'forwards' });
}
let total = 9000;

function chime(status) {
  try {
    const ctx = new AudioContext();
    const notes = status === 'done' ? [784, 1175] : status === 'error' ? [440, 330] : [659, 988];
    notes.forEach((f, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = f;
      const at = ctx.currentTime + i * 0.13;
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(0.09, at + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, at + 0.55);
      o.connect(g).connect(ctx.destination);
      o.start(at); o.stop(at + 0.6);
    });
    setTimeout(() => ctx.close(), 1200);
  } catch {}
}

cgh.onToast(p => {
  t.className = 'toast s-' + p.status;
  document.getElementById('project').textContent = p.project;
  document.getElementById('label').textContent = p.label;
  document.getElementById('text').textContent = p.text || '';
  t.title = p.hint || '';
  total = p.status === 'done' ? 8000 : 14000;
  remaining = total;
  requestAnimationFrame(() => t.classList.add('in'));
  if (p.sound) chime(p.status);
  run();
});

t.addEventListener('mouseenter', () => {
  clearTimeout(timer);
  remaining -= Date.now() - started;
  bar.getAnimations().forEach(a => a.pause());
});
t.addEventListener('mouseleave', () => { if (!closing) { bar.getAnimations().forEach(a => a.cancel()); run(); } });
t.addEventListener('click', e => {
  if (e.target.id === 'close') { e.stopPropagation(); close(); return; }
  cgh.toastClick();
});
