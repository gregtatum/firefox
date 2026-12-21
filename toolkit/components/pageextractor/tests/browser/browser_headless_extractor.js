/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

/**
 * Tests basic headless content extraction. The page is loaded in the background and
 * the content is extracted.
 */
add_task(async function test_headless_extraction() {
  const { PageExtractorParent } = ChromeUtils.importESModule(
    "resource://gre/actors/PageExtractorParent.sys.mjs"
  );
  const { html } = MLTestUtils.serveHTML();
  const { url, cleanup } = html`
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8" />
        <title>Headless Document</title>
      </head>
      <body>
        <div>This is a headless document</div>
      </body>
    </html>
  `;

  const result = await PageExtractorParent.getHeadlessExtractor({
    urlString: url,
    callback: async pageExtractor => pageExtractor.getText(),
  });

  is(
    result.text,
    "This is a headless document",
    "The page's content is extracted"
  );

  await cleanup();
});

/**
 * Test what happens on a 404 page.
 */
add_task(async function test_headless_extraction_404() {
  const { PageExtractorParent } = ChromeUtils.importESModule(
    "resource://gre/actors/PageExtractorParent.sys.mjs"
  );
  const { html } = MLTestUtils.serveHTML({ code: 404 });
  const { url, cleanup } = html`
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8" />
        <title>404 not found</title>
      </head>
      <body>
        <div>404 page not found.</div>
      </body>
    </html>
  `;

  const result = await PageExtractorParent.getHeadlessExtractor({
    urlString: url,
    callback: async pageExtractor => pageExtractor.getText(),
  });

  is(
    result.text,
    "404 page not found.",
    "The page's content is extracted even if it's a 404"
  );

  await cleanup();
});

/**
 * A page that never responds must not leave the extractor waiting forever.
 */
add_task(async function test_headless_extraction_never_loads() {
  const { PageExtractorParent } = ChromeUtils.importESModule(
    "resource://gre/actors/PageExtractorParent.sys.mjs"
  );

  await SpecialPowers.pushPrefEnv({
    set: [["browser.ml.pageExtractor.headlessTimeoutMs", 500]],
  });

  const { url, cleanup } = MLTestUtils.serveStalledPage();
  await Assert.rejects(
    PageExtractorParent.getHeadlessExtractor({
      urlString: url,
      callback: () =>
        ok(false, "The callback must not run for a page that never loaded."),
    }),
    /did not load in a headless browser within 500ms/,
    "The extractor gives up on a stalled page."
  );
  await cleanup();

  await SpecialPowers.popPrefEnv();
});

/**
 * Bot detection answers the request with a redirect to a challenge page on its
 * own host, the way "checking your browser" interstitials do. The site's
 * content never arrives.
 *
 *   example.com/article ──302──▶ challenge host: "Verify you are human"
 *                                (the article is never served)
 *
 * The caller has to be told the page was blocked. Stalling until the deadline
 * and reporting a timeout would read as the site being slow, and a caller
 * would retry something that will never work.
 */
add_task(async function test_headless_extraction_cross_site_redirect() {
  const challenge = servePage(Site.offSite).html`<p>Verify you are human.</p>`;

  await Assert.rejects(
    readPage(servePage().redirectsTo(challenge), {
      untilReaching: challenge,
      callback: () =>
        ok(false, "The callback must not run for a page redirected off-site."),
    }),
    error =>
      error.name === "BlockedError" && error.message.includes(challenge.url),
    "The cross-site redirect is reported as a block, not a timeout."
  );
});

/**
 * A site can send the browser on from the page rather than from the server: a
 * shortened link's landing page, or a "click here if you are not redirected
 * automatically" interstitial. When it lands back on the requested site, the
 * page it lands on is the one worth reading.
 *
 *   example.com/landing ──meta refresh / location.*──▶ example.com/article
 *                                                      (read this one)
 */
