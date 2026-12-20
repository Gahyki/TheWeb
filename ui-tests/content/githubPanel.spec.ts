import { test } from "../fixtures";
import { expectContentShown, expectOutlineOnFocus } from "../helpers";

// The fixture's empty /api/github stub leaves the panel on its fallback repos.
test("the repo card and the profile link keep a focus outline under forced colors", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await page.goto("/github");
  await expectContentShown(page, "mars");
  const panel = page.locator('[data-section="mars"]');
  await expectOutlineOnFocus(panel.getByRole("link", { name: /^TheWeb\b/ }));
  await expectOutlineOnFocus(panel.getByRole("link", { name: /github\.com\/Gahyki/ }));
});
