// Shared between the pre-render seed (main.tsx) and the live listeners
// (App.tsx) so both always agree on the breakpoints.
export const MOBILE_MEDIA_QUERY = "(max-width: 768px), (pointer: coarse)";
export const REDUCED_MOTION_MEDIA_QUERY = "(prefers-reduced-motion: reduce)";
/** Phones on their side: too short to stack the sign-in under the black hole. */
export const SHORT_LANDSCAPE_MEDIA_QUERY = "(orientation: landscape) and (max-height: 500px) and (min-width: 560px)";
