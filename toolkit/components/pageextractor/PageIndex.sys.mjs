/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// @ts-check

/**
 * Ranks a page's text against a search query with BM25, the same ranking
 * function full text search engines use, and picks which blocks of it to
 * show for that query within a character budget. Scoring itself is done by
 * SQLite's FTS5 extension in an in-memory, short-lived database, off the
 * main thread.
 *
 * @import { TextBlock } from "./PageExtractor.d.ts"
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  LanguageDetector:
    "moz-src:///toolkit/components/translations/LanguageDetector.sys.mjs",
  Sqlite: "resource://gre/modules/Sqlite.sys.mjs",
});

// Accent-insensitive matching, with no stemming: the only stemmer SQLite's
// FTS5 ships is "porter", which assumes English morphology.
// TODO: no word segmentation for CJK/Thai; consider FTS5's "trigram" tokenizer.
const FTS5_TOKENIZER = "unicode61 remove_diacritics 2";
// Porter stemming ("running" matches "run") added on top, only used for
// text confidently detected as English.
const FTS5_ENGLISH_TOKENIZER = "porter " + FTS5_TOKENIZER;

// Typo correction only considers words at least this long (shorter words are
// too often a couple of edits away from an unrelated word) and allows at
// most this many edits with mozStorage's levenshteinDistance.
const FUZZY_MIN_LENGTH = 5;
const FUZZY_MAX_EDITS = 2;

/**
 * @param {string} text
 * @returns {string[]} Lowercased words.
 */