add_task(async function test_headless_extraction_same_site_self_redirect() {
  const article = servePage().html`<p>The article.</p>`;

  for (const via of [
    "meta refresh",
    "location.replace",
    "location.assign",
    "location.href",
  ]) {
    const result = await readPage(
      servePage().navigatesTo(article, { via })
        .html`<p>Taking you to the article…</p>`,
      { callback: pageExtractor => pageExtractor.getText() }
    );
    // The two pages carry different text, so this also rules out the read
    // having come from the page that sent the browser on.
    is(
      result.text,
      "The article.",
      `${via}: the page the redirect lands on is the one read.`
    );
  }
});

/**
 * Bot detection reaches its challenge page as often from the page as from the
 * server: the site serves something, then a meta refresh or a script sends the
 * browser away. The read may already be underway when that happens.
 *
 *   example.com/article ──meta refresh / location.*──▶ challenge host
 *                                                      (the document being
 *                                                       read is replaced)
 *
 * Whether the navigation beats the read or the read beats it, the caller is
 * told the page was blocked rather than handed whatever was salvaged.
 */
add_task(async function test_headless_extraction_client_side_redirect() {
  const challenge = servePage(Site.offSite).html`<p>Verify you are human.</p>`;

  for (const via of [
    "meta refresh",
    "location.replace",
    "location.assign",
    "location.href",
  ]) {
    let readBegan = false;
    let documentReplaced = false;
    await Assert.rejects(
      readPage(
        servePage().navigatesTo(challenge, { via }).html`<p>The article.</p>`,
        {
          callback: async pageExtractor => {
            readBegan = true;
            // A meta refresh only runs once the page has loaded, so the read
            // can be handed a live actor.
            await TestUtils.waitForCondition(() => {
              try {
                return !pageExtractor.browsingContext;
              } catch {
                // The actor went with the document it was bound to.
                return true;
              }
            }, `The ${via} redirect should replace the document being read.`);
            documentReplaced = true;
            return pageExtractor.getText();
          },
        }
      ),
      error =>
        error.name === "BlockedError" && error.message.includes(challenge.url),
      `${via} off-site is reported as a block without waiting out the deadline.`
    );
    // Either ordering is fine, but a read that began must have lost its
    // document.
    ok(
      !readBegan || documentReplaced,
      `${via}: any read that began lost its document to the redirect.`
    );
  }
});

/**
 * "Your download will start shortly" pages — SourceForge, a vendor's installer
 * page — send the browser at the file itself, usually on a mirror or CDN that
 * is not the site's own host. The browser saves the file instead of showing
 * it, so the navigation ends without ever producing a document, and the page
 * that started it stays exactly where it was.
 *
 *   example.com/download ──location.href──▶ mirror/installer.bin
 *   │                                       no document comes back
 *   └── still the page on screen, and still the page worth reading ──┘
 *
 * The site did not send the read away, so none of this is a block. The mirror
 * answers 204 rather than serving the file, because a real download writes to
 * the profile; a read that is allowed to save files covers the attachment
 * itself in browser_anonymous_headless_extractor.js.
 *
 * @param {object} [options]
 * @param {string} [options.fileSite] - Where the file is served from.
 * @returns {{ page: TestPage, file: TestPage }}
 */
function serveDownloadPage({ fileSite = Site.offSite } = {}) {
  const file = servePage(fileSite).answersNoContent();
  const page = servePage().navigatesTo(file, { when: "load" })
    .html`<p>Your download will start shortly.</p>`;
  return { page, file };
}

/**
 * The download leaves the page on the requested site, so a page that then
 * never gets ready has run out of time. Blaming the mirror would tell the
 * caller the site blocked a read that the site never interfered with.
 */
add_task(async function test_headless_extraction_abandoned_offsite_timeout() {
  const { PageExtractorParent } = ChromeUtils.importESModule(
    "resource://gre/actors/PageExtractorParent.sys.mjs"
  );
  const { page, file } = serveDownloadPage();

  const read = readPage(page, {
    // Keeps the page from becoming ready before the deadline is expired.
    settleDelayMs: 60 * 60 * 1000,
    callback: () =>
      ok(false, "The callback must not run for a page that never got ready."),
  });
  const browsingContext = await file.loadEnded;
  is(
    browsingContext.currentURI.spec,
    page.url,
    "The download never replaced the page, which stayed put."
  );
  PageExtractorParent.expireHeadlessLoadsForTesting();

  await Assert.rejects(
    read,
    error => error.name === "TimeoutError",
    "A page that stayed on the site and never got ready is a timeout."
  );
});

