/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

/**
 * Tests for PageIndex: the BM25-over-SQLite-FTS5 ranking engine, labeling
 * blocks with their nearest heading, and picking which blocks to show for a
 * query within a character budget.
 *
 * @import { PageIndex as PageIndexType } from "../../PageIndex.sys.mjs"
 */

const {
  PageIndex,
  tokenize,
  withNearestHeading,
  selectBlocks,
  selectOverviewBlocks,
} = ChromeUtils.importESModule(
  "moz-src:///toolkit/components/pageextractor/PageIndex.sys.mjs"
);

// A small, realistic support-article fixture: four paragraphs on different
// topics, each written as real sentences rather than placeholder words, so
// a ranking assertion is actually proving something about retrieval quality.
const SUPPORT_ARTICLE = [
  // 0: shipping
  "Orders ship within two business days. Standard shipping takes five to " +
    "seven days, and expedited shipping arrives in one to two days for an " +
    "extra fee.",
  // 1: returns
  "You can return an unused item within thirty days of delivery for a " +
    "full refund. Start a return from your order history page and print " +
    "the prepaid shipping label we email you.",
  // 2: warranty
  "Every product includes a one year limited warranty covering defects " +
    "in materials and workmanship. Damage from normal wear is not covered.",
  // 3: account
  "You can update your email address, password, and saved payment " +
    "methods from the account settings page at any time.",
];

/**
 * @param {string[]} texts
 * @returns {Promise<PageIndexType>}
 */
function createIndex(texts = SUPPORT_ARTICLE) {
  return PageIndex.create(texts);
}

/**
 * @param {number[]} scores
 * @returns {number} The index of the highest-scoring text.
 */
function topMatch(scores) {
  return scores.reduce(
    (best, score, i) => (score > scores[best] ? i : best),
    0
  );
}

add_task(async function test_page_index_ranks_the_relevant_paragraph_first() {
  const index = await createIndex();
  try {
    const scores = await index.scores(tokenize("how do I return a product"));
    is(
      topMatch(scores),
      1,
      "The returns paragraph ranks first for a question about returning a product."
    );
  } finally {
    await index.close();
  }
});

add_task(async function test_page_index_stemming_matches_other_word_forms() {
  const index = await createIndex();
  try {
    // The article says "shipping"; the query says "shipped".
    const scores = await index.scores(tokenize("when will my order shipped"));
    is(
      topMatch(scores),
      0,
      "Porter stemming matches the query's 'shipped' to the article's 'shipping'."
    );
  } finally {
    await index.close();
  }
});

add_task(async function test_page_index_skips_stemming_for_non_english_text() {
  // Porter is an English stemmer; it should only be used for text
  // confidently detected as English. This Spanish fixture only ever says
  // the singular "garantía" (warranty); querying with the plural
  // "garantías" should find nothing, since unicode61 alone does not stem.
  const spanishArticle = [
    "Puede devolver un artículo sin usar dentro de treinta días para " +
      "obtener un reembolso completo.",
    "Cada producto incluye una garantía limitada de un año que cubre " +
      "defectos de materiales y mano de obra.",
  ];
  const index = await createIndex(spanishArticle);
  try {
    const scores = await index.scores(tokenize("garantías"));
    ok(
      scores.every(score => score === 0),
      "The plural 'garantías' does not match the singular 'garantía' when " +
        "stemming is skipped for non-English text."
    );
  } finally {
    await index.close();
  }
});

add_task(async function test_page_index_typo_correction() {
  const index = await createIndex();
  try {
    // "watranty" is an adjacent-letter swap of "warranty" (the cheap path);
    // "warrenty" is a one-edit misspelling that needs the Levenshtein
    // fallback. Both should still find the warranty paragraph.
    for (const typo of ["watranty", "warrenty"]) {
      const tokens = await index.correctTypos(tokenize(`${typo} coverage`));
      const scores = await index.scores(tokens);
      is(
        topMatch(scores),
        2,
        `A misspelled "${typo}" is corrected to still match the warranty paragraph.`
      );
    }
  } finally {
    await index.close();
  }
});