export function tokenize(text) {
  // \p{L} and \p{N} are Unicode letters and numbers, matched as runs, so
  // this splits on punctuation/whitespace/symbols without assuming a script.
  // TODO: CJK/Thai have no spaces, so a run becomes one giant token;
  // consider Intl.Segmenter({ granularity: "word" }).
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * @param {string[]} texts
 * @returns {Promise<boolean>}
 */
async function isConfidentlyEnglish(texts) {
  const sample = texts.join("\n");
  if (!sample.trim()) {
    return false;
  }
  const { language, confident } =
    await lazy.LanguageDetector.detectLanguage(sample);
  return confident && language == "en";
}

/**
 * Ranks a fixed list of texts against query tokens with BM25, in a
 * short-lived in-memory SQLite database. Close it when done.
 */
export class PageIndex {
  /** @type {mozIStorageAsyncConnection} */
  #storage;
  /** @type {OpenedConnection} The Sqlite.sys.mjs wrapper of #storage. */
  #db;
  /** @type {number} */
  #count;

  /**
   * How many of the input texts contain each word, before stemming. Used to
   * tell whether a query word needs typo correction, and to find the
   * closest word on the page when it does.
   *
   * @type {Map<string, number>}
   */
  vocabulary = new Map();

  /**
   * @param {mozIStorageAsyncConnection} connection
   * @param {OpenedConnection} db
   * @param {number} count
   */
  constructor(connection, db, count) {
    this.#storage = connection;
    this.#db = db;
    this.#count = count;
  }

  /**
   * @param {string[]} texts
   * @returns {Promise<PageIndex>}
   */
  static async create(texts) {
    const connection = await new Promise((resolve, reject) =>
      Services.storage.openAsyncDatabase("memory", 0, 0, (status, db) =>
        Components.isSuccessCode(status)
          ? resolve(
              /** @type {mozIStorageConnection} */ (db).QueryInterface(
                Ci.mozIStorageAsyncConnection
              )
            )
          : reject(new Error(`Could not open the page index: ${status}`))
      )
    );
    let db;
    try {
      await new Promise((resolve, reject) =>
        connection.loadExtension("fts5", status =>
          Components.isSuccessCode(status)
            ? resolve()
            : reject(new Error(`Could not load FTS5: ${status}`))
        )
      );
      db = await lazy.Sqlite.wrapStorageConnection({ connection });
      const blocksTokenizer = (await isConfidentlyEnglish(texts))
        ? FTS5_ENGLISH_TOKENIZER
        : FTS5_TOKENIZER;
      await db.execute(
        `CREATE VIRTUAL TABLE blocks USING fts5(body, tokenize = "${blocksTokenizer}")`
      );
      await db.execute(
        `CREATE VIRTUAL TABLE words USING fts5(body, tokenize = "${FTS5_TOKENIZER}")`
      );
      await db.execute(
        "CREATE VIRTUAL TABLE vocabulary USING fts5vocab(words, row)"
      );
      const rows = texts.map((body, id) => ({ id, body }));
      if (rows.length) {
        await db.execute(
          "INSERT INTO blocks(rowid, body) VALUES (:id, :body)",
          rows
        );
        await db.execute(
          "INSERT INTO words(rowid, body) VALUES (:id, :body)",
          rows
        );
      }
      const index = new PageIndex(connection, db, texts.length);
      for (const row of await db.execute("SELECT term, doc FROM vocabulary")) {
        index.vocabulary.set(
          row.getResultByName("term"),
          row.getResultByName("doc")
        );
      }
      return index;
    } catch (error) {
      await db?.close();
      connection.asyncClose();
      throw error;
    }
  }

  /**
   * Replace query tokens that are not on the page with the closest page
   * word, so a typo still matches. Checks an adjacent-letter swap (the most
   * common kind of typo) before falling back to a SQL query using
   * mozStorage's levenshteinDistance.
   *
   * @param {string[]} tokens
   * @returns {Promise<string[]>}
   */
  async correctTypos(tokens) {
    return Promise.all(
      tokens.map(async token => {
        if (token.length < FUZZY_MIN_LENGTH || this.vocabulary.has(token)) {
          return token;
        }
        for (let i = 0; i < token.length - 1; i++) {
          const swapped =
            token.slice(0, i) + token[i + 1] + token[i] + token.slice(i + 2);
          if (this.vocabulary.has(swapped)) {
            return swapped;
          }
        }
        const [row] = await this.#db.execute(
          `SELECT term, levenshteinDistance(term, :token) AS distance
           FROM vocabulary
           WHERE substr(term, 1, 1) = substr(:token, 1, 1)
             AND abs(length(term) - length(:token)) <= :limit
             AND distance <= :limit
           ORDER BY distance, doc DESC
           LIMIT 1`,
          { token, limit: FUZZY_MAX_EDITS }
        );
        return row?.getResultByName("term") ?? token;
      })
    );
  }

  /**
   * BM25 score of every input text against the tokens, in input order.
   *
   * @param {string[]} tokens
   * @param {boolean} [normalize] - Scale the scores so the best is 1.
   * @returns {Promise<number[]>}
   */
  async scores(tokens, normalize = true) {
    const scores = new Array(this.#count).fill(0);
    const unique = [...new Set(tokens)];
    if (unique.length) {
      const rows = await this.#db.execute(
        "SELECT rowid, bm25(blocks) AS score FROM blocks WHERE blocks MATCH :query",
        { query: unique.map(token => `"${token}"`).join(" OR ") }
      );
      // FTS5 reports better matches as more negative.
      for (const row of rows) {
        scores[row.getResultByName("rowid")] = -row.getResultByName("score");
      }
    }
    const max = Math.max(0, ...scores);
    return max && normalize ? scores.map(score => score / max) : scores;
  }

  async close() {
    await this.#db.close();
    await new Promise(resolve => this.#storage.asyncClose(resolve));
  }
}

/**
 * @typedef {TextBlock & { heading: string | null }} HeadedBlock
 */

/**
 * Labels each block with the text of its nearest preceding heading, for
 * display, not for grouping or packing.
 *
 * @param {TextBlock[]} blocks
 * @returns {HeadedBlock[]}
 */
export function withNearestHeading(blocks) {
  let heading = null;
  return blocks.map(block => {
    const labeled = { ...block, heading: block.headingLevel ? null : heading };
    if (block.headingLevel) {
      heading = block.text;
    }
    return labeled;
  });
}

/**
 * Picks which blocks to show for a query: the best-scoring blocks and their
 * immediate document-order neighbours, within a character budget.
 *
 * @param {TextBlock[]} blocks
 * @param {number[]} scores - Aligned to blocks, such as from PageIndex.scores().
 * @param {object} options
 * @param {number} options.budget - Max total characters of selected blocks.
 * @param {number} [options.neighbourSpan] - Blocks to also include on each
 *   side of a hit, so a match isn't shown without its surrounding context.
 * @returns {number[]} Indexes of the selected blocks, in document order.
 */
export function selectBlocks(blocks, scores, { budget, neighbourSpan = 1 }) {
  const order = scores
    .map((score, index) => ({ score, index }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ index }) => index);

  const selected = new Set();
  const expanded = new Set();
  let remaining = budget;
  const take = index => {
    if (index < 0 || index >= blocks.length || selected.has(index)) {
      return false;
    }
    const length = blocks[index].text.length;
    if (length > remaining) {
      return false;
    }
    selected.add(index);
    remaining -= length;
    return true;
  };

  for (const index of order) {
    if (remaining <= 0) {
      break;
    }
    take(index);
    if (selected.has(index) && !expanded.has(index)) {
      expanded.add(index);
      for (let offset = 1; offset <= neighbourSpan; offset++) {
        take(index - offset);
        take(index + offset);
      }
    }
  }

  return [...selected].sort((a, b) => a - b);
}

/**
 * Picks which blocks to show without a query: the lead (text before the
 * first heading) and the opening of each section, within a character
 * budget. Reuses selectBlocks with every heading block scored 1 and
 * everything else 0, since the lead itself would otherwise score 0 and
 * never be picked, it is budgeted for and included separately.
 *
 * @param {TextBlock[]} blocks
 * @param {object} options
 * @param {number} options.budget - Max total characters of selected blocks.
 * @returns {number[]} Indexes of the selected blocks, in document order.
 */
export function selectOverviewBlocks(blocks, { budget }) {
  const firstHeading = blocks.findIndex(block => block.headingLevel);
  const leadEnd = firstHeading < 0 ? blocks.length : firstHeading;

  const lead = [];
  let remaining = budget;
  for (let i = 0; i < leadEnd; i++) {
    if (blocks[i].text.length > remaining) {
      break;
    }
    lead.push(i);
    remaining -= blocks[i].text.length;
  }

  const headingScores = blocks.map(block => (block.headingLevel ? 1 : 0));
  const sections = selectBlocks(blocks, headingScores, {
    budget: remaining,
    neighbourSpan: 1,
  });

  return [...new Set([...lead, ...sections])].sort((a, b) => a - b);
}
