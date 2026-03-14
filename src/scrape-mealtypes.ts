import { chromium, Page } from "playwright";
import { writeFileSync, mkdirSync } from "fs";
import { join } from "path";

const PROXY = {
  server: "http://130.117.139.211:6014",
  username: "smart-gox8m7lzee6d",
  password: "V3YFevPgkpcEPvXF",
};

const BASE_URL = "https://www.bbcgoodfood.com";
const SEARCH_URL = `${BASE_URL}/search?tab=recipe`;
const RECIPE_LIMIT = 10;
const DELAY_MS = 1500;
const OUTPUT_DIR = join(process.cwd(), "output");

interface Recipe {
  title: string;
  url: string;
  description: string;
  imageUrl: string;
  prepTime: string;
  cookTime: string;
  totalTime: string;
  servings: string;
  difficulty: string;
  ingredients: string[];
  method: string[];
  nutrition: Record<string, string>;
  tags: string[];
  scrapedAt: string;
}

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
      document
        .querySelectorAll('[id*="sp_message_container"]')
        .forEach((el) => el.remove());
    });
  }
}

async function getRecipeLinks(page: Page): Promise<string[]> {
  console.log("Navigating to search page...");
  await page.goto(SEARCH_URL, { waitUntil: "networkidle", timeout: 60000 });
  await dismissConsent(page);

  // 1. Open Meal type dropdown and select "Dinner"
  console.log('Opening Meal type dropdown...');
  await page.locator("button.form-multi-select__caret-button").first().click({ timeout: 10000 });
  await delay(500);
  console.log('Selecting "Dinner"...');
  await page.locator('label:has-text("Dinner")').first().click({ timeout: 8000 });
  await delay(2000);

  // 2. Set sort to "Most popular" (value="rating")
  console.log('Setting sort to "Most popular"...');
  await page.locator('select.form-input--dropdown').selectOption({ value: "rating" });
  await delay(2000);

  console.log(`Filtered/sorted URL: ${page.url()}`);

  // 3. Collect first RECIPE_LIMIT unique recipe links
  const links = await page.evaluate(({ base, limit }: { base: string; limit: number }) => {
    const seen = new Set<string>();
    const results: string[] = [];
    for (const a of Array.from(document.querySelectorAll("a[href]")) as HTMLAnchorElement[]) {
      if (results.length >= limit) break;
      const href = a.href;
      if (
        href.startsWith(base + "/recipes/") &&
        !href.includes("/collection/") &&
        !href.includes("/category/") &&
        !href.includes("?") &&
        !href.endsWith("/recipes/") &&
        !seen.has(href)
      ) {
        seen.add(href);
        results.push(href.split("#")[0].replace(/\/$/, ""));
      }
    }
    return results;
  }, { base: BASE_URL, limit: RECIPE_LIMIT });

  console.log(`Found ${links.length} recipe links`);
  return links;
}

