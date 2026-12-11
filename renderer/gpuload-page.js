'use strict';
// Starts the graphics load when the burn-in opens this window. MendKit reads the numbers with
// window.mkGpuStats() and ends it with window.mkGpuStop(). The page has no access to anything else.
(function () {
  const canvas = document.getElementById('c');
  const hud = document.getElementById('hud');
  const fit = () => {
    const r = window.devicePixelRatio || 1;
    canvas.width = Math.max(320, Math.round(window.innerWidth * r));
    canvas.height = Math.max(240, Math.round(window.innerHeight * r));
  };
  fit();
  window.addEventListener('resize', fit);
  const load = window.MkGpuLoad.runInWindow(canvas, { now: () => performance.now() });
  window.mkGpuStats = () => load.stats();
  window.mkGpuStop = () => load.stop();
  setInterval(() => {
    const s = load.stats();
    hud.textContent = s.error ? `Graphics load could not run: ${s.error}` : `MendKit burn-in: graphics load. ${s.frames} frames, ${s.p50.toFixed(1)} ms each${s.mismatches ? `, ${s.mismatches} check picture errors` : ''}. ${s.renderer}`;
  }, 1000);
})();
