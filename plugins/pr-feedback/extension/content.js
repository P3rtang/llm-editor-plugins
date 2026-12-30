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
  const ROW_ID = "ai-review-prototype-row";
  const ROW_STATUS_ID = "ai-review-prototype-row-status";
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

  // GitHub's PRC buttons nest the label in a [data-component=text]
  // span; setting textContent on the button would flatten that
  // structure (first click would degrade the cloned styling).
  const setButtonText = (button, text) => {
    button.querySelectorAll("svg.ai-review-icon").forEach((n) => n.remove());
    button.removeAttribute("aria-label");
    button.removeAttribute("title");
    const label = button.querySelector('[data-component="text"]');
    if (label) {
      label.style.display = "";
      label.textContent = text;
    } else button.textContent = text;
  };

  // After a review lands GitHub replaces the text request button
  // with a small re-request (sync) icon button. Mirror that here:
  // clone GitHub's own octicon-sync svg from the page when present,
  // else a hand-drawn equivalent. The text span is hidden, not
  // destroyed, so returning to text mode restores the PRC structure.
  const setButtonIcon = (button, label) => {
    const content = button.querySelector('[data-component="buttonContent"]') || button;
    content.querySelectorAll("svg.ai-review-icon").forEach((n) => n.remove());

    const textSpan = button.querySelector('[data-component="text"]');
    if (textSpan) textSpan.style.display = "none";

    const source = document.querySelector('svg.octicon-sync, svg[class*="octicon-sync"]');
    let icon;
    if (source) {
      icon = source.cloneNode(true);
      icon.classList.add("ai-review-icon");
    } else {
      icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      icon.setAttribute("class", "octicon octicon-sync ai-review-icon");
      icon.setAttribute("viewBox", "0 0 16 16");
      icon.setAttribute("width", "16");
      icon.setAttribute("height", "16");
      icon.setAttribute("fill", "currentColor");
      icon.innerHTML =
        '<path d="M13.78 4.22a6.5 6.5 0 0 0-11.56.06L1.5 3.5V8h4.5l-.72-.72a5 5 0 0 1 8.5-2.5l.72-.72Z"/>' +
        '<path d="M2.22 11.78a6.5 6.5 0 0 0 11.56-.06l.72.78V8H10l.72.72a5 5 0 0 1-8.5 2.5l-.72.72Z"/>';
    }
    icon.setAttribute("aria-hidden", "true");
    content.prepend(icon);

    button.setAttribute("aria-label", label);
    button.title = label;
  };

  const requestReview = async (button) => {
    const target = repoAndPr();
    if (!target) return;

    button.disabled = true;
    const original = button.textContent.trim();
    setButtonText(button, "AI review requested…");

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
      setButtonText(button, original);
      clearStatusSoon();
    }
  };

  // Reviewer-style row (extension-drawn only — GitHub Apps cannot
  // be native requested reviewers, so this mimics the Copilot row
  // visually next to the real Reviewers list). Status comes from
  // the receiver's /ai-review-status via the background script.
  const formatTime = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  };

  const refreshRowStatus = async () => {
    const target = repoAndPr();
    const statusEl = document.getElementById(ROW_STATUS_ID);
    const button = document.getElementById(BUTTON_ID);
    if (!target || !statusEl) return;

    let result;
    try {
      result = await chrome.runtime.sendMessage({
        type: "ai-review-status",
        repo: target.repo,
        pr: target.pr,
      });
    } catch (_) {
      return; // background unavailable (mid-reload); next poll retries
    }

    if (!result?.ok) {
      if (result?.error === "not_configured") statusEl.textContent = "Not configured";
      return;
    }

    const { last_attempt: attempt, last_job: job, last_worker_event: worker } = result.body;
    const buttonText = (text, disabled) => {
      if (button) {
        setButtonText(button, text);
        button.disabled = disabled;
      }
    };

    if (worker?.event === "ai_review_worker_running") {
      statusEl.textContent = `Reviewing… (requested ${formatTime(worker.received_at)})`;
      buttonText("Reviewing…", true);
    } else if (worker?.event === "ai_review_worker_done") {
      statusEl.textContent = `Finished ${formatTime(worker.received_at)}`;
      if (button) {
        setButtonIcon(button, "Request AI review again");
        button.disabled = false;
      }
    } else if (worker?.event === "ai_review_worker_error") {
      statusEl.textContent = `Last attempt failed ${formatTime(worker.received_at)}`;
      buttonText("Re-request", false);
    } else if (job) {
      statusEl.textContent =
        job.spawned === false
          ? `Recorded ${formatTime(job.received_at)} (worker not configured)`
          : `Requested ${formatTime(job.received_at)}`;
      buttonText("Re-request", false);
    } else if (attempt?.outcome === "duplicate") {
      statusEl.textContent = "Already requested recently";
      buttonText("Re-request", false);
    } else {
      statusEl.textContent = "Not requested";
      buttonText("Request", false);
    }
  };

  // Tokens of el's class list containing needle (hashed
  // CSS-module names like reviewerName__kuuPXF): copied from the
  // live Copilot/user rows at runtime so our row tracks GitHub's
  // current styling across deploys instead of hardcoding hashes.
  const classTokensWith = (el, needle) =>
    el ? [...el.classList].filter((c) => c.includes(needle)).join(" ") : "";

  const makeRow = (list) => {
    const copilotLi = copilotListItem(list);
    const userLi = list
      ? [...list.querySelectorAll(":scope > li")].find((li) => li.querySelector('[class*="statusDescription"]'))
      : null;

    const row = document.createElement("li");
    row.id = ROW_ID;
    if (copilotLi) {
      row.className = [...copilotLi.classList].filter((c) => !c.startsWith("withEffortMenu")).join(" ");
    } else {
      row.style.cssText = "display:flex;align-items:center;gap:8px;padding:6px 0";
    }

    const column = document.createElement("span");
    const columnClass =
      classTokensWith(userLi?.querySelector('[class*="reviewerIdentityColumn"]'), "reviewerIdentityColumn") ||
      classTokensWith(copilotLi?.querySelector('[class*="reviewerIdentityGroup"]'), "reviewerIdentityGroup");
    if (columnClass) column.className = columnClass;

    const identity = document.createElement("span");
    const identityClass =
      classTokensWith(copilotLi?.querySelector('[class*="reviewerIdentity__"]'), "reviewerIdentity__") ||
      classTokensWith(userLi?.querySelector('[class*="reviewerIdentity__"]'), "reviewerIdentity__");
    if (identityClass) identity.className = identityClass;

    const avatarWrap = document.createElement("span");
    const avatarClass =
      classTokensWith(copilotLi?.querySelector('[class*="reviewerAvatar__"]'), "reviewerAvatar__") ||
      classTokensWith(userLi?.querySelector('[class*="reviewerAvatar__"]'), "reviewerAvatar__");
    if (avatarClass) avatarWrap.className = avatarClass;

    const avatar = document.createElement("span");
    avatar.textContent = "AI";
    avatar.style.cssText =
      "display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;" +
      "border-radius:50%;background:#1f883d;color:#fff;font-size:9px;font-weight:700;flex:none";
    avatarWrap.appendChild(avatar);

    const name = document.createElement("span");
    const nameClass =
      classTokensWith(copilotLi?.querySelector('[class*="reviewerName__"]'), "reviewerName__") ||
      classTokensWith(userLi?.querySelector('[class*="reviewerName__"]'), "reviewerName__");
    if (nameClass) name.className = nameClass;
    name.textContent = "AI review (local OpenCode)";

    identity.append(avatarWrap, name);

    const status = document.createElement("span");
    status.id = ROW_STATUS_ID;
    status.textContent = "Not requested";
    const statusClass = classTokensWith(userLi?.querySelector('[class*="statusDescription__"]'), "statusDescription__");
    if (statusClass) {
      status.className = statusClass;
      status.style.display = "block";
    } else {
      status.style.cssText = "font-size:11px;color:#57606a;display:block";
    }

    column.append(identity, status);

    // Reuse Copilot's Request button node (classes included) when
    // present — identical link-variant styling, right-aligned like
    // the native row. The clone loses GitHub's handlers; ours is
    // attached below.
    const copilotButton = copilotLi?.querySelector('button[class*="requestButton"]');
    let button;
    if (copilotButton) {
      button = copilotButton.cloneNode(true);
      button.removeAttribute("id");
      button.removeAttribute("aria-labelledby");
      button.removeAttribute("data-telemetry-action");
      setButtonText(button, "Request");
    } else {
      button = document.createElement("button");
      button.type = "button";
      button.className = "btn btn-sm";
      button.textContent = "Request";
    }
    button.id = BUTTON_ID;
    button.style.marginLeft = "auto";
    button.addEventListener("click", async () => {
      await requestReview(button);
      refreshRowStatus();
    });

    row.append(column, button);
    return row;
  };

  // Anchor on the overview sidebar's Reviewers section (stable
  // aria-label; the hashed CSS-module classnames on its children
  // change every deploy, so never select on them). The row goes
  // into the reviewer <ul> as an <li> right after Copilot's row —
  // the second line, mirroring the native layout.
  const reviewersList = () => document.querySelector('section[aria-label="Reviewers"] ul');

  const copilotListItem = (list) =>
    list?.querySelector('a[href="/apps/copilot-pull-request-reviewer"]')?.closest("li") || null;

  const sidebarReviewersSection = () => {
    const byLabel = document.querySelector('section[aria-label="Reviewers"]');
    if (byLabel) return byLabel;
    const headings = [...document.querySelectorAll("h2, h3, h4")];
    const heading = headings.find((h) => h.textContent.trim() === "Reviewers");
    return heading?.closest("section, div") || null;
  };

  const inject = () => {
    if (!repoAndPr() || document.getElementById(ROW_ID)) return;

    const list = reviewersList();
    const row = makeRow(list);

    if (list) {
      const copilot = copilotListItem(list);
      if (copilot?.nextSibling) {
        list.insertBefore(row, copilot.nextSibling);
      } else {
        list.appendChild(row);
      }
    } else {
      const section = sidebarReviewersSection();
      if (section) {
        const wrapper = document.createElement("div");
        wrapper.appendChild(row);
        section.appendChild(wrapper);
      } else {
        const card = document.createElement("div");
        card.style.cssText =
          "position:fixed;right:16px;bottom:16px;z-index:9999;background:#ffffff;" +
          "border:1px solid #d0d7de;border-radius:6px;padding:8px 12px;min-width:240px";
        card.appendChild(row);
        document.body.appendChild(card);
      }
    }

    refreshRowStatus();
  };

  inject();
  // GitHub is a SPA: React re-renders (e.g. when a review lands)
  // wipe injected nodes, and the sidebar hydrates late. Poll every
  // second for the page's lifetime and re-inject when missing;
  // status refreshes every 15s.
  setInterval(inject, 1000);
  setInterval(refreshRowStatus, 15000);
  addEventListener("popstate", inject);
})();
