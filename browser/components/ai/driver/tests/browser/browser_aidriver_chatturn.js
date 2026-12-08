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
const { GET_OPEN_TABS } = ChromeUtils.importESModule(
  "moz-src:///browser/components/aiwindow/models/Tools.sys.mjs"
);
const { IntentClassifier } = ChromeUtils.importESModule(
  "moz-src:///browser/components/aiwindow/models/IntentClassifier.sys.mjs"
);

const { handleMessage } = ChromeUtils.importESModule(
  "moz-src:///browser/components/ai/driver/BrowserAIDriver.sys.mjs"
);
const { _setLoadPromptForTesting } = ChromeUtils.importESModule(
  "moz-src:///browser/components/aiwindow/ui/modules/ChatConversation.sys.mjs"
);

const TEST_SYSTEM_PROMPT = "Test system prompt.";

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
  _setLoadPromptForTesting(async () => TEST_SYSTEM_PROMPT);
  registerCleanupFunction(() => {
    IntentClassifier._createEngine.restore();
    _setLoadPromptForTesting(null);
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

add_task(async function test_get_last_turn_messages_includes_tool_calls() {
  const signInStub = sinon.stub(AuthProvider, "maybeSignIn").resolves(true);
  const mockEngineManager = new MockEngineManager();

  try {
    await handleMessage("open_sidebar");
    await handleMessage("submit_chat_turn", "What tabs do I have open?");

    const toolCallId = await mockEngineManager.respondToWithToolCall({
      toolName: GET_OPEN_TABS,
      toolParams: {},
    });
    await mockEngineManager.respondTo({
      purpose: PURPOSES.CHAT,
      response: "You have 0 tabs open.",
    });
    await handleMessage("wait_for_turn_complete");

    const { messages } = await handleMessage("get_last_turn_messages");

    is(messages[0]?.role, "user", "The turn starts with the user's message.");
    is(
      messages[0]?.content,
      "What tabs do I have open?",
      "The user message matches what was submitted."
    );

    const toolCallMessage = messages.find(
      message => message.role === "assistant" && message.tool_calls
    );
    ok(toolCallMessage, "An assistant message requested a tool call.");
    is(
      toolCallMessage.tool_calls[0].function.name,
      GET_OPEN_TABS,
      "The tool call names the tool the mocked model asked for."
    );
    is(
      toolCallMessage.tool_calls[0].id,
      toolCallId,
      "The tool call id matches the one the mock assigned."
    );

    const toolResultMessage = messages.find(message => message.role === "tool");
    ok(toolResultMessage, "The tool's result is included as a tool message.");
    is(
      toolResultMessage.tool_call_id,
      toolCallId,
      "The tool result is linked back to its tool call by id."
    );
    is(
      toolResultMessage.name,
      GET_OPEN_TABS,
      "The tool result names the tool that produced it."
    );

    const finalMessage = messages[messages.length - 1];
    is(finalMessage.role, "assistant", "The turn ends with the assistant.");
    ok(
      finalMessage.content.includes("0 tabs"),
      "The final assistant message contains the mocked follow-up response."
    );
  } finally {
    await mockEngineManager.cleanupMocks();
    signInStub.restore();
    AIWindowUI.closeSidebar(window);
  }
});

add_task(
  async function test_get_system_prompt_returns_the_real_system_message() {
    const signInStub = sinon.stub(AuthProvider, "maybeSignIn").resolves(true);
    const mockEngineManager = new MockEngineManager();

    try {
      await handleMessage("open_sidebar");
      await handleMessage(
        "submit_chat_turn",
        "What is the answer to everything?"
      );
      await mockEngineManager.respondTo({
        purpose: PURPOSES.CHAT,
        response: "The answer is 42.",
      });
      await handleMessage("wait_for_turn_complete");

      const { systemPrompt } = await handleMessage("get_system_prompt");
      is(systemPrompt, TEST_SYSTEM_PROMPT, "The system message was returned.");

      const rendered = await handleMessage("get_rendered_messages");
      ok(
        !rendered.some(message => message.role === "system"),
        "The system prompt is not rendered in the sidebar."
      );
    } finally {
      await mockEngineManager.cleanupMocks();
      signInStub.restore();
      AIWindowUI.closeSidebar(window);
    }
  }
);

add_task(async function test_get_system_prompt_is_null_before_any_turn() {
  await handleMessage("open_sidebar");
  try {
    const { systemPrompt } = await handleMessage("get_system_prompt");
    is(systemPrompt, null, "No turn has been submitted yet.");
  } finally {
    AIWindowUI.closeSidebar(window);
  }
});

add_task(
  async function test_set_system_prompt_override_replaces_the_real_prompt() {
    const signInStub = sinon.stub(AuthProvider, "maybeSignIn").resolves(true);
    const mockEngineManager = new MockEngineManager();
    const overrideText =
      "You are a helpful assistant. Answer every question concisely.";

    try {
      await handleMessage("set_system_prompt_override", overrideText);
      await handleMessage("open_sidebar");
      await handleMessage("submit_chat_turn", "What is the capital of Spain?");
      await mockEngineManager.respondTo({
        purpose: PURPOSES.CHAT,
        response: "Madrid.",
      });
      await handleMessage("wait_for_turn_complete");

      const { systemPrompt } = await handleMessage("get_system_prompt");
      is(systemPrompt, overrideText, "The override text replaced the prompt.");
    } finally {
      await mockEngineManager.cleanupMocks();
      signInStub.restore();
      AIWindowUI.closeSidebar(window);
      await handleMessage("set_system_prompt_override", TEST_SYSTEM_PROMPT);
    }
  }
);

add_task(async function test_get_last_tools_returns_the_offered_tool_schemas() {
  const signInStub = sinon.stub(AuthProvider, "maybeSignIn").resolves(true);
  const mockEngineManager = new MockEngineManager();

  try {
    await handleMessage("open_sidebar");
    await handleMessage("submit_chat_turn", "What tabs do I have open?");

    await mockEngineManager.respondToWithToolCall({
      toolName: GET_OPEN_TABS,
      toolParams: {},
    });
    await mockEngineManager.respondTo({
      purpose: PURPOSES.CHAT,
      response: "You have 0 tabs open.",
    });
    await handleMessage("wait_for_turn_complete");

    const { tools } = await handleMessage("get_last_tools");
    ok(Array.isArray(tools) && !!tools.length, "Tools were returned.");
    const openTabsTool = tools.find(
      tool => tool.function?.name === GET_OPEN_TABS
    );
    ok(openTabsTool, "The offered tools include the one called.");
    Assert.strictEqual(
      typeof openTabsTool.function.parameters,
      "object",
      "The tool has a function-calling schema."
    );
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
