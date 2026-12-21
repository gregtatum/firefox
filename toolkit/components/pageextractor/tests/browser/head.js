/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

const BLANK_PAGE =
  "data:text/html;charset=utf-8,<!DOCTYPE html><title>Blank</title>Blank page";

// The test directory as a path, e.g. "/browser/toolkit/.../tests/browser/", so
// the support files can be requested from any of the mochitest server's hosts
// by prepending an origin such as https://example.com.
const TEST_DIR = getRootDirectory(gTestPath).replace(
  "chrome://mochitests/content",
  ""
);

/** @type {import("../../../ml/tests/MLTestUtils.sys.mjs")} */
const { MLTestUtils } = ChromeUtils.importESModule(
  "resource://testing-common/MLTestUtils.sys.mjs"
);

/**
 * The hosts the mochitest server answers for, each named by the role it plays
 * in the same-site rules a headless read enforces. A test names the kind of
 * host its case is about; this table says which host that is.
 */
const Site = {
  /** The site the read asked for. */
  requested: "https://example.com",
  /** The same site reached by its www host, the way an apex redirects to www. */
  www: "https://www.example.com",
  /** The same site on a locale or mobile subdomain. */
  subdomain: "https://test1.example.com",
  /** The requested site before an https upgrade. */
  // eslint-disable-next-line sdl/no-insecure-url
  insecure: "http://example.com",
  /** The www host of the requested site, downgraded to http. */
  // eslint-disable-next-line sdl/no-insecure-url
  insecureWww: "http://www.example.com",
  /** Somewhere else entirely, the way bot detection sends a request away. */
  offSite: "https://w3c-test.org",
  /**
   * The same name under another public suffix. A same-name host can belong to
   * anyone, so this is not the requested site.
   */
  sameNameOtherDomain: "https://example.org",
  /** An intranet host, with no public suffix to compare. */
  // eslint-disable-next-line sdl/no-insecure-url
  intranet: "http://httpsfirst.local",
  /** A public domain that reuses the intranet host's name. */
  // eslint-disable-next-line sdl/no-insecure-url
  intranetNameOnPublicDomain: "http://httpsfirst.com",
};

/**
 * @param {TemplateStringsArray} strings
 * @param {any[]} values
 * @returns {string}
 */
function joinTemplate(strings, values) {
  return strings.reduce(
    (result, string, i) =>
      result + string + (i < values.length ? values[i] : ""),
    ""
  );
}

/**
 * The loads the parent process has seen for pages built by `servePage()`, so a
 * page can be asked when it was requested or answered even after that has
 * already happened. Only pages a test built are watched, and a page loaded
 * more than once reports the first of those loads.
 */
const loadLog = {
  /**
   * @type {Map<string, {
   *   requested: PromiseWithResolvers<BrowsingContext>,
   *   responded: PromiseWithResolvers<BrowsingContext>,
   * }>}
   */
  loads: new Map(),

  /** @param {string} url */
  watch(url) {
    let entry = this.loads.get(url);
    if (!entry) {
      entry = {
        requested: Promise.withResolvers(),
        responded: Promise.withResolvers(),
      };
      this.loads.set(url, entry);
    }
    return entry;
  },

  observe(subject, topic) {
    const channel = subject.QueryInterface(Ci.nsIChannel);
    const entry = this.loads.get(channel.URI.spec);
    if (!entry) {
      return;
    }
    const { targetBrowsingContext } = channel.loadInfo;
    if (topic === "http-on-modify-request") {
      entry.requested.resolve(targetBrowsingContext);
    } else {
      entry.responded.resolve(targetBrowsingContext);
    }
  },
};

Services.obs.addObserver(loadLog, "http-on-modify-request");
Services.obs.addObserver(loadLog, "http-on-examine-response");

/** The held loads that have not been released, so none outlives the file. */
const heldTokens = new Set();
let nextHoldToken = 0;

