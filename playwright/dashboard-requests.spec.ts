import { expect, test, type Response } from "@playwright/test";
import { loginUi } from "./helpers";

/*
 * Each role's home dashboard must load without any failed API call. A 4xx/5xx here means the UI
 * asks for something the role may not read (or the role lost a permission it needs), which shows
 * up as a red "unable to load" banner or a silently empty page.
 */
const ACCOUNTS = [
  { role: "student", username: "student1", password: "student123" },
  { role: "reviewer", username: "reviewer1", password: "review123" },
  { role: "library_staff", username: "library1", password: "library123" },
  { role: "director", username: "director1", password: "director123" },
  { role: "admin", username: "admin1", password: "admin123" }
];

for (const account of ACCOUNTS) {
  test(`${account.role} dashboard loads without failed API calls`, async ({ page }) => {
    const failed: string[] = [];
    page.on("response", (response: Response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith("/api/") && response.status() >= 400) {
        failed.push(`${response.status()} ${response.request().method()} ${url.pathname}`);
      }
    });

    // The dashboard fires its requests from effects after login; wait until every request the
    // signed-in page starts (queues, form schema, upload limit...) has answered.
    await loginUi(page, account.username, account.password);
    await page.waitForTimeout(1500);
    await page.waitForLoadState("networkidle");

    expect(failed).toEqual([]);
    await expect(page.locator(".ant-alert-error")).toHaveCount(0);
  });
}