async function scrapeRecipe(page: Page, url: string): Promise<Recipe> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.evaluate(() => window.scrollTo(0, 400));
  await delay(1200);

  const data = await page.evaluate(() => {
    function text(sel: string): string {
      return document.querySelector(sel)?.textContent?.trim() ?? "";
    }
    function texts(sel: string): string[] {
      return Array.from(document.querySelectorAll(sel))
        .map((el) => el.textContent?.trim() ?? "")
        .filter(Boolean);
    }

    const title = text("h1") || document.title.split("|")[0].trim();
    const description =
      text('[class*="description"]') ||
      text('[class*="intro"]') ||
      text('[class*="standfirst"]') ||
      text("article p") ||
      "";

    // Hero image — real URLs are on immediate.co.uk, lazy-loaded via data-src/srcset
    function bestFromSrcset(srcset: string): string {
      const entries = srcset.split(",").map((s) => {
        const parts = s.trim().split(/\s+/);
        return { url: parts[0], w: parseInt(parts[1] ?? "0", 10) || 0 };
      });
      return entries.sort((a, b) => b.w - a.w)[0]?.url ?? "";
    }
    function isRecipeImg(src: string): boolean {
      return src.includes("immediate.co.uk") && !src.includes("logo") && !src.includes("icon") && src.length > 40;
    }
    let imageUrl = "";
    for (const img of Array.from(document.querySelectorAll("img")) as HTMLImageElement[]) {
      const ds = img.getAttribute("data-src") ?? "";
      const ss = img.getAttribute("srcset") ?? img.getAttribute("data-srcset") ?? "";
      if (ds && isRecipeImg(ds)) { imageUrl = ds; break; }
      if (ss) { const b = bestFromSrcset(ss); if (isRecipeImg(b)) { imageUrl = b; break; } }
      if (isRecipeImg(img.src)) { imageUrl = img.src; break; }
    }

    // Difficulty — BBC Good Food renders as a plain <strong> with no class
    const DIFF = ["easy", "more effort", "a challenge", "showing off"];
    function findDifficulty(): string {
      for (const el of Array.from(document.querySelectorAll("strong, span, li, p")) as HTMLElement[]) {
        const t = (el.textContent ?? "").trim().toLowerCase();
        if (DIFF.includes(t)) return el.textContent?.trim() ?? "";
      }
      return "";
    }

    let prepTime = "", cookTime = "", totalTime = "", servings = "", difficulty = "";
    let ingredients: string[] = [], method: string[] = [];
    let nutrition: Record<string, string> = {}, tags: string[] = [];

    for (const script of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
      try {
        const items = [JSON.parse(script.textContent ?? "")].flat();
        for (const obj of items) {
          if (obj["@type"] === "Recipe" || [obj["@type"]].flat().includes("Recipe")) {
            prepTime = obj.prepTime ?? "";
            cookTime = obj.cookTime ?? "";
            totalTime = obj.totalTime ?? "";
            servings = String(obj.recipeYield ?? "");
            if (!imageUrl) {
              const img = obj.image;
              imageUrl = typeof img === "string" ? img : Array.isArray(img) ? img.at(-1) : img?.url ?? "";
            }
            ingredients = obj.recipeIngredient ?? [];
            method = (obj.recipeInstructions ?? []).map((s: any) => typeof s === "string" ? s : s.text ?? "");
            nutrition = obj.nutrition
              ? Object.fromEntries(Object.entries(obj.nutrition).filter(([k]) => k !== "@type")) as Record<string, string>
              : {};
            tags = Array.isArray(obj.keywords) ? obj.keywords
              : typeof obj.keywords === "string" ? obj.keywords.split(",").map((t: string) => t.trim())
              : [];
          }
        }
      } catch { /* continue */ }
    }

    if (!ingredients.length) ingredients = texts('[class*="ingredient"] li, [class*="ingredients"] li');
    if (!method.length) method = texts('[class*="method"] li, [class*="method"] p, [class*="step"] p');
    if (!difficulty) difficulty = findDifficulty();

    return { title, description, imageUrl, prepTime, cookTime, totalTime, servings, difficulty, ingredients, method, nutrition, tags };
  });

  return { ...data, url, scrapedAt: new Date().toISOString() };
}

async function main() {
  mkdirSync(OUTPUT_DIR, { recursive: true });

  const browser = await chromium.launch({ headless: true, proxy: PROXY });
  const context = await browser.newContext({
    proxy: PROXY,
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  });
  const page = await context.newPage();

  // Verify proxy
  await page.goto("https://api.ipify.org?format=json", { waitUntil: "domcontentloaded", timeout: 15000 });
  console.log(`Proxy: ${await page.evaluate(() => document.body.innerText)}`);

  const links = await getRecipeLinks(page);

  console.log(`\nScraping ${links.length} recipes...\n`);
  const recipes: Recipe[] = [];
  const errors: { url: string; error: string }[] = [];

  for (let i = 0; i < links.length; i++) {
    const url = links[i];
    console.log(`[${i + 1}/${links.length}] ${url}`);
    try {
      const recipe = await scrapeRecipe(page, url);
      recipes.push(recipe);
      console.log(`  ✓ ${recipe.title} | ${recipe.difficulty} | ${recipe.ingredients.length} ingredients`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  ✗ ${msg}`);
      errors.push({ url, error: msg });
    }
    await delay(DELAY_MS);
  }

  await browser.close();

  const outputPath = join(OUTPUT_DIR, "dinner-most-popular.json");
  writeFileSync(
    outputPath,
    JSON.stringify({ mealType: "Dinner", sortBy: "Most popular", scrapedAt: new Date().toISOString(), total: recipes.length, recipes }, null, 2),
    "utf-8"
  );

  if (errors.length) {
    writeFileSync(join(OUTPUT_DIR, "dinner-most-popular-errors.json"), JSON.stringify(errors, null, 2), "utf-8");
  }

  console.log(`\nDone! ${recipes.length} recipes → ${outputPath}`);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
