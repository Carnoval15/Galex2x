// Firefox WebExtensions namespace (Promise-based).
const API = globalThis.browser || globalThis.chrome;

// Adobe Presenter runs in its own frame. Keep it paused between recorded
// builds so its automatic slideshow cannot get ahead of the lecture.
function deckDriver() {
  if (window.__galexDeck || !location.pathname.includes('/output/index.htm')) return;
  window.__galexDeck = true;
  const status = () => document.body.innerText || '';
  const currentSlide = () => {
    const m = status().match(/Slide\s+(\d+)\s*\//i);
    return m ? Number(m[1]) - 1 : -1;
  };
  const items = () => document.querySelectorAll('#outlinelist li');
  const view = () => document.getElementById('id_contentview');
  const playing = () => /\|\s*Playing/i.test(status());
  const hasVideo = () =>
    [...document.querySelectorAll('video')].some((v) => v.getBoundingClientRect().width > 40);

  function clickControl(x, y) {
    const rect = view()?.getBoundingClientRect();
    if (!rect?.width) return false;
    const clientX = rect.x + (x * rect.width) / 1011;
    const clientY = rect.bottom + (y * rect.width) / 1011;
    const el = document.elementFromPoint(clientX, clientY);
    if (!el) return false;
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX, clientY }));
    return true;
  }

  function seek(slide, ms) {
    const time = items()[slide]?.innerText.match(/(\d+):(\d\d)/);
    if (!time) return false;
    const duration = (+time[1] * 60 + +time[2]) * 1000;
    if (!duration) return false;
    const fraction = Math.min(0.98, Math.max(0, ms / duration));
    return clickControl(113 + 825 * fraction, 18);
  }

  let target = null;
  let requested = -1;
  let requestedAt = 0;
  let positioned = null;
  let shown = -1;
  let ready = false;
  let lastToggle = 0;
  function tick() {
    if (!ready) {
      const ok = [...document.querySelectorAll('button,div,span,a')].find(
        (el) => !el.children.length && el.textContent.trim() === 'Ok',
      );
      if (ok) ok.click();
      if (!items().length || !view()?.querySelector('canvas,img,video,svg')) return;
      ready = true;
      API.runtime.sendMessage({ type: 'galex-deck-ready' }).catch(() => {});
    }
    if (!target) return;
    const { slide, animMs } = target;
    const now = performance.now();
    const current = currentSlide();
    if (current !== slide) {
      if (requested !== slide || now - requestedAt > 2500) {
        items()[slide]?.click();
        requested = slide;
        requestedAt = now;
        positioned = null;
      }
      return;
    }
    // Selecting an outline item starts the embedded player automatically.
    // Wait for its own status to confirm the new slide before pausing it.
    const wantPlay = target.playing && hasVideo();
    if (playing() !== wantPlay) {
      if (now - lastToggle > 180) {
        const button = document.querySelector(
          '[aria-label="' + (wantPlay ? 'Play' : 'Pause') + '"]',
        );
        if (button) button.click();
        else clickControl(25, 23);
        lastToggle = now;
      }
      return;
    }
    const loader = document.getElementById('id_preloader');
    if (
      loader &&
      getComputedStyle(loader).display !== 'none' &&
      getComputedStyle(loader).visibility !== 'hidden' &&
      loader.getBoundingClientRect().width
    )
      return;
    if (positioned !== animMs && !wantPlay) {
      if (animMs > 0 || positioned !== null || requested === slide) {
        if (!seek(slide, animMs)) return;
      }
      positioned = animMs;
    }
    if (shown !== slide && view().querySelector('canvas,img,video,svg')) {
      shown = slide;
      API.runtime.sendMessage({ type: 'galex-deck-visible', slide }).catch(() => {});
    }
  }

  function captureImage() {
    const root = view();
    const rect = root.getBoundingClientRect();
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = Math.round((1280 * rect.height) / rect.width);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const scale = canvas.width / rect.width;
    for (const layer of root.querySelectorAll('canvas,img')) {
      const box = layer.getBoundingClientRect();
      if (
        !box.width ||
        !box.height ||
        box.right <= rect.x ||
        box.left >= rect.right ||
        box.bottom <= rect.y ||
        box.top >= rect.bottom
      )
        continue;
      let opacity = 1;
      for (let el = layer; el && el !== root; el = el.parentElement) {
        const style = getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none') opacity = 0;
        opacity *= Number(style.opacity);
      }
      if (!opacity) continue;
      ctx.globalAlpha = opacity;
      ctx.drawImage(
        layer,
        (box.x - rect.x) * scale,
        (box.y - rect.y) * scale,
        box.width * scale,
        box.height * scale,
      );
    }
    return canvas.toDataURL('image/jpeg', 0.9);
  }

  API.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg.type === 'galex-capture') {
      target = { slide: msg.slide, animMs: msg.animMs, playing: false };
      const capture = target;
      const deadline = performance.now() + 25000;
      let stableSince = 0;
      const changedSlide = currentSlide() !== msg.slide;
      const check = () => {
        if (target !== capture || performance.now() > deadline) return respond(null);
        if (
          currentSlide() !== target.slide ||
          positioned !== target.animMs ||
          playing() ||
          !view()?.querySelector('canvas,img')
        )
          stableSince = 0;
        else if (!stableSince) stableSince = performance.now();
        else if (performance.now() - stableSince >= (changedSlide ? 1500 : 350)) {
          try {
            return respond(captureImage());
          } catch {
            return respond(null);
          }
        }
        setTimeout(check, 100);
      };
      tick();
      check();
      return true;
    }
    if (msg.type !== 'galex-state') return;
    if (target?.slide !== msg.slide) {
      positioned = null;
      shown = -1;
      requested = -1;
    }
    target = msg;
    tick();
  });
  setInterval(tick, 100);
  tick();
}

deckDriver();
