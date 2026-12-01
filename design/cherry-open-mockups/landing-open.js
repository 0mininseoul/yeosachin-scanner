// Mockup-only script: mounts the landing's own 3D stages (as landing.js does, when near) and wires every CTA to the hero input.
const hero = document.querySelector('[data-hero-stage]');
const flow = document.querySelector('[data-flow-stage]');
function whenNear(stage, load) {
  const observer = new IntersectionObserver((entries) => {
    if (!entries[entries.length - 1].isIntersecting) return;
    observer.disconnect();
    load().catch(() => { if (stage === flow) flow.hidden = true; });
  }, { rootMargin: '300px 0px' });
  observer.observe(stage);
}
window.__stages = import('/cherry/3d/hero.js').then(m => m.mountHero(hero, { startWhen: Promise.resolve() }));
whenNear(flow, async () => (await import('/cherry/3d/trust.js')).mountTrust(flow));
for (const link of document.querySelectorAll('[data-check-cta]')) {
  link.addEventListener('click', (event) => {
    event.preventDefault();
    document.querySelector('#check').scrollIntoView({ behavior: 'smooth', block: 'center' });
    document.querySelector('#check-id').focus({ preventScroll: true });
  });
}
