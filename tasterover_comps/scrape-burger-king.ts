import { chromium, Page } from "playwright";
import { writeFileSync, mkdirSync } from "fs";
import { join, dirname, resolve } from "path";
import { fileURLToPath } from "url";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../");
const OUTPUT_DIR = join(PROJECT_ROOT, "tasterover_comps");

const PROXY = {
  server: "http://130.117.139.211:6014",
  username: "smart-gox8m7lzee6d",
  password: "V3YFevPgkpcEPvXF",
};

const BASE_URL = "https://www.burgerking.co.uk";
const MENU_URL = `${BASE_URL}/menu`;
const STORE_LOCATOR_URL = `${BASE_URL}/store-locator/service-mode`;
const DELAY_MS = 1200;
const STORE_SEARCH = "CV47";

// ── Types ────────────────────────────────────────────────────────────────────

interface NutritionEntry {
  component: string;
  energy_kcal: string;
  energy_kj: string;
  carbohydrates_g: string;
  sugars_g: string;
  fat_g: string;
  saturates_g: string;
  protein_g: string;
  salt_g: string;
  allergens_contains: string[];
  allergens_may_contain: string[];
}

interface MenuItem {
  name: string;
  category: string;
  url: string;
  description: string;
  imageUrl: string;
  price: string;
  mealComponents: string[];
  nutrition: NutritionEntry[];
  scrapedAt: string;
}

