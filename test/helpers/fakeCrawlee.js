// Offline stand-in for the parts of Crawlee's PlaywrightCrawler the scrapers use.
// Mirrors request-queue unique-key dedupe (already_present), retries, hooks and stop().
// Pages are served from in-memory fixtures; no network or browser is involved.

const BLOCKED_STATUS_CODES = [401, 403, 429];

const uniqueKeyFor = (url) => {
  const u = new URL(url);
  u.hash = "";
  const params = [...u.searchParams.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  );
  u.search = "";
  for (const [k, v] of params) u.searchParams.append(k, v);
  return u.toString().replace(/\/(\?|$)/, "$1");
};

// Fixture elements are keyed by a selector fragment; a CSS selector list matches
// a key when any comma-separated part contains it.
const matchElements = (elements, selector) => {
  const parts = String(selector)
    .split(",")
    .map((p) => p.trim());
  const out = [];
  for (const [key, els] of Object.entries(elements || {})) {
    if (parts.some((p) => p.includes(key))) out.push(...els);
  }
  return out;
};

const makeElement = (spec = {}) => ({
  textContent: spec.text ?? "",
  getAttribute: (name) => (spec.attrs || {})[name] ?? null,
  querySelector: () => null,
});

const createPage = (url, fixture = {}) => {
  const elements = {};
  for (const [key, specs] of Object.entries(fixture.elements || {})) {
    elements[key] = specs.map(makeElement);
  }
  const listeners = { response: [] };
  const find = (sel) => matchElements(elements, sel);

  const document = {
    body: { innerText: fixture.bodyText || "" },
    querySelector: (sel) => find(sel)[0] || null,
    querySelectorAll: (sel) => find(sel),
  };

  const inBrowser = (fn) => {
    const saved = {
      document: globalThis.document,
      location: globalThis.location,
      window: globalThis.window,
    };
    globalThis.document = document;
    globalThis.location = new URL(url);
    globalThis.window = fixture.window || {};
    try {
      return fn();
    } finally {
      Object.assign(globalThis, saved);
    }
  };

  const mainFrame = {};
  const page = {
    mainFrame: () => mainFrame,
    on: (event, cb) => (listeners[event] = listeners[event] || []).push(cb),
    emitDocumentResponse: (status, frame = mainFrame) => {
      const res = {
        status: () => status,
        url: () => url,
        frame: () => frame,
        request: () => ({ resourceType: () => "document" }),
      };
      for (const cb of listeners.response || []) cb(res);
      return res;
    },
    url: () => url,
    title: async () => fixture.title || "",
    setViewportSize: async () => {},
    goto: async () => page.emitDocumentResponse(fixture.status || 200),
    waitForSelector: async (sel) => {
      if (find(sel).length) return find(sel)[0];
      throw new Error(`fixture: no element for ${sel}`);
    },
    waitForFunction: async (fn, arg) => {
      if (inBrowser(() => fn(arg))) return true;
      throw new Error("fixture: waitForFunction condition false");
    },
    locator: (sel) => {
      const loc = {
        first: () => loc,
        count: async () => find(sel).length,
        click: async () => {},
      };
      return loc;
    },
    // Node-side ElementHandle: methods are async, unlike in-browser elements.
    $: async (sel) => {
      const el = find(sel)[0];
      if (!el) return null;
      return {
        textContent: async () => el.textContent,
        getAttribute: async (name) => el.getAttribute(name),
      };
    },
    $eval: async (sel, fn, arg) => {
      const el = find(sel)[0];
      if (!el) throw new Error(`fixture: no element for ${sel}`);
      return inBrowser(() => fn(el, arg));
    },
    $$eval: async (sel, fn, arg) => inBrowser(() => fn(find(sel), arg)),
    evaluate: async (fn, arg) => inBrowser(() => fn(arg)),
  };
  return page;
};

const state = { site: {}, log: null };

const resetLog = () => {
  state.log = { visited: [], alreadyPresent: [], enqueued: [], stopped: null };
  return state.log;
};

class PlaywrightCrawler {
  constructor(options = {}) {
    this.options = options;
    this.queue = [];
    this.keys = new Set();
    this.stopped = false;
    this.log = state.log || resetLog();
  }

  addRequest(req) {
    const r = typeof req === "string" ? { url: req } : req;
    const uniqueKey = uniqueKeyFor(r.url);
    if (this.keys.has(uniqueKey)) {
      this.log.alreadyPresent.push({ url: r.url, label: r.label });
      return { wasAlreadyPresent: true };
    }
    this.keys.add(uniqueKey);
    this.log.enqueued.push({ url: r.url, label: r.label });
    this.queue.push({
      url: r.url,
      uniqueKey,
      label: r.label,
      userData: { ...(r.userData || {}) },
      retryCount: 0,
      noRetry: false,
    });
    return { wasAlreadyPresent: false };
  }

  stop(message) {
    this.stopped = true;
    this.log.stopped = message || true;
  }

  async run(seeds = []) {
    for (const s of seeds) this.addRequest(s);
    const maxRetries = this.options.maxRequestRetries ?? 3;
    let finished = 0;
    let failed = 0;

    while (this.queue.length && !this.stopped) {
      const request = this.queue.shift();
      const fixture = state.site[request.url] || { status: 404 };
      const page = createPage(request.url, fixture);
      const context = { page, request };

      context.enqueueLinks = async ({ urls, selector, label, userData }) => {
        const list = urls
          ? urls
          : matchElements(fixture.elements, selector).map((el) =>
              new URL(el.attrs.href, request.url).toString(),
            );
        for (const u of list) {
          const item = typeof u === "string" ? { url: u } : u;
          this.addRequest({
            url: item.url,
            label: item.label || label,
            userData: { ...(userData || {}), ...(item.userData || {}) },
          });
        }
      };

      this.log.visited.push({ url: request.url, label: request.label });

      try {
        for (const hook of this.options.preNavigationHooks || []) {
          await hook(context, {});
        }
        // silentDocument: no page "response" event, so only Crawlee's
        // blocked-request error reports the status.
        const status = fixture.status || 200;
        context.response = fixture.silentDocument
          ? { status: () => status }
          : page.emitDocumentResponse(status);
        if (BLOCKED_STATUS_CODES.includes(status)) {
          throw new Error(`Request blocked - received ${status} status code.`);
        }
        if (fixture.hangUntilStopped) {
          await new Promise((resolve) => {
            const poll = () => (this.stopped ? resolve() : setImmediate(poll));
            poll();
          });
        }
        await this.options.requestHandler(context);
        finished += 1;
      } catch (error) {
        if (!request.noRetry && request.retryCount < maxRetries) {
          request.retryCount += 1;
          if (this.options.errorHandler)
            await this.options.errorHandler(context, error);
          if (!request.noRetry) this.queue.unshift(request);
          else {
            failed += 1;
            if (this.options.failedRequestHandler)
              await this.options.failedRequestHandler(context, error);
          }
        } else {
          failed += 1;
          if (this.options.failedRequestHandler)
            await this.options.failedRequestHandler(context, error);
        }
      }
    }

    return { requestsFinished: finished, requestsFailed: failed };
  }
}

const setSite = (site) => {
  state.site = site;
  return resetLog();
};

module.exports = { PlaywrightCrawler, setSite, uniqueKeyFor };
