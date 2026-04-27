const { chromium } = require("playwright");

const sleep = ms => new Promise(r => setTimeout(r, ms));
const gotoOpts = { waitUntil: "load", timeout: 60_000 };

/** Some Shopify stores use “Blockify”-style IP/automation blockers that redirect to google.com if `navigator.webdriver` is set. */
async function attachCrawlerEvasion(context) {
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
}

/**
 * First same-site link to /products/ (any locale prefix in path).
 * Rejects other hosts so Google Shopping etc. (still containing "/products/") is never followed.
 * www vs non-www: normalised so the primary domain redirect still matches in-DOM links.
 */
async function firstProductUrlOnPage(page) {
  return page.evaluate(() => {
    const origin = window.location.origin;
    const pageHost = new URL(origin).hostname;
    const norm = h => h.replace(/^www\./, "").toLowerCase();
    const isOurSite = u => norm(u.hostname) === norm(pageHost);

    for (const a of document.querySelectorAll("a[href]")) {
      const raw = a.getAttribute("href");
      if (!raw || raw === "#" || raw.startsWith("javascript:") || raw.startsWith("mailto:") || raw.startsWith("tel:")) {
        continue;
      }
      let u;
      try {
        u = new URL(raw, origin);
      } catch (e) {
        continue;
      }
      if (!isOurSite(u)) continue;
      if (u.pathname.includes("/products/")) return u.href;
    }
    return null;
  });
}

/** First same-site link to a collection listing (not a product URL). */
async function firstCollectionUrlOnPage(page) {
  return page.evaluate(() => {
    const origin = window.location.origin;
    const pageHost = new URL(origin).hostname;
    const norm = h => h.replace(/^www\./, "").toLowerCase();
    const isOurSite = u => norm(u.hostname) === norm(pageHost);

    for (const a of document.querySelectorAll("a[href]")) {
      const raw = a.getAttribute("href");
      if (!raw || raw === "#" || raw.startsWith("javascript:") || raw.startsWith("mailto:") || raw.startsWith("tel:")) {
        continue;
      }
      let u;
      try {
        u = new URL(raw, origin);
      } catch (e) {
        continue;
      }
      if (!isOurSite(u)) continue;
      if (u.pathname.includes("/products/")) continue;
      if (u.pathname.includes("/collections/")) return u.href;
    }
    return null;
  });
}

function extractPdpInPage() {
  function textSnap(el) {
    if (!el) return null;
    const c = window.getComputedStyle(el);
    return {
      text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 200),
      color: c.color,
      background: c.backgroundColor,
      backgroundImage: c.backgroundImage,
      fontFamily: c.fontFamily,
      fontSize: c.fontSize,
      fontStyle: c.fontStyle,
      fontWeight: c.fontWeight,
      lineHeight: c.lineHeight,
      letterSpacing: c.letterSpacing,
      textAlign: c.textAlign,
      textTransform: c.textTransform,
      textDecoration: c.textDecoration,
      margin: c.margin,
      padding: c.padding,
    };
  }

  function getMainPdpBlock() {
    const main = document.querySelector(
      '[id^="shopify-section"][id*="main"]'
    );
    if (main) return main;
    return document.querySelector(
      '[id^="shopify-section"][id*="product"]'
    );
  }

  function atcSnap(el) {
    if (!el) return null;
    const s = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      text: (el.innerText || el.value || "").trim(),
      disabled: !!el.disabled || el.getAttribute("aria-disabled") === "true",
      color: s.color,
      background: s.backgroundColor,
      fontFamily: s.fontFamily,
      fontSize: s.fontSize,
      fontStyle: s.fontStyle,
      fontWeight: s.fontWeight,
      lineHeight: s.lineHeight,
      letterSpacing: s.letterSpacing,
      textTransform: s.textTransform,
      textDecoration: s.textDecoration,
      padding: s.padding,
      margin: s.margin,
      border: s.border,
      borderRadius: s.borderRadius,
      boxShadow: s.boxShadow,
      outline: s.outline,
      minWidth: rect.width ? Math.round(rect.width) + "px" : undefined,
      minHeight: rect.height ? Math.round(rect.height) + "px" : undefined,
    };
  }

  const main = getMainPdpBlock();
  if (!main) {
    return {
      mainBlock: null,
      form: null,
      productArea: null,
      price: null,
      title: null,
      atc: null,
    };
  }

  const cMain = window.getComputedStyle(main);
  const productAreaStyle = {
    background: cMain.backgroundColor,
    backgroundImage: cMain.backgroundImage,
    color: cMain.color,
    fontFamily: cMain.fontFamily,
    padding: cMain.padding,
    borderRadius: cMain.borderRadius,
    border: cMain.border,
    boxShadow: cMain.boxShadow,
  };

  const titleEl = main.querySelector("h1");
  const title = titleEl ? textSnap(titleEl) : null;

  const priceEl = main.querySelector(
    ".price .money, span.money, .product__info-wrapper .price, [data-product-price]"
  );
  const price = priceEl ? textSnap(priceEl) : null;

  const form = main.querySelector('form[action*="/cart/add"]');
  let atcEl = form
    ? form.querySelector("button[type='submit'], input[type='submit']")
    : null;
  if (!atcEl) {
    atcEl = main.querySelector("button[type='submit']");
  }
  const atc = atcEl ? atcSnap(atcEl) : null;

  return {
    mainBlock: true,
    form: form
      ? { action: form.action, found: true }
      : { found: false, action: null },
    productArea: productAreaStyle,
    price,
    title,
    atc,
  };
}

