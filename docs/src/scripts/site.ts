import type { PostHog } from 'posthog-js';

declare global {
  interface Window {
    posthog?: PostHog;
  }
}

const revealObserver = 'IntersectionObserver' in window
  ? new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          revealObserver?.unobserve(entry.target);
        }
      });
    }, { threshold: 0.12 })
  : null;

document.querySelectorAll('.reveal').forEach((element) => {
  if (revealObserver) revealObserver.observe(element);
  else element.classList.add('is-visible');
});

for (const copyButton of document.querySelectorAll<HTMLElement>('[data-copy]')) {
  copyButton.addEventListener('click', async () => {
    const label = copyButton.querySelector<HTMLElement>('[data-copy-label]');
    const originalLabel = label?.textContent ?? 'Copy';
    const eventName = copyButton.dataset.copyEvent ?? 'install_command_copied';
    try {
      await navigator.clipboard.writeText(copyButton.dataset.copy ?? '');
      window.posthog?.capture(eventName);
      if (label) label.textContent = 'Copied';
      copyButton.classList.add('done');
      window.setTimeout(() => {
        if (label) label.textContent = originalLabel;
        copyButton.classList.remove('done');
      }, 1500);
    } catch {
      if (label) label.textContent = 'Select';
    }
  });
}
