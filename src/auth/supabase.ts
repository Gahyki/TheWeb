import { GoTrueClient } from "@supabase/auth-js";
import { version } from "@supabase/auth-js/package.json";
import { isSupabaseConfigured, supabasePublishableKey, supabaseUrl } from "./config";

let client: { auth: GoTrueClient } | undefined;

/**
 * Browser Supabase client, created on first use so builds without credentials
 * still load. Uses the publishable key only, and holds just the auth client.
 */
export function getSupabase(): { auth: GoTrueClient } {
  if (!isSupabaseConfigured()) {
    throw new Error(
      "Supabase is not configured: set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY.",
    );
  }
  if (!client) {
    const base = new URL(supabaseUrl.trim().replace(/\/?$/, "/"));
    client = {
      auth: new GoTrueClient({
        url: new URL("auth/v1", base).href,
        headers: {
          Authorization: `Bearer ${supabasePublishableKey}`,
          apikey: supabasePublishableKey,
          "X-Client-Info": `gotrue-js/${version}`,
        },
        storageKey: `sb-${base.hostname.split(".")[0]}-auth-token`,
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
      }),
    };
  }
  return client;
}