async function extractPdpPage(page) {
  return page.evaluate(extractPdpInPage);
}

async function runCrawler(shopUrl) {
  const normalized = String(shopUrl || "")
    .trim()
    .replace(/\/$/, "");
  if (!normalized) {
    return {
      ok: false,
      error: "Empty shopUrl",
      shopUrl: null,
      pdpUrl: null,
      pdp: null,
      atc: null,
    };
  }

  const browser = await chromium.launch({
    headless: process.env.CRAWLER_HEADLESS === "1",
    args: ["--disable-blink-features=AutomationControlled"],
  });

  try {
    const context = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      viewport: { width: 1280, height: 800 },
    });
    await attachCrawlerEvasion(context);

    const page = await context.newPage();
    await page.goto(normalized, gotoOpts);
    const landed = page.url();
    if (/google\./.test(landed)) {
      return {
        ok: false,
        error: "Landed on Google — this store’s bot/IP guard blocked automation. If this persists, try a residential network or a non-headless run with a normal Chrome profile.",
        shopUrl: normalized,
        pdpUrl: null,
        pdp: null,
        atc: null,
        landedOn: landed,
      };
    }
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await sleep(200);

    let pdpUrl = await firstProductUrlOnPage(page);
    let collectionFallbackUrl = null;

    if (!pdpUrl) {
      const collectionUrl = await firstCollectionUrlOnPage(page);
      if (collectionUrl) {
        collectionFallbackUrl = collectionUrl;
        await page.goto(collectionUrl, gotoOpts);
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await sleep(200);
        pdpUrl = await firstProductUrlOnPage(page);
      }
    }

    if (!pdpUrl) {
      return {
        ok: true,
        shopUrl: normalized,
        pdpUrl: null,
        pdp: null,
        atc: null,
        collectionFallbackUrl,
        note: collectionFallbackUrl
          ? "No product link on home or on the collection page we opened."
          : "No product or /collections/ link on the first page.",
      };
    }
    await page.goto(pdpUrl, gotoOpts);
    const raw = await extractPdpPage(page);
    if (!raw.mainBlock) {
      return {
        ok: true,
        shopUrl: normalized,
        pdpUrl: page.url(),
        pdp: null,
        atc: null,
        note: "No [id^=shopify-section][id*=main] found.",
        ...(collectionFallbackUrl ? { collectionFallbackUrl } : {}),
      };
    }

    const pdp = {
      form: raw.form,
      productArea: raw.productArea,
      price: raw.price,
      title: raw.title,
    };
    const atc = raw.atc
      ? { atcStyles: { ...raw.atc } }
      : { atcStyles: null };

    return {
      ok: true,
      shopUrl: normalized,
      pdpUrl: page.url(),
      pdp,
      atc,
      ...(collectionFallbackUrl ? { collectionFallbackUrl } : {}),
    };
  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  const u = process.argv[2] || "https://bm11uy-eh.myshopify.com";
  runCrawler(u).then(d => console.log(JSON.stringify(d, null, 2)));
}

module.exports = { runCrawler, extractPdpPage };