/**
 * The same page, read far enough that the caller gets to use it. The download
 * left nothing to blame, so the caller's own failure reaches it as it is: a
 * caller told the site blocked the read would give up on a site that works.
 */
add_task(async function test_headless_extraction_abandoned_offsite_error() {
  const { page, file } = serveDownloadPage();

  await Assert.rejects(
    readPage(page, {
      callback: async pageExtractor => {
        await file.loadEnded;
        const { text } = await pageExtractor.getText();
        is(
          text,
          "Your download will start shortly.",
          "The page is still readable after the download it started."
        );
        throw new Error("The caller could not use the page.");
      },
    }),
    error =>
      error.name === "Error" &&
      error.message === "The caller could not use the page.",
    "The caller's own error reaches it unchanged."
  );
});

/**
 * Download pages move on once the file is away, to a "thanks for downloading"
 * page on the site. That load is in flight while the read is still going.
 *
 *   example.com/download ──▶ mirror/installer.bin   no document, page stays
 *                        └─▶ example.com/thanks     still loading
 *
 * The mirror is long done and has nothing to do with where the page is headed
 * now, so the read in flight is not reported as having been blocked by it.
 */
add_task(
  async function test_headless_extraction_abandoned_offsite_then_same_site_load() {
    const file = servePage(Site.offSite).answersNoContent();
    const thanks = servePage().heldUntilReleased()
      .html`<p>Thanks for downloading.</p>`;
    const page = servePage().navigatesTo(file, { when: "DOMContentLoaded" })
      .html`<p>Your download will start shortly.</p>`;

    try {
      await Assert.rejects(
        readPage(page, {
          callback: async pageExtractor => {
            const browsingContext = await file.loadEnded;
            await SpecialPowers.spawn(browsingContext, [thanks.url], href => {
              content.location.href = href;
            });
            await thanks.requested;
            const { text } = await pageExtractor.getText();
            is(
              text,
              "Your download will start shortly.",
              "The page is read while it loads the next page of the site."
            );
            throw new Error("The caller could not use the page.");
          },
        }),
        error =>
          error.name === "Error" &&
          error.message === "The caller could not use the page.",
        "The caller's own error reaches it unchanged."
      );
    } finally {
      await thanks.release();
    }
  }
);

/**
 * The same download page, serving the file from the site's own host, with the
 * file held so the download is still going while the page is already ready.
 *
 *   example.com/download ──▶ example.com/installer.bin   held, then no document
 *                            ▲ the read waits here ▲
 *
 * The page could be read the moment it is ready, but a page that is still
 * fetching may yet be replaced by what it is fetching, and reading it early
 * would hand the caller a page the user would never have seen. So the read
 * waits out the load, and only then reads the page that outlived it.
 */
add_task(async function test_headless_extraction_abandoned_same_site_load() {
  const file = servePage().heldUntilReleased().answersNoContent();
  const page = servePage().navigatesTo(file, { when: "DOMContentLoaded" })
    .html`<p>Your download will start shortly.</p>`;

  const read = readPage(page, {
    callback: async pageExtractor => ({
      text: (await pageExtractor.getText())?.text,
      loading: await isLoading(pageExtractor.browsingContext),
    }),
  });
  ok(
    await file.readyWhileHeld(),
    "The page got ready while its download was held."
  );
  await file.release();

  const { text, loading } = await read;
  ok(!loading, "The page is read only once its download has ended.");
  is(
    text,
    "Your download will start shortly.",
    "The page is read after the load it started ends without replacing it."
  );
});

