const form = document.querySelector("#admissionBookingForm");
const purposeInputs = [...document.querySelectorAll('[name="visitPurpose"]')];
const dateFieldset = document.querySelector("[data-date-fieldset]");
const timeFieldset = document.querySelector("[data-time-fieldset]");
const dateOptions = document.querySelector("[data-date-options]");
const morningTimes = document.querySelector("[data-morning-times]");
const eveningTimes = document.querySelector("[data-evening-times]");
const availabilityNote = document.querySelector("[data-availability-note]");
const errorBox = document.querySelector("[data-form-error]");
const submitButton = document.querySelector("[data-submit-button]");
const successPanel = document.querySelector("[data-booking-success]");
const whatsappNumber = "918826758881";
const morning = ["10:00", "10:30", "11:00", "11:30", "12:00", "12:30"];
const evening = ["16:00", "16:30", "17:00", "17:30"];

function indiaToday() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return new Date(`${parts}T12:00:00`);
}
function iso(date) { return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`; }
function ordinal(date) { return Math.ceil(date.getDate() / 7); }
function validDate(date, purpose) {
  if (purpose === "school_tour") return date.getDay() === 6 && [1, 2, 4, 5].includes(ordinal(date));
  return date.getDay() !== 0 && !(date.getDay() === 6 && ordinal(date) === 2);
}
function selectedPurpose() { return form.elements.visitPurpose.value; }
function purposeLabel(value) { return { school_tour: "School Tour", parent_counselling: "Parent Counselling", child_interaction: "Child Interaction" }[value] || value; }
function displayTime(value) { const [hour, minute] = value.split(":").map(Number); return new Date(2000, 0, 1, hour, minute).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" }); }

function renderDateOptions(purpose) {
  dateOptions.innerHTML = "";
  const start = indiaToday();
  let added = 0;
  for (let offset = 1; offset <= 150 && added < 10; offset += 1) {
    const date = new Date(start); date.setDate(start.getDate() + offset);
    if (iso(date) > "2027-06-30" || !validDate(date, purpose)) continue;
    const value = iso(date);
    const label = document.createElement("label");
    label.innerHTML = `<input type="radio" name="visitDate" value="${value}" required><span><strong>${date.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" })}</strong><small>${purpose === "school_tour" ? `${ordinal(date)}${ordinal(date) === 1 ? "st" : ordinal(date) === 2 ? "nd" : ordinal(date) === 3 ? "rd" : "th"} Saturday` : "Available"}</small></span>`;
    dateOptions.append(label); added += 1;
  }
}
function renderTimeOptions() {
  const render = (container, values) => { container.innerHTML = values.map((value) => `<label><input type="radio" name="visitTime" value="${value}" required><span>${displayTime(value)}</span></label>`).join(""); };
  render(morningTimes, morning); render(eveningTimes, evening);
}
function updateAvailability() {
  const purpose = selectedPurpose();
  if (!purpose) return;
  dateFieldset.disabled = false; timeFieldset.disabled = false;
  renderDateOptions(purpose); renderTimeOptions();
  availabilityNote.innerHTML = purpose === "school_tour"
    ? `<strong>School Tour availability</strong><span>1st, 2nd, 4th and 5th Saturdays • 10:00 AM–12:30 PM or 4:00 PM–5:30 PM</span>`
    : `<strong>${purposeLabel(purpose)} availability</strong><span>Monday–Saturday • Closed Sunday and 2nd Saturday • 10:00 AM–12:30 PM or 4:00 PM–5:30 PM</span>`;
}
purposeInputs.forEach((input) => input.addEventListener("change", updateAvailability));

async function api(body) {
  const response = await fetch("/api/admission-bookings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "The booking could not be saved.");
  return data;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault(); errorBox.hidden = true;
  if (!form.reportValidity()) return;
  const data = new FormData(form);
  const payload = {
    action: "create", parentName: data.get("parentName"), mobileNumber: data.get("mobileNumber"), childName: data.get("childName"),
    className: data.get("className"), visitPurpose: data.get("visitPurpose"), visitDate: data.get("visitDate"), visitTime: data.get("visitTime"), parentNote: data.get("parentNote"),
  };
  submitButton.disabled = true; submitButton.textContent = "Saving your request…";
  try {
    const result = await api(payload);
    const request = result.request;
    const date = new Date(`${request.visit_date}T12:00:00`).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    const time = displayTime(String(request.visit_time).slice(0, 5));
    const summary = `${request.child_name} · ${request.class_name} · ${purposeLabel(request.visit_purpose)} · ${date} at ${time}`;
    document.querySelector("[data-success-summary]").textContent = summary;
    document.querySelector("[data-reference-code]").textContent = request.reference_code;
    const message = [`Hello Kidsverse School Rehan, I have submitted a 2027–28 priority admission slot request.`, `Reference: ${request.reference_code}`, `Parent: ${request.parent_name}`, `Child: ${request.child_name}`, `Class: ${request.class_name}`, `Purpose: ${purposeLabel(request.visit_purpose)}`, `Preferred slot: ${date} at ${time}`, `Mobile: ${request.mobile_number}`, `Please confirm the visit.`].join("\n");
    document.querySelector("[data-whatsapp-share]").href = `https://wa.me/${whatsappNumber}?text=${encodeURIComponent(message)}`;
    form.hidden = true; successPanel.hidden = false; successPanel.scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (error) {
    errorBox.textContent = error.message; errorBox.hidden = false;
  } finally {
    submitButton.disabled = false; submitButton.innerHTML = "Reserve Priority Slot <span>→</span>";
  }
});
document.querySelector("[data-book-another]").addEventListener("click", () => { form.reset(); dateFieldset.disabled = true; timeFieldset.disabled = true; dateOptions.innerHTML = ""; morningTimes.innerHTML = ""; eveningTimes.innerHTML = ""; availabilityNote.innerHTML = "<strong>Choose a visit purpose</strong><span>Available dates and times will appear here.</span>"; successPanel.hidden = true; form.hidden = false; form.scrollIntoView({ behavior: "smooth" }); });
