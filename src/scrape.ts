import { chromium } from "playwright";
import { writeFileSync, mkdirSync } from "fs";
import { join } from "path";

const PROXY = {
  server: "http://130.117.139.211:6014",
  username: "smart-gox8m7lzee6d",
  password: "V3YFevPgkpcEPvXF",
};

const BASE_URL = "https://www.bbcgoodfood.com";
const COLLECTION_URL = `${BASE_URL}/recipes/collection/march-recipes`;
const PAGES_TO_SCRAPE = 3;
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

async function scrapeRecipeLinks(page: any, url: string): Promise<string[]> {
  console.log(`  Fetching collection page: ${url}`);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await delay(1000);

  const links = await page.evaluate(({ base }: { base: string }) => {
    const anchors = Array.from(document.querySelectorAll("a[href]")) as HTMLAnchorElement[];
    const seen = new Set<string>();
    const results: string[] = [];

    for (const a of anchors) {
      const href = a.href;
      // BBC Good Food recipe URLs: /recipes/<slug> but NOT /recipes/collection/...
      if (
        href.includes("/recipes/") &&
        !href.includes("/collection/") &&
        !href.includes("/category/") &&
        !href.includes("?") &&
        href.startsWith(base)
      ) {
        const clean = href.split("#")[0].replace(/\/$/, "");
        if (!seen.has(clean)) {
          seen.add(clean);
          results.push(clean);
        }
      }
    }
    return results;
  }, { base: BASE_URL });

  console.log(`  Found ${links.length} recipe links`);
  return links;
}

async function getNextPageUrl(page: any, currentPage: number): Promise<string | null> {
  const next = currentPage + 1;
  return await page.evaluate(
    ({ next }: { next: number }) => {
      // Try rel="next" link
      const relNext = document.querySelector<HTMLAnchorElement>('a[rel="next"]');
      if (relNext) return relNext.href;

      // Try numbered pagination
      const pageLinks = Array.from(
        document.querySelectorAll("a[href]")
      ) as HTMLAnchorElement[];
      for (const a of pageLinks) {
        if (a.href.includes(`page=${next}`) || a.href.endsWith(`/${next}`)) {
          return a.href;
        }
      }

      return null;
    },
    { next }
  );
}