/**
 * The other way that wait can end: what the page was fetching turns out to be
 * a page of its own, the way a slow landing page hands over to the article
 * once it arrives.
 *
 *   example.com/landing ──▶ example.com/article   held, then a page
 *   (thrown away)           (read this one)
 *
 * The landing page is gone from under the reader, and the article that took
 * its place is what the user would be looking at, so it is what is read.
 */
add_task(async function test_headless_extraction_held_replacement_load() {
  const article = servePage().heldUntilReleased()
    .html`<p>The article the landing page handed over to.</p>`;
  const page = servePage().navigatesTo(article, { when: "DOMContentLoaded" })
    .html`<p>Taking you to the article…</p>`;

  const read = readPage(page, {
    callback: async (pageExtractor, traceId) => ({
      text: (await pageExtractor.getText())?.text,
      flowId: traceId.flowId,
    }),
  });
  ok(
    await article.readyWhileHeld(),
    "The landing page got ready while the article was held."
  );
  await article.release();

  const { text, flowId } = await read;
  is(
    text,
    "The article the landing page handed over to.",
    "The page that replaced the one being waited on is read."
  );

  await Services.fog.testFlushAllChildren();
  const waits = Glean.pageExtractor.phase
    .testGetValue("page-extractor")
    .filter(
      e =>
        e.extra.phase === "wait-for-ready" &&
        e.extra.process === "content" &&
        e.extra.flow_id === flowId
    )
    .map(e => e.extra.status);
  Assert.deepEqual(
    waits.sort(),
    ["document-unloaded", "success"],
    "The replaced page's wait is recorded as unloaded, and its replacement's as a success."
  );
});

/**
 * Single-page apps move between views by rewriting the address: a mail client
 * opening a message, a store moving from a listing to a product. No page is
 * loaded, and the address cannot leave the origin.
 *
 *   example.com/app ──pushState / hash──▶ example.com/app/a-view
 *   same document throughout, only the address changes
 *
 * The address changing under the reader looks exactly like a page sending the
 * browser elsewhere. Taken for one, every app of this shape would be reported
 * as having blocked the read.
 */
add_task(async function test_headless_extraction_history_api() {
  for (const [via, address] of [
    ["history.pushState", "/pushed-by-the-page"],
    ["history.replaceState", "/replaced-by-the-page"],
    ["location.hash", "#moved-by-the-page"],
  ]) {
    const read = await readPage(
      servePage().rewritesAddress({ via, to: address })
        .html`<p>A single-page app.</p>`,
      {
        callback: async pageExtractor => ({
          text: (await pageExtractor.getText())?.text,
          address: pageExtractor.browsingContext.currentURI.spec,
        }),
      }
    );
    // Without this the task would pass whether or not the page ever called
    // the API, which is the whole point of the case.
    ok(
      read.address.endsWith(address),
      `${via} moved the address to ${address}, so the API ran.`
    );
    is(
      read.text,
      "A single-page app.",
      `${via}: the page is still read after rewriting its address.`
    );
  }
});

/**
 * The same app, counted rather than read. A view change makes no new page, so
 * there is nothing new to wait for: a read that started a fresh wait on every
 * view change would keep paying the settle delay for an app that merely moves
 * around, and the busiest apps would be the slowest to read.
 */
add_task(async function test_headless_extraction_history_api_waits_once() {
  for (const via of ["history.pushState", "location.hash"]) {
    const flowId = await readPage(
      servePage().rewritesAddress({ via, to: "/a-view" })
        .html`<p>A single-page app.</p>`,
      {
        callback: async (pageExtractor, traceId) => {
          // Settles after any wait already started on this page, so the count
          // below is final.
          await pageExtractor.waitForPageReady();
          return traceId.flowId;
        },
      }
    );
    const waits = Glean.pageExtractor.phase
      .testGetValue("page-extractor")
      .filter(
        e =>
          e.extra.phase === "wait-for-ready" &&
          e.extra.process === "parent" &&
          e.extra.flow_id === flowId
      );
    is(waits.length, 1, `${via}: the read waited for one page.`);
  }
});

