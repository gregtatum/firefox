/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { sinon } = ChromeUtils.importESModule(
  "resource://testing-common/Sinon.sys.mjs"
);
const { MockEngineManager } = ChromeUtils.importESModule(
  "resource://testing-common/AIWindowTestUtils.sys.mjs"
);
const { AuthProvider } = ChromeUtils.importESModule(
  "moz-src:///browser/components/aiwindow/models/AuthProvider.sys.mjs"
);
const { PURPOSES } = ChromeUtils.importESModule(
  "moz-src:///browser/components/aiwindow/models/Utils.sys.mjs"
);
const { AIWindowUI } = ChromeUtils.importESModule(
  "moz-src:///browser/components/aiwindow/ui/modules/AIWindowUI.sys.mjs"
);
const { IntentClassifier } = ChromeUtils.importESModule(
  "moz-src:///browser/components/aiwindow/models/IntentClassifier.sys.mjs"
);

const { handleMessage } = ChromeUtils.importESModule(
  "moz-src:///browser/components/ai/driver/BrowserAIDriver.sys.mjs"
);

add_setup(async function () {
  await SpecialPowers.pushPrefEnv({
    set: [["browser.search.suggest.enabled", false]],
  });
  sinon.stub(IntentClassifier, "_createEngine").resolves({
    run() {
      return [
        { label: "chat", score: 0.99 },
        { label: "search", score: 0.01 },
      ];
    },
  });
  registerCleanupFunction(() => {
    IntentClassifier._createEngine.restore();
  });
});

add_task(async function test_sidebar_chat_turn_e2e() {
  const signInStub = sinon.stub(AuthProvider, "maybeSignIn").resolves(true);
  const mockEngineManager = new MockEngineManager();

  try {
    await handleMessage("open_sidebar");
    const sidebarBrowser = window.document.getElementById("ai-window-browser");
    ok(sidebarBrowser, "The sidebar browser is present.");
    ok(
      sidebarBrowser.contentDocument?.querySelector("ai-window:defined"),
      "The ai-window custom element is defined."
    );

    await handleMessage(
      "submit_chat_turn",
      "What is the answer to everything?"
    );
    await mockEngineManager.respondTo({
      purpose: PURPOSES.CHAT,
      response: "The answer is 42.",
    });
    await handleMessage("wait_for_turn_complete");

    const messages = await handleMessage("get_rendered_messages");
    const userMessage = messages.find(message => message.role === "user");
    const assistantMessage = messages.find(
      message => message.role === "assistant"
    );

    ok(userMessage, "The user's question was rendered.");
    is(
      userMessage.message,
      "What is the answer to everything?",
      "The rendered user message matches what was submitted."
    );
    ok(assistantMessage, "An assistant message was rendered.");
    ok(
      assistantMessage.hasRendered,
      "The assistant message finished rendering."
    );
    Assert.ok(
      assistantMessage.message.includes("42"),
      "The rendered assistant message contains the mocked response."
    );
  } finally {
    await mockEngineManager.cleanupMocks();
    signInStub.restore();
    AIWindowUI.closeSidebar(window);
  }
});

add_task(async function test_get_last_usage_returns_the_turns_token_counts() {
  const signInStub = sinon.stub(AuthProvider, "maybeSignIn").resolves(true);
  const mockEngineManager = new MockEngineManager();

  try {
    await handleMessage("open_sidebar");
    await handleMessage("submit_chat_turn", "What is the capital of France?");
    await mockEngineManager.respondTo({
      purpose: PURPOSES.CHAT,
      response: {
        text: "Paris.",
        tokens: null,
        isPrompt: false,
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
    });
    await handleMessage("wait_for_turn_complete");

    const { usage } = await handleMessage("get_last_usage");
    is(usage.prompt_tokens, 10);
    is(usage.completion_tokens, 5);
    is(usage.total_tokens, 15);
  } finally {
    await mockEngineManager.cleanupMocks();
    signInStub.restore();
    AIWindowUI.closeSidebar(window);
  }
});

add_task(async function test_submit_chat_turn_sends_current_tab_context() {
  const signInStub = sinon.stub(AuthProvider, "maybeSignIn").resolves(true);
  const mockEngineManager = new MockEngineManager();
  const testUrl =
    "data:text/html,<title>Driver Test Page</title>Hello from the driver test page";

  try {
    const loaded = BrowserTestUtils.browserLoaded(
      window.gBrowser.selectedBrowser,
      false,
      testUrl
    );
    BrowserTestUtils.startLoadingURIString(
      window.gBrowser.selectedBrowser,
      testUrl
    );
    await loaded;

    await handleMessage("open_sidebar");
    await handleMessage("submit_chat_turn", "What does this page say?");

    const { request, respond } = await mockEngineManager.captureRequest({
      purpose: PURPOSES.CHAT,
    });
    const sentMessages = request.args ?? [];
    const contextMessage = sentMessages.find(
      message => message.role === "user" && message.content?.includes(testUrl)
    );
    ok(
      contextMessage,
      "The current tab's URL was sent as real-time context, matching what a real " +
        "user submitting from the sidebar would send via the implicit current-tab chip."
    );

    respond({ text: "Done.", tokens: null, isPrompt: false });
    await handleMessage("wait_for_turn_complete");
  } finally {
    await mockEngineManager.cleanupMocks();
    signInStub.restore();
    AIWindowUI.closeSidebar(window);
  }
});

add_task(async function test_wait_for_turn_complete_times_out_without_a_turn() {
  await handleMessage("open_sidebar");
  try {
    await Assert.rejects(
      handleMessage("wait_for_turn_complete", { startTimeoutMs: 200 }),
      /Timed out waiting for generation to start/,
      "Waiting with no in-flight turn times out instead of hanging."
    );
  } finally {
    AIWindowUI.closeSidebar(window);
  }
});