// Every page gets an identity of its own, so that two pages a test describes
// the same way are still two pages: one is never answered from the other's
// cache entry, and neither is mistaken for the other in the load log.
let nextPageId = 0;

registerCleanupFunction(async () => {
  Services.obs.removeObserver(loadLog, "http-on-modify-request");
  Services.obs.removeObserver(loadLog, "http-on-examine-response");
  // The browsing contexts the log holds must not outlive the test.
  loadLog.loads.clear();
  for (const token of [...heldTokens]) {
    await releaseHeldLoad(token);
  }
});

/** @param {string} token */
async function releaseHeldLoad(token) {
  heldTokens.delete(token);
  await fetch(`${Site.requested}${TEST_DIR}page.sjs?release=${token}`);
}

/** @param {TestPage | string} page */
function urlOf(page) {
  return typeof page === "string" ? page : page.url;
}

/**
 * A page the mochitest server serves, described by what a site does with it:
 * the markup it carries, what it answers with, where it sends the browser and
 * when. A page stands in for its URL wherever one is wanted, so it can be the
 * destination of another page or the subject of a read.
 *
 * Every call describing a page returns a new one, leaving the page it was
 * called on alone, so one page can be reused across several cases.
 *
 * Build one with `servePage()`.
 */
class TestPage {
  #site;
  #params;
  /** @type {Promise<BrowsingContext> | null} */
  #loadEnded = null;

  /**
   * @param {string} site - One of `Site`.
   * @param {URLSearchParams} params
   */
  constructor(site, params) {
    this.#site = site;
    this.#params = params;
  }

  /**
   * @param {Record<string, string | number>} params
   * @returns {TestPage}
   */
  #with(params) {
    const next = new URLSearchParams(this.#params);
    for (const [key, value] of Object.entries(params)) {
      next.set(key, String(value));
    }
    return new TestPage(this.#site, next);
  }

  /**
   * The page's markup, as a tagged template so an editor highlights and lints
   * it.
   *
   * @param {TemplateStringsArray} strings
   * @param {...any} values
   * @returns {TestPage}
   */
  html(strings, ...values) {
    return this.#with({ body: joinTemplate(strings, values) });
  }

  /**
   * @param {string} text
   * @returns {TestPage}
   */
  title(text) {
    return this.#with({ title: text });
  }

  /**
   * @param {number} code - The status to answer with, e.g. 404.
   * @returns {TestPage}
   */
  status(code) {
    return this.#with({ status: code });
  }

  /**
   * Answers with no document at all, the way an endpoint a page pings answers
   * 204. A navigation to it starts but never replaces the page that started
   * it, which is what a download does too — see `servesDownload()`, which a
   * read that may save the file cannot use.
   *
   * @returns {TestPage}
   */
  answersNoContent() {
    return this.#with({ status: 204 });
  }

  /**
   * Answers with a file to save rather than a page to show, so a navigation to
   * it leaves the page that started it in place.
   *
   * @param {object} [options]
   * @param {string} [options.filename]
   * @returns {TestPage}
   */
  servesDownload({ filename = "installer.bin" } = {}) {
    return this.#with({ download: filename });
  }

  /**
   * Answers with a redirect, the way a site sends a request on before serving
   * its content.
   *
   * @param {TestPage | string} page
   * @param {object} [options]
   * @param {number} [options.status]
   * @returns {TestPage}
   */
  redirectsTo(page, { status = 302 } = {}) {
    return this.#with({ location: urlOf(page), status });
  }

  /**
   * Sends the browser somewhere else once this page is served, the way a
   * challenge page is reached without the server redirecting, or a download
   * page starts its download.
   *
   * @param {TestPage | string} page
   * @param {object} [options]
   * @param {"meta refresh" | "location.replace" | "location.assign"
   *   | "location.href"} [options.via] - How the page sends the browser away.
   * @param {"parse" | "DOMContentLoaded" | "load"} [options.when] - When it
   *   does, for everything but a meta refresh, which runs once the page loads.
   * @returns {TestPage}
   */
  navigatesTo(page, { via = "location.href", when = "parse" } = {}) {
    return this.#with({ navigate: urlOf(page), via, when });
  }

  /**
   * Rewrites its own address without loading a page, the way a single-page app
   * moves between views.
   *
   * @param {object} options
   * @param {"history.pushState" | "history.replaceState"
   *   | "location.hash"} options.via
   * @param {string} options.to - The address to move to, e.g. "/another-view".
   * @returns {TestPage}
   */
  rewritesAddress({ via, to }) {
    return this.#with({ navigate: to, via });
  }

  /**
   * Schedules a reload of itself, the way a news front page keeps itself
   * current.
   *
   * @param {number} seconds
   * @param {object} [options]
   * @param {"meta" | "header"} [options.via]
   * @returns {TestPage}
   */
  refreshesAfter(seconds, { via = "meta" } = {}) {
    return this.#with(
      via === "meta" ? { refresh: seconds } : { "refresh-header": seconds }
    );
  }

