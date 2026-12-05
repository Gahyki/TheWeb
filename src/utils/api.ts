/** The API's origin, or empty for same-origin `/api` (Vite proxies it in development). */
export const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/+$/, "");
