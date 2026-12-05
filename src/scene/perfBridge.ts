/**
 * Render-loop facts shared with the perf test probe without prop plumbing:
 * FrameCap records the measured display period, the frame interval it
 * chose (a whole number of vsyncs), and whether it paced at its active
 * rate; the probe publishes them alongside the renderer's own statistics.
 */
export const perfState = { interval: 0, period: 0, active: false };