  /**
   * The raw content of a `<meta http-equiv="refresh">`, for declarations that
   * do not parse and are expected to be dropped.
   *
   * @param {string} content
   * @returns {TestPage}
   */
  refreshDeclaration(content) {
    return this.#with({ refresh: content });
  }

  /**
   * Accepts the request but holds the answer until `release()`, so a test can
   * act while the load is still going.
   *
   * @returns {TestPage}
   */
  heldUntilReleased() {
    const token = String(++nextHoldToken);
    heldTokens.add(token);
    return this.#with({ hold: token });
  }

  /** Answers a request this page is holding. */
  async release() {
    await releaseHeldLoad(this.#params.get("hold"));
  }

  get url() {
    const url = `${this.#site}${TEST_DIR}page.sjs?${this.#params}`;
    loadLog.watch(url);
    return url;
  }

  /** @returns {Promise<BrowsingContext>} The context that requested this page. */
  get requested() {
    return loadLog.watch(this.url).requested.promise;
  }

  /** @returns {Promise<BrowsingContext>} Resolves once the server answers. */
  get responded() {
    return loadLog.watch(this.url).responded.promise;
  }

  /**
   * @returns {Promise<BrowsingContext>} Resolves once the navigation to this
   *   page has ended, whether or not it replaced the page that started it.
   */
  get loadEnded() {
    this.#loadEnded ??= this.responded.then(async browsingContext => {
      await TestUtils.waitForCondition(
        () => !browsingContext.webProgress.isLoadingDocument,
        "Waiting for the navigation to end."
      );
      return browsingContext;
    });
    return this.#loadEnded;
  }

  /**
   * Whether the page that started this load got ready while the load was still
   * held. Queued behind that page's own idle callback and frames, so it
   * settles only once the page is ready. False when a read that did not wait
   * already closed the page.
   *
   * @returns {Promise<boolean>}
   */
  async readyWhileHeld() {
    return SpecialPowers.spawn(await this.requested, [], async () => {
      await new Promise(resolve => content.requestIdleCallback(resolve));
      await new Promise(resolve =>
        content.requestAnimationFrame(() =>
          content.requestAnimationFrame(resolve)
        )
      );
      return docShell.QueryInterface(Ci.nsIWebProgress).isLoadingDocument;
    }).catch(error => {
      if (error.name !== "AbortError") {
        throw error;
      }
      return false;
    });
  }
}

/**
 * Serves a page from the mochitest server. Chain the calls on `TestPage` to say
 * what the page does.
 *
 * @param {string} [site] - One of `Site`, defaulting to the requested site.
 * @returns {TestPage}
 */
function servePage(site = Site.requested) {
  return new TestPage(site, new URLSearchParams({ id: String(++nextPageId) }));
}

