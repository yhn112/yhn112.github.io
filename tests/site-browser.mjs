import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Builder, By, Key, logging, until } from "selenium-webdriver";
import chrome from "selenium-webdriver/chrome.js";

const base = process.env.SITE_URL?.replace(/\/$/, "");
assert(base, "SITE_URL must point to the CI artifact server");
const baseOrigin = new URL(base).origin;
const options = new chrome.Options().addArguments("--headless=new", "--no-sandbox", "--disable-dev-shm-usage");
options.setChromeBinaryPath(process.env.CHROME_PATH);
options.setPageLoadStrategy("eager");
const logPreferences = new logging.Preferences();
logPreferences.setLevel(logging.Type.BROWSER, logging.Level.ALL);
options.setLoggingPrefs(logPreferences);
const service = new chrome.ServiceBuilder(process.env.CHROMEDRIVER_PATH);
const driver = await new Builder().forBrowser("chrome").setChromeOptions(options).setChromeService(service).build();
const sections = ["/", "/publications/", "/cv/", "/teaching/", "/repositories/", "/news/", "/contact/", "/privacy/"];
const axeSource = await readFile("node_modules/axe-core/axe.min.js", "utf8");
const checkedAssets = new Set();
await mkdir("test-results", { recursive: true });

async function collectionRoutes(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const routes = [];
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) routes.push(...(await collectionRoutes(file)));
    else if (file.endsWith(".html")) routes.push("/" + path.relative("_site", file).replace(/index\.html$/, ""));
  }
  return routes.sort();
}

async function setViewport(width) {
  await driver.sendDevToolsCommand("Emulation.setDeviceMetricsOverride", {
    width,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: width < 576,
  });
}

async function assertNoJsErrors(context) {
  const errors = (await driver.manage().logs().get(logging.Type.BROWSER)).filter((entry) =>
    /Uncaught|SyntaxError|ReferenceError|TypeError/.test(entry.message)
  );
  assert.equal(errors.length, 0, `JavaScript errors on ${context}: ${JSON.stringify(errors)}`);
}

async function checkPage(route, theme, width, { screenshot = false, runAxe = false } = {}) {
  await driver.get(base + route);
  await driver.wait(async () => (await driver.executeScript("return document.documentElement.dataset.theme")) === theme, 10000);
  const data = await driver.executeScript(() => ({
    assets: [...document.querySelectorAll('script[src], link[rel="stylesheet"]')].map((node) => ({
      url: node.src || node.href,
      integrity: node.integrity,
    })),
    emptyAssets: document.querySelectorAll('script[src=""], link[href=""]').length,
    overflow: document.documentElement.scrollWidth > window.innerWidth,
    heading: document.querySelector("h1")?.textContent.trim(),
    navbar: {
      top: document.querySelector("#navbar").getBoundingClientRect().top,
      width: document.querySelector("#navbar").getBoundingClientRect().width,
      viewport: document.documentElement.clientWidth,
    },
  }));
  assert(data.heading, `Missing page heading: ${route}`);
  assert.equal(data.emptyAssets, 0, `Script or stylesheet with an empty URL: ${route}`);
  assert(!data.overflow, `Horizontal overflow at ${width}px: ${route}`);
  assert(
    Math.abs(data.navbar.top) < 1 && Math.abs(data.navbar.width - data.navbar.viewport) < 1,
    `Fixed navbar does not span the viewport: ${route}, ${JSON.stringify(data.navbar)}`
  );
  for (const { url, integrity } of data.assets) {
    if (!url.startsWith(base + "/") || checkedAssets.has(url)) continue;
    const resource = await fetch(url);
    const bytes = Buffer.from(await resource.arrayBuffer());
    assert.equal(resource.status, 200, `Missing asset: ${url}`);
    if (integrity) {
      const valid = integrity.split(/\s+/).some((token) => {
        const [algorithm, digest] = token.split("-");
        return createHash(algorithm).update(bytes).digest("base64") === digest;
      });
      assert(valid, `Browser asset integrity mismatch: ${url}`);
    }
    checkedAssets.add(url);
  }
  await driver.wait(
    () =>
      driver.executeScript(() =>
        [...document.images].filter((img) => img.src.startsWith(location.origin)).every((img) => img.complete && img.naturalWidth > 0)
      ),
    15000,
    `Broken local image: ${route}`
  );
  await assertNoJsErrors(`${route} (${theme}, ${width}px)`);
  if (runAxe) {
    await driver.executeScript(`if (!window.axe) { ${axeSource} }`);
    const axeResults = await driver.executeAsyncScript(`
      const done = arguments[arguments.length - 1];
      window.axe
        .run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } })
        .then((results) => done({ violations: results.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help })) }))
        .catch((error) => done({ error: String(error) }));
    `);
    assert(!axeResults.error, `Axe error on ${route} (${theme}): ${axeResults.error}`);
    assert.equal(axeResults.violations.length, 0, `Axe violations on ${route} (${theme}, ${width}px): ${JSON.stringify(axeResults.violations)}`);
  }
  if (screenshot) {
    const name = `${route.replaceAll("/", "_") || "home"}-${theme}-${width}.png`;
    await writeFile(path.join("test-results", name), await driver.takeScreenshot(), "base64");
  }
  console.log(`PASS: ${route} (${theme}, ${width}px)`);
}

