const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const fakeCrawlee = require("../helpers/fakeCrawlee");
const { stubRequire } = require("../helpers/stubRequire");

const SEED = "https://www.boohooman.com/mens/hoodies-sweatshirts";
const PAGE_2 = `${SEED}?start=48&sz=48`;
const PAGE_3 = `${SEED}?start=96&sz=48`;
const pdp = (id) => `https://www.boohooman.com/mens/item/${id}.html`;

const listingPage = ({ productIds, pagination = [] }) => ({
  elements: {
    ".grid-tile": productIds.map(() => ({})),
    "a.thumb-link": productIds.map((id) => ({
      attrs: { href: `/mens/item/${id}.html` },
    })),
    ".pagination a": pagination.map((href) => ({ attrs: { href } })),
  },
});

const detailPage = (id, price = "£20.00", was = "£40.00") => ({
  elements: {
    h1: [{ text: `Product ${id}` }],
    "span.price-sales": [{ text: price }],
    "span.price-standard": [{ text: was }],
    mediahub: [
      { attrs: { src: `https://mediahub.boohooman.com/${id.toLowerCase()}_1` } },
    ],
  },
});

let restore;
let runBoohooCrawl;

before(() => {
  restore = stubRequire({ crawlee: fakeCrawlee });
  ({ runBoohooCrawl } = require("../../server/scrappers/boohoo.scraper"));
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

test("Boohoo processes the first listing page instead of re-enqueuing the seed", async () => {
  const log = fakeCrawlee.setSite({
    [SEED]: listingPage({ productIds: ["AMM11111", "AMM22222"] }),
    [pdp("AMM11111")]: detailPage("AMM11111"),
    [pdp("AMM22222")]: detailPage("AMM22222"),
  });

  const products = await quietly(() =>
    runBoohooCrawl({
      startUrls: [{ url: SEED, userData: { gender: "men", category: "hoodies" } }],
      maxListPages: 3,
    }),
  );

  assert.deepEqual(
    log.alreadyPresent.filter((r) => r.url === SEED),
    [],
    "seed listing must not be re-enqueued as a duplicate",
  );
  assert.deepEqual(
    log.visited.filter((r) => r.label === "DETAIL").map((r) => r.url).sort(),
    [pdp("AMM11111"), pdp("AMM22222")],
  );
  assert.equal(products.length, 2);
  for (const p of products) {
    assert.equal(p.store, "boohoo");
    assert.equal(p.price, 20);
    assert.equal(p.originalPrice, 40);
    assert.equal(p.gender, "men");
    assert.equal(p.category, "hoodies");
    assert.equal(p.saleUrl, SEED);
    assert.ok(p.image);
  }
});

test("Boohoo keeps pagination within maxListPages and dedupes shared products", async () => {
  const log = fakeCrawlee.setSite({
    [SEED]: listingPage({
      productIds: ["AMM11111", "AMM22222"],
      pagination: [PAGE_2, PAGE_3],
    }),
    [PAGE_2]: listingPage({
      productIds: ["AMM22222", "AMM33333"],
      pagination: [PAGE_2, PAGE_3],
    }),
    [PAGE_3]: listingPage({ productIds: ["AMM44444"] }),
    [pdp("AMM11111")]: detailPage("AMM11111"),
    [pdp("AMM22222")]: detailPage("AMM22222"),
    [pdp("AMM33333")]: detailPage("AMM33333"),
    [pdp("AMM44444")]: detailPage("AMM44444"),
  });

  const products = await quietly(() =>
    runBoohooCrawl({ startUrls: [SEED], maxListPages: 2 }),
  );

  const listingVisits = log.visited
    .filter((r) => r.label !== "DETAIL")
    .map((r) => r.url);
  assert.deepEqual(listingVisits, [SEED, PAGE_2]);
  assert.ok(!listingVisits.includes(PAGE_3), "page 3 exceeds maxListPages");

  const titles = products.map((p) => p.title).sort();
  assert.deepEqual(titles, [
    "Product AMM11111",
    "Product AMM22222",
    "Product AMM33333",
  ]);
  assert.equal(
    new Set(products.map((p) => p.canonicalKey)).size,
    products.length,
  );
});