interface MenuLink {
  name: string;
  href: string;
  category: string;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function delay(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function dismissConsent(page: Page) {
  try {
    const frame = page.frameLocator('iframe[id*="sp_message"]');
    await frame
      .locator('button:has-text("Accept"), button:has-text("agree"), button:has-text("OK")')
      .first()
      .click({ timeout: 6000 });
    await delay(800);
  } catch {
    await page.evaluate(() => {
      document.querySelectorAll('[id*="sp_message_container"]').forEach((el) => el.remove());
    });
  }
}

async function waitForContent(page: Page) {
  try {
    await page.waitForSelector('[data-testid="loading-animation"]', { state: "detached", timeout: 10000 });
  } catch { /* already gone */ }
  // Wait for the add-to-order button to show a price
  for (let i = 0; i < 10; i++) {
    const btnText = await page.evaluate(() =>
      document.querySelector('[data-testid="product-home-action-button"]')?.textContent?.trim() ?? ""
    );
    if (btnText.includes("£")) break;
    await delay(600);
  }
  await delay(300);
}

// ── Read nutrition modal for current selected option ──────────────────────────

async function readNutrition(page: Page): Promise<{ nutrition: NutritionEntry[]; mealComponents: string[] }> {
  const nutrition: NutritionEntry[] = [];
  const mealComponents: string[] = [];

  try {
    await page.locator('[data-testid="nutritional-information-button"]').click({ timeout: 5000 });
    await delay(1000);

    const rawNutrition = await page.evaluate(() => {
      const modal = document.querySelector('[data-testid="nutrition-modal"]');
      if (!modal) return null;

      const productNames = Array.from(modal.querySelectorAll('[data-testid="product-name"]'));
      const tables = Array.from(modal.querySelectorAll('[data-testid="nutrition-v1-table"]'));
      const modalText = modal.textContent ?? "";

      function parseTable(table: Element) {
        const rows: string[][] = [];
        for (const row of Array.from(table.querySelectorAll("tr"))) {
          const cells = Array.from(row.querySelectorAll("td, th")).map((c) => c.textContent?.trim() ?? "");
          rows.push(cells);
        }
        return rows;
      }

      return productNames.map((nameEl, i) => {
        const name = nameEl.textContent?.trim() ?? "";
        const rows = parseTable(tables[i] ?? document.createElement("table"));
        const nextName = productNames[i + 1]?.textContent?.trim() ?? "";
        const start = modalText.indexOf(name);
        const end = nextName ? modalText.indexOf(nextName, start + name.length) : modalText.length;
        const section = modalText.substring(start, end);

        const containsMatch = section.match(/Contains:\s*([\w\s,/()]+?)(?:\s*May contain|$)/i);
        const mayContainMatch = section.match(/May contain(?:\s+via[^:]+)?:\s*([\w\s,/()]+?)(?:\s*Contains|Adults need|$)/i);

        const nutrients: Record<string, string> = {};
        for (const row of rows) {
          if (row.length >= 2 && row[0]) nutrients[row[0].toLowerCase()] = row[1];
        }

        return {
          component: name,
          nutrients,
          contains: containsMatch ? containsMatch[1].split(",").map((s: string) => s.trim()).filter(Boolean) : [],
          mayContain: mayContainMatch ? mayContainMatch[1].split(",").map((s: string) => s.trim()).filter(Boolean) : [],
        };
      });
    });

    if (rawNutrition) {
      if (rawNutrition.length > 1) mealComponents.push(...rawNutrition.map((e) => e.component));

      for (const entry of rawNutrition) {
        const n = entry.nutrients;
        const energyRaw = n["energy"] ?? "";
        const kcalMatch = energyRaw.match(/([\d,.]+)\s*kcal/i);
        const kjMatch = energyRaw.match(/([\d,.]+)\s*kJ/i);
        nutrition.push({
          component: entry.component,
          energy_kcal: kcalMatch ? kcalMatch[1] : "",
          energy_kj: kjMatch ? kjMatch[1] : "",
          carbohydrates_g: n["carbohydrates"] ?? "",
          sugars_g: n["of which sugars"] ?? n["sugars"] ?? "",
          fat_g: n["fat"] ?? "",
          saturates_g: n["of which saturates"] ?? n["saturates"] ?? "",
          protein_g: n["proteins"] ?? n["protein"] ?? "",
          salt_g: n["salt"] ?? "",
          allergens_contains: entry.contains,
          allergens_may_contain: entry.mayContain,
        });
      }
    }

    // Close modal — try button first, fall back to Escape
    try {
      await page.locator('[data-testid="close-button"]').click({ timeout: 2000 });
    } catch {
      await page.keyboard.press("Escape");
    }
    // Wait for modal to fully disappear
    try {
      await page.waitForSelector('[data-testid="nutrition-modal"]', { state: "detached", timeout: 3000 });
    } catch { /* ignore */ }
    await delay(400);
  } catch { /* nutrition not available */ }

  return { nutrition, mealComponents };
}

// ── Step 1: Select store ──────────────────────────────────────────────────────

async function selectStore(page: Page) {
  console.log(`Selecting store (${STORE_SEARCH})...`);
  await page.goto(STORE_LOCATOR_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
  await delay(3000);
  await dismissConsent(page);

  await page.locator('[data-testid="storelocator-autocomplete"]').fill(STORE_SEARCH);
  await delay(2000);
  await page.locator('[data-testid="autocomplete-options-list-item"]').first().click({ timeout: 5000 });
  await delay(2500);
  await page.locator('[data-testid="store-action-button-order"]').first().click({ timeout: 5000 });
  await delay(3000);

  const storeData = await page.evaluate(() => {
    const raw = localStorage.getItem("RBI::STORE");
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  });
  console.log(`Store selected: ${storeData?.store?.name ?? "unknown"}`);
}

// ── Step 2: Collect menu links ────────────────────────────────────────────────

async function collectMenuLinks(page: Page): Promise<MenuLink[]> {
  console.log("\nLoading menu page...");
  await page.goto(MENU_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
  try {
    await page.waitForSelector("a[href*='picker']", { timeout: 15000 });
  } catch {
    console.warn("  Picker links not found — retrying...");
    await page.goto(MENU_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector("a[href*='picker']", { timeout: 15000 });
  }
  await delay(1000);

  return await page.evaluate(({ base }: { base: string }) => {
    const results: { name: string; href: string; category: string }[] = [];
    const seen = new Set<string>();
    const categoryMap = new Map<string, string>();
    let cat = "Uncategorised";

    for (const el of Array.from(document.querySelectorAll("h2, a[href*='picker']"))) {
      if (el.tagName === "H2") {
        const t = el.textContent?.trim() ?? "";
        if (t === t.toUpperCase() && t.length < 50) cat = t === "ALL BURGERS" ? "BURGERS" : t;
      } else if (el.tagName === "A") {
        const href = el.getAttribute("href") ?? "";
        if (href) categoryMap.set(href, cat);
      }
    }

    for (const el of Array.from(document.querySelectorAll("a[href*='picker']"))) {
      const href = el.getAttribute("href") ?? "";
      const name = el.textContent?.trim() ?? "";
      if (!seen.has(href) && name.length > 0) {
        seen.add(href);
        results.push({ name, href: `${base}${href}`, category: categoryMap.get(href) ?? "Uncategorised" });
      }
    }
    return results;
  }, { base: BASE_URL });
}

// ── Step 3: Scrape item — returns one entry per selectable option ─────────────

async function scrapeItem(page: Page, link: MenuLink): Promise<MenuItem[]> {
  await page.goto(link.href, { waitUntil: "domcontentloaded", timeout: 30000 });
  await waitForContent(page);

  // Base data (shared across all options)
  const { description, imageUrl } = await page.evaluate(() => {
    // Description
    const descEl = document.querySelector('[data-testid="product-description"]') as HTMLElement | null;
    let description = descEl?.innerText?.trim() ?? "";
    if (!description) {
      const detail = document.querySelector('[data-testid="product-detail"]') as HTMLElement | null;
      if (detail) {
        const title = document.querySelector('[data-testid="product-title"]')?.textContent?.trim() ?? "";
        const lines = (detail.innerText ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
        const descLines = lines.filter((l) => l.length > 30 && !l.startsWith("£") && !l.match(/^main menu$/i) && l !== title);
        description = descLines[0] ?? "";
      }
    }

    // Image from srcset
    let imageUrl = "";
    const picSource = document.querySelector('[data-testid="picture-source"]');
    if (picSource) {
      const srcset = picSource.getAttribute("srcset") ?? "";
      const entries = srcset.split(",").map((s) => {
        const parts = s.trim().split(/\s+/);
        return { url: parts[0] ?? "", w: parseInt(parts[1] ?? "0", 10) || 0 };
      }).filter((e) => e.url.startsWith("http"));
      entries.sort((a, b) => b.w - a.w);
      imageUrl = (entries[0]?.url ?? "").split("?")[0];
    }

    return { description, imageUrl };
  });

  // Get all radio option labels
  const optionLabels: string[] = await page.evaluate(() =>
    Array.from(document.querySelectorAll('label[data-testid="product-name"][for^="radio-"]'))
      .map((el) => el.textContent?.trim() ?? "")
      .filter(Boolean)
  );


  const results: MenuItem[] = [];
  const seenPrices = new Set<string>();

  const readButton = () => page.evaluate(() => {
    const btn = document.querySelector('[data-testid="product-home-action-button"]');
    const ariaLabel = btn?.getAttribute("aria-label") ?? "";
    const btnText = btn?.textContent?.trim() ?? "";
    // Price from button text: "Add - £10.99"
    const price = btnText.match(/£[\d.]+/)?.[0] ?? "";
    // Name from aria-label: "Add 1 {name} to order for £X.XX"
    const name = ariaLabel.match(/Add \d+ (.+?) to order/)?.[1] ?? "";
    return { price, name };
  });

  if (optionLabels.length > 0) {
    for (const optLabel of optionLabels) {
      try {
        await page.locator('label[data-testid="product-name"]').filter({ hasText: optLabel }).first().click({ timeout: 3000 });
        await delay(800);

        const { price, name } = await readButton();
        if (!price || seenPrices.has(price)) continue; // skip duplicates / sub-components
        seenPrices.add(price);

        const { nutrition, mealComponents } = await readNutrition(page);

        results.push({
          name: name || link.name,
          category: link.category,
          url: link.href,
          description,
          imageUrl,
          price,
          mealComponents,
          nutrition,
          scrapedAt: new Date().toISOString(),
        });
      } catch { /* option not clickable, skip */ }
    }
  }

  // If no options found (or none produced a price), fall back to single item
  if (results.length === 0) {
    const { price, name } = await readButton();
    const { nutrition, mealComponents } = await readNutrition(page);
    results.push({
      name: name || link.name,
      category: link.category,
      url: link.href,
      description,
      imageUrl,
      price,
      mealComponents,
      nutrition,
      scrapedAt: new Date().toISOString(),
    });
  }

  return results;
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  mkdirSync(OUTPUT_DIR, { recursive: true });

  const browser = await chromium.launch({ headless: true, proxy: PROXY });
  const context = await browser.newContext({
    proxy: PROXY,
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  });
  const page = await context.newPage();

  await page.goto("https://api.ipify.org?format=json", { waitUntil: "domcontentloaded", timeout: 15000 });
  console.log(`Proxy: ${await page.evaluate(() => document.body.innerText)}`);

  const links = await collectMenuLinks(page);
  await selectStore(page);
  console.log(`Found ${links.length} menu items`);

  const byCat: Record<string, number> = {};
  for (const l of links) byCat[l.category] = (byCat[l.category] ?? 0) + 1;
  console.log("\nCategories:");
  for (const [cat, count] of Object.entries(byCat)) console.log(`  ${cat}: ${count}`);

  console.log("\nScraping items...\n");
  const items: MenuItem[] = [];
  const errors: { name: string; url: string; error: string }[] = [];

  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    console.log(`[${i + 1}/${links.length}] [${link.category}] ${link.name}`);
    try {
      const variants = await scrapeItem(page, link);
      for (const item of variants) {
        items.push(item);
        const mealStr = item.mealComponents.length > 0 ? `(${item.mealComponents.join(" + ")})` : "";
        const nut = item.nutrition[0];
        console.log(`  ✓ ${item.name} | ${item.price} ${mealStr} | ${nut ? `${nut.energy_kcal} kcal` : "no nutrition"}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
      console.error(`  ✗ ${msg}`);
      errors.push({ name: link.name, url: link.href, error: msg });
    }
    await delay(DELAY_MS);
  }

  await browser.close();

  const outputPath = join(OUTPUT_DIR, "burger-king.json");
  writeFileSync(outputPath, JSON.stringify(
    { restaurant: "Burger King UK", url: MENU_URL, storeSearchUsed: STORE_SEARCH, scrapedAt: new Date().toISOString(), totalItems: items.length, items },
    null, 2
  ), "utf-8");

  if (errors.length) {
    writeFileSync(join(OUTPUT_DIR, "burger-king-errors.json"), JSON.stringify(errors, null, 2), "utf-8");
    console.log(`\n${errors.length} errors logged`);
  }

  console.log(`\nDone! ${items.length} items → ${outputPath}`);
}

main().catch((err) => { console.error("Fatal:", err); process.exit(1); });