async function scrapeRecipe(page: any, url: string): Promise<Recipe> {
  await page.goto(url, { waitUntil: "networkidle", timeout: 30000 });

  // Scroll to trigger any remaining lazy-load
  await page.evaluate(() => window.scrollTo(0, 400));
  await delay(500);

  const data = await page.evaluate(() => {
    function text(sel: string, root: Document | Element = document): string {
      return root.querySelector(sel)?.textContent?.trim() ?? "";
    }
    function texts(sel: string, root: Document | Element = document): string[] {
      return Array.from(root.querySelectorAll(sel)).map(
        (el) => el.textContent?.trim() ?? ""
      ).filter(Boolean);
    }

    // Title
    const title =
      text("h1") ||
      text('[class*="heading"]') ||
      text('[class*="title"]') ||
      document.title.split("|")[0].trim();

    // Description / intro
    const description =
      text('[class*="description"]') ||
      text('[class*="intro"]') ||
      text('[class*="standfirst"]') ||
      text("article p") ||
      "";

    // --- Hero image ---
    // BBC Good Food lazy-loads images; real URL lives in data-src or srcset.
    // Images are served from images.immediate.co.uk — use that to filter out
    // logos, icons, and placeholder blobs.
    function bestSrcFromSrcset(srcset: string): string {
      // srcset entries: "<url> <width>w, ..." — pick the widest one
      const entries = srcset.split(",").map((s) => {
        const parts = s.trim().split(/\s+/);
        return { url: parts[0], w: parseInt(parts[1] ?? "0", 10) || 0 };
      });
      entries.sort((a, b) => b.w - a.w);
      return entries[0]?.url ?? "";
    }

    function isRecipeImage(src: string): boolean {
      return (
        src.includes("immediate.co.uk") &&
        !src.includes("logo") &&
        !src.includes("icon") &&
        !src.includes("avatar") &&
        src.length > 40
      );
    }

    let imageUrl = "";

    // 1. JSON-LD image (most reliable, comes before DOM scan)
    // (will be set below in the JSON-LD block, hoisted here as empty)

    // 2. <picture> / <img> with data-src pointing to immediate.co.uk
    if (!imageUrl) {
      const imgs = Array.from(document.querySelectorAll("img")) as HTMLImageElement[];
      for (const img of imgs) {
        const dataSrc = img.getAttribute("data-src") ?? "";
        const srcset = img.getAttribute("srcset") ?? img.getAttribute("data-srcset") ?? "";
        const src = img.src ?? "";

        if (dataSrc && isRecipeImage(dataSrc)) { imageUrl = dataSrc; break; }
        if (srcset) {
          const best = bestSrcFromSrcset(srcset);
          if (isRecipeImage(best)) { imageUrl = best; break; }
        }
        if (src && isRecipeImage(src)) { imageUrl = src; break; }
      }
    }

    // Timing / servings — BBC Good Food uses <ul> with icons or specific class names
    function findStat(keywords: string[]): string {
      const candidates = Array.from(
        document.querySelectorAll(
          '[class*="stat"], [class*="time"], [class*="cook"], [class*="prep"], [class*="serves"], [class*="yield"], li, dt, dd'
        )
      );
      for (const el of candidates) {
        const t = el.textContent?.toLowerCase() ?? "";
        if (keywords.some((k) => t.includes(k))) {
          const next = (el as HTMLElement).nextElementSibling;
          if (next) return next.textContent?.trim() ?? "";
          return el.textContent?.trim() ?? "";
        }
      }
      return "";
    }

    // Difficulty — BBC Good Food renders this as a plain <strong> with no class.
    // Scan all leaf elements and exact-match against known difficulty labels.
    const DIFFICULTY_LABELS = ["easy", "more effort", "a challenge", "showing off"];
    function findDifficulty(): string {
      const candidates = Array.from(
        document.querySelectorAll(
          'strong, [class*="difficulty"], [class*="level"], [class*="skill"], span, li, p'
        )
      ) as HTMLElement[];
      for (const el of candidates) {
        const t = (el.textContent ?? "").trim().toLowerCase();
        if (DIFFICULTY_LABELS.includes(t)) {
          return el.textContent?.trim() ?? "";
        }
      }
      return "";
    }

    // Try JSON-LD first (most reliable)
    let prepTime = "";
    let cookTime = "";
    let totalTime = "";
    let servings = "";
    let difficulty = "";
    let ingredients: string[] = [];
    let method: string[] = [];
    let nutrition: Record<string, string> = {};
    let tags: string[] = [];

    const jsonLdScripts = Array.from(
      document.querySelectorAll('script[type="application/ld+json"]')
    );
    for (const script of jsonLdScripts) {
      try {
        const parsed = JSON.parse(script.textContent ?? "");
        const recipes = Array.isArray(parsed) ? parsed : [parsed];
        for (const obj of recipes) {
          if (obj["@type"] === "Recipe" || (Array.isArray(obj["@type"]) && obj["@type"].includes("Recipe"))) {
            prepTime = obj.prepTime ?? "";
            cookTime = obj.cookTime ?? "";
            totalTime = obj.totalTime ?? "";
            servings = String(obj.recipeYield ?? "");
            // JSON-LD image — prefer highest-res URL from array
            if (!imageUrl) {
              const ldImg = obj.image;
              if (typeof ldImg === "string") imageUrl = ldImg;
              else if (Array.isArray(ldImg)) imageUrl = ldImg[ldImg.length - 1] ?? "";
              else if (ldImg?.url) imageUrl = ldImg.url;
            }
            ingredients = Array.isArray(obj.recipeIngredient) ? obj.recipeIngredient : [];
            if (Array.isArray(obj.recipeInstructions)) {
              method = obj.recipeInstructions.map((step: any) =>
                typeof step === "string" ? step : step.text ?? ""
              );
            }
            if (obj.nutrition) {
              nutrition = Object.fromEntries(
                Object.entries(obj.nutrition).filter(([k]) => k !== "@type")
              ) as Record<string, string>;
            }
            if (Array.isArray(obj.keywords)) {
              tags = obj.keywords;
            } else if (typeof obj.keywords === "string") {
              tags = obj.keywords.split(",").map((t: string) => t.trim());
            }
          }
        }
      } catch {
        // continue
      }
    }

    // Fallback DOM selectors if JSON-LD was empty
    if (!ingredients.length) {
      ingredients = texts(
        '[class*="ingredient"] li, [class*="ingredients"] li, [data-ingredient-name]'
      );
    }
    if (!method.length) {
      method = texts(
        '[class*="method"] li, [class*="method"] p, [class*="step"] p, [class*="instructions"] li'
      );
    }
    if (!prepTime) prepTime = findStat(["prep time", "preparation"]);
    if (!cookTime) cookTime = findStat(["cook time", "cooking time"]);
    if (!servings) servings = findStat(["serves", "servings", "yield"]);

    // Tags fallback
    if (!tags.length) {
      tags = texts(
        '[class*="tag"] a, [class*="keyword"] a, [class*="category"] a, [rel="tag"]'
      );
    }

    // Difficulty fallback — keyword-matched to avoid grabbing nav/menu text
    if (!difficulty) {
      difficulty = findDifficulty();
    }

    return {
      title,
      description,
      imageUrl,
      prepTime,
      cookTime,
      totalTime,
      servings,
      difficulty,
      ingredients,
      method,
      nutrition,
      tags,
    };
  });

  return {
    ...data,
    url,
    scrapedAt: new Date().toISOString(),
  };
}