/**
 * News front pages keep themselves current by scheduling a reload minutes out.
 * The page has a replacement coming, but not for five minutes.
 *
 *   example.com/news ──Refresh: 300──▶ example.com/news  (in five minutes)
 *                                      long after the read gave up
 *
 * A read that treats any scheduled reload as a page about to be replaced would
 * wait out its whole deadline and return nothing, for a page that was ready
 * and complete the entire time.
 */
add_task(async function test_headless_extraction_long_self_refresh() {
  const newsPage = servePage().html`<p>The news, as of a minute ago.</p>`;

  for (const [page, mechanism] of [
    [newsPage.refreshesAfter(300), '<meta http-equiv="refresh" content="300">'],
    [newsPage.refreshesAfter(300, { via: "header" }), "Refresh: 300"],
    [
      newsPage.refreshesAfter(300, { via: "header" }).refreshDeclaration("0x"),
      '<meta http-equiv="refresh" content="0x"> beside Refresh: 300',
    ],
  ]) {
    const read = await readPage(page, {
      callback: async pageExtractor => ({
        text: (await pageExtractor.getText())?.text,
        refreshPending: await SpecialPowers.spawn(
          pageExtractor.browsingContext,
          [],
          () => docShell.QueryInterface(Ci.nsIRefreshURI).refreshPending
        ),
      }),
    });
    // Without this the task would pass whether or not the page ever scheduled
    // its refresh, which is the whole point of the case.
    ok(read.refreshPending, `${mechanism} scheduled a refresh.`);
    is(
      read.text,
      "The news, as of a minute ago.",
      `${mechanism}: the page is read without waiting for its refresh.`
    );
  }
});

/**
 * The same news page, with a refresh declaration a content management system
 * mangled into something that does not parse. The docshell drops it, so no
 * reload is ever coming, but the read cannot see that: it still has the long
 * refresh beside it to go on, and waits out its deadline for a replacement
 * that will not arrive.
 *
 *   <meta http-equiv="refresh" content="0; url=https://[">   dropped
 *   Refresh: 300                                             the read waits
 */
add_task(async function test_headless_extraction_unparsable_refresh_url() {
  await SpecialPowers.pushPrefEnv({
    set: [["browser.ml.pageExtractor.headlessTimeoutMs", 500]],
  });

  let text;
  try {
    ({ text } = await readPage(
      servePage()
        .refreshesAfter(300, { via: "header" })
        .refreshDeclaration("0; url=https://[")
        .html`<p>The news, as of a minute ago.</p>`,
      { callback: pageExtractor => pageExtractor.getText() }
    ));
  } catch (error) {
    // Only the timeout from waiting on the dropped refresh is the known
    // failure; anything else must fail the test rather than hide behind it.
    if (error?.name !== "TimeoutError") {
      throw error;
    }
    info(`The read timed out: ${error.message}`);
  }
  // TODO (Bug 2075047) - The docshell does not expose which refreshes it
  // scheduled, so the dropped declaration cannot be told apart from them.
  todo_is(
    text,
    "The news, as of a minute ago.",
    "The page is read without waiting on the dropped refresh."
  );

  await SpecialPowers.popPrefEnv();
});

/**
 * A loopback host is registered to nobody and answers for whatever is
 * listening on the port, so each port is a separate program rather than
 * another part of one site.
 */
