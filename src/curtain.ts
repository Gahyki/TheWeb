// The black a page fades through when it hands off to the other host's (see crossHost.ts).

/** How long the leaving page takes to fade to black, in ms. */
export const FADE_OUT_MS = 180;

/** How long the arriving page takes to fade in from black, in ms. */
export const FADE_IN_MS = 240;

/** How long the leaving page, once black, still waits for the other host's files, in ms: past this, that host's page loads what is left. */
export const WARM_WAIT_MS = 2000;

/** Without the Navigation API nothing tells a page that Stop kept it: this long after it asks, in ms, it shows its held scene again. */
export const UNSEEN_STOP_MS = 5000;

let curtain: HTMLDivElement | null = null;

let fade: Animation | null = null;

/** Fades the black from where it is to `opacity` over `ms`; resolves once it is there, and rejects if another fade takes over. */
function fadeTo(opacity: number, ms: number) {
  if (!curtain) {
    curtain = document.createElement("div");
    curtain.dataset.curtain = "";
    curtain.setAttribute("aria-hidden", "true");
    curtain.className = "pointer-events-none fixed inset-0 z-[60] bg-black forced-color-adjust-none";
    curtain.style.opacity = "0";
    document.body.append(curtain);
  }
  const from = Number(getComputedStyle(curtain).opacity);
  fade?.cancel();
  curtain.style.opacity = String(opacity);
  fade = ms > 0 && from !== opacity ? curtain.animate({ opacity: [from, opacity] }, { duration: ms, easing: "linear" }) : null;
  return fade ? fade.finished.then(() => {}) : Promise.resolve();
}

/** Black at once. */
export const cover = () => void fadeTo(1, 0);

/** Fades the black away over `ms`. */
export function reveal(ms: number) {
  if (curtain) {
    fadeTo(0, ms).catch(() => {});
  }
}

/**
 * Fades the page to black over `ms`, waits for `ready()`, then calls `then` two frames on, so the black has had a
 * frame to reach the screen; returns what cancels that call.
 */
export function fadeOut(ms: number, ready: () => Promise<unknown>, then: () => void) {
  let live = true;
  let frame = 0;
  const nextFrame = (next: () => void) => {
    if (live) {
      frame = requestAnimationFrame(next);
    }
  };
  fadeTo(1, ms)
    .then(ready)
    .then(
      () => nextFrame(() => nextFrame(then)),
      () => {},
    );
  return () => {
    live = false;
    cancelAnimationFrame(frame);
  };
}
