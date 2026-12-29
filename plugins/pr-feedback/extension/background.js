// AI PR Review prototype (background).
//
// The fetch MUST run here, not in the content script: Firefox (and
// Chrome) apply the *page's* Content-Security-Policy to content-
// script fetches, and github.com's connect-src blocks our tunnel
// origin. Extension-background fetches are governed by
// host_permissions instead of page CSP. The content script only
// sends repo/pr; endpoint + secret never enter page context.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || (msg.type !== "ai-review-request" && msg.type !== "ai-review-status")) return false;

  (async () => {
    const { aiReviewEndpoint, aiReviewSecret } = await chrome.storage.local.get({
      aiReviewEndpoint: "",
      aiReviewSecret: "",
    });

    if (!aiReviewEndpoint || !aiReviewSecret) {
      sendResponse({ ok: false, error: "not_configured" });
      return;
    }

    const isStatus = msg.type === "ai-review-status";
    const url =
      aiReviewEndpoint.replace(/\/$/, "") +
      (isStatus
        ? `/ai-review-status?repo=${encodeURIComponent(msg.repo)}&pr=${encodeURIComponent(msg.pr)}`
        : "/ai-review");

    let resp;
    try {
      resp = await fetch(url, {
        method: isStatus ? "GET" : "POST",
        headers: {
          ...(isStatus ? {} : { "Content-Type": "application/json" }),
          "X-AI-Review-Secret": aiReviewSecret,
        },
        ...(isStatus ? {} : { body: JSON.stringify({ repo: msg.repo, pr: msg.pr }) }),
      });
    } catch (err) {
      sendResponse({ ok: false, error: "network", message: err.message });
      return;
    }

    const body = await resp.json().catch(() => ({}));
    sendResponse({ ok: resp.ok, status: resp.status, body });
  })();

  return true; // async response
});