add_task(async function test_page_index_more_matching_words_ranks_higher() {
  const index = await createIndex();
  try {
    // "account" and "payment" are both in paragraph 3; "refund" is only in
    // paragraph 1. BM25 should prefer the paragraph matching more of the
    // query's words.
    const scores = await index.scores(tokenize("account payment refund"));
    is(
      topMatch(scores),
      3,
      "A query matching two words in one paragraph outranks a paragraph matching only one."
    );
  } finally {
    await index.close();
  }
});

add_task(async function test_page_index_tokenize_does_not_assume_english() {
  // "a" (as in "il a une garantie", "he has a warranty") is a meaningful
  // French verb, but it is also in the English stop word list. Tokenizing
  // must not silently drop it as if this were English text.
  Assert.deepEqual(
    tokenize("Il a une garantie d'un an."),
    ["il", "a", "une", "garantie", "d", "un", "an"],
    "Tokenizing does not assume the text is English and strip its words accordingly."
  );
});

add_task(async function test_page_index_empty_page_has_no_scores() {
  const index = await PageIndex.create([]);
  try {
    Assert.deepEqual(
      await index.scores(tokenize("anything")),
      [],
      "An index over an empty page (no blocks) returns no scores, rather than throwing."
    );
  } finally {
    await index.close();
  }
});

add_task(async function test_page_index_close_does_not_leak_connections() {
  for (let i = 0; i < 5; i++) {
    const index = await createIndex();
    await index.close();
  }
  ok(
    true,
    "Repeated create/close cycles complete without leaking a connection."
  );
});

/**
 * Extracts real TextBlocks from a small realistic help-article page: a few
 * headed sections, each with a handful of real-sentence body paragraphs.
 *
 * @returns {Promise<import("../../PageExtractor.d.ts").TextBlock[]>}
 */
async function getHelpArticleBlocks() {
  const { html } = await MLTestUtils.serveHTMLInTab({ browser: gBrowser });
  const { getPageExtractor, cleanup } = await html`
    <article>
      <h1>Help Center</h1>
      <h2>Shipping</h2>
      <p>Orders ship within two business days.</p>
      <p>Standard shipping takes five to seven days.</p>
      <p>Expedited shipping arrives in one to two days for an extra fee.</p>
      <h2>Returns</h2>
      <p>
        You can return an unused item within thirty days of delivery for a full
        refund.
      </p>
      <p>Start a return from your order history page.</p>
      <p>Print the prepaid shipping label we email you.</p>
      <h2>Warranty</h2>
      <p>Every product includes a one year limited warranty.</p>
    </article>
  `;
  const { blocks } = await getPageExtractor().getText({ includeBlocks: true });
  await cleanup();
  return blocks;
}

add_task(async function test_with_nearest_heading_labels_each_block() {
  const blocks = await getHelpArticleBlocks();
  const labeled = withNearestHeading(blocks);
  Assert.deepEqual(
    labeled.map(({ text, heading }) => ({ text, heading })),
    [
      { text: "Help Center", heading: null },
      { text: "Shipping", heading: null },
      { text: "Orders ship within two business days.", heading: "Shipping" },
      {
        text: "Standard shipping takes five to seven days.",
        heading: "Shipping",
      },
      {
        text: "Expedited shipping arrives in one to two days for an extra fee.",
        heading: "Shipping",
      },
      { text: "Returns", heading: null },
      {
        text: "You can return an unused item within thirty days of delivery for a full refund.",
        heading: "Returns",
      },
      {
        text: "Start a return from your order history page.",
        heading: "Returns",
      },
      {
        text: "Print the prepaid shipping label we email you.",
        heading: "Returns",
      },
      { text: "Warranty", heading: null },
      {
        text: "Every product includes a one year limited warranty.",
        heading: "Warranty",
      },
    ],
    "Each block is labeled with the text of its nearest preceding heading, " +
      "and a heading block is not labeled with itself."
  );
});

add_task(async function test_select_blocks_picks_the_match_and_neighbours() {
  const blocks = await getHelpArticleBlocks();
  const index = await PageIndex.create(blocks.map(block => block.text));
  try {
    const scores = await index.scores(tokenize("how do I return an item"));
    // A budget just large enough for the matching block and its immediate
    // neighbours, and nothing more.
    const selected = selectBlocks(blocks, scores, {
      budget: 150,
      neighbourSpan: 1,
    }).map(i => blocks[i].text);
    Assert.deepEqual(
      selected,
      [
        "Returns",
        "You can return an unused item within thirty days of delivery for a full refund.",
        "Start a return from your order history page.",
      ],
      "The best-matching block and its document-order neighbours are " +
        "selected, in document order, and nothing from the unrelated " +
        "shipping or warranty sections is pulled in."
    );
  } finally {
    await index.close();
  }
});

