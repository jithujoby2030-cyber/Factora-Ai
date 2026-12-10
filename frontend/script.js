const isLocal =
  window.location.protocol === "file:" ||
  window.location.hostname === "127.0.0.1" ||
  window.location.hostname === "localhost";
const API_URL = isLocal ? "http://127.0.0.1:5000" : "";
const MAX_CHARS = 3000;

const VERDICT_META = {
  SUPPORTED: { label: "SUPPORTED", className: "badge-supported" },
  PARTIALLY_SUPPORTED: { label: "PARTIALLY SUPPORTED", className: "badge-partially" },
  UNVERIFIED: { label: "UNVERIFIED", className: "badge-unverified" },
  CONTRADICTED: { label: "CONTRADICTED", className: "badge-contradicted" },
};

const claimInput = document.getElementById("claim-input");
const charCountEl = document.getElementById("char-count");
const verifyBtn = document.getElementById("verify-btn");
const errorBox = document.getElementById("error-box");
const loadingBox = document.getElementById("loading-box");
const resultsSection = document.getElementById("results-section");
const overallBadge = document.getElementById("overall-badge");
const claimsContainer = document.getElementById("claims-container");
const heroStartBtn = document.getElementById("hero-start-btn");
const exampleButtons = document.querySelectorAll(".btn-example");

function updateCharCount() {
  const length = claimInput.value.length;
  charCountEl.textContent = `${length} / ${MAX_CHARS} characters`;
  charCountEl.classList.toggle("over-limit", length > MAX_CHARS);
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.classList.remove("hidden");
}

function clearError() {
  errorBox.textContent = "";
  errorBox.classList.add("hidden");
}

function setLoading(isLoading) {
  verifyBtn.disabled = isLoading;
  verifyBtn.textContent = isLoading ? "Verifying..." : "Verify";
  loadingBox.classList.toggle("hidden", !isLoading);
}

function applyBadge(el, verdict) {
  const meta = VERDICT_META[verdict] || VERDICT_META.UNVERIFIED;
  el.textContent = meta.label;
  el.className = `badge ${meta.className}`;
}

function isSafeHttpUrl(url) {
  return typeof url === "string" && (url.startsWith("https://") || url.startsWith("http://"));
}

function renderResults(data) {
  claimsContainer.innerHTML = "";

  const safeData = data && typeof data === "object" ? data : {};
  const overall = String(safeData.overall_verdict || "UNVERIFIED").toUpperCase();
  applyBadge(overallBadge, overall);

  const claims = Array.isArray(safeData.claims) ? safeData.claims : [];
  if (claims.length === 0) {
    showError("No claims were returned. Please try rephrasing your input.");
    resultsSection.classList.add("hidden");
    return;
  }

  claims.forEach((item, index) => {
    const card = document.createElement("article");
    card.className = "claim-card";

    const header = document.createElement("div");
    header.className = "claim-card-header";

    const title = document.createElement("h3");
    title.className = "claim-title";
    title.textContent = `Claim ${index + 1}: ${item.claim || ""}`;

    const badge = document.createElement("span");
    applyBadge(badge, (item.verdict || "UNVERIFIED").toUpperCase());

    header.appendChild(title);
    header.appendChild(badge);
    card.appendChild(header);

    const explanation = document.createElement("p");
    explanation.className = "claim-explanation";
    explanation.textContent = item.explanation || "No explanation provided.";
    card.appendChild(explanation);

    const sourcesLabel = document.createElement("div");
    sourcesLabel.className = "sources-label";
    sourcesLabel.textContent = "Sources";
    card.appendChild(sourcesLabel);

    const validSources = Array.isArray(item.sources)
      ? item.sources.filter((src) => src && isSafeHttpUrl(src.url))
      : [];

    if (validSources.length > 0) {
      const list = document.createElement("ul");
      list.className = "sources-list";

      validSources.forEach((src) => {
        const li = document.createElement("li");
        const link = document.createElement("a");
        link.className = "source-link";
        link.href = src.url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = src.title || src.url;
        link.title = src.title || src.url;
        li.appendChild(link);
        list.appendChild(li);
      });

      card.appendChild(list);
    } else {
      const emptyNote = document.createElement("p");
      emptyNote.className = "no-sources";
      emptyNote.textContent = "No verified search sources were found for this claim.";
      card.appendChild(emptyNote);
    }

    claimsContainer.appendChild(card);
  });

  resultsSection.classList.remove("hidden");
}

async function handleVerify() {
  clearError();

  const text = claimInput.value.trim();
  if (!text) {
    resultsSection.classList.add("hidden");
    showError("Please paste a claim or short article before clicking Verify.");
    claimInput.focus();
    return;
  }

  if (text.length > MAX_CHARS) {
    resultsSection.classList.add("hidden");
    showError(`Your input is ${text.length} characters. Maximum allowed is ${MAX_CHARS} characters.`);
    return;
  }

  resultsSection.classList.add("hidden");
  setLoading(true);

  try {
    const response = await fetch(`${API_URL}/api/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      showError(data.error || `Request failed with status ${response.status}.`);
      return;
    }

    renderResults(data);
  } catch (err) {
    const target = API_URL || window.location.origin;
    showError(
      `Could not connect to the Factora backend at ${target}. Make sure backend/app.py is running.`
    );
  } finally {
    setLoading(false);
  }
}

claimInput.addEventListener("input", updateCharCount);
verifyBtn.addEventListener("click", handleVerify);

exampleButtons.forEach((button) => {
  button.addEventListener("click", () => {
    claimInput.value = button.dataset.example || "";
    updateCharCount();
    clearError();
    claimInput.focus();
  });
});

if (heroStartBtn) {
  heroStartBtn.addEventListener("click", () => {
    setTimeout(() => claimInput.focus(), 250);
  });
}

updateCharCount();
