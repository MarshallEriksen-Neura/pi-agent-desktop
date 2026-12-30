import { test, expect, type Page } from "@playwright/test";

// Drive the browser preview through the same composer and settings UI as a user.
// Record only the browser notification boundary, so tests never alert the host OS.
async function prepare(page: Page, permission: NotificationPermission = "granted") {
  await page.addInitScript((initialPermission) => {
    localStorage.setItem("pi-desktop.locale", "en");
    class RecordedNotification {
      static permission = initialPermission;
      static requestPermission = async () => RecordedNotification.permission;
      static entries: RecordedNotification[] = [];
      onclick?: () => void;
      closed = false;
      constructor(public title: string, public options?: NotificationOptions) {
        RecordedNotification.entries.push(this);
      }
      close() { this.closed = true; }
    }
    Object.defineProperty(window, "Notification", { value: RecordedNotification, configurable: true });
    Object.assign(window, { alertsForTest: RecordedNotification.entries });
  }, permission);
}

declare global {
  interface Window {
    alertsForTest: { title: string; options?: NotificationOptions; onclick?: () => void; closed: boolean }[];
  }
}

function toggle(page: Page) {
  return page.getByTestId("desktop-notifications").getByRole("switch");
}

async function completeTask(page: Page) {
  await page.goto("/");
  const composer = page.locator("textarea.composer-textarea");
  await expect(composer).toHaveAttribute("placeholder", /Ask Pi to code/);
  await composer.fill("responses-final-only");
  const send = page.getByRole("button", { name: "Send", exact: true });
  await send.click();
  await expect(page.getByText("Responses final block received", { exact: true }).last()).toBeVisible();
  await expect(send).toBeVisible();
}

test("the visible, focused task produces one completion notification with a bounded preview", async ({ page }) => {
  await prepare(page);
  await page.goto("/");
  const composer = page.locator("textarea.composer-textarea");
  await expect(composer).toHaveAttribute("placeholder", /Ask Pi to code/);
  await composer.fill("Review this change");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.locator('button[title="Stop"]').first()).toBeVisible();
  expect(await page.evaluate(() => window.alertsForTest.length)).toBe(0);
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible({ timeout: 10_000 });
  expect(await page.evaluate(() => window.alertsForTest.length)).toBe(1);
  const result = await page.evaluate(() => {
    const item = window.alertsForTest[0];
    item.onclick?.();
    return { title: item.title, body: item.options?.body, closed: item.closed };
  });
  expect(result.title).toContain("finished");
  const text = "(mock) pi is not connected — this is the browser preview stream. ";
  expect(result.body).toBe(text.slice(0, 60) + "…");
  expect(result.closed).toBe(true);
});

test("disabling notifications survives a reload and re-enabling restores delivery", async ({ page }) => {
  await prepare(page);
  await page.goto("/settings");
  await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
  await page.reload();
  await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
  await completeTask(page);
  expect(await page.evaluate(() => window.alertsForTest.length)).toBe(0);
  await page.goto("/settings");
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
  await completeTask(page);
  expect(await page.evaluate(() => window.alertsForTest.map((item) => item.options?.body)))
    .toEqual(["Responses final block received"]);
});

test("denied permission keeps the switch off and suppresses notification delivery", async ({ page }) => {
  await prepare(page, "denied");
  await page.goto("/settings");
  await expect(page.getByTestId("desktop-notifications")).toContainText(/blocked/i);
  await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
  await completeTask(page);
  expect(await page.evaluate(() => window.alertsForTest.length)).toBe(0);
});