add_task(async function test_headless_extraction_loopback_port() {
  const { HttpServer } = ChromeUtils.importESModule(
    "resource://testing-common/httpd.sys.mjs"
  );

  function serveHTML(response, body) {
    response.setHeader("Content-Type", "text/html; charset=utf-8", false);
    response.write(`<!DOCTYPE html><p>${body}</p>`);
  }

  const otherService = new HttpServer();
  otherService.registerPathHandler("/service", (request, response) =>
    serveHTML(response, "Another local service.")
  );
  otherService.start(-1);
  // eslint-disable-next-line sdl/no-insecure-url
  const otherServiceUrl = `http://localhost:${otherService.identity.primaryPort}/service`;

  const requested = new HttpServer();
  requested.registerPathHandler("/to-another-port", (request, response) => {
    response.setStatusLine(request.httpVersion, 302, "Found");
    response.setHeader("Location", otherServiceUrl);
  });
  requested.registerPathHandler("/to-another-path", (request, response) => {
    response.setStatusLine(request.httpVersion, 302, "Found");
    response.setHeader("Location", "/moved");
  });
  requested.registerPathHandler("/moved", (request, response) =>
    serveHTML(response, "The requested local service.")
  );
  requested.start(-1);
  // eslint-disable-next-line sdl/no-insecure-url
  const requestedOrigin = `http://localhost:${requested.identity.primaryPort}`;

  await Assert.rejects(
    readPage(`${requestedOrigin}/to-another-port`, {
      untilReaching: otherServiceUrl,
      callback: () =>
        ok(false, "The callback must not run for a different local service."),
    }),
    error =>
      error.name === "BlockedError" && error.message.includes(otherServiceUrl),
    "A redirect to another port on the same loopback host is a block."
  );

  const result = await readPage(`${requestedOrigin}/to-another-path`, {
    callback: pageExtractor => pageExtractor.getText(),
  });
  is(
    result.text,
    "The requested local service.",
    "A redirect within the same loopback port is the requested site."
  );

  await new Promise(resolve => requested.stop(resolve));
  await new Promise(resolve => otherService.stop(resolve));
});

/**
 * Sites spread their content across hosts and schemes before serving it: an
 * apex that hands over to www, a locale or mobile subdomain, an http address
 * upgraded to https. Each case below is a hop a real site makes on the way to
 * its own page.
 *
 *   http://example.com ──▶ https://example.com ──▶ https://www.example.com
 *   same site at every hop; the article at the end is the one asked for
 *
 * A read that took any of these for the site sending it elsewhere would report
 * a block for a large part of the web.
 */
add_task(async function test_headless_extraction_same_site_redirects() {
  // HTTPS-First would upgrade the http requests before the server could.
  await SpecialPowers.pushPrefEnv({
    set: [["dom.security.https_first", false]],
  });

  const article = site => servePage(site).html`<p>The article.</p>`;

  const cases = [
    {
      name: "http to https upgrade",
      page: servePage(Site.insecure).redirectsTo(article(Site.requested)),
    },
    {
      name: "apex to www",
      page: servePage().redirectsTo(article(Site.www)),
    },
    {
      name: "www to apex",
      page: servePage(Site.www).redirectsTo(article(Site.requested)),
    },
    {
      name: "locale or mobile subdomain",
      page: servePage().redirectsTo(article(Site.subdomain)),
    },
    {
      name: "moved page on the same host",
      page: servePage().redirectsTo(article(Site.requested)),
    },
    {
      name: "https to http downgrade on a non-anonymous fetch",
      page: servePage().redirectsTo(article(Site.insecureWww)),
    },
    {
      name: "http apex to https www chain",
      page: servePage(Site.insecure).redirectsTo(
        servePage().redirectsTo(article(Site.www))
      ),
    },
  ];

  for (const { name, page } of cases) {
    const result = await readPage(page, {
      callback: async pageExtractor => pageExtractor.getText(),
    });
    is(
      result.text,
      "The article.",
      `${name}: the redirect stays on the requested site and the extraction completes.`
    );
  }

  await SpecialPowers.popPrefEnv();
});

/**
 * Consent and single sign-on hosts hand a request on and then hand it back, so
 * a chain can leave the site and return before anything is served.
 *
 *   example.com ──▶ consent host ──▶ example.com/article
 *                   off the site      back on it, and where it lands
 *
 * Only where the chain lands says whether the read got the site it asked for.
 * Giving up at the first hop off-site would fail every site behind a consent
 * wall, which in Europe is most of them.
 */
add_task(async function test_headless_extraction_offsite_bounce() {
  const article = servePage().html`<p>The article.</p>`;
  const consent = servePage(Site.offSite).redirectsTo(article);

  const result = await readPage(servePage().redirectsTo(consent), {
    callback: pageExtractor => pageExtractor.getText(),
  });
  is(
    result.text,
    "The article.",
    "A chain that bounces off-site and back is read from where it landed."
  );
});

