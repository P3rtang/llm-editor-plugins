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
  await chrome.storage.local.set({
    aiReviewEndpoint: endpointInput.value.trim(),
    aiReviewSecret: secretInput.value.trim(),
  });
  stateEl.textContent = "Saved.";
});
