/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

/**
 * Tests for the `includeBlocks` option: the heading-level-annotated blocks
 * that getText() can return alongside the flat text, used as the input to
 * BM25 chunking.
 *
 * @import { BrowserTestUtils } from "../../../../../testing/mochitest/BrowserTestUtils/BrowserTestUtils.sys.mjs"
 * @import { PageExtractorParent } from "../../PageExtractorParent.sys.mjs"
 */

add_task(async function test_dom_extractor_blocks_basic() {
  const { html } = await MLTestUtils.serveHTMLInTab({ browser: gBrowser });
  const { getPageExtractor, cleanup } = await html`
    <article>
      <h1>Hello World</h1>
      <p>First paragraph.</p>
      <h2>A section</h2>
      <p>Second paragraph.</p>
      <div role="heading" aria-level="3">Custom heading</div>
      <p>Third paragraph.</p>
    </article>
  `;
  const actor = getPageExtractor();

  const withoutBlocks = await actor.getText();
  is(withoutBlocks.blocks, null, "blocks is null without includeBlocks.");

  const { blocks } = await actor.getText({ includeBlocks: true });
  Assert.deepEqual(
    blocks,
    [
      { text: "Hello World", headingLevel: 1 },
      { text: "First paragraph.", headingLevel: 0 },
      { text: "A section", headingLevel: 2 },
      { text: "Second paragraph.", headingLevel: 0 },
      { text: "Custom heading", headingLevel: 3 },
      { text: "Third paragraph.", headingLevel: 0 },
    ],
    "Each block records its text and heading level, in document order."
  );

  return cleanup();
});

add_task(async function test_dom_extractor_blocks_realistic_nesting() {
  const { html } = await MLTestUtils.serveHTMLInTab({ browser: gBrowser });
  // A shape closer to a real article: nested <section>s, a blockquote, a
  // list, and a table, none of which are headings but all of which nest
  // several layers deep around their text.
  const { getPageExtractor, cleanup } = await html`
    <article>
      <h1>Recipe</h1>
      <section>
        <h2>Ingredients</h2>
        <ul>
          <li>Flour</li>
          <li>Sugar</li>
        </ul>
      </section>
      <section>
        <h2>Method</h2>
        <blockquote>
          <p>Preheat the oven first.</p>
        </blockquote>
        <table>
          <tbody>
            <tr>
              <td>Step 1</td>
              <td>Mix</td>
            </tr>
          </tbody>
        </table>
      </section>
    </article>
  `;
  const { blocks } = await getPageExtractor().getText({ includeBlocks: true });
  Assert.deepEqual(
    blocks,
    [
      { text: "Recipe", headingLevel: 1 },
      { text: "Ingredients", headingLevel: 2 },
      { text: "Flour", headingLevel: 0 },
      { text: "Sugar", headingLevel: 0 },
      { text: "Method", headingLevel: 2 },
      { text: "Preheat the oven first.", headingLevel: 0 },
      { text: "Step 1", headingLevel: 0 },
      { text: "Mix", headingLevel: 0 },
    ],
    "Blocks nested several levels inside sections, lists, a blockquote and " +
      "a table are each extracted as their own leaf block, in document order."
  );

  return cleanup();
});

add_task(async function test_dom_extractor_blocks_heading_with_inline_markup() {
  const { html } = await MLTestUtils.serveHTMLInTab({ browser: gBrowser });
  const { getPageExtractor, cleanup } = await html`
    <h2>Getting started with <a href="https://example.com/">Firefox</a></h2>
  `;
  const { blocks } = await getPageExtractor().getText({ includeBlocks: true });
  Assert.deepEqual(
    blocks,
    [
      {
        // Inline anchors are formatted as markdown links by default, so a
        // block's text is not always plain prose: future tokenization (for
        // BM25 indexing) needs to strip markdown link syntax rather than
        // assume plain text.
        text: "Getting started with [Firefox](https://example.com/)",
        headingLevel: 2,
      },
    ],
    "A heading with an inline link stays one block, not split at the link."
  );

  return cleanup();
});

add_task(
  async function test_dom_extractor_blocks_table_header_is_not_a_heading() {
    const { html } = await MLTestUtils.serveHTMLInTab({ browser: gBrowser });
    const { getPageExtractor, cleanup } = await html`
      <table>
        <thead>
          <tr>
            <th>Name</th>
          </tr>
        </thead>
      </table>
    `;
    const { blocks } = await getPageExtractor().getText({
      includeBlocks: true,
    });
    Assert.deepEqual(
      blocks,
      [{ text: "Name", headingLevel: 0 }],
      "A <th> is a column header, not a content heading, so headingLevel is 0."
    );

    return cleanup();
  }
);