/**
 * Matching names prove nothing about who owns a host: the public suffix list
 * hands out suffixes such as github.io, where example.github.io and
 * other.github.io are strangers. A read that landed on example.org after
 * asking for example.com has been handed someone else's page.
 *
 *   example.com ──▶ example.org   another registrable domain, another owner
 */
add_task(async function test_headless_extraction_same_name_other_domain() {
  const strangersPage = servePage(Site.sameNameOtherDomain)
    .html`<p>A page belonging to someone else.</p>`;

  await Assert.rejects(
    readPage(servePage().redirectsTo(strangersPage), {
      untilReaching: strangersPage,
      callback: () =>
        ok(false, "The callback must not run for another registrable domain."),
    }),
    error =>
      error.name === "BlockedError" &&
      error.message.includes(strangersPage.url),
    "example.com to example.org is a block, not the same site."
  );
});

/**
 * An intranet host has no public suffix to compare, so a public domain that
 * reuses its name is not shown to be the same site by the name alone — and an
 * intranet page is exactly the kind of page that must not be read from a
 * stranger who registered the matching public name.
 *
 *   http://httpsfirst.local ──▶ http://httpsfirst.com
 *   intranet                    a public domain reusing the name
 */
add_task(async function test_headless_extraction_intranet_name_collision() {
  // HTTPS-First would upgrade the http requests before the server could.
  await SpecialPowers.pushPrefEnv({
    set: [["dom.security.https_first", false]],
  });

  const publicNamesake = servePage(Site.intranetNameOnPublicDomain)
    .html`<p>The public site that shares the name.</p>`;

  await Assert.rejects(
    readPage(servePage(Site.intranet).redirectsTo(publicNamesake), {
      untilReaching: publicNamesake,
      callback: () =>
        ok(
          false,
          "The callback must not run for a page that left the intranet host."
        ),
    }),
    error => error.name === "BlockedError",
    "The public domain reusing the intranet name is not the requested site."
  );

  await SpecialPowers.popPrefEnv();
});

/**
 * An anonymous read fetches a page the user never asked to visit, so it is
 * held to https throughout: the same hop the test above accepts for an
 * ordinary read is refused here, because content arriving in the clear can be
 * rewritten by anyone on the path.
 *
 *   https://example.com ──▶ http://www.example.com   same site, but in the clear
 */
add_task(async function test_headless_extraction_anonymous_http_downgrade() {
  // HTTPS-First would upgrade the http destination and hide the downgrade.
  await SpecialPowers.pushPrefEnv({
    set: [["dom.security.https_first", false]],
  });

  const inTheClear = servePage(Site.insecureWww).html`<p>The article.</p>`;

  await Assert.rejects(
    readPage(servePage().redirectsTo(inTheClear), {
      untilReaching: inTheClear,
      anonymousFetch: true,
      callback: () =>
        ok(false, "The callback must not run for a page downgraded to http."),
    }),
    error => error.name === "BlockedError",
    "The anonymous fetch refuses the http page."
  );

  await SpecialPowers.popPrefEnv();
});

add_task(async function test_headless_extraction_settle_delay() {
  const { PageExtractorParent } = ChromeUtils.importESModule(
    "resource://gre/actors/PageExtractorParent.sys.mjs"
  );
  const SETTLE_DELAY_MS = 150;
  const NEVER_MS = 60 * 60 * 1000;
  const { html } = MLTestUtils.serveHTML();
  // Each server answers a single request, so every load gets its own page.
  const readLatePage = async (lateContentMs, settleDelayMs) => {
    const { url, cleanup } = html`
      <div id="price">Getting prices</div>
      <script>
        setTimeout(() => {
          document.getElementById("price").textContent = "The price is $299";
        }, ${lateContentMs});
      </script>
    `;
    try {
      return await PageExtractorParent.getHeadlessExtractor({
        urlString: url,
        settleDelayMs,
        callback: async pageExtractor => pageExtractor.getText(),
      });
    } finally {
      await cleanup();
    }
  };

  is(
    (await readLatePage(NEVER_MS, 0)).text,
    "Getting prices",
    "Without a settle delay the page is read before its late content lands."
  );

  is(
    (await readLatePage(SETTLE_DELAY_MS, SETTLE_DELAY_MS)).text,
    "The price is $299",
    "With a settle delay the late content is read."
  );
});