async function checkHomeDesktopInteractions() {
  const hasPrivacyLink = await driver.executeScript(() => !!document.querySelector('footer a[href="/privacy/"]'));
  assert(hasPrivacyLink, "Missing privacy footer link on /");
  await driver.wait(
    () => driver.executeScript(() => [...document.fonts].some((font) => /font\s*awesome/i.test(font.family) && font.status === "loaded")),
    10000,
    "The icon font did not load"
  );
  await driver.findElement(By.id("light-toggle")).click();
  await driver.wait(
    async () => await driver.executeScript(() => localStorage.getItem("theme") !== "light" && document.documentElement.dataset.theme !== "light"),
    5000,
    "Theme toggle did not switch away from light theme"
  );
  await driver.executeScript("setThemeSetting('light')");
  await driver.wait(async () => (await driver.executeScript("return document.documentElement.dataset.theme")) === "light", 5000);
  await assertNoJsErrors("/ desktop interactions");
}

async function checkHomeMobileInteractions() {
  const mobileToggle = await driver.findElement(By.css("[data-nav-toggle]"));
  const navbarNav = await driver.findElement(By.id("navbarNav"));
  await mobileToggle.click();
  await driver.wait(until.elementIsVisible(navbarNav), 5000);
  await driver.findElement(By.id("light-toggle")).click();
  await driver.wait(async () => (await driver.executeScript("return localStorage.getItem('theme')")) !== "light", 5000);
  await driver.executeScript("setThemeSetting('light')");
  await mobileToggle.click();
  await driver.wait(until.elementIsNotVisible(navbarNav), 5000);
  await assertNoJsErrors("/ mobile interactions");
}

async function checkPublicationsInteractions() {
  const state = await driver.executeScript(() => {
    const items = [...document.querySelectorAll("ol.bibliography > li")];
    const texts = items.map((node) => node.textContent.toLowerCase());
    const titles = items.map((node) => node.querySelector(".title")?.textContent.trim() || "").filter(Boolean);
    const candidates = [...titles.flatMap((title) => title.match(/[a-z0-9]{4,}/gi) || []), ...titles];
    const query = candidates.find((candidate) => {
      const needle = candidate.toLowerCase();
      const matches = texts.filter((text) => text.includes(needle)).length;
      return matches >= 1 && matches < items.length;
    });
    const anchorId = items.map((node) => node.querySelector("[id]")?.id).find(Boolean);
    return { count: items.length, query, anchorId };
  });
  assert(state.count > 1, `Expected multiple publications on /publications/, found ${state.count}`);
  assert(state.query, "Could not derive a narrowing search query from /publications/");
  assert(state.anchorId, "Could not find a publication anchor id on /publications/");

  await driver.get(`${base}/publications/#${state.anchorId}`);
  const anchorState = await driver.executeScript(
    (id) => ({
      query: document.getElementById("bibsearch")?.value,
      visibleCount: [...document.querySelectorAll("ol.bibliography > li")].filter((node) => node.getClientRects().length).length,
      hasTarget: !!document.getElementById(id),
    }),
    state.anchorId
  );
  assert.equal(anchorState.query, "", "Publication anchor hash should not populate the search input");
  assert(anchorState.hasTarget, `Publication anchor target #${state.anchorId} is missing`);
  assert.equal(anchorState.visibleCount, state.count, "Publication anchor hash should not filter out other publications");

  await driver.get(`${base}/publications/`);

  const search = await driver.findElement(By.id("bibsearch"));
  const needle = state.query.toLowerCase();
  await search.sendKeys(state.query);
  await driver.wait(
    async () => {
      const visible = await driver.executeScript(() =>
        [...document.querySelectorAll("ol.bibliography > li")]
          .filter((node) => node.getClientRects().length)
          .map((node) => node.textContent.toLowerCase())
      );
      return visible.length >= 1 && visible.length < state.count && visible.every((text) => text.includes(needle));
    },
    5000,
    `Publication filtering did not narrow results for "${state.query}"`
  );

  await search.sendKeys(Key.BACK_SPACE.repeat([...state.query].length));
  await driver.wait(
    async () => {
      const visibleCount = await driver.executeScript(
        () => [...document.querySelectorAll("ol.bibliography > li")].filter((node) => node.getClientRects().length).length
      );
      return visibleCount === state.count;
    },
    5000,
    "Clearing publication search did not restore the full publication list"
  );

  const publication = await driver.findElement(By.css("ol.bibliography > li:has(a.bibtex)"));
  const bibButton = await publication.findElement(By.css("a.bibtex"));
  const bibPanel = await publication.findElement(By.css("div.bibtex"));
  await bibButton.click();
  await driver.wait(until.elementIsVisible(bibPanel), 5000);
  assert.equal(await bibPanel.findElement(By.css("pre")).getAttribute("tabindex"), "0", "BibTeX code is not keyboard-scrollable");
  await bibButton.click();
  await driver.wait(until.elementIsNotVisible(bibPanel), 5000);
  await assertNoJsErrors("/publications/ interactions");
}