async function main() {
  mkdirSync(OUTPUT_DIR, { recursive: true });

  const browser = await chromium.launch({ headless: true, proxy: PROXY });
  const context = await browser.newContext({
    proxy: PROXY,
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  });
  const page = await context.newPage();

  // Verify proxy is working
  console.log("Verifying proxy connection...");
  try {
    await page.goto("https://api.ipify.org?format=json", {
      waitUntil: "domcontentloaded",
      timeout: 15000,
    });
    const ipData = await page.evaluate(() => document.body.innerText);
    console.log(`Proxy IP check: ${ipData}`);
  } catch (e) {
    console.warn("Proxy check failed, continuing anyway:", e);
  }

  // Collect recipe links across pages
  const allLinks: string[] = [];
  let currentUrl: string | null = COLLECTION_URL;
  let pageNum = 1;

  console.log(`\nScraping collection — up to ${PAGES_TO_SCRAPE} pages...\n`);

  while (currentUrl && pageNum <= PAGES_TO_SCRAPE) {
    console.log(`Page ${pageNum}:`);
    const links = await scrapeRecipeLinks(page, currentUrl);
    for (const l of links) {
      if (!allLinks.includes(l)) allLinks.push(l);
    }

    if (pageNum < PAGES_TO_SCRAPE) {
      currentUrl = await getNextPageUrl(page, pageNum);
      if (currentUrl) {
        console.log(`  Next page URL: ${currentUrl}`);
      } else {
        console.log("  No next page found, stopping pagination.");
      }
    } else {
      currentUrl = null;
    }

    pageNum++;
    await delay(DELAY_MS);
  }

  console.log(`\nTotal unique recipe links found: ${allLinks.length}`);
  console.log("\nScraping individual recipes...\n");

  const recipes: Recipe[] = [];
  const errors: { url: string; error: string }[] = [];

  for (let i = 0; i < allLinks.length; i++) {
    const url = allLinks[i];
    console.log(`[${i + 1}/${allLinks.length}] ${url}`);
    try {
      const recipe = await scrapeRecipe(page, url);
      recipes.push(recipe);
      console.log(`  ✓ ${recipe.title} (${recipe.ingredients.length} ingredients, ${recipe.method.length} steps)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  ✗ Error: ${msg}`);
      errors.push({ url, error: msg });
    }
    await delay(DELAY_MS);
  }

  await browser.close();

  // Save results
  const outputPath = join(OUTPUT_DIR, "march-recipes.json");
  writeFileSync(
    outputPath,
    JSON.stringify({ scrapedAt: new Date().toISOString(), total: recipes.length, recipes }, null, 2),
    "utf-8"
  );

  if (errors.length) {
    const errPath = join(OUTPUT_DIR, "march-recipes-errors.json");
    writeFileSync(errPath, JSON.stringify(errors, null, 2), "utf-8");
    console.log(`\n${errors.length} errors saved to ${errPath}`);
  }

  console.log(`\nDone! ${recipes.length} recipes saved to ${outputPath}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
