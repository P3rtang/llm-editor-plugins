// AI PR Review prototype (content script).
//
// Injects a "Request AI review" button on GitHub PR pages. Clicking
// it POSTs {repo, pr} to the configured receiver endpoint (Cloudflare
// Tunnel -> receiver.py /ai-review) with the shared secret from
// extension storage. The receiver dedupes by PR within a window and
// optionally spawns a headless review worker; the review itself is
// posted server-side, never from the browser.
//
// Placement is best-effort (GitHub DOM changes often): try the
// Reviewers sidebar section first, fall back to a floating button.
(() => {
  const BUTTON_ID = "ai-review-prototype-button";
  const STATUS_ID = "ai-review-prototype-status";

  const repoAndPr = () => {
    const m = location.pathname.match(/^\/([^/]+\/[^/]+)\/pull\/(\d+)/);
    return m ? { repo: m[1], pr: Number(m[2]) } : null;
  };

  const setStatus = (text) => {
    let el = document.getElementById(STATUS_ID);
    if (!el) {
      el = document.createElement("div");
      el.id = STATUS_ID;
      el.style.cssText =
        "position:fixed;right:16px;bottom:64px;z-index:9999;background:#1f883d;color:#fff;" +
        "padding:6px 10px;border-radius:6px;font-size:12px;max-width:320px";
      document.body.appendChild(el);
    }
    el.textContent = text;
  };

  // Persistent until the next click: a transient toast is too easy
  // to miss (prototype debugging). Clicking the toast dismisses it.
  const clearStatusSoon = () => {
    const el = document.getElementById(STATUS_ID);
    if (el) el.onclick = () => el.remove();
  };

  const requestReview = async (button) => {
    const target = repoAndPr();
    if (!target) return;

    button.disabled = true;
    const original = button.textContent;
    button.textContent = "AI review requested…";

    try {
      // Via the background script: page-context fetches are subject
      // to github.com's CSP connect-src, which blocks the tunnel
      // origin. The endpoint + secret never enter page context.
      const result = await chrome.runtime.sendMessage({
        type: "ai-review-request",
        repo: target.repo,
        pr: target.pr,
      });

      if (!result) {
        setStatus("AI review: no response from extension background.");
      } else if (!result.ok && result.error === "not_configured") {
        setStatus("AI review: configure endpoint + secret via the extension popup first.");
      } else if (!result.ok && result.error === "network") {
        setStatus(`AI review request failed: ${result.message}`);
      } else if (result.body?.status === "duplicate") {
        setStatus(`AI review already requested for ${target.repo}#${target.pr}.`);
      } else if (result.ok) {
        setStatus(
          result.body.spawned
            ? `AI review queued for ${target.repo}#${target.pr}.`
            : `AI review recorded (worker not configured) for ${target.repo}#${target.pr}.`,
        );
      } else {
        setStatus(`AI review failed (HTTP ${result.status}): ${result.body?.status || "unknown"}`);
      }
    } catch (err) {
      setStatus(`AI review request failed: ${err.message}`);
    } finally {
      button.disabled = false;
      button.textContent = original;
      clearStatusSoon();
    }
  };

  const makeButton = () => {
    const button = document.createElement("button");
    button.id = BUTTON_ID;
    button.type = "button";
    button.className = "btn btn-sm";
    button.textContent = "Request AI review";
    button.style.marginTop = "8px";
    button.addEventListener("click", () => requestReview(button));
    return button;
  };

  const sidebarReviewersSection = () => {
    const headings = [...document.querySelectorAll("h2, h3")];
    const heading = headings.find((h) => h.textContent.trim() === "Reviewers");
    return heading?.closest("div") || null;
  };

  const inject = () => {
    if (!repoAndPr() || document.getElementById(BUTTON_ID)) return;

    const section = sidebarReviewersSection();
    const button = makeButton();

    if (section) {
      section.appendChild(button);
    } else {
      button.style.cssText =
        "position:fixed;right:16px;bottom:16px;z-index:9999;background:#1f883d;color:#fff;" +
        "border:0;padding:8px 12px;border-radius:6px;cursor:pointer";
      document.body.appendChild(button);
    }
  };

  inject();
  // GitHub is a SPA: re-inject on navigation and when the sidebar
  // hydrates after document_idle. Cheap polling stops once placed.
  const timer = setInterval(() => {
    inject();
    if (document.getElementById(BUTTON_ID)) clearInterval(timer);
  }, 500);
  setTimeout(() => clearInterval(timer), 15000);
  addEventListener("popstate", inject);
})();
