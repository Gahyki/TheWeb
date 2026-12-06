/**
 * Form looks shared by the contact form and the sign-in; large is the touch
 * variant, and tight narrows its side padding for a narrow column. Typed text
 * gets normal letter-spacing: a field would otherwise inherit its label's.
 */
export const fieldClasses = (large: boolean, { tight = false }: { tight?: boolean } = {}) =>
  `w-full border border-white/40 bg-transparent font-light tracking-normal text-white placeholder-white/30 transition-colors focus:border-white/80 focus:outline-hidden ${
    large ? `${tight ? "px-3" : "px-4"} py-3 text-base` : "px-3 py-2 text-sm"
  }`;

export const labelClasses = (large: boolean) =>
  `flex flex-col uppercase text-white/50 ${
    large ? "gap-2 text-xs tracking-[0.25em]" : "gap-1 text-[10px] tracking-[0.3em]"
  }`;

/** A disabled or aria-disabled submit dims, except under forced colors, where its GrayText stays at full strength. */
export const submitClasses = (large: boolean) =>
  `rounded-full border border-white/20 uppercase text-white/80 transition hover:border-white/50 hover:text-white disabled:not-forced-colors:opacity-40 aria-disabled:not-forced-colors:opacity-40 aria-disabled:forced-colors:border-[color:GrayText] aria-disabled:forced-colors:text-[color:GrayText] focus:outline-hidden focus-visible:ring-1 focus-visible:ring-white/60 ${
    large ? "h-12 w-full text-xs tracking-[0.3em]" : "self-start px-6 py-2 text-[10px] tracking-[0.3em]"
  }`;