async function checkCvInteractions() {
  await driver.wait(
    () => driver.executeScript(() => !!window.tocbot && document.querySelectorAll("#toc-sidebar .toc-link").length > 0),
    10000,
    "tocbot did not build the CV table of contents"
  );
  const toc = await driver.executeScript(() => ({
    links: document.querySelectorAll("#toc-sidebar .toc-link").length,
    sections: document.querySelectorAll("main h2:not([data-toc-skip])").length,
  }));
  assert(toc.sections > 0, "CV has no rendered sections");
  assert.equal(toc.links, toc.sections, `CV table of contents should list only sections: ${JSON.stringify(toc)}`);

  const download = await driver.findElement(By.css('a[aria-label="Download CV as PDF"]'));
  const href = await download.getAttribute("href");
  const pdfUrl = new URL(href, base);
  assert.equal(pdfUrl.origin, baseOrigin, `CV PDF link is not same-origin: ${href}`);
  assert(pdfUrl.pathname.endsWith(".pdf"), `CV PDF link does not point to a PDF: ${href}`);

  const pdf = await fetch(pdfUrl);
  assert.equal(pdf.status, 200, `Missing CV PDF: ${pdfUrl}`);
  const bytes = Buffer.from(await pdf.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString(), "%PDF-", "CV PDF does not start with a PDF header");
  const artifactPath = path.join("_site", decodeURIComponent(pdfUrl.pathname).replace(/^\/+/, ""));
  assert(bytes.equals(await readFile(artifactPath)), "Served PDF differs from the production artifact");
  await assertNoJsErrors("/cv/ interactions");
}

try {
  const teaching = await collectionRoutes("_site/teachings");
  const news = await collectionRoutes("_site/news");
  const teachingSources = (await readdir("_teachings")).filter((file) => file.endsWith(".md"));
  assert.equal(teaching.length, teachingSources.length, "A teaching page was lost");
  assert.deepEqual(news, ["/news/"], "Inline news should emit only /news/ index");

  for (const route of [...new Set([...sections, ...teaching, ...news, "/404.html"])]) {
    const response = await fetch(base + route);
    await response.arrayBuffer();
    assert.equal(response.status, 200, `Missing route: ${route}`);
  }

  // Desktop light: all main sections (with axe-core WCAG checks), one representative course page, 404, and interactive flows.
  await setViewport(1440);
  await driver.get(base + "/");
  await driver.executeScript("localStorage.setItem('theme', 'light')");
  const desktopLightRoutes = [...sections, ...(teaching[0] ? [teaching[0]] : []), "/404.html"];
  for (const route of desktopLightRoutes) {
    const isSection = sections.includes(route);
    await checkPage(route, "light", 1440, { screenshot: isSection, runAxe: isSection });
    if (route === "/") await checkHomeDesktopInteractions();
    if (route === "/publications/") await checkPublicationsInteractions();
    if (route === "/cv/") await checkCvInteractions();
  }

  // Mobile light: every main section for responsive layout/overflow plus mobile nav toggle.
  await setViewport(390);
  for (const route of sections) {
    await checkPage(route, "light", 390, { screenshot: true });
    if (route === "/") await checkHomeMobileInteractions();
  }

  // Dark theme: all main sections on desktop (with axe-core WCAG contrast checks) and mobile homepage.
  await setViewport(1440);
  await driver.executeScript("localStorage.setItem('theme', 'dark')");
  for (const route of sections) {
    await checkPage(route, "dark", 1440, { screenshot: true, runAxe: true });
  }

  await setViewport(390);
  await checkPage("/", "dark", 390, { screenshot: true });
  console.log("PASS: PDF download and browser interactions");
} catch (error) {
  await writeFile("test-results/failure.png", await driver.takeScreenshot(), "base64");
  throw error;
} finally {
  await driver.quit();
}