add_task(async function test_dom_extractor_blocks_aria_heading_fallbacks() {
  const { html } = await MLTestUtils.serveHTMLInTab({ browser: gBrowser });
  const { getPageExtractor, cleanup } = await html`
    <div role="heading">No level attribute</div>
    <div role="heading" aria-level="abc">Non-numeric level</div>
    <div role="heading" aria-level="0">Out-of-range level (too low)</div>
    <div role="heading" aria-level="99">Out-of-range level (too high)</div>
  `;
  const { blocks } = await getPageExtractor().getText({ includeBlocks: true });
  Assert.deepEqual(
    blocks,
    [
      { text: "No level attribute", headingLevel: 2 },
      { text: "Non-numeric level", headingLevel: 2 },
      { text: "Out-of-range level (too low)", headingLevel: 2 },
      { text: "Out-of-range level (too high)", headingLevel: 2 },
    ],
    "A missing, non-numeric or out-of-range aria-level falls back to 2."
  );

  return cleanup();
});

add_task(async function test_dom_extractor_blocks_deeply_nested_wrapper() {
  const { html } = await MLTestUtils.serveHTMLInTab({ browser: gBrowser });
  // Framework-generated markup often wraps content in several layers of
  // unstyled, non-semantic <div>s.
  const { getPageExtractor, cleanup } = await html`
    <div>
      <div>
        <div>
          <p>Deeply wrapped paragraph.</p>
        </div>
      </div>
    </div>
  `;
  const { blocks } = await getPageExtractor().getText({ includeBlocks: true });
  Assert.deepEqual(
    blocks,
    [{ text: "Deeply wrapped paragraph.", headingLevel: 0 }],
    "Nested non-semantic wrapper divs collapse to a single leaf block, " +
      "with no duplicate or empty entries for the wrappers themselves."
  );

  return cleanup();
});

add_task(async function test_dom_extractor_blocks_hidden_and_empty_headings() {
  const { html } = await MLTestUtils.serveHTMLInTab({ browser: gBrowser });
  const { getPageExtractor, cleanup } = await html`
    <h2 style="display: none">Hidden heading</h2>
    <h2><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="" /></h2>
    <p>Visible paragraph.</p>
  `;
  const { blocks } = await getPageExtractor().getText({ includeBlocks: true });
  Assert.deepEqual(
    blocks,
    [{ text: "Visible paragraph.", headingLevel: 0 }],
    "A hidden heading and a heading with no text produce no block, the " +
      "same as they contribute no text to the flat extraction."
  );

  return cleanup();
});

add_task(async function test_dom_extractor_blocks_skipped_heading_level() {
  const { html } = await MLTestUtils.serveHTMLInTab({ browser: gBrowser });
  // Pages regularly skip heading levels (an <h4> with no <h1>-<h3> before
  // it). Blocks record the level as the page declares it; normalizing
  // skipped levels is a job for whatever groups blocks into chunks, not
  // this plumbing.
  const { getPageExtractor, cleanup } = await html`
    <h4>Deeply nested heading with nothing above it</h4>
    <p>Body text.</p>
  `;
  const { blocks } = await getPageExtractor().getText({ includeBlocks: true });
  Assert.deepEqual(
    blocks,
    [
      {
        text: "Deeply nested heading with nothing above it",
        headingLevel: 4,
      },
      { text: "Body text.", headingLevel: 0 },
    ],
    "A heading level is recorded as-is even when levels above it are skipped."
  );

  return cleanup();
});

add_task(async function test_dom_extractor_blocks_inline_styled_heading() {
  const { html } = await MLTestUtils.serveHTMLInTab({ browser: gBrowser });
  // Known limitation: a heading that page CSS forces to display:inline (as
  // opposed to the default display:block) is inline content as far as the
  // walker's block/inline test is concerned, so it is swept into its
  // surrounding block's text rather than kept as its own labeled heading
  // block. Sites that style headings this way (or wrap a heading together
  // with an inline "[edit]"-style link in a way that keeps the wrapper
  // itself from needing to subdivide) will have that heading's text appear,
  // but unlabeled, folded into the block around it.
  const { getPageExtractor, cleanup } = await html`
    <div>
      <h2 style="display: inline">History</h2>
      is a section.
    </div>
  `;
  const { blocks } = await getPageExtractor().getText({ includeBlocks: true });
  Assert.deepEqual(
    blocks,
    [{ text: "History is a section.", headingLevel: 0 }],
    "An inline-styled heading is folded into its surrounding block instead " +
      "of being recorded as its own heading block."
  );

  return cleanup();
});