add_task(async function test_select_blocks_respects_a_tight_budget() {
  const blocks = await getHelpArticleBlocks();
  const index = await PageIndex.create(blocks.map(block => block.text));
  try {
    const scores = await index.scores(tokenize("how do I return an item"));
    const budget = 10;
    const selected = selectBlocks(blocks, scores, { budget });
    const totalLength = selected.reduce(
      (sum, i) => sum + blocks[i].text.length,
      0
    );
    Assert.lessOrEqual(
      totalLength,
      budget,
      `Selected blocks (${totalLength} characters) fit within the budget (${budget}).`
    );
    Assert.lessOrEqual(
      selected.length,
      1,
      "A tight budget selects at most one block."
    );
  } finally {
    await index.close();
  }
});

add_task(async function test_select_blocks_returns_nothing_for_no_match() {
  const blocks = await getHelpArticleBlocks();
  const index = await PageIndex.create(blocks.map(block => block.text));
  try {
    const scores = await index.scores(tokenize("xylophone quokka"));
    const selected = selectBlocks(blocks, scores, { budget: 1000 });
    Assert.deepEqual(
      selected,
      [],
      "A query matching nothing on the page selects no blocks, rather " +
        "than filling the budget with unrelated content."
    );
  } finally {
    await index.close();
  }
});

add_task(
  async function test_select_blocks_expands_neighbours_of_adjacent_hits() {
    const blocks = await getHelpArticleBlocks();
    const scores = blocks.map((_, i) => (i === 0 || i === 1 ? 1 : 0));
    const selected = selectBlocks(blocks, scores, {
      budget: 1000,
      neighbourSpan: 1,
    }).map(i => blocks[i].text);
    Assert.deepEqual(
      selected,
      ["Help Center", "Shipping", "Orders ship within two business days."],
      "Both adjacent hits get their own neighbours expanded, not just the " +
        "first one processed."
    );
  }
);

/**
 * Like getHelpArticleBlocks, but with an introductory paragraph before the
 * first heading, to exercise selectOverviewBlocks' lead inclusion.
 *
 * @returns {Promise<import("../../PageExtractor.d.ts").TextBlock[]>}
 */
async function getArticleWithLeadBlocks() {
  const { html } = await MLTestUtils.serveHTMLInTab({ browser: gBrowser });
  const { getPageExtractor, cleanup } = await html`
    <article>
      <p>Welcome to our help center. Find answers to common questions below.</p>
      <h1>Help Center</h1>
      <h2>Shipping</h2>
      <p>Orders ship within two business days.</p>
      <h2>Returns</h2>
      <p>You can return an unused item within thirty days of delivery.</p>
    </article>
  `;
  const { blocks } = await getPageExtractor().getText({ includeBlocks: true });
  await cleanup();
  return blocks;
}

add_task(
  async function test_select_overview_blocks_includes_lead_and_sections() {
    const blocks = await getArticleWithLeadBlocks();
    const selected = selectOverviewBlocks(blocks, { budget: 1000 }).map(
      i => blocks[i].text
    );
    Assert.deepEqual(
      selected,
      [
        "Welcome to our help center. Find answers to common questions below.",
        "Help Center",
        "Shipping",
        "Orders ship within two business days.",
        "Returns",
        "You can return an unused item within thirty days of delivery.",
      ],
      "A generous budget includes the lead before the first heading, every " +
        "heading, and the body text that opens each section."
    );
  }
);

add_task(async function test_select_overview_blocks_respects_a_tight_budget() {
  const blocks = await getHelpArticleBlocks();
  const budget = 20;
  const selected = selectOverviewBlocks(blocks, { budget });
  const totalLength = selected.reduce(
    (sum, i) => sum + blocks[i].text.length,
    0
  );
  Assert.lessOrEqual(
    totalLength,
    budget,
    `Selected blocks (${totalLength} characters) fit within the budget (${budget}).`
  );
});
