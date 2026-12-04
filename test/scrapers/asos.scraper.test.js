const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const fakeCrawlee = require("../helpers/fakeCrawlee");
const { stubRequire } = require("../helpers/stubRequire");

const LIST_A = "https://www.asos.com/women/dresses/cat/?cid=8799";
const LIST_B = "https://www.asos.com/women/tops/cat/?cid=4169";
const pdp = (id) => `https://www.asos.com/brand/item/prd/${id}`;

const listingPage = (ids) => ({
  elements: {
    "listing-results-1": [{}],
    'li[id^="product-"]': ids.map(() => ({})),
    'a[href*="/prd/"]': ids.map((id) => ({ attrs: { href: `/brand/item/prd/${id}` } })),
  },
});

const detailPage = (id) => ({
  elements: { h1: [{ text: `ASOS item ${id}` }] },
  window: {
    __NEXT_DATA__: {
      product: {
        productId: Number(id),
        price: { current: { value: 25 }, previous: { value: 50 }, currency: "GBP" },
        images: [`https://images.asos-media.com/products/item/${id}-1`],
      },
    },
  },
});

let restore;
let runAsosCrawlWithOutcome;

before(() => {
  restore = stubRequire({ crawlee: fakeCrawlee });
  ({ runAsosCrawlWithOutcome } = require("../../server/scrappers/asos.scraper"));
});

after(() => restore());

const quietly = async (fn) => {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, { log, error });
  }
};

test("ASOS stops on an explicit 403 document without retrying or visiting other seeds", async () => {
  const log = fakeCrawlee.setSite({
    [LIST_A]: { status: 403 },
    [LIST_B]: listingPage(["111111111"]),
  });

  const { products, outcome } = await quietly(() =>
    runAsosCrawlWithOutcome({ startUrls: [LIST_A, LIST_B] }),
  );

  assert.deepEqual(log.visited.map((r) => r.url), [LIST_A]);
  assert.ok(log.stopped);
  assert.equal(products.length, 0);
  assert.equal(outcome.status, "blocked");
  assert.deepEqual(outcome.accessDenied, { url: LIST_A, status: 403 });
});

test("ASOS stops via Crawlee's blocked-request error when no page response event is seen", async () => {
  const log = fakeCrawlee.setSite({
    [LIST_A]: { status: 403, silentDocument: true },
    [LIST_B]: listingPage(["111111111"]),
  });

  const { outcome } = await quietly(() =>
    runAsosCrawlWithOutcome({ startUrls: [LIST_A, LIST_B] }),
  );

  assert.deepEqual(log.visited.map((r) => r.url), [LIST_A], "no retry, no next seed");
  assert.equal(outcome.status, "blocked");
  assert.equal(outcome.accessDenied.status, 403);
});

test("ASOS keeps products extracted before a later access-denied detail page", async () => {
  const log = fakeCrawlee.setSite({
    [LIST_A]: listingPage(["111111111", "222222222", "333333333"]),
    [pdp("111111111")]: detailPage("111111111"),
    [pdp("222222222")]: { status: 403 },
    [pdp("333333333")]: detailPage("333333333"),
  });

  const { products, outcome } = await quietly(() =>
    runAsosCrawlWithOutcome({ startUrls: [LIST_A] }),
  );

  assert.ok(!log.visited.some((r) => r.url === pdp("333333333")));
  assert.equal(products.length, 1);
  assert.equal(products[0].price, 25);
  assert.equal(outcome.status, "blocked");
  assert.equal(outcome.productCount, 1);
});

test("ASOS without access denial reports 'completed' with counts, not success", async () => {
  fakeCrawlee.setSite({
    [LIST_A]: listingPage(["111111111"]),
    [pdp("111111111")]: detailPage("111111111"),
  });

  const { products, outcome } = await quietly(() =>
    runAsosCrawlWithOutcome({ startUrls: [LIST_A] }),
  );

  assert.equal(products.length, 1);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.accessDenied, null);
});
