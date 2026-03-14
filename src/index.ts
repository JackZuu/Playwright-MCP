import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { chromium, Browser, BrowserContext, Page } from "playwright";

// Proxy configuration
const PROXY = {
  server: "http://130.117.139.211:6014",
  username: "smart-gox8m7lzee6d",
  password: "V3YFevPgkpcEPvXF",
};

// Singleton browser state
let browser: Browser | null = null;
let context: BrowserContext | null = null;
let page: Page | null = null;

async function ensureBrowser() {
  if (!browser) {
    browser = await chromium.launch({ headless: true, proxy: PROXY });
  }
  if (!context) {
    context = await browser.newContext({ proxy: PROXY });
  }
  if (!page || page.isClosed()) {
    page = await context.newPage();
  }
  return page;
}

async function closeBrowser() {
  if (browser) {
    await browser.close();
    browser = null;
    context = null;
    page = null;
  }
}

const server = new McpServer({
  name: "playwright-mcp",
  version: "1.0.0",
});

// --- Tool: navigate ---
server.tool(
  "navigate",
  "Navigate the browser to a URL",
  { url: z.string().url().describe("The URL to navigate to") },
  async ({ url }) => {
    const p = await ensureBrowser();
    await p.goto(url, { waitUntil: "domcontentloaded" });
    const title = await p.title();
    return {
      content: [{ type: "text", text: `Navigated to ${url}\nPage title: ${title}` }],
    };
  }
);

// --- Tool: screenshot ---
server.tool(
  "screenshot",
  "Take a screenshot of the current page",
  {
    fullPage: z.boolean().optional().default(false).describe("Capture full page (default: false)"),
  },
  async ({ fullPage }) => {
    const p = await ensureBrowser();
    const buffer = await p.screenshot({ fullPage });
    const base64 = buffer.toString("base64");
    return {
      content: [{ type: "image", data: base64, mimeType: "image/png" }],
    };
  }
);

// --- Tool: get_text ---
server.tool(
  "get_text",
  "Get the visible text content of the current page or a specific element",
  {
    selector: z
      .string()
      .optional()
      .describe("CSS selector to target a specific element (omit for full page)"),
  },
  async ({ selector }) => {
    const p = await ensureBrowser();
    let text: string;
    if (selector) {
      text = await p.locator(selector).innerText();
    } else {
      text = await p.evaluate(() => document.body.innerText);
    }
    return { content: [{ type: "text", text }] };
  }
);

// --- Tool: click ---
server.tool(
  "click",
  "Click an element on the page",
  { selector: z.string().describe("CSS selector of the element to click") },
  async ({ selector }) => {
    const p = await ensureBrowser();
    await p.locator(selector).click();
    return { content: [{ type: "text", text: `Clicked element: ${selector}` }] };
  }
);

// --- Tool: fill ---
server.tool(
  "fill",
  "Fill a form field with a value",
  {
    selector: z.string().describe("CSS selector of the input element"),
    value: z.string().describe("Value to type into the field"),
  },
  async ({ selector, value }) => {
    const p = await ensureBrowser();
    await p.locator(selector).fill(value);
    return { content: [{ type: "text", text: `Filled "${selector}" with value` }] };
  }
);

// --- Tool: evaluate ---
server.tool(
  "evaluate",
  "Execute JavaScript in the browser and return the result",
  { script: z.string().describe("JavaScript code to execute in the page context") },
  async ({ script }) => {
    const p = await ensureBrowser();
    const result = await p.evaluate(script);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  }
);

// --- Tool: get_url ---
server.tool(
  "get_url",
  "Get the current page URL",
  {},
  async () => {
    const p = await ensureBrowser();
    return { content: [{ type: "text", text: p.url() }] };
  }
);

// --- Tool: go_back ---
server.tool(
  "go_back",
  "Navigate back in browser history",
  {},
  async () => {
    const p = await ensureBrowser();
    await p.goBack();
    return { content: [{ type: "text", text: `Navigated back to: ${p.url()}` }] };
  }
);

// --- Tool: go_forward ---
server.tool(
  "go_forward",
  "Navigate forward in browser history",
  {},
  async () => {
    const p = await ensureBrowser();
    await p.goForward();
    return { content: [{ type: "text", text: `Navigated forward to: ${p.url()}` }] };
  }
);

// --- Tool: close_browser ---
server.tool(
  "close_browser",
  "Close the browser and clean up resources",
  {},
  async () => {
    await closeBrowser();
    return { content: [{ type: "text", text: "Browser closed." }] };
  }
);

// Start the server
const transport = new StdioServerTransport();
await server.connect(transport);

process.on("exit", closeBrowser);
process.on("SIGINT", async () => {
  await closeBrowser();
  process.exit(0);
});
