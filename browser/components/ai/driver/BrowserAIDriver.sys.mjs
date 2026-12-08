/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// @ts-check

/**
 * Firefox Desktop half of the AI driver's binding layer.
 *
 * This module supplies what the app-independent half cannot: how to reach the
 * actor for the tab the user is looking at. Commands needing modules that live
 * only in `browser/` are added to its table here too. It is what the external
 * Python client (`mozai`) imports, and what the browser mochitest exercises
 * in-process.
 */

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";
import {
  geckoCommands,
  sessions,
  AI_DRIVER_API_VERSION,
} from "moz-src:///toolkit/components/ml/driver/AIDriver.sys.mjs";

/**
 * @import { DriverContext } from "moz-src:///toolkit/components/ml/driver/AIDriver.sys.mjs"
 */

const lazy = XPCOMUtils.declareLazy({
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  ChatConversation:
    "moz-src:///browser/components/aiwindow/ui/modules/ChatConversation.sys.mjs",
  _setLoadPromptForTesting:
    "moz-src:///browser/components/aiwindow/ui/modules/ChatConversation.sys.mjs",
  AIWindowUI:
    "moz-src:///browser/components/aiwindow/ui/modules/AIWindowUI.sys.mjs",
  AIWindow:
    "moz-src:///browser/components/aiwindow/ui/modules/AIWindow.sys.mjs",
  Chat: "moz-src:///browser/components/aiwindow/models/Chat.sys.mjs",
  getFxAccountsSingleton: "resource://gre/modules/FxAccounts.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
  presets: "resource://devtools/shared/performance-new/prefs-presets.sys.mjs",
});

/**
 * Resolve a JSWindowActor for the selected tab of the top-most browser window.
 *
 * @param {string} name
 * @returns {any}
 */
function getActor(name) {
  const window = lazy.BrowserWindowTracker.getTopWindow();
  if (!window) {
    throw new Error("No browser window is available for the AI driver.");
  }

  const actor =
    window.gBrowser.selectedBrowser.browsingContext.currentWindowGlobal.getActor(
      name
    );

  if (!actor) {
    throw new Error(`${name} actor is not available for the selected tab.`);
  }

  return actor;
}

/**
 * TODO(Bug 2031318) - This fixed key is provisional, as only one conversation exists at
 * a time, and each `init_conversation` replaces it. Real turn support will need
 * per-conversation ids, plus something to release them.
 */
const CURRENT_CONVERSATION = "conversation";

/**
 * Mirrors ContentTaskUtils.waitForMutationCondition, bounded by a timeout.
 *
 * @param {object} options
 * @param {Node} options.target
 * @param {MutationObserverInit} options.observeOptions
 * @param {() => boolean} options.checkFn
 * @param {string} [options.message]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<void>}
 */
function waitForMutationCondition({
  target,
  observeOptions,
  checkFn,
  message,
  timeoutMs = 60000,
}) {
  if (checkFn()) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = lazy.setTimeout(() => {
      observer.disconnect();
      reject(new Error(message ?? "Timed out waiting for condition."));
    }, timeoutMs);
    const observer = new target.documentGlobal.MutationObserver(() => {
      if (!checkFn()) {
        return;
      }
      lazy.clearTimeout(timer);
      observer.disconnect();
      resolve();
    });
    observer.observe(target, observeOptions);
  });
}

/**
 * Open the Smart Window sidebar if it is not already open, and return its
 * `<browser>` element.
 *
 * @returns {Promise<XULElement>}
 */
async function ensureSidebarOpen() {
  const window = lazy.BrowserWindowTracker.getTopWindow();
  if (!window) {
    throw new Error("No browser window is available for the AI driver.");
  }
  // The smartbar is only shown once the window is in Smart Window mode.
  if (!lazy.AIWindow.isAIWindowActive(window)) {
    lazy.AIWindow.toggleAIWindow(window, true, "automation");
  }
  if (!lazy.AIWindowUI.isSidebarOpen(window)) {
    await lazy.AIWindowUI.openSidebar(window);
  }
  const aiBrowser = window.document.getElementById(lazy.AIWindowUI.BROWSER_ID);
  if (!aiBrowser) {
    throw new Error("The AI Window sidebar browser did not appear.");
  }
  await lazy.AIWindowUI.focusSidebar(window, aiBrowser);
  return aiBrowser;
}

