/* Any copyright is dedicated to the Public Domain.
   http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

/**
 * Test that the get_page_content tool call can extract content from pages.
 */
add_task(async function test_get_page_content_basic() {
  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <title>Test Page</title>
    </head>
    <body>
      <article>
        <h1>Sample Article Title</h1>
        <p>This is the first paragraph with some sample content.</p>
        <p>This is the second paragraph with additional information.</p>
      </article>
    </body>
    </html>
  `;

  const { ChatConversation } = ChromeUtils.importESModule(
    "moz-src:///browser/components/aiwindow/ui/modules/ChatConversation.sys.mjs"
  );

  const { url_list, GetPageContent, cleanup } =
    await setupGetPageContentTests(html);

  // Manually set the ai-window attribute for testing
  // (in production this is set via window features when opening the window)
  window.document.documentElement.setAttribute("ai-window", "true");

  // Verify we're in an AI Window
  const { AIWindow } = ChromeUtils.importESModule(
    "moz-src:///browser/components/aiwindow/ui/modules/AIWindow.sys.mjs"
  );
  info("Is AI Window: " + AIWindow.isAIWindowActive(window));
  info(
    "Window has ai-window attribute: " +
      window.document.documentElement.hasAttribute("ai-window")
  );

  const conversation = new ChatConversation({
    title: "",
    description: "",
    pageUrl: new URL("https://example.com"),
    pageMeta: {},
  });

  // Call the tool with the URL
  const result_array = await GetPageContent.getPageContent(
    { url_list },
    conversation
  );
  const result = result_array[0].content;

  info("Extraction result: " + JSON.stringify(result_array[0]));

  ok(result_array[0].ok, "The read succeeded");
  ok(result.includes("Sample Article Title"), "Text should contain the title");
  ok(
    result.includes("first paragraph"),
    "Text should contain text from the first paragraph"
  );
  ok(
    result.includes("second paragraph"),
    "Text should contain text from the second paragraph"
  );
  ok(
    result.startsWith("Content from"),
    "Text should start with content prefix"
  );

  await cleanup();
});

/**
 * Test that get_page_content keeps the URL of an anchor that wraps block
 * content, such as a card on a listing page.
 */
add_task(async function test_get_page_content_block_anchor_links() {
  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <title>Hotels</title>
    </head>
    <body>
      <h1>Hotels in Lisbon</h1>
      <a href="https://example.com/hotel-a">
        <div>
          <h2>Hotel A</h2>
          <p>Scored 8.9</p>
        </div>
      </a>
      <a href="https://example.com/hotel-b">
        <div>
          <h2>Hotel B</h2>
          <p>Scored 9.1</p>
        </div>
      </a>
    </body>
    </html>
  `;

  const { ChatConversation } = ChromeUtils.importESModule(
    "moz-src:///browser/components/aiwindow/ui/modules/ChatConversation.sys.mjs"
  );

  const { url_list, GetPageContent, cleanup } =
    await setupGetPageContentTests(html);

  const conversation = new ChatConversation({
    title: "",
    description: "",
    pageUrl: new URL("https://example.com"),
    pageMeta: {},
  });

  const [result] = await GetPageContent.getPageContent(
    { url_list },
    conversation
  );

  ok(result.ok, "The read succeeded");
  ok(
    result.content.includes("[Hotel A](https://example.com/hotel-a)"),
    `The first card keeps its URL: ${result.content}`
  );
  ok(
    result.content.includes("[Hotel B](https://example.com/hotel-b)"),
    `The second card keeps its URL: ${result.content}`
  );

  await cleanup();
});

/**
 * A caller that asks for the page's metadata gets it as data next to the
 * text, which stays the same as without it.
 */
