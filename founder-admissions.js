const app = document.querySelector("#founderApp");
const account = document.querySelector("[data-account]");
const notice = document.querySelector("[data-notice]");
let requests = [];

async function api(body) {
  const response = await fetch("/api/admission-bookings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { const error = new Error(data.error || "Request failed."); error.status = response.status; throw error; }
  return data;
}
function flash(message) { notice.textContent = message; notice.hidden = false; clearTimeout(flash.timer); flash.timer = setTimeout(() => { notice.hidden = true; }, 3200); }
function purpose(value) { return { school_tour: "School Tour", parent_counselling: "Parent Counselling", child_interaction: "Child Interaction" }[value] || value; }
function dateLabel(value) { return new Date(`${value}T12:00:00`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" }); }
function timeLabel(value) { const [hour, minute] = value.slice(0, 5).split(":").map(Number); return new Date(2000, 0, 1, hour, minute).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" }); }
function escapeHtml(value) { return String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]); }

function renderLogin(message = "") {
  account.innerHTML = "";
  app.innerHTML = `<section class="login-card"><p class="eyebrow">Private founder access</p><h1>Admission requests</h1><p>Sign in to review and update 2027–28 priority booking requests.</p><form data-login-form><label>Founder password<input type="password" name="password" autocomplete="current-password" minlength="12" required autofocus></label>${message ? `<p class="login-error" role="alert">${escapeHtml(message)}</p>` : ""}<button type="submit">Open admissions desk</button></form></section>`;
  app.querySelector("[data-login-form]").addEventListener("submit", async (event) => { event.preventDefault(); const button = event.currentTarget.querySelector("button"); button.disabled = true; button.textContent = "Signing in…"; try { await api({ action: "founderLogin", password: new FormData(event.currentTarget).get("password") }); await loadDashboard(); } catch (error) { renderLogin(error.message); } });
}

function statusOptions(selected) { return ["pending", "contacted", "confirmed", "visited", "cancelled"].map((status) => `<option value="${status}" ${status === selected ? "selected" : ""}>${status[0].toUpperCase() + status.slice(1)}</option>`).join(""); }
function renderDashboard() {
  const counts = Object.fromEntries(["pending", "contacted", "confirmed", "visited", "cancelled"].map((status) => [status, requests.filter((item) => item.status === status).length]));
  account.innerHTML = `<button class="logout-button" data-logout>Sign out</button>`;
  app.innerHTML = `<section class="dashboard-head"><div><p class="eyebrow">2027–28 priority admissions</p><h1>Admission requests</h1></div><button class="refresh-button" data-refresh>Refresh requests</button></section>
    <section class="stats-grid">${Object.entries(counts).map(([key, value]) => `<article class="stat-card"><span>${key}</span><strong>${value}</strong></article>`).join("")}</section>
    <section class="filters"><label>Status<select data-status-filter><option value="all">All statuses</option>${statusOptions("")}</select></label><label>Class<select data-class-filter><option value="all">All classes</option><option>Playway</option><option>Nursery</option><option>LKG</option><option>UKG</option></select></label></section>
    <section class="requests-panel"><h2>Upcoming requests</h2><div data-request-list></div></section>`;
  account.querySelector("[data-logout]").addEventListener("click", async () => { await api({ action: "founderLogout" }).catch(() => {}); renderLogin(); });
  app.querySelector("[data-refresh]").addEventListener("click", loadRequests);
  app.querySelector("[data-status-filter]").addEventListener("change", loadRequests);
  app.querySelector("[data-class-filter]").addEventListener("change", loadRequests);
  renderRows();
}
function renderRows() {
  const container = app.querySelector("[data-request-list]"); if (!container) return;
  if (!requests.length) { container.innerHTML = `<div class="empty-state"><strong>No admission requests match these filters.</strong></div>`; return; }
  container.innerHTML = `<table class="requests-table"><thead><tr><th>Reference</th><th>Child</th><th>Parent</th><th>Purpose</th><th>Slot</th><th>Status</th></tr></thead><tbody>${requests.map((item) => {
    const message = encodeURIComponent(`Hello ${item.parent_name}, this is Kidsverse School Rehan regarding ${item.child_name}'s ${purpose(item.visit_purpose)} request (${item.reference_code}) for ${dateLabel(item.visit_date)} at ${timeLabel(item.visit_time)}.`);
    const phoneDigits = String(item.mobile_number).replace(/\D/g, "");
    const whatsappPhone = phoneDigits.length === 10
      ? `91${phoneDigits}`
      : phoneDigits.replace(/^0/, "91");
    return `<tr><td data-label="Reference"><strong>${escapeHtml(item.reference_code)}</strong><small>${new Date(item.created_at).toLocaleString("en-IN")}</small></td><td data-label="Child"><strong>${escapeHtml(item.child_name)}</strong><small>${escapeHtml(item.class_name)}</small>${item.parent_note ? `<small>Note: ${escapeHtml(item.parent_note)}</small>` : ""}</td><td data-label="Parent"><strong>${escapeHtml(item.parent_name)}</strong><small>${escapeHtml(item.mobile_number)}</small><a href="https://wa.me/${whatsappPhone}?text=${message}" target="_blank" rel="noopener noreferrer">WhatsApp parent</a></td><td data-label="Purpose">${purpose(item.visit_purpose)}</td><td data-label="Slot"><strong>${dateLabel(item.visit_date)}</strong><small>${timeLabel(item.visit_time)}</small></td><td data-label="Status"><select class="status-select" data-status-id="${item.id}" data-original="${item.status}">${statusOptions(item.status)}</select><span class="status-pill">${escapeHtml(item.status)}</span></td></tr>`;
  }).join("")}</tbody></table>`;
  container.querySelectorAll("[data-status-id]").forEach((select) => select.addEventListener("change", async () => { select.disabled = true; try { await api({ action: "updateStatus", id: select.dataset.statusId, status: select.value }); flash("Request status updated."); await loadRequests(); } catch (error) { select.value = select.dataset.original; flash(error.message); } finally { select.disabled = false; } }));
}
async function loadRequests() {
  const status = app.querySelector("[data-status-filter]")?.value || "all";
  const className = app.querySelector("[data-class-filter]")?.value || "all";
  const result = await api({ action: "list", status, className }); requests = result.requests; renderDashboard();
  const statusFilter = app.querySelector("[data-status-filter]"); const classFilter = app.querySelector("[data-class-filter]"); if (statusFilter) statusFilter.value = status; if (classFilter) classFilter.value = className;
}
async function loadDashboard() { try { await api({ action: "founderMe" }); await loadRequests(); } catch (error) { if (error.status === 401) renderLogin(); else renderLogin(error.message); } }
loadDashboard();