/**
 * Resolve the live `<ai-window>` element for the already-open sidebar.
 *
 * @returns {Promise<any>}
 */
async function getOpenAIWindowElement() {
  const window = lazy.BrowserWindowTracker.getTopWindow();
  const aiBrowser =
    window && window.document.getElementById(lazy.AIWindowUI.BROWSER_ID);
  if (!aiBrowser || !lazy.AIWindowUI.isSidebarOpen(window)) {
    throw new Error("The AI Window sidebar is not open.");
  }
  return lazy.AIWindowUI.getAiWindowElement(aiBrowser);
}

/**
 * The toolkit commands plus the ones that need `browser/`.
 *
 * @type {Record<string, (ctx: DriverContext, ...args: any[]) => any>}
 */
export const commands = {
  ...geckoCommands,

  /**
   * Return all of the available commands.
   */
  describe() {
    return {
      apiVersion: AI_DRIVER_API_VERSION,
      commands: Object.keys(commands).sort(),
    };
  },

  /**
   * Start a new Smart Window conversation and make it the current one.
   *
   * TODO - This command is provisional, as it needs the other capabilities for real
   * turn support. It exists mostly as a flag in the ground to show where future
   * capabilities will go.
   *
   * See https://github.com/Firefox-AI/ml_driver/blob/9c8e14ab8f88831750406f6a679be4bfa704ecf3/src/ml_driver/firefox/scripts/chat.js
   *
   * @param {DriverContext} ctx
   * @returns {{ ok: boolean, conversationId: string }}
   */
  init_conversation(ctx) {
    const conversation = new lazy.ChatConversation(/** @type {any} */ ({}));
    ctx.sessions.set(CURRENT_CONVERSATION, conversation);
    return { ok: true, conversationId: conversation.id };
  },

  /**
   * Sign in to an existing Mozilla account using an already-obtained FxA session.
   *
   * @param {DriverContext} _ctx
   * @param {string} email
   * @param {string} uid
   * @param {string} sessionToken
   */
  async login_fxa(_ctx, email, uid, sessionToken) {
    if (!email || !uid || !sessionToken) {
      throw new Error(
        "login_fxa requires a non-empty email, uid, and sessionToken."
      );
    }
    const fxa = lazy.getFxAccountsSingleton();
    await fxa._internal.setSignedInUser({
      email,
      uid,
      sessionToken,
      verified: true,
    });

    const originalGetOAuthToken = fxa.getOAuthToken.bind(fxa);
    fxa.getOAuthToken = async options => {
      const key = Services.prefs.getStringPref(
        "browser.smartwindow.apiKey",
        ""
      );
      return key || originalGetOAuthToken(options);
    };

    return { ok: true };
  },

  /**
   * Open the Smart Window sidebar on the current tab.
   *
   * @param {DriverContext} _ctx
   */
  async open_sidebar(_ctx) {
    await ensureSidebarOpen();
    return { ok: true };
  },

  /**
   * Submit a Smart Window chat turn.
   *
   * @param {DriverContext} _ctx
   * @param {string} text
   */
  async submit_chat_turn(_ctx, text) {
    if (typeof text !== "string" || !text) {
      throw new Error("Expected a non-empty question string.");
    }
    await ensureSidebarOpen();
    const aiWindowElement = await getOpenAIWindowElement();
    const smartbar = aiWindowElement.shadowRoot?.querySelector(
      "#ai-window-smartbar"
    );
    if (!smartbar) {
      throw new Error("The smartbar is not present.");
    }
    await waitForMutationCondition({
      target: smartbar,
      observeOptions: { childList: true, subtree: true },
      checkFn: () => !!smartbar.inputField,
      message: "Timed out waiting for the smartbar editor to be ready.",
      timeoutMs: 10000,
    });

    const win = smartbar.documentGlobal;
    const dataTransfer = new win.DataTransfer();
    dataTransfer.setData("text/plain", text);
    smartbar.inputField.paste(dataTransfer);

    // Use a real keydown/keyup, not a synthetic dispatchEvent(), so it drives the
    // native input pipeline the same way a hardware Enter press would.
    const textInputProcessor = Cc[
      "@mozilla.org/text-input-processor;1"
    ].createInstance(Ci.nsITextInputProcessor);
    if (!textInputProcessor.beginInputTransaction(win, () => true)) {
      throw new Error(
        "Could not begin an input transaction for the smartbar's window."
      );
    }
    const enterEvent = new win.KeyboardEvent("", {
      key: "Enter",
      code: "Enter",
      keyCode: win.KeyboardEvent.DOM_VK_RETURN,
    });
    textInputProcessor.keydown(enterEvent);
    textInputProcessor.keyup(enterEvent);
    return { ok: true };
  },

  /**
   * Wait for the Smart Window turn to complete.
   *
   * @param {DriverContext} _ctx
   * @param {{ startTimeoutMs?: number, timeoutMs?: number }} [options]
   */
  async wait_for_turn_complete(
    _ctx,
    { startTimeoutMs = 5000, timeoutMs = 60000 } = {}
  ) {
    const aiWindowElement = await getOpenAIWindowElement();
    const inputCta = aiWindowElement.shadowRoot
      ?.querySelector("#ai-window-smartbar")
      ?.querySelector("input-cta");
    if (!inputCta) {
      throw new Error("The smartbar's input-cta is not present.");
    }
    const observeOptions = { attributes: true, attributeFilter: ["action"] };

    await waitForMutationCondition({
      target: inputCta,
      observeOptions,
      checkFn: () => inputCta.getAttribute("action") === "stop",
      timeoutMs: startTimeoutMs,
      message: "Timed out waiting for generation to start.",
    });
    await waitForMutationCondition({
      target: inputCta,
      observeOptions,
      checkFn: () => inputCta.getAttribute("action") !== "stop",
      timeoutMs,
      message: "Timed out waiting for generation to finish.",
    });
    return { ok: true };
  },

  /**
   * Get the chat messages as a user seets them.
   *
   * @param {DriverContext} _ctx
   * @returns {Promise<Array<{role: string, message: string, hasRendered: boolean}>>}
   */
  async get_rendered_messages(_ctx) {
    const aiWindowElement = await getOpenAIWindowElement();
    const aichatBrowser =
      aiWindowElement.shadowRoot?.querySelector("#aichat-browser");
    if (!aichatBrowser) {
      throw new Error("The aichat-content browser is not present yet.");
    }
    const actor =
      aichatBrowser.browsingContext?.currentWindowGlobal?.getActor(
        "AIChatContent"
      );
    if (!actor) {
      throw new Error("AIChatContent actor is not available for the sidebar.");
    }
    return actor.getMessages();
  },

  /**
   * Return the token usage LiteLLM/MLPA reported for the most recently
   * completed chat turn, or null if no turn has completed yet or the
   * response omitted usage.
   *
   * @param {DriverContext} _ctx
   * @returns {{ usage: {prompt_tokens: number, completion_tokens: number, total_tokens: number} | null }}
   */
  get_last_usage(_ctx) {
    return { usage: lazy.Chat.lastUsage ?? null };
  },

  /**
   * Return the tool definitions offered to the model for the most recently
   * sent request, or an empty list if no request has gone out yet.
   *
   * @param {DriverContext} _ctx
   * @returns {{ tools: object[] }}
   */
  get_last_tools(_ctx) {
    return { tools: lazy.Chat.lastTools ?? [] };
  },

  /**
   * Return the most recent chat turn in OpenAI chat-completions format, or an
   * empty list if no turn has happened yet.
   *
   * @param {DriverContext} _ctx
   * @returns {Promise<{ messages: object[] }>}
   */
  async get_last_turn_messages(_ctx) {
    const aiWindowElement = await getOpenAIWindowElement();
    const conversation = aiWindowElement.conversation;
    if (!conversation) {
      throw new Error("No conversation is active for the sidebar.");
    }
    const messages = conversation.getMessagesInChatCompletionsFormat();
    const lastUserIndex = messages.findLastIndex(
      message => message.role === "user"
    );
    return {
      messages: lastUserIndex === -1 ? [] : messages.slice(lastUserIndex),
    };
  },

  /**
   * Return the active conversation's system prompt, or null if it has none
   * yet.
   *
   * @param {DriverContext} _ctx
   * @returns {Promise<{ systemPrompt: string | null }>}
   */
  async get_system_prompt(_ctx) {
    const aiWindowElement = await getOpenAIWindowElement();
    const conversation = aiWindowElement.conversation;
    if (!conversation) {
      throw new Error("No conversation is active for the sidebar.");
    }
    const messages = conversation.getMessagesInChatCompletionsFormat();
    const systemMessage = messages.find(message => message.role === "system");
    return { systemPrompt: systemMessage ? systemMessage.content : null };
  },

  /**
   * Override the system prompt for new conversations. Must be set before
   * the first `submit_chat_turn`.
   *
   * @param {DriverContext} _ctx
   * @param {string | null} text - Override text, or null to restore.
   * @returns {{}}
   */
  set_system_prompt_override(_ctx, text) {
    lazy._setLoadPromptForTesting(text === null ? null : async () => text);
    return {};
  },

  /**
   * Whether the Gecko Profiler is currently recording.
   *
   * @param {DriverContext} _ctx
   * @returns {{ active: boolean }}
   */
  is_profiler_active(_ctx) {
    return { active: Services.profiler.IsActive() };
  },

  /**
   * Start the Gecko Profiler.
   *
   * @param {DriverContext} _ctx
   * @param {{ preset?: string, entries?: number, interval?: number, features?: string[], threads?: string[] }} [options]
   *     Either `preset` (see prefs-presets.sys.mjs) or the explicit fields,
   *     not both.
   */
  async start_profiler(_ctx, options = {}) {
    if (Services.profiler.IsActive()) {
      throw new Error(
        "The profiler is already running. Call stop_and_capture_profile first."
      );
    }

    const { preset } = options;
    let entries, interval, features, threads;
    if (preset !== undefined) {
      const overlapping = ["entries", "interval", "features", "threads"].filter(
        key => options[key] !== undefined
      );
      if (overlapping.length) {
        throw new Error(
          `"preset" cannot be combined with explicit options: ${overlapping.join(", ")}`
        );
      }
      const presetConfig = lazy.presets[preset];
      if (!presetConfig) {
        throw new Error(
          `Unknown preset "${preset}". Valid presets are: ${Object.keys(lazy.presets).join(", ")}`
        );
      }
      ({ entries, interval, features, threads } = presetConfig);
    } else {
      ({
        entries = 128 * 1024 * 1024,
        interval = 1,
        features = ["js", "stackwalk", "screenshots", "memory"],
        threads = ["GeckoMain", "Compositor", "Renderer", "DOM Worker"],
      } = options);
    }

    await Services.profiler.StartProfiler(
      entries,
      interval,
      features,
      threads,
      0,
      0
    );
    return { ok: true };
  },

  /**
   * Add a marker to the running profile.
   *
   * @param {DriverContext} _ctx
   * @param {string} name
   * @param {Record<string, unknown>} [data]
   */
  add_profiler_marker(_ctx, name, data) {
    if (typeof name !== "string" || !name) {
      throw new Error("Expected a non-empty marker name string.");
    }
    ChromeUtils.addProfilerMarker(name, {}, data ?? undefined);
    return { ok: true };
  },

  /**
   * Stop the Gecko Profiler and dump the recorded profile to disk.
   *
   * @param {DriverContext} _ctx
   * @param {string} filePath
   *     Absolute path to write the profile JSON to. Its parent directory is
   *     created if missing.
   * @returns {Promise<{ path: string }>}
   */
  async stop_and_capture_profile(_ctx, filePath) {
    if (typeof filePath !== "string" || !filePath) {
      throw new Error("Expected a non-empty file path string.");
    }
    if (!Services.profiler.IsActive()) {
      throw new Error("The profiler is not running.");
    }
    await Services.profiler.Pause();
    try {
      await IOUtils.makeDirectory(PathUtils.parent(filePath), {
        ignoreExisting: true,
      });
      await Services.profiler.dumpProfileToFileAsync(filePath);
    } finally {
      await Services.profiler.StopProfiler();
    }
    return { path: filePath };
  },
};

/**
 * @param {string} name
 * @param {...any} args
 * @returns {Promise<any>}
 */
export async function handleMessage(name, ...args) {
  if (!Object.hasOwn(commands, name)) {
    throw new Error(`Unknown message: ${name}`);
  }
  return commands[name]({ getActor, sessions }, ...args);
}
