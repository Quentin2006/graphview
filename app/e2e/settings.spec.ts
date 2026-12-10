import { test, expect } from "./support/test.ts";

const tabs = ["Accounts", "Models", "Run limits", "Runtime & Git", "Skills", "Endpoints", "Appearance"];

test("settings tabs, Copilot access, run validation and durable preferences", async ({ page, api }) => {
  const openSettings = async () => {
    const button = page.getByRole("button", { name: "Settings" });
    await button.click();
    return page.getByRole("dialog", { name: "Settings" });
  };
  const dialog = await openSettings();
  for (const label of tabs) await expect(dialog.getByRole("tab", { name: label, exact: true })).toBeVisible();

  await dialog.getByRole("tab", { name: "Accounts", exact: true }).click();
  const copilot = dialog.locator(".set-card").filter({ hasText: "GitHub Copilot" });
  await expect(copilot.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(copilot.getByRole("button", { name: "Sign in to GitHub Copilot", exact: true })).toBeEnabled();

  await dialog.getByRole("tab", { name: "Run limits", exact: true }).click();
  const runInput = (label: string) => dialog.getByLabel(label);
  const initial = await api.json<{ maxAttempts: number; [key: string]: unknown }>("/api/settings/run");
  expect(initial.maxAttempts).toBeGreaterThan(0);
  const field = runInput("Max attempts per node");
  await expect(field).toHaveValue(String(initial.maxAttempts));
  const validValue = initial.maxAttempts === 7 ? "8" : "7";
  await field.fill(validValue);
  await field.press("Enter");
  await expect(dialog.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect.poll(async () => (await api.json<{ maxAttempts: number }>("/api/settings/run")).maxAttempts).toBe(Number(validValue));

  const badValue = "-1";
  await field.fill(badValue);
  await field.press("Enter");
  await expect(dialog.getByRole("alert").first()).toBeVisible();
  await expect.poll(async () => (await api.json<{ maxAttempts: number }>("/api/settings/run")).maxAttempts).toBe(Number(validValue));
  // Invalid values revert to the last persisted value (alert stays).
  await expect(field).toHaveValue(validValue);

  await dialog.getByRole("tab", { name: "Runtime & Git", exact: true }).click();
  const body = dialog.locator(".set-body");
  await expect(body.getByRole("heading", { name: "Runtime & Git" })).toBeVisible();
  await expect.poll(() => body.evaluate((el) => getComputedStyle(el).textAlign)).toBe("left");
  await expect(body.getByText("Podman", { exact: true })).toBeVisible();
  await expect(body.getByRole("button", { name: "Re-check" })).toBeEnabled();
  await body.getByRole("button", { name: "Re-check" }).click();
  await expect(body.getByRole("button", { name: "Re-check" })).toBeEnabled();

  const backend = body.getByRole("combobox", { name: "PR backend" });
  await expect(backend).toHaveValue("local");
  await backend.selectOption("auto");
  await expect.poll(async () => (await api.json<{ prBackend: string }>("/api/settings")).prBackend).toBe("auto");
  await backend.selectOption("local");
  await expect.poll(async () => (await api.json<{ prBackend: string }>("/api/settings")).prBackend).toBe("local");
  await dialog.getByRole("button", { name: "Close settings" }).click();
});
