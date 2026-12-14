/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// @ts-check

/**
 * Site-specific handling, looked up from the page URL. A site's DOM strategy
 * and its extractor share one entry, so the generic walk never filters out
 * content that the site's extractor was not run to replace.
 */

/**
 * @import { GetTextOptions, ExtractionStrategy } from './PageExtractor.d.ts'
 * @import { PageExtractorPhase } from './PageExtractorEvents.sys.mjs'
 */

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";
import { PageExtractorEvent } from "moz-src:///toolkit/components/pageextractor/PageExtractorEvents.sys.mjs";

const lazy = XPCOMUtils.declareLazy({
  SearchStaticData:
    "moz-src:///toolkit/components/search/SearchStaticData.sys.mjs",
  shouldExtractYouTube:
    "moz-src:///toolkit/components/pageextractor/YouTubeExtraction.sys.mjs",
  getYouTubeContent:
    "moz-src:///toolkit/components/pageextractor/YouTubeExtraction.sys.mjs",
  youtubeTimeoutMs: {
    pref: "browser.pageextractor.youtube.timeoutMs",
    default: 3000,
  },
});

/**
 * @typedef {object} SiteExtraction
 * @property {string} text - The site's text for the read.
 * @property {boolean} replacesContent - True when `text` replaces the walk,
 *   false when it is prepended to it.
 * @property {string} strategy - The strategy recorded for the read.
 */

/**
 * @typedef {object} SiteExtractor
 * @property {string} name - Recorded as the strategy of the `extractor` trace.
 * @property {(url: URL) => boolean} matches - Whether the entry handles the
 *   page at `url`.
 * @property {ExtractionStrategy} [domStrategy] - How the generic walk treats
 *   the page.
 * @property {SiteContentExtractor} [extractor] - Reads the site's content
 *   alongside the walk.
 */

/**
 * @typedef {object} SiteContentExtractor
 * @property {PageExtractorPhase} phase - The phase `extract` is traced as.
 * @property {(document: Document, url: URL, options: GetTextOptions, event: PageExtractorEvent) => Promise<SiteExtraction>} extract
 *   Finishes `event` with its status. Resolves with empty text when there is
 *   nothing, so only the walk is used.
 */

/** @type {SiteExtractor[]} */
const SITE_EXTRACTORS = [
  {
    name: "google-search",
    matches: url =>
      !!lazy.SearchStaticData.getAlternateDomains(url.hostname).length &&
      url.pathname === "/search" &&
      url.searchParams.has("q"),
    // Filter out <cite> elements which contain URL breadcrumbs like
    // "https://www.example.com > path > to > page" that confuse LLMs.
    // Only format block anchors as markdown if they contain a cite element.
    domStrategy: {
      name: "google-search",
      filterSelector: "cite",
      formatBlockAnchorsAsMarkdown: true,
      formatBlockAnchorSelector: "cite",
    },
  },
  {
    name: "youtube",
    matches: url => lazy.shouldExtractYouTube(url),
    domStrategy: {
      name: "youtube",
      filterSelector: [
        "transcript-segment-view-model",
        "ytd-transcript-segment-renderer",
        "ytd-video-description-transcript-section-renderer",
        'button[aria-label="Show transcript"]',
        'button[aria-label="Transcript"]',
        "ytd-masthead",
        "ytd-watch-next-secondary-results-renderer",
        "ytd-comments",
        "ytd-merch-shelf-renderer",
      ].join(", "),
      formatBlockAnchorsAsMarkdown: false,
      formatBlockAnchorSelector: null,
    },
    extractor: {
      phase: PageExtractorEvent.Phase.youtubeExtract,
      async extract(document, url, options, event) {
        const result = await lazy.getYouTubeContent(document, {
          timeoutMs: lazy.youtubeTimeoutMs,
          sufficientLength:
            options.sufficientTranscriptLength ?? options.sufficientLength,
          currentVideoId: url.searchParams.get("v"),
        });
        event.finish({
          status: result.text ? "success" : "empty",
          textLength: result.text.length,
        });
        return {
          text: result.text,
          replacesContent: result.replacesContent,
          strategy: result.replacesContent
            ? "youtube-transcript"
            : "youtube-dom",
        };
      },
    },
  },
];

/**
 * Finds the entry that handles a read. The first match wins.
 *
 * @param {URL | null} url - Null when the read has no parsable URL.
 * @returns {SiteExtractor | null} null when no entry matches.
 */
export function findSiteExtractor(url) {
  if (!url) {
    return null;
  }
  return SITE_EXTRACTORS.find(site => site.matches(url)) ?? null;
}
