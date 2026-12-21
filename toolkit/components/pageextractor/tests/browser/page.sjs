/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

/* globals getObjectState, setObjectState */

// This file serves the pages the tests read. A page here can redirect, send
// the browser somewhere else once it loads, answer with a file or with
// nothing, or hold its answer open while the test looks at the page that
// asked for it.
//
// Real sites do all of this while a read is in progress, and how a read
// handles it is most of what these tests are checking. So the tests use a
// real server on real hosts rather than standing in for one.

const STATUS_TEXT = {
  200: "OK",
  204: "No Content",
  301: "Moved Permanently",
  302: "Found",
  404: "Not Found",
};

const NAVIGATIONS = {
  "location.replace": target => `location.replace(${target})`,
  "location.assign": target => `location.assign(${target})`,
  "location.href": target => `location.href = ${target}`,
  "location.hash": target => `location.hash = ${target}`,
  "history.pushState": target => `history.pushState({}, "", ${target})`,
  "history.replaceState": target => `history.replaceState({}, "", ${target})`,
};

const TIMINGS = {
  parse: statement => statement,
  DOMContentLoaded: statement =>
    `addEventListener("DOMContentLoaded", () => { ${statement}; })`,
  // Queued from the load event rather than run in it, so the load that brought
  // the page in has fully ended before the navigation starts.
  load: statement =>
    `addEventListener("load", () => setTimeout(() => { ${statement}; }))`,
};

// response.write() narrows each character to a byte, so anything outside
// ASCII would reach the page as mojibake.
function writeUtf8(response, text) {
  const stream = Cc["@mozilla.org/binaryoutputstream;1"].createInstance(
    Ci.nsIBinaryOutputStream
  );
  stream.setOutputStream(response.bodyOutputStream);
  stream.writeByteArray(new TextEncoder().encode(text));
}

function heldKey(token) {
  return `page-extractor-held-load-${token}`;
}

function handleRequest(request, response) {
  const params = new URLSearchParams(request.queryString);

  const released = params.get("release");
  if (released !== null) {
    getObjectState(heldKey(released), held => held?.wrappedJSObject.release());
    response.setStatusLine(request.httpVersion, "200", "OK");
    return;
  }

  const token = params.get("hold");
  if (token === null) {
    answer(request, response, params);
    return;
  }

  response.processAsync();
  const held = {
    release() {
      answer(request, response, params);
      response.finish();
    },
    QueryInterface: ChromeUtils.generateQI([]),
  };
  held.wrappedJSObject = held;
  setObjectState(heldKey(token), held);
}

function answer(request, response, params) {
  const status = Number(params.get("status") ?? 200);
  const statusText = STATUS_TEXT[status] ?? "OK";

  const location = params.get("location");
  if (location !== null) {
    response.setStatusLine(request.httpVersion, String(status), statusText);
    response.setHeader("Location", location, false);
    return;
  }

  const download = params.get("download");
  if (download !== null) {
    response.setHeader(
      "Content-Disposition",
      `attachment; filename="${download}"`,
      false
    );
    response.setHeader("Content-Type", "text/plain", false);
    writeUtf8(response, "A download.");
    return;
  }

  const refreshHeader = params.get("refresh-header");
  if (refreshHeader !== null) {
    response.setHeader("Refresh", refreshHeader, false);
  }

  response.setStatusLine(request.httpVersion, String(status), statusText);
  if (status === 204) {
    return;
  }
  response.setHeader("Content-Type", "text/html; charset=utf-8", false);
  writeUtf8(response, buildDocument(params));
}

function buildDocument(params) {
  const head = ['<meta charset="utf-8">'];

  const title = params.get("title");
  if (title !== null) {
    head.push(`<title>${title}</title>`);
  }

  const via = params.get("via");
  const target = params.get("navigate");
  if (via === "meta refresh") {
    head.push(`<meta http-equiv="refresh" content="0; url=${target}">`);
  }

  // The raw content of a declaration the docshell may well drop, so it is
  // written out as it was given.
  const refresh = params.get("refresh");
  if (refresh !== null) {
    head.push(`<meta http-equiv="refresh" content="${refresh}">`);
  }

  let script = "";
  if (via !== null && via !== "meta refresh") {
    const timing = TIMINGS[params.get("when") ?? "parse"];
    script = `<script>${timing(NAVIGATIONS[via](JSON.stringify(target)))};</script>`;
  }

  const body = params.get("body") ?? "";
  return `<!DOCTYPE html><html><head>${head.join("")}</head><body>${body}${script}</body></html>`;
}