add_task(
  async function test_headless_extraction_settle_delay_extends_timeout() {
    const { PageExtractorParent } = ChromeUtils.importESModule(
      "resource://gre/actors/PageExtractorParent.sys.mjs"
    );
    const HEADLESS_TIMEOUT_MS = 100;
    const SETTLE_DELAY_MS = 400;

    await SpecialPowers.pushPrefEnv({
      set: [
        ["browser.ml.pageExtractor.headlessTimeoutMs", HEADLESS_TIMEOUT_MS],
      ],
    });
    const { url, cleanup } = MLTestUtils.serveStalledPage();

    try {
      const start = ChromeUtils.now();
      await Assert.rejects(
        PageExtractorParent.getHeadlessExtractor({
          urlString: url,
          settleDelayMs: SETTLE_DELAY_MS,
          callback: () =>
            ok(
              false,
              "The callback must not run for a page that never loaded."
            ),
        }),
        error => error.name === "TimeoutError",
        "The stalled page still times out."
      );
      Assert.greater(
        ChromeUtils.now() - start,
        SETTLE_DELAY_MS,
        "The timeout was extended by the settle delay."
      );
    } finally {
      await cleanup();
      await SpecialPowers.popPrefEnv();
    }
  }
);

/**
 * Aborting tears down a headless load instead of waiting out a long settle
 * delay. The delay far exceeds the test timeout, so a missed abort fails.
 */
add_task(async function test_headless_extraction_settle_delay_abort() {
  const { PageExtractorParent } = ChromeUtils.importESModule(
    "resource://gre/actors/PageExtractorParent.sys.mjs"
  );
  const SETTLE_DELAY_MS = 60 * 60 * 1000;
  const { html } = MLTestUtils.serveHTML();
  const { url, cleanup } = html`<div>A page that never settles</div>`;
  const controller = new AbortController();

  const responded = TestUtils.topicObserved(
    "http-on-examine-response",
    subject => subject.QueryInterface(Ci.nsIChannel).URI.spec == url
  );
  const extraction = PageExtractorParent.getHeadlessExtractor({
    urlString: url,
    settleDelayMs: SETTLE_DELAY_MS,
    signal: controller.signal,
    callback: async pageExtractor => pageExtractor.getText(),
  });

  try {
    await responded;
    controller.abort();
    await Assert.rejects(
      extraction,
      error => error.name == "AbortError",
      "The extraction rejects with an AbortError once the signal aborts."
    );
  } finally {
    await cleanup();
  }
});

/**
 * Test page extraction on a restricted page.
 */
add_task(async function test_headless_extraction_about_blank() {
  const { PageExtractorParent } = ChromeUtils.importESModule(
    "resource://gre/actors/PageExtractorParent.sys.mjs"
  );

  await Assert.rejects(
    PageExtractorParent.getHeadlessExtractor({
      urlString: "about:blank",
      callback: () => {},
    }),
    /Only http: and https: URLs are supported/,
    "PageExtractor fails on about: pages."
  );
});

/**
 * Test page extraction on a file URL.
 */
add_task(async function test_headless_extraction_about_blank() {
  const { PageExtractorParent } = ChromeUtils.importESModule(
    "resource://gre/actors/PageExtractorParent.sys.mjs"
  );

  await Assert.rejects(
    PageExtractorParent.getHeadlessExtractor({
      urlString: "file:///NeverGonnaGiveYouUp.mp4",
      callback: () => {},
    }),
    /Only http: and https: URLs are supported/,
    "PageExtractor fails on file: URLs."
  );
});