add_task(async function test_get_page_content_returns_metadata_as_data() {
  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <title>Tomato Soup</title>
      <meta property="og:description" content="A quick soup.">
      <script type="application/ld+json">
        { "@type": "Recipe", "name": "Ada's Winter Soup" }
      </script>
    </head>
    <body>
      <p>Simmer the tomatoes for twenty minutes, then blend.</p>
    </body>
    </html>
  `;

  const { ChatConversation } = ChromeUtils.importESModule(
    "moz-src:///browser/components/aiwindow/ui/modules/ChatConversation.sys.mjs"
  );

  const { url_list, GetPageContent, cleanup } =
    await setupGetPageContentTests(html);

  const conversation = new ChatConversation({
    title: "",
    description: "",
    pageUrl: new URL("https://example.com"),
    pageMeta: {},
  });

  const [withMetadata] = await GetPageContent.getPageContent(
    { url_list, includeMetadata: true },
    conversation
  );
  const [withoutMetadata] = await GetPageContent.getPageContent(
    { url_list },
    conversation
  );

  ok(withMetadata.ok, "The read succeeded");
  Assert.deepEqual(
    withMetadata.metadata.metaTags,
    [{ name: "og:description", value: "A quick soup." }],
    "The meta tags are returned as data"
  );
  Assert.deepEqual(
    withMetadata.metadata.jsonLd,
    [{ "@type": "Recipe", name: "Ada's Winter Soup" }],
    "The JSON-LD blocks are returned parsed"
  );
  Assert.strictEqual(
    withMetadata.content,
    withoutMetadata.content,
    "The metadata is not added to the text"
  );
  ok(
    !("metadata" in withoutMetadata),
    "A caller that does not ask gets no metadata"
  );

  await cleanup();
});

add_task(async function test_unknown_url_token() {
  const { GetPageContent } = ChromeUtils.importESModule(
    "moz-src:///browser/components/aiwindow/models/Tools.sys.mjs"
  );
  const { ChatConversation } = ChromeUtils.importESModule(
    "moz-src:///browser/components/aiwindow/ui/modules/ChatConversation.sys.mjs"
  );
  const conversation = new ChatConversation({
    title: "",
    description: "",
    pageUrl: new URL("https://example.com"),
    pageMeta: {},
  });
  const known = conversation.convertUrlToToken(
    "https://en.wikipedia.org/wiki/Firefox"
  );
  const [result] = await GetPageContent.getPageContent(
    { url_list: ["§url_token: WIKIPEDIA_ORG_1§"] },
    conversation
  );
  Assert.ok(!result.ok, "The read fails.");
  Assert.stringContains(
    result.content,
    "Unknown URL token",
    "The model learns the token is unknown, not that the URL is restricted."
  );
  Assert.stringContains(
    result.content,
    `§url_token: ${known}§`,
    "The tokens the conversation knows are listed."
  );
});

/**
 * A long multi-section article, padded with filler paragraphs so its
 * extracted text exceeds GetPageContent.MAX_CHARACTERS and search/overview
 * selection actually has to pick a subset of it. The filler text shares no
 * words with the test queries below, so it only appears in a result via
 * neighbour expansion, not by matching.
 *
 * @returns {string}
 */
function buildLongArticleHtml() {
  const filler = count =>
    Array.from(
      { length: count },
      (_, i) =>
        `<p>Placeholder sentence number ${i + 1} for padding purposes, unrelated to the rest of this page.</p>`
    ).join("\n");
  return `
    <!DOCTYPE html>
    <html>
    <head><meta charset="utf-8"><title>Help Center</title></head>
    <body>
      <article>
        <h1>Help Center</h1>
        <p>Welcome to our help center. Find answers to common questions below.</p>
        <h2>Shipping</h2>
        ${filler(60)}
        <h2>Returns</h2>
        <p>You can return an unused item within thirty days of delivery for a full refund.</p>
        ${filler(60)}
        <h2>Warranty</h2>
        ${filler(60)}
      </article>
    </body>
    </html>
  `;
}

add_task(
  async function test_get_page_content_search_mode_finds_the_relevant_section() {
    await SpecialPowers.pushPrefEnv({
      set: [
        ["browser.smartwindow.pageContent.search.enabled", true],
        ["browser.smartwindow.pageContent.overview.enabled", false],
      ],
    });

    const { ChatConversation } = ChromeUtils.importESModule(
      "moz-src:///browser/components/aiwindow/ui/modules/ChatConversation.sys.mjs"
    );
    const { url_list, GetPageContent, cleanup } =
      await setupGetPageContentTests(buildLongArticleHtml());
    const conversation = new ChatConversation({
      title: "",
      description: "",
      pageUrl: new URL("https://example.com"),
      pageMeta: {},
    });

    const [result] = await GetPageContent.getPageContent(
      { url_list, query: "how do I return an item" },
      conversation
    );

    ok(result.ok, "The read succeeded");
    ok(
      result.content.includes(
        "You can return an unused item within thirty days of delivery for a full refund."
      ),
      `The returns section's key sentence is present: ${result.content}`
    );
    // The one block of document-order context before the "Returns" heading
    // (its single-block "before" neighbour) happens to be the Shipping
    // section's last filler paragraph, labeled "## Shipping" since it
    // genuinely belongs there — expected, since neighbour expansion doesn't
    // know about section boundaries. The warranty section, well away from
    // the match, has no such boundary case and should be absent entirely.
    ok(
      !result.content.includes("Warranty"),
      "The unrelated warranty section is not pulled in"
    );

    await cleanup();
    await SpecialPowers.popPrefEnv();
  }
);

add_task(
  async function test_get_page_content_overview_mode_shows_every_section() {
    await SpecialPowers.pushPrefEnv({
      set: [
        ["browser.smartwindow.pageContent.search.enabled", false],
        ["browser.smartwindow.pageContent.overview.enabled", true],
      ],
    });

    const { ChatConversation } = ChromeUtils.importESModule(
      "moz-src:///browser/components/aiwindow/ui/modules/ChatConversation.sys.mjs"
    );
    const { url_list, GetPageContent, cleanup } =
      await setupGetPageContentTests(buildLongArticleHtml());
    const conversation = new ChatConversation({
      title: "",
      description: "",
      pageUrl: new URL("https://example.com"),
      pageMeta: {},
    });

    const [result] = await GetPageContent.getPageContent(
      { url_list },
      conversation
    );

    ok(result.ok, "The read succeeded");
    ok(
      result.content.includes(
        "Welcome to our help center. Find answers to common questions below."
      ),
      "The lead before the first heading is included"
    );
    for (const heading of ["Shipping", "Returns", "Warranty"]) {
      ok(
        result.content.includes(heading),
        `The ${heading} section heading is included: ${result.content}`
      );
    }

    await cleanup();
    await SpecialPowers.popPrefEnv();
  }
);
