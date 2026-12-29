// AI PR Review prototype (popup): persists endpoint + secret in
// extension storage (chrome.storage.local). The secret lives only
// on this machine's browser profile; the receiver treats it as a
// trigger credential (it can spawn a review, nothing else).
const endpointInput = document.getElementById("endpoint");
const secretInput = document.getElementById("secret");
const stateEl = document.getElementById("state");

chrome.storage.local.get({ aiReviewEndpoint: "", aiReviewSecret: "" }).then(({ aiReviewEndpoint, aiReviewSecret }) => {
  endpointInput.value = aiReviewEndpoint;
  secretInput.value = aiReviewSecret;
});

document.getElementById("save").addEventListener("click", async () => {
  const endpoint = endpointInput.value.trim();
  const secret = secretInput.value.trim();

  // Grant fetch access to the endpoint origin (background fetches
  // need host permission for non-github.com origins).
  let granted = true;
  try {
    const origin = new URL(endpoint).origin + "/*";
    granted = await chrome.permissions.request({ origins: [origin] });
  } catch (_) {
    granted = false;
  }

  await chrome.storage.local.set({
    aiReviewEndpoint: endpoint,
    aiReviewSecret: secret,
  });
  stateEl.textContent = granted
    ? "Saved (host permission granted)."
    : "Saved, but host permission was NOT granted — background fetch will fail.";
});