/**
 * Reads a page in a headless browser.
 *
 * @param {TestPage | string} page
 * @param {object} options - Passed on to `getHeadlessExtractor`.
 * @param {TestPage | string} [options.untilReaching] - Give the read its
 *   deadline as soon as the load reaches this location, rather than leaving the
 *   test to wait the deadline out.
 * @returns {Promise<any>}
 */
async function readPage(page, { untilReaching, ...options } = {}) {
  const { PageExtractorParent } = ChromeUtils.importESModule(
    "resource://gre/actors/PageExtractorParent.sys.mjs"
  );
  const read = () =>
    PageExtractorParent.getHeadlessExtractor({
      urlString: urlOf(page),
      ...options,
    });

  if (!untilReaching) {
    return read();
  }

  const reached = TestUtils.topicObserved(
    "page-extractor-headless-location",
    (_subject, data) => data === urlOf(untilReaching)
  );
  const reading = read();
  await Promise.race([reached, reading]);
  PageExtractorParent.expireHeadlessLoadsForTesting();
  return reading;
}

/**
 * Click the reader-mode button if the reader-mode button is available.
 * Fails if the reader-mode button is hidden.
 */
async function toggleReaderMode() {
  const readerButton = document.getElementById("reader-mode-button");
  await BrowserTestUtils.waitForMutationCondition(
    readerButton,
    { attributes: true, attributeFilter: ["hidden"] },
    () => readerButton.hidden === false
  );

  readerButton.getAttribute("readeractive")
    ? info("Exiting reader mode")
    : info("Entering reader mode");

  const readyPromise = readerButton.getAttribute("readeractive")
    ? BrowserTestUtils.waitForMutationCondition(
        readerButton,
        { attributes: true, attributeFilter: ["readeractive"] },
        () => !readerButton.getAttribute("readeractive")
      )
    : BrowserTestUtils.waitForContentEvent(
        gBrowser.selectedBrowser,
        "AboutReaderContentReady"
      );

  click(readerButton, "Clicking the reader-mode button");
  await readyPromise;
}

function click(button, message) {
  info(message);
  if (button.hidden) {
    throw new Error("The button was hidden when trying to click it.");
  }
  button.click();
}

/**
 * @param {string} file
 */
async function openSupportFile(file) {
  // Support files can be served up from example.com
  const url_prefix = "https://example.com/browser/";
  const path_prefix = "toolkit/components/pageextractor/tests/browser/";
  const url = url_prefix + path_prefix + file;

  // Start the tab at a blank page.
  const tab = await BrowserTestUtils.openNewForegroundTab(
    gBrowser,
    BLANK_PAGE,
    true // waitForLoad
  );

  BrowserTestUtils.startLoadingURIString(tab.linkedBrowser, url);
  await BrowserTestUtils.browserLoaded(
    tab.linkedBrowser,
    /* includeSubFrames */ false,
    url
  );

  async function cleanup() {
    if (url.endsWith(".pdf")) {
      // Wait for the PDFViewerApplication to be closed before removing the
      // tab to avoid spurious errors and potential intermittents.
      await SpecialPowers.spawn(tab.linkedBrowser, [], async () => {
        const viewer = content.wrappedJSObject.PDFViewerApplication;
        await viewer.testingClose();
      });
    }
    BrowserTestUtils.removeTab(tab);
  }

  return {
    cleanup,
    /**
     * @returns {PageExtractorParent}
     */
    getPageExtractor() {
      return tab.linkedBrowser.browsingContext.currentWindowGlobal.getActor(
        "PageExtractor"
      );
    },
  };
}

/**
 * @param {BrowsingContext} browsingContext
 * @returns {Promise<boolean>} Whether a load is still going in the page.
 */
function isLoading(browsingContext) {
  return SpecialPowers.spawn(
    browsingContext,
    [],
    () => docShell.QueryInterface(Ci.nsIWebProgress).isLoadingDocument
  );
}
