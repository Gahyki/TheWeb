/**
 * Form looks shared by the contact form and the sign-in; large is the touch
 * variant, and tight narrows its side padding for a narrow column. Typed text
 * gets normal letter-spacing: a field would otherwise inherit its label's.
 */
export const fieldClasses = (large: boolean, { tight = false }: { tight?: boolean } = {}) =>
  `w-full border border-white/40 bg-transparent font-light tracking-normal text-white placeholder-white/30 transition-colors focus:border-white/80 focus:outline-hidden ${
    large ? `${tight ? "px-3" : "px-4"} py-3 text-base` : "px-3 py-2 text-sm"
  }`;

/** A password field's show button, over the field's right end; showButtonRoom keeps the typed text clear of it. Under forced colors it gets a backplate, as text does, inside the field's border. */
export const showButtonClasses = (large: boolean) =>
  `absolute inset-y-0 right-0 forced-colors:inset-y-px forced-colors:right-px flex items-center justify-center text-white/50 transition-colors hover:text-white focus:outline-hidden focus:forced-colors:-outline-offset-2 focus-visible:text-white focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-white/60 forced-colors:bg-[ButtonFace] ${
    large ? "w-11" : "w-10"
  }`;

export const showButtonRoom = (large: boolean) => (large ? "pr-11" : "pr-10");

export const labelClasses = (large: boolean) =>
  `flex flex-col uppercase text-white/50 ${
    large ? "gap-2 text-xs tracking-[0.25em]" : "gap-1 text-[10px] tracking-[0.3em]"
  }`;

/**
 * A disabled or aria-disabled submit dims, except under forced colors, where its GrayText stays at full strength.
 * A destructive one is a dim red; forced colors drop the hue, so its words alone must say what it does.
 */
export const submitClasses = (large: boolean, { destructive = false }: { destructive?: boolean } = {}) =>
  `rounded-full border uppercase transition ${
    destructive
      ? "border-red-200/30 text-red-200/80 hover:border-red-200/60 hover:text-red-200"
      : "border-white/20 text-white/80 hover:border-white/50 hover:text-white"
  } disabled:not-forced-colors:opacity-40 aria-disabled:not-forced-colors:opacity-40 aria-disabled:forced-colors:border-[color:GrayText] aria-disabled:forced-colors:text-[color:GrayText] focus:outline-hidden focus-visible:ring-1 focus-visible:ring-white/60 ${
    large ? "h-12 w-full text-xs tracking-[0.3em]" : "self-start px-6 py-2 text-[10px] tracking-[0.3em]"
  }`;
