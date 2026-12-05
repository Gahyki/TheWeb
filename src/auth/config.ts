export const supabaseUrl: string = import.meta.env.VITE_SUPABASE_URL ?? "";
export const supabasePublishableKey: string = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? "";

/** True when the build carries Supabase credentials. Auth UI should not render without them. */
export function isSupabaseConfigured(): boolean {
  return Boolean(supabaseUrl && supabasePublishableKey);
}
