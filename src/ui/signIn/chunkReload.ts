const RELOAD_FLAG = "signIn:chunkReload";
const CHECK_TIMEOUT_MS = 5_000;

type Page = {
  storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">;
  answers: () => Promise<boolean>;
  reload: () => void;
};

async function siteAnswers(): Promise<boolean> {
  try {
    const response = await fetch(window.location.href, {
      method: "HEAD",
      cache: "no-store",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

const browserPage: Page = {
  storage: () => window.sessionStorage,
  answers: siteAnswers,
  reload: () => window.location.reload(),
};

function reloadSpent(page: Page): boolean {
  try {
    return page.storage().getItem(RELOAD_FLAG) !== null;
  } catch {
    return true;
  }
}

async function reloadOnce(page: Page, wanted: () => boolean): Promise<void> {
  if (!wanted() || reloadSpent(page)) {
    return;
  }
  if (!(await page.answers()) || !wanted()) {
    return;
  }
  try {
    page.storage().setItem(RELOAD_FLAG, "1");
  } catch {
    return;
  }
  page.reload();
}

function rearmReload(page: Page): void {
  try {
    page.storage().removeItem(RELOAD_FLAG);
  } catch {}
}

/** Runs a lazy import; a failure reloads the page once per tab session if it is still wanted and the site answers, and a success re-arms that reload. */
export async function loadOrReloadOnce<T>(
  load: () => Promise<T>,
  wanted: () => boolean,
  page: Page = browserPage,
): Promise<T> {
  let loaded: T;
  try {
    loaded = await load();
  } catch (error) {
    await reloadOnce(page, wanted);
    throw error;
  }
  rearmReload(page);
  return loaded;
}
