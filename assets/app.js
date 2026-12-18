(() => {
  "use strict";

  const DATA_URL = "https://data.marincounty.gov/resource/w7uw-fvda.json?$limit=50000&$order=title";
  const CACHE_KEY = "marin-meeting-meter-cache-v1";
  const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
  const DEFAULT_EMPLOYER_COST_PERCENT = 138;
  const DEFAULT_MEETING_DURATION_HOURS = 1;
  const MEETING_CLASS_OPTION_LIMIT = 30;
  const MEETING_TIMER_INTERVAL_MS = 250;
  const MEETING_IDLE_DELAY_MS = 5000;
  const MEETING_FILE_FORMAT = "marin-meeting-meter";
  const MEETING_FILE_VERSION = 1;
  const MEETING_IMPORT_MAX_BYTES = 1024 * 1024;
  const MEETING_IMPORT_MAX_PARTICIPANTS = 500;
  const STEP_NUMBERS = [1, 2, 3, 4, 5];
  const PERSONNEL_GROUP_TYPE = "personnel";
  const NON_PERSONNEL_GROUP_TYPE = "non-personnel";
  // The id goes into an exported meeting file; the label comes from text.json.
  const NON_PERSONNEL_DESCRIPTIONS = [
    { id: "facilitator", key: "page.description.facilitator" },
    { id: "consultant", key: "page.description.consultant" },
    { id: "vendor-staff", key: "page.description.vendorStaff" },
    { id: "other-non-personnel", key: "page.description.other" }
  ].map((description) => ({ ...description, label: marinText(description.key) }));

  let nextMeetingGroupId = 1;
  let meetingTimerIntervalId = null;
  let meetingIdleTimeoutId = null;
  let meetingIdleTargets = [];
  const meetingIdleInertState = new Map();
  let isRenderingMeetingParticipants = false;

  const currencyFormatter = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });

  const state = {
    records: [],
    meeting: {
      mode: "duration",
      employerPercent: DEFAULT_EMPLOYER_COST_PERCENT,
      durationHours: DEFAULT_MEETING_DURATION_HOURS,
      durationMinutes: 0,
      simpleAttendees: 1,
      simpleDistribution: 50,
      groups: [],
      openGroupId: null,
      hasUserEdits: false,
      timerStatus: "idle",
      elapsedMs: 0,
      startedAt: null
    }
  };

  const el = {
    appStatus: document.querySelector("#app-status-message"),
    meetingLoadState: document.querySelector("#meeting-load-state"),
    meetingErrorState: document.querySelector("#meeting-error-state"),
    meetingCalculator: document.querySelector("#meeting-calculator"),
    meetingParticipantList: document.querySelector("#meeting-participant-list"),
    meetingDurationPanel: document.querySelector("#meeting-duration-panel"),
    meetingLivePanel: document.querySelector("#meeting-live-panel"),
    meetingDurationHours: document.querySelector("#meeting-duration-hours"),
    meetingDurationMinutes: document.querySelector("#meeting-duration-minutes"),
    employerCostPercent: document.querySelector("#employer-cost-percent"),
    meetingTimerDisplay: document.querySelector("#meeting-timer-display"),
    meetingTimerStatus: document.querySelector("#meeting-timer-status"),
    meetingTimerStart: document.querySelector("#meeting-timer-start"),
    meetingTimerPause: document.querySelector("#meeting-timer-pause"),
    meetingTimerResume: document.querySelector("#meeting-timer-resume"),
    meetingTimerReset: document.querySelector("#meeting-timer-reset"),
    meetingAttendeeCount: document.querySelector("#meeting-attendee-count"),
    meetingDurationSummary: document.querySelector("#meeting-duration-summary"),
    meetingHourlyTotal: document.querySelector("#meeting-hourly-total"),
    meetingSalaryCost: document.querySelector("#meeting-salary-cost"),
    meetingEmployerCostLabel: document.querySelector("#meeting-employer-cost-label"),
    meetingEmployerCost: document.querySelector("#meeting-employer-cost"),
    meetingNonPersonnelCost: document.querySelector("#meeting-non-personnel-cost"),
    meetingTotalHeading: document.querySelector("#meeting-total-heading"),
    meetingTotalCost: document.querySelector("#meeting-total-cost"),
    meetingSummaryActions: document.querySelector("#meeting-summary-actions"),
    importMeetingButton: document.querySelector("#import-meeting-button"),
    importMeetingFile: document.querySelector("#import-meeting-file"),
    exportMeetingButton: document.querySelector("#export-meeting-button"),
    meetingFileStatus: document.querySelector("#meeting-file-status"),
    simpleAttendees: document.querySelector("#simple-attendees"),
    simpleDistributionSlider: document.querySelector("#simple-distribution-slider"),
    simpleBlendedRate: document.querySelector("#simple-blended-rate"),
    meetingSimpleParticipants: document.querySelector("#meeting-simple-participants"),
    meetingDetailedParticipants: document.querySelector("#meeting-detailed-participants")
  };

  function isDetailedMode() {
    const urlParams = new URLSearchParams(window.location.search);
    return urlParams.get("calc") === "legit";
  }

  function renderMeetingModeContainers() {
    const detailed = isDetailedMode();
    if (el.meetingSimpleParticipants) el.meetingSimpleParticipants.hidden = detailed;
    if (el.meetingDetailedParticipants) el.meetingDetailedParticipants.hidden = !detailed;
  }

  function percentile(sortedNumbers, p) {
    if (!sortedNumbers.length) return 0;
    if (sortedNumbers.length === 1) return sortedNumbers[0];
    const index = (p / 100) * (sortedNumbers.length - 1);
    const lower = Math.floor(index);
    const upper = Math.ceil(index);
    const weight = index - lower;
    if (upper >= sortedNumbers.length) return sortedNumbers[sortedNumbers.length - 1];
    return sortedNumbers[lower] * (1 - weight) + sortedNumbers[upper] * weight;
  }

  function getSimpleEstimateRates() {
    const rates = state.records
      .map((record) => {
        const steps = meetingAvailableSteps(record);
        if (!steps.length) return null;
        const step5 = steps.find((s) => s.step === 5);
        const baseStep = step5 && step5.hourly > 0 ? step5 : steps[steps.length - 1];
        return baseStep && baseStep.hourly > 0 ? baseStep.hourly : null;
      })
      .filter((r) => r !== null && r > 0)
      .sort((a, b) => a - b);

    if (!rates.length) return { leftAnchor: 0, rightAnchor: 0, baseRate: 0 };

    const leftAnchor = percentile(rates, 15);
    const rightAnchor = percentile(rates, 85);
    const sliderValue = clampNumber(state.meeting.simpleDistribution, 0, 100, 50);
    const baseRate = leftAnchor + ((sliderValue / 100) * (rightAnchor - leftAnchor));

    return { leftAnchor, rightAnchor, baseRate };
  }

  function clean(value) {
    if (value === null || value === undefined) return "";
    return String(value).replace(/\s+/g, " ").trim();
  }

  function normalizeSearch(value) {
    return clean(value)
      .toLocaleLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
  }

  function slugify(value) {
    return normalizeSearch(value)
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 96);
  }

  function hashText(source) {
    let hash = 0;
    const text = clean(source);
    for (let index = 0; index < text.length; index += 1) {
      hash = (Math.imul(31, hash) + text.charCodeAt(index)) | 0;
    }
    return Math.abs(hash).toString(36);
  }

  function parseNumber(value) {
    const text = clean(value).replace(/[$,]/g, "");
    if (!text) return null;
    const number = Number(text);
    return Number.isFinite(number) ? number : null;
  }

  function numberOrZero(value) {
    const number = parseNumber(value);
    return number === null ? 0 : number;
  }

  function formatCurrency(value) {
    const number = Number(value);
    return currencyFormatter.format(Number.isFinite(number) ? number : 0);
  }

  function escapeHtml(value) {
    if (value === null || value === undefined) return "";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function escapeAttr(value) {
    return escapeHtml(clean(value));
  }

  function setLiveStatus(message) {
    if (el.appStatus) el.appStatus.textContent = message;
  }

  function clampNumber(value, minimum, maximum, fallback = minimum) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(maximum, Math.max(minimum, number));
  }

  function nonNegativeNumber(value, fallback = 0) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.max(0, number);
  }

  function perHour(value) {
    return marinText("page.perHour", { amount: formatCurrency(value) });
  }

  function formatPercent(value) {
    return nonNegativeNumber(value, 0).toLocaleString(undefined, {
      maximumFractionDigits: 2
    });
  }

  function buildSteps(row) {
    return STEP_NUMBERS.map((step) => ({
      step,
      hourly: numberOrZero(row[`hourly_step_${step}`])
    }));
  }

  function normalizeRecord(row, index) {
    const title = clean(row.title) || marinText("page.untitledClass", { number: index + 1 });
    const jobClassCode = clean(row.job_class_code);
    const steps = buildSteps(row);
    const hourlyValues = steps.filter((step) => step.hourly > 0).map((step) => step.hourly);
    const source = [
      title,
      jobClassCode,
      ...steps.map((step) => step.hourly)
    ].join("|");
    const idBase = jobClassCode || slugify(title) || `record-${index + 1}`;

    return {
      _id: `${slugify(idBase) || `record-${index + 1}`}-${hashText(source)}-${index}`,
      title,
      job_class_code: jobClassCode,
      steps,
      min_hourly: hourlyValues.length ? Math.min(...hourlyValues) : null,
      max_hourly: hourlyValues.length ? Math.max(...hourlyValues) : null
    };
  }

  function createMeetingGroup(type = PERSONNEL_GROUP_TYPE) {
    const id = `g${nextMeetingGroupId}`;
    nextMeetingGroupId += 1;

    if (type === NON_PERSONNEL_GROUP_TYPE) {
      return {
        id,
        type: NON_PERSONNEL_GROUP_TYPE,
        descriptionId: null,
        descriptionQuery: "",
        hourlyRate: null,
        people: 1
      };
    }

    return {
      id,
      type: PERSONNEL_GROUP_TYPE,
      recordId: null,
      query: "",
      step: null,
      people: 1
    };
  }

  function ensureMeetingGroups() {
    if (!state.meeting.groups.some((group) => group.type !== NON_PERSONNEL_GROUP_TYPE)) {
      state.meeting.groups.push(createMeetingGroup());
    }
  }

  function findMeetingGroup(groupId) {
    return state.meeting.groups.find((group) => group.id === groupId) || null;
  }

  function isNonPersonnelGroup(group) {
    return group?.type === NON_PERSONNEL_GROUP_TYPE;
  }

  function meetingPersonnelGroupCount() {
    return state.meeting.groups.filter((group) => !isNonPersonnelGroup(group)).length;
  }

  function nonPersonnelDescriptionById(descriptionId) {
    if (!descriptionId) return null;
    return NON_PERSONNEL_DESCRIPTIONS.find(
      (description) => description.id === descriptionId
    ) || null;
  }

  function meetingRecordById(recordId) {
    if (!recordId) return null;
    return state.records.find((record) => record._id === recordId) || null;
  }

  function meetingAvailableSteps(record) {
    if (!record) return [];
    return record.steps
      .filter((step) => step.hourly > 0)
      .sort((first, second) => first.step - second.step);
  }

  function defaultMeetingStep(record) {
    const steps = meetingAvailableSteps(record);
    if (!steps.length) return null;
    return steps.find((step) => step.step === 5)?.step ?? steps[steps.length - 1].step;
  }

  function meetingClassificationLabel(record) {
    if (!record) return "";
    return record.job_class_code
      ? marinText("page.classification.title", { title: record.title, code: record.job_class_code })
      : record.title;
  }

  function meetingSearchOptions(query) {
    const normalizedQuery = normalizeSearch(query);
    const terms = normalizedQuery.split(/\s+/).filter(Boolean);

    return state.records
      .filter((record) => meetingAvailableSteps(record).length)
      .map((record) => {
        const title = normalizeSearch(record.title);
        const code = normalizeSearch(record.job_class_code);
        const label = normalizeSearch(meetingClassificationLabel(record));
        if (terms.length && !terms.every((term) => label.includes(term))) return null;

        let score = 10;
        if (normalizedQuery) {
          if (code && code === normalizedQuery) score = 0;
          else if (code && code.startsWith(normalizedQuery)) score = 1;
          else if (title.startsWith(normalizedQuery)) score = 2;
          else if (label.startsWith(normalizedQuery)) score = 3;
          else score = 4;
        }

        return { record, score };
      })
      .filter(Boolean)
      .sort((first, second) => (
        first.score - second.score
        || first.record.title.localeCompare(second.record.title, undefined, {
          numeric: true,
          sensitivity: "base"
        })
      ))
      .slice(0, MEETING_CLASS_OPTION_LIMIT)
      .map((item) => item.record);
  }

  function meetingNonPersonnelDescriptionOptions(query) {
    const normalizedQuery = normalizeSearch(query);
    const terms = normalizedQuery.split(/\s+/).filter(Boolean);

    return NON_PERSONNEL_DESCRIPTIONS.filter((description) => {
      const label = normalizeSearch(description.label);
      return !terms.length || terms.every((term) => label.includes(term));
    });
  }

  function meetingStepRate(group) {
    const record = meetingRecordById(group.recordId);
    if (!record || !group.step) return 0;
    return record.steps.find((step) => step.step === Number(group.step))?.hourly || 0;
  }

  function meetingNonPersonnelRate(group) {
    const rate = parseNumber(group?.hourlyRate);
    return rate === null ? null : nonNegativeNumber(rate, 0);
  }

  function meetingGroupRate(group) {
    return isNonPersonnelGroup(group)
      ? meetingNonPersonnelRate(group)
      : meetingStepRate(group);
  }

  function meetingPeopleCount(group) {
    const people = Number(group.people);
    return Number.isFinite(people) && people >= 1 ? Math.trunc(people) : 0;
  }

  function currentMeetingElapsedMs() {
    const accumulated = Math.max(0, Number(state.meeting.elapsedMs) || 0);
    if (state.meeting.timerStatus !== "running" || !state.meeting.startedAt) return accumulated;
    return accumulated + Math.max(0, Date.now() - state.meeting.startedAt);
  }

  function currentMeetingDurationMs() {
    if (state.meeting.mode === "live") return currentMeetingElapsedMs();
    const hours = Math.max(0, Number(state.meeting.durationHours) || 0);
    const minutes = Math.max(0, Number(state.meeting.durationMinutes) || 0);
    return ((hours * 60) + minutes) * 60 * 1000;
  }

  function calculateMeetingTotals() {
    const durationMs = currentMeetingDurationMs();
    const durationHours = durationMs / 3600000;

    if (!isDetailedMode()) {
      const attendees = Math.max(1, Math.trunc(Number(state.meeting.simpleAttendees) || 1));
      const { baseRate } = getSimpleEstimateRates();
      const salaryCost = baseRate * attendees * durationHours;
      const employerPercent = nonNegativeNumber(state.meeting.employerPercent, 0);
      const employerCost = salaryCost * (employerPercent / 100);

      return {
        durationMs,
        durationHours,
        groups: [{ type: "simple", attendees, baseRate, salaryCost }],
        attendees,
        combinedHourlyRate: baseRate * attendees,
        combinedNonPersonnelHourlyRate: 0,
        salaryCost,
        nonPersonnelCost: 0,
        employerPercent,
        employerCost,
        totalCost: salaryCost + employerCost
      };
    }

    const groups = [];
    let attendees = 0;
    let combinedHourlyRate = 0;
    let combinedNonPersonnelHourlyRate = 0;

    state.meeting.groups.forEach((group) => {
      const people = meetingPeopleCount(group);
      if (!people) return;

      if (isNonPersonnelGroup(group)) {
        const rate = meetingNonPersonnelRate(group);
        if (rate === null) return;
        const hourlyGroupRate = rate * people;
        const description = nonPersonnelDescriptionById(group.descriptionId);
        const nonPersonnelCost = hourlyGroupRate * durationHours;
        attendees += people;
        combinedNonPersonnelHourlyRate += hourlyGroupRate;
        groups.push({
          type: NON_PERSONNEL_GROUP_TYPE,
          group,
          description,
          people,
          rate,
          hourlyGroupRate,
          nonPersonnelCost
        });
        return;
      }

      const rate = meetingStepRate(group);
      if (!rate) return;
      const hourlyGroupRate = rate * people;
      const record = meetingRecordById(group.recordId);
      if (!record) return;
      const salaryCost = hourlyGroupRate * durationHours;
      attendees += people;
      combinedHourlyRate += hourlyGroupRate;
      groups.push({
        type: PERSONNEL_GROUP_TYPE,
        group,
        record,
        people,
        rate,
        hourlyGroupRate,
        salaryCost
      });
    });

    const salaryCost = combinedHourlyRate * durationHours;
    const nonPersonnelCost = combinedNonPersonnelHourlyRate * durationHours;
    const employerPercent = nonNegativeNumber(state.meeting.employerPercent, 0);
    const employerCost = salaryCost * (employerPercent / 100);

    return {
      durationMs,
      durationHours,
      groups,
      attendees,
      combinedHourlyRate,
      combinedNonPersonnelHourlyRate,
      salaryCost,
      nonPersonnelCost,
      employerPercent,
      employerCost,
      totalCost: salaryCost + employerCost + nonPersonnelCost
    };
  }

  function formatTimer(milliseconds) {
    const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return [hours, minutes, seconds]
      .map((value) => String(value).padStart(2, "0"))
      .join(":");
  }

  function formatDurationWords(milliseconds) {
    const totalMinutes = Math.max(0, Math.round(milliseconds / 60000));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    const parts = [];

    if (hours) parts.push(marinText("page.hours", { count: hours }));
    if (minutes) parts.push(marinText("page.minutes", { count: minutes }));
    return parts.length ? parts.join(" ") : marinText("page.minutes", { count: 0 });
  }

  function meetingDurationDisplay(totals) {
    return state.meeting.mode === "live"
      ? marinText("page.elapsed", { time: formatTimer(totals.durationMs) })
      : formatDurationWords(totals.durationMs);
  }

  function meetingClassOptionHtml(group, record, index) {
    const optionId = `meeting-class-option-${group.id}-${index}`;
    const code = meetingClassCode(record);
    const hourlyRange = record.min_hourly && record.max_hourly
      ? marinText("page.classification.range", { min: formatCurrency(record.min_hourly), max: formatCurrency(record.max_hourly) })
      : marinText("page.classification.anyRange");

    return `
      <button type="button" id="${escapeAttr(optionId)}" class="meeting-class-option" role="option" tabindex="-1" aria-selected="${group.recordId === record._id ? "true" : "false"}" data-action="select-meeting-class" data-group-id="${escapeAttr(group.id)}" data-record-id="${escapeAttr(record._id)}">
        <span class="meeting-class-option__title">${escapeHtml(record.title)}</span>
        <span class="meeting-class-option__meta">${escapeHtml(code)} · ${escapeHtml(hourlyRange)}</span>
      </button>`;
  }

  // Pay rates come from the County's open data, which can take several seconds. The calculator is usable meanwhile;
  // anything that needs a rate says it is loading or shows a dash, never a zero that looks like an answer.
  const ratesPending = () => !state.records.length;
  const LOADING_TEXT = marinText("page.loading");

  function meetingClassCode(record) {
    return record.job_class_code
      ? marinText("page.classification.code", { code: record.job_class_code })
      : marinText("page.classification.noCode");
  }

  function meetingClassOptionsContentHtml(group) {
    if (ratesPending()) return `<p class="meeting-class-options__empty">${LOADING_TEXT}</p>`;
    const options = meetingSearchOptions(group.query);
    const optionsHtml = options.length
      ? options.map((record, index) => meetingClassOptionHtml(group, record, index)).join("")
      : `<p class="meeting-class-options__empty">${escapeHtml(marinText(group.query ? "empty.classificationMatches" : "empty.classifications"))}</p>`;
    const limitNote = options.length === MEETING_CLASS_OPTION_LIMIT
      ? `<p class="meeting-class-options__note">${escapeHtml(marinText(group.query ? "page.classification.firstMatches" : "page.classification.first", { count: MEETING_CLASS_OPTION_LIMIT }))}</p>`
      : "";
    return `${optionsHtml}${limitNote}`;
  }

  function meetingClassDropdownHtml(group) {
    const isOpen = state.meeting.openGroupId === group.id;
    return `<div id="meeting-class-options-${escapeAttr(group.id)}" class="meeting-class-options" role="listbox" aria-label="${escapeAttr(marinText("page.classification.options"))}" ${isOpen ? "" : "hidden"}>${meetingClassOptionsContentHtml(group)}</div>`;
  }

  function meetingStepOptionsHtml(group) {
    const record = meetingRecordById(group.recordId);
    const steps = meetingAvailableSteps(record);
    if (!steps.length) return `<option value="">${escapeHtml(marinText("form.step.first"))}</option>`;

    return steps
      .map((step) => `<option value="${step.step}" ${Number(group.step) === step.step ? "selected" : ""}>${escapeHtml(marinText("form.step.option", { step: step.step, rate: formatCurrency(step.hourly) }))}</option>`)
      .join("");
  }

  function meetingGroupHelpText(group, record) {
    if (ratesPending()) return LOADING_TEXT;
    if (record) return marinText("page.classification.selected", { code: meetingClassCode(record) });
    if (group.query) return marinText("page.classification.unmatched");
    return marinText("page.classification.help");
  }

  function meetingNonPersonnelDescriptionOptionHtml(group, description) {
    return `
      <button type="button" class="meeting-class-option meeting-description-option" role="option" tabindex="-1" aria-selected="${group.descriptionId === description.id ? "true" : "false"}" data-action="select-meeting-description" data-group-id="${escapeAttr(group.id)}" data-description-id="${escapeAttr(description.id)}">
        <span class="meeting-class-option__title">${escapeHtml(description.label)}</span>
      </button>`;
  }

  function meetingNonPersonnelDescriptionOptionsContentHtml(group) {
    const options = meetingNonPersonnelDescriptionOptions(group.descriptionQuery);
    return options.length
      ? options.map((description) => meetingNonPersonnelDescriptionOptionHtml(
        group,
        description
      )).join("")
      : `<p class="meeting-class-options__empty">${escapeHtml(marinText("empty.descriptions"))}</p>`;
  }

  function meetingNonPersonnelDescriptionDropdownHtml(group) {
    const isOpen = state.meeting.openGroupId === group.id;
    return `<div id="meeting-description-options-${escapeAttr(group.id)}" class="meeting-class-options" role="listbox" aria-label="${escapeAttr(marinText("page.description.options"))}" ${isOpen ? "" : "hidden"}>${meetingNonPersonnelDescriptionOptionsContentHtml(group)}</div>`;
  }

  function meetingNonPersonnelDescriptionHelpText(group, description) {
    if (description) return marinText("page.description.selected", { description: description.label });
    if (group.descriptionQuery) return marinText("page.description.unmatched");
    return marinText("page.description.help");
  }

  function meetingGroupHeading(group, index) {
    const groupNumber = state.meeting.groups
      .slice(0, index + 1)
      .filter((candidate) => (
        isNonPersonnelGroup(candidate) === isNonPersonnelGroup(group)
      )).length;
    return marinText(isNonPersonnelGroup(group) ? "page.group.nonPersonnel" : "page.group.personnel", { number: groupNumber });
  }

  function meetingGroupCanBeRemoved(group) {
    return isNonPersonnelGroup(group) || meetingPersonnelGroupCount() > 1;
  }

  function meetingGroupInputId(group) {
    return isNonPersonnelGroup(group)
      ? `meeting-description-input-${group.id}`
      : `meeting-class-input-${group.id}`;
  }

  function meetingGroupOptionsId(group) {
    return isNonPersonnelGroup(group)
      ? `meeting-description-options-${group.id}`
      : `meeting-class-options-${group.id}`;
  }

  function meetingPersonnelGroupHtml(group, index) {
    const record = meetingRecordById(group.recordId);
    const rate = meetingStepRate(group);
    const people = meetingPeopleCount(group);
    const durationHours = currentMeetingDurationMs() / 3600000;
    const salaryCost = rate * people * durationHours;
    const isOpen = state.meeting.openGroupId === group.id;
    const canRemove = meetingGroupCanBeRemoved(group);
    const heading = meetingGroupHeading(group, index);
    const inputId = `meeting-class-input-${group.id}`;
    const helpId = `meeting-class-help-${group.id}`;
    const stepId = `meeting-step-${group.id}`;
    const peopleId = `meeting-people-${group.id}`;

    return `
      <article class="meeting-participant-group" data-meeting-group="${escapeAttr(group.id)}">
        <div class="meeting-participant-group__header">
          <h3>${escapeHtml(heading)}</h3>
          <button type="button" class="action-button is-danger meeting-remove-group" data-icon="trash" data-action="remove-meeting-group" data-group-id="${escapeAttr(group.id)}" ${canRemove ? "" : "disabled"} aria-label="${escapeAttr(marinText("action.removeGroup", { group: heading.toLocaleLowerCase() }))}">${escapeHtml(marinText("action.remove"))}</button>
        </div>
        <div class="meeting-participant-fields">
          <div class="meeting-participant-field meeting-participant-field--classification">
            <label for="${escapeAttr(inputId)}">${escapeHtml(marinText("form.classification.label"))}</label>
            <div class="meeting-class-combobox">
              <input id="${escapeAttr(inputId)}" type="search" autocomplete="off" spellcheck="false" value="${escapeAttr(group.query)}" placeholder="${escapeAttr(marinText("form.classification.placeholder"))}" role="combobox" aria-autocomplete="list" aria-expanded="${isOpen ? "true" : "false"}" aria-controls="meeting-class-options-${escapeAttr(group.id)}" aria-describedby="${escapeAttr(helpId)}" data-meeting-class-input data-group-id="${escapeAttr(group.id)}">
              ${meetingClassDropdownHtml(group)}
            </div>
            <p id="${escapeAttr(helpId)}" class="app-help-text meeting-class-help">${escapeHtml(meetingGroupHelpText(group, record))}</p>
          </div>

          <label class="meeting-participant-field meeting-participant-field--step" for="${escapeAttr(stepId)}">${escapeHtml(marinText("form.step.label"))}
            <select id="${escapeAttr(stepId)}" data-meeting-step data-group-id="${escapeAttr(group.id)}" ${record ? "" : "disabled"}>
              ${meetingStepOptionsHtml(group)}
            </select>
          </label>

          <label class="meeting-participant-field meeting-participant-field--people" for="${escapeAttr(peopleId)}">${escapeHtml(marinText("form.people.label"))}
            <input id="${escapeAttr(peopleId)}" type="number" inputmode="numeric" min="1" max="999" step="1" value="${Math.max(1, people || 1)}" data-meeting-people data-group-id="${escapeAttr(group.id)}">
          </label>

          <div class="meeting-participant-field meeting-calculated-field meeting-calculated-field--rate">
            <span class="meeting-field-label">${escapeHtml(marinText("page.group.hourly"))}</span>
            <output id="meeting-hourly-${escapeAttr(group.id)}">${escapeHtml(perHour(rate))}</output>
          </div>

          <div class="meeting-participant-field meeting-calculated-field meeting-calculated-field--cost">
            <span class="meeting-field-label">${escapeHtml(marinText("page.group.salary"))}</span>
            <output id="meeting-group-cost-${escapeAttr(group.id)}">${escapeHtml(formatCurrency(salaryCost))}</output>
          </div>
        </div>
      </article>`;
  }

  function meetingNonPersonnelGroupHtml(group, index) {
    const description = nonPersonnelDescriptionById(group.descriptionId);
    const rate = meetingNonPersonnelRate(group);
    const numericRate = rate ?? 0;
    const people = meetingPeopleCount(group);
    const durationHours = currentMeetingDurationMs() / 3600000;
    const nonPersonnelCost = numericRate * people * durationHours;
    const isOpen = state.meeting.openGroupId === group.id;
    const heading = meetingGroupHeading(group, index);
    const inputId = `meeting-description-input-${group.id}`;
    const helpId = `meeting-description-help-${group.id}`;
    const peopleId = `meeting-people-${group.id}`;
    const rateId = `meeting-non-personnel-rate-${group.id}`;
    const rateValue = rate === null ? "" : String(rate);

    return `
      <article class="meeting-participant-group meeting-participant-group--non-personnel" data-meeting-group="${escapeAttr(group.id)}" data-meeting-group-type="non-personnel">
        <div class="meeting-participant-group__header">
          <h3>${escapeHtml(heading)}</h3>
          <button type="button" class="action-button is-danger meeting-remove-group" data-icon="trash" data-action="remove-meeting-group" data-group-id="${escapeAttr(group.id)}" aria-label="${escapeAttr(marinText("action.removeGroup", { group: heading.toLocaleLowerCase() }))}">${escapeHtml(marinText("action.remove"))}</button>
        </div>
        <div class="meeting-participant-fields meeting-participant-fields--non-personnel">
          <div class="meeting-participant-field meeting-participant-field--classification">
            <label for="${escapeAttr(inputId)}">${escapeHtml(marinText("form.description.label"))}</label>
            <div class="meeting-class-combobox">
              <input id="${escapeAttr(inputId)}" type="search" autocomplete="off" spellcheck="false" value="${escapeAttr(group.descriptionQuery)}" placeholder="${escapeAttr(marinText("form.description.placeholder"))}" role="combobox" aria-autocomplete="list" aria-expanded="${isOpen ? "true" : "false"}" aria-controls="meeting-description-options-${escapeAttr(group.id)}" aria-describedby="${escapeAttr(helpId)}" data-meeting-description-input data-group-id="${escapeAttr(group.id)}">
              ${meetingNonPersonnelDescriptionDropdownHtml(group)}
            </div>
            <p id="${escapeAttr(helpId)}" class="app-help-text meeting-class-help">${escapeHtml(meetingNonPersonnelDescriptionHelpText(group, description))}</p>
          </div>

          <label class="meeting-participant-field meeting-participant-field--non-personnel-rate" for="${escapeAttr(rateId)}">${escapeHtml(marinText("form.rate.label"))}
            <input id="${escapeAttr(rateId)}" type="number" inputmode="decimal" min="0" step="0.01" value="${escapeAttr(rateValue)}" placeholder="0.00" data-meeting-non-personnel-rate data-group-id="${escapeAttr(group.id)}">
          </label>

          <label class="meeting-participant-field meeting-participant-field--people" for="${escapeAttr(peopleId)}">${escapeHtml(marinText("form.people.label"))}
            <input id="${escapeAttr(peopleId)}" type="number" inputmode="numeric" min="1" max="999" step="1" value="${Math.max(1, people || 1)}" data-meeting-people data-group-id="${escapeAttr(group.id)}">
          </label>

          <div class="meeting-participant-field meeting-calculated-field meeting-calculated-field--cost meeting-calculated-field--non-personnel-cost">
            <span class="meeting-field-label">${escapeHtml(marinText("page.group.nonPersonnelCost"))}</span>
            <output id="meeting-group-cost-${escapeAttr(group.id)}">${escapeHtml(formatCurrency(nonPersonnelCost))}</output>
          </div>
        </div>
      </article>`;
  }

  function meetingParticipantGroupHtml(group, index) {
    return isNonPersonnelGroup(group)
      ? meetingNonPersonnelGroupHtml(group, index)
      : meetingPersonnelGroupHtml(group, index);
  }

  function focusMeetingElement(selector, cursorPosition = null) {
    window.requestAnimationFrame(() => {
      const target = document.querySelector(selector);
      if (!target) return;
      try {
        target.focus({ preventScroll: true });
      } catch {
        target.focus();
      }
      if (cursorPosition !== null && typeof target.setSelectionRange === "function") {
        target.setSelectionRange(cursorPosition, cursorPosition);
      }
    });
  }

  function renderMeetingParticipantRows({ focusSelector = null, cursorPosition = null } = {}) {
    if (!el.meetingParticipantList) return;
    ensureMeetingGroups();
    isRenderingMeetingParticipants = true;
    el.meetingParticipantList.innerHTML = state.meeting.groups
      .map(meetingParticipantGroupHtml)
      .join("");
    isRenderingMeetingParticipants = false;
    renderMeetingSummary();
    if (focusSelector) focusMeetingElement(focusSelector, cursorPosition);
  }

  function openMeetingOptionsInPlace(groupId) {
    const group = findMeetingGroup(groupId);
    if (!group) return;
    const previouslyOpen = state.meeting.openGroupId;
    if (previouslyOpen && previouslyOpen !== groupId) {
      closeMeetingOptionsInPlace(previouslyOpen);
    }
    state.meeting.openGroupId = groupId;
    const input = document.querySelector(`#${meetingGroupInputId(group)}`);
    const options = document.querySelector(`#${meetingGroupOptionsId(group)}`);
    if (input) input.setAttribute("aria-expanded", "true");
    if (options) options.hidden = false;
  }

  function closeMeetingOptionsInPlace(groupId = state.meeting.openGroupId) {
    const group = findMeetingGroup(groupId);
    if (!group) {
      state.meeting.openGroupId = null;
      return;
    }
    state.meeting.openGroupId = null;
    const input = document.querySelector(`#${meetingGroupInputId(group)}`);
    const options = document.querySelector(`#${meetingGroupOptionsId(group)}`);
    if (input) input.setAttribute("aria-expanded", "false");
    if (options) options.hidden = true;
  }

  function renderMeetingModeControls() {
    document.querySelectorAll('input[name="meeting-mode"]').forEach((input) => {
      input.checked = input.value === state.meeting.mode;
    });
    if (el.meetingDurationPanel) {
      el.meetingDurationPanel.hidden = state.meeting.mode !== "duration";
    }
    if (el.meetingLivePanel) {
      el.meetingLivePanel.hidden = state.meeting.mode !== "live";
    }

    const status = state.meeting.timerStatus;
    if (el.meetingTimerStart) el.meetingTimerStart.hidden = status !== "idle";
    if (el.meetingTimerPause) el.meetingTimerPause.hidden = status !== "running";
    if (el.meetingTimerResume) el.meetingTimerResume.hidden = status !== "paused";
    if (el.meetingTimerStatus) {
      el.meetingTimerStatus.textContent = marinText(status === "running"
        ? "page.timer.running"
        : status === "paused"
          ? "page.timer.paused"
          : "page.timer.idle");
    }
  }

  function renderMeetingSummary() {
    const totals = calculateMeetingTotals();
    const percentLabel = formatPercent(totals.employerPercent);
    const totalText = formatCurrency(totals.totalCost);

    if (el.meetingAttendeeCount) {
      el.meetingAttendeeCount.textContent = totals.attendees.toLocaleString();
    }
    if (el.meetingDurationSummary) {
      el.meetingDurationSummary.textContent = meetingDurationDisplay(totals);
    }
    if (el.meetingHourlyTotal) {
      el.meetingHourlyTotal.textContent = perHour(totals.combinedHourlyRate);
    }
    if (el.meetingSalaryCost) {
      el.meetingSalaryCost.textContent = formatCurrency(totals.salaryCost);
    }
    if (el.meetingEmployerCostLabel) {
      el.meetingEmployerCostLabel.textContent = marinText("page.summary.employer", { percent: percentLabel });
    }
    if (el.meetingEmployerCost) {
      el.meetingEmployerCost.textContent = formatCurrency(totals.employerCost);
    }
    if (el.meetingNonPersonnelCost) {
      el.meetingNonPersonnelCost.textContent = formatCurrency(totals.nonPersonnelCost);
    }
    if (el.meetingTotalHeading) el.meetingTotalHeading.textContent = totalText;
    if (el.meetingTotalCost) el.meetingTotalCost.textContent = totalText;

    if (!isDetailedMode()) {
      if (el.simpleAttendees) {
        el.simpleAttendees.value = String(state.meeting.simpleAttendees);
      }
      if (el.simpleDistributionSlider) {
        el.simpleDistributionSlider.value = String(state.meeting.simpleDistribution);
      }
      const { baseRate } = getSimpleEstimateRates();
      if (el.simpleBlendedRate) {
        el.simpleBlendedRate.textContent = perHour(baseRate);
      }
    } else {
      state.meeting.groups.forEach((group) => {
        const rate = meetingGroupRate(group) ?? 0;
        const people = meetingPeopleCount(group);
        const cost = rate * people * totals.durationHours;
        const rateOutput = document.querySelector(`#meeting-hourly-${group.id}`);
        const costOutput = document.querySelector(`#meeting-group-cost-${group.id}`);
        if (rateOutput) rateOutput.textContent = perHour(rate);
        if (costOutput) costOutput.textContent = formatCurrency(cost);
      });
    }

    if (el.meetingTimerDisplay) {
      const elapsedMilliseconds = currentMeetingElapsedMs();
      el.meetingTimerDisplay.textContent = formatTimer(elapsedMilliseconds);
      el.meetingTimerDisplay.dateTime = `PT${Math.floor(elapsedMilliseconds / 1000)}S`;
    }
    renderMeetingModeControls();

    if (ratesPending()) showRatesPending();
  }

  function sanitizeMeetingStateAgainstData() {
    state.meeting.employerPercent = nonNegativeNumber(
      state.meeting.employerPercent,
      DEFAULT_EMPLOYER_COST_PERCENT
    );
    state.meeting.durationHours = Math.trunc(clampNumber(
      state.meeting.durationHours,
      0,
      999,
      DEFAULT_MEETING_DURATION_HOURS
    ));
    state.meeting.durationMinutes = Math.trunc(clampNumber(
      state.meeting.durationMinutes,
      0,
      59,
      0
    ));
    state.meeting.simpleAttendees = Math.trunc(clampNumber(
      state.meeting.simpleAttendees,
      1,
      9999,
      1
    ));
    state.meeting.simpleDistribution = Math.trunc(clampNumber(
      state.meeting.simpleDistribution,
      0,
      100,
      50
    ));

    if (isDetailedMode()) {
      ensureMeetingGroups();
      state.meeting.groups.forEach((group) => {
        if (!group.type) group.type = PERSONNEL_GROUP_TYPE;
        group.people = Math.trunc(clampNumber(group.people, 1, 999, 1));

        if (isNonPersonnelGroup(group)) {
          const hourlyRate = parseNumber(group.hourlyRate);
          group.hourlyRate = hourlyRate === null
            ? null
            : nonNegativeNumber(hourlyRate, 0);
          const description = nonPersonnelDescriptionById(group.descriptionId);
          if (!description) {
            group.descriptionId = null;
            group.descriptionQuery = clean(group.descriptionQuery);
          } else {
            group.descriptionQuery = description.label;
          }
          return;
        }

        const record = meetingRecordById(group.recordId);
        if (!record || !meetingAvailableSteps(record).length) {
          group.recordId = null;
          group.step = null;
          return;
        }
        group.query = meetingClassificationLabel(record);
        const validSteps = meetingAvailableSteps(record).map((step) => step.step);
        if (!validSteps.includes(Number(group.step))) {
          group.step = defaultMeetingStep(record);
        }
      });
    }
  }

  function renderMeetingFileActions() {
    if (el.exportMeetingButton) {
      el.exportMeetingButton.hidden = !state.meeting.hasUserEdits;
    }
  }

  function markMeetingEdited() {
    if (state.meeting.hasUserEdits) return;
    state.meeting.hasUserEdits = true;
    renderMeetingFileActions();
  }

  function showRatesPending() {
    [el.meetingHourlyTotal, el.meetingSalaryCost, el.meetingEmployerCost, el.meetingTotalHeading, el.meetingTotalCost]
      .forEach((node) => { if (node) node.textContent = "—"; });
    if (el.simpleBlendedRate) el.simpleBlendedRate.textContent = LOADING_TEXT;
  }

  function renderMeetingCalculator({ focusSelector = null, cursorPosition = null } = {}) {
    sanitizeMeetingStateAgainstData();
    renderMeetingFileActions();
    renderMeetingModeContainers();
    if (el.meetingDurationHours) {
      el.meetingDurationHours.value = String(state.meeting.durationHours);
    }
    if (el.meetingDurationMinutes) {
      el.meetingDurationMinutes.value = String(state.meeting.durationMinutes);
    }
    if (el.employerCostPercent) {
      el.employerCostPercent.value = String(state.meeting.employerPercent);
    }
    if (!isDetailedMode()) {
      if (el.simpleAttendees) {
        el.simpleAttendees.value = String(state.meeting.simpleAttendees);
      }
      if (el.simpleDistributionSlider) {
        el.simpleDistributionSlider.value = String(state.meeting.simpleDistribution);
      }
      const { baseRate } = getSimpleEstimateRates();
      if (el.simpleBlendedRate) {
        el.simpleBlendedRate.textContent = perHour(baseRate);
      }
    }
    renderMeetingModeControls();
    if (isDetailedMode()) {
      renderMeetingParticipantRows({ focusSelector, cursorPosition });
    } else {
      renderMeetingSummary();
    }
  }

  function selectMeetingClassification(groupId, recordId) {
    const group = findMeetingGroup(groupId);
    const record = meetingRecordById(recordId);
    if (
      !group
      || isNonPersonnelGroup(group)
      || !record
      || !meetingAvailableSteps(record).length
    ) return;

    const wasEmpty = !group.recordId;
    group.recordId = record._id;
    group.query = meetingClassificationLabel(record);
    group.step = defaultMeetingStep(record);
    if (wasEmpty) {
      const groupIndex = state.meeting.groups.findIndex((item) => item.id === group.id);
      state.meeting.groups.splice(groupIndex + 1, 0, createMeetingGroup());
    }
    state.meeting.openGroupId = null;
    markMeetingEdited();
    renderMeetingParticipantRows({ focusSelector: `#meeting-step-${group.id}` });

    const stepMessage = group.step === 5
      ? marinText("status.stepDefault")
      : marinText("status.stepHighest", { step: group.step });
    setLiveStatus(marinText("status.added", { title: record.title, step: stepMessage }));
  }

  function selectMeetingNonPersonnelDescription(groupId, descriptionId) {
    const group = findMeetingGroup(groupId);
    const description = nonPersonnelDescriptionById(descriptionId);
    if (!group || !isNonPersonnelGroup(group) || !description) return;

    group.descriptionId = description.id;
    group.descriptionQuery = description.label;
    state.meeting.openGroupId = null;
    markMeetingEdited();
    renderMeetingParticipantRows({
      focusSelector: `#meeting-non-personnel-rate-${group.id}`
    });
    setLiveStatus(marinText("status.descriptionChosen", { description: description.label }));
  }

  function addNonPersonnelGroup() {
    const group = createMeetingGroup(NON_PERSONNEL_GROUP_TYPE);
    state.meeting.groups.unshift(group);
    state.meeting.openGroupId = group.id;
    markMeetingEdited();
    renderMeetingParticipantRows({
      focusSelector: `#meeting-description-input-${group.id}`
    });
    setLiveStatus(marinText("status.nonPersonnelAdded"));
  }

  function removeMeetingGroup(groupId) {
    const index = state.meeting.groups.findIndex((group) => group.id === groupId);
    if (index === -1) return;
    const group = state.meeting.groups[index];
    if (!meetingGroupCanBeRemoved(group)) return;

    state.meeting.groups.splice(index, 1);
    ensureMeetingGroups();
    state.meeting.openGroupId = null;
    markMeetingEdited();
    const nextGroup = state.meeting.groups[Math.min(index, state.meeting.groups.length - 1)];
    renderMeetingParticipantRows({
      focusSelector: nextGroup
        ? `#${meetingGroupInputId(nextGroup)}`
        : "#add-non-personnel-group"
    });
    setLiveStatus(marinText("status.groupRemoved"));
  }

  function initializeMeetingIdleTargets() {
    meetingIdleTargets = [
      document.querySelector(".skip-link"),
      document.querySelector(".marinos-banner"),
      document.querySelector(".app-header"),
      document.querySelector(".app-footer"),
      document.querySelector(".app-feedback"),
      document.querySelector("#start > .meeting-page-heading"),
      document.querySelector("#meeting-load-state"),
      document.querySelector("#meeting-error-state"),
      document.querySelector(".meeting-editor"),
      document.querySelector(".meeting-reset-calculator"),
      ...document.querySelectorAll(".meeting-summary-card > :not(.meeting-summary-eyebrow):not(#meeting-total-heading)")
    ].filter(Boolean);

    meetingIdleTargets.forEach((target) => target.classList.add("meeting-idle-fade-target"));
  }

  function meetingCostViewIsActive() {
    const section = document.querySelector("#start");
    return Boolean(section && !section.hidden);
  }

  function canEnterMeetingIdleMode() {
    return state.meeting.mode === "live"
      && state.meeting.timerStatus === "running"
      && meetingCostViewIsActive()
      && document.visibilityState !== "hidden";
  }

  function hasVisibleKeyboardFocus() {
    const activeElement = document.activeElement;
    if (!(activeElement instanceof HTMLElement) || activeElement === document.body) return false;
    return activeElement.matches(":focus-visible");
  }

  function setMeetingIdleTargetsInert(isInert) {
    if (isInert) {
      meetingIdleTargets.forEach((target) => {
        if (!meetingIdleInertState.has(target)) meetingIdleInertState.set(target, target.inert);
        target.inert = true;
      });
      return;
    }

    meetingIdleInertState.forEach((wasInert, target) => {
      target.inert = wasInert;
    });
    meetingIdleInertState.clear();
  }

  function exitMeetingIdleMode() {
    document.body.classList.remove("meeting-idle");
    setMeetingIdleTargetsInert(false);
  }

  function clearMeetingIdleTimeout() {
    if (meetingIdleTimeoutId !== null) {
      window.clearTimeout(meetingIdleTimeoutId);
      meetingIdleTimeoutId = null;
    }
  }

  function stopMeetingIdleMode() {
    clearMeetingIdleTimeout();
    exitMeetingIdleMode();
  }

  function scheduleMeetingIdleMode() {
    clearMeetingIdleTimeout();
    exitMeetingIdleMode();
    if (!canEnterMeetingIdleMode()) return;

    meetingIdleTimeoutId = window.setTimeout(() => {
      meetingIdleTimeoutId = null;
      if (!canEnterMeetingIdleMode()) {
        exitMeetingIdleMode();
        return;
      }
      if (hasVisibleKeyboardFocus()) {
        scheduleMeetingIdleMode();
        return;
      }
      setMeetingIdleTargetsInert(true);
      document.body.classList.add("meeting-idle");
    }, MEETING_IDLE_DELAY_MS);
  }

  function noteMeetingActivity() {
    if (!canEnterMeetingIdleMode()) {
      stopMeetingIdleMode();
      return;
    }
    scheduleMeetingIdleMode();
  }

  function clearMeetingTimerInterval() {
    if (meetingTimerIntervalId !== null) {
      window.clearInterval(meetingTimerIntervalId);
      meetingTimerIntervalId = null;
    }
  }

  function startMeetingTimerInterval() {
    clearMeetingTimerInterval();
    meetingTimerIntervalId = window.setInterval(
      renderMeetingSummary,
      MEETING_TIMER_INTERVAL_MS
    );
  }

  function startMeetingTimer() {
    if (state.meeting.timerStatus === "running") return;
    state.meeting.timerStatus = "running";
    state.meeting.startedAt = Date.now();
    startMeetingTimerInterval();
    renderMeetingSummary();
    scheduleMeetingIdleMode();
    setLiveStatus(marinText("status.timerStarted"));
  }

  function pauseMeetingTimer({ announce = true } = {}) {
    if (state.meeting.timerStatus !== "running") return;
    state.meeting.elapsedMs = currentMeetingElapsedMs();
    state.meeting.startedAt = null;
    state.meeting.timerStatus = "paused";
    clearMeetingTimerInterval();
    stopMeetingIdleMode();
    renderMeetingSummary();
    if (announce) setLiveStatus(marinText("status.timerPaused"));
  }

  function resumeMeetingTimer() {
    if (state.meeting.timerStatus !== "paused") return;
    state.meeting.startedAt = Date.now();
    state.meeting.timerStatus = "running";
    startMeetingTimerInterval();
    renderMeetingSummary();
    scheduleMeetingIdleMode();
    setLiveStatus(marinText("status.timerResumed"));
  }

  function resetMeetingTimer() {
    clearMeetingTimerInterval();
    state.meeting.timerStatus = "idle";
    state.meeting.elapsedMs = 0;
    state.meeting.startedAt = null;
    stopMeetingIdleMode();
    renderMeetingSummary();
    setLiveStatus(marinText("status.timerReset"));
  }

  function setMeetingMode(mode) {
    if (!["duration", "live"].includes(mode) || state.meeting.mode === mode) return;
    if (mode === "duration" && state.meeting.timerStatus === "running") {
      pauseMeetingTimer({ announce: false });
    }
    state.meeting.mode = mode;
    markMeetingEdited();
    stopMeetingIdleMode();
    renderMeetingModeControls();
    renderMeetingSummary();
    setLiveStatus(marinText(mode === "live" ? "status.liveMode" : "status.durationMode"));
  }

  function resetMeetingCalculator() {
    clearMeetingTimerInterval();
    stopMeetingIdleMode();
    state.meeting = {
      mode: "duration",
      employerPercent: DEFAULT_EMPLOYER_COST_PERCENT,
      durationHours: DEFAULT_MEETING_DURATION_HOURS,
      durationMinutes: 0,
      simpleAttendees: 1,
      simpleDistribution: 50,
      groups: [createMeetingGroup()],
      openGroupId: null,
      hasUserEdits: false,
      timerStatus: "idle",
      elapsedMs: 0,
      startedAt: null
    };
    setMeetingFileStatus("");
    renderMeetingModeContainers();
    renderMeetingCalculator({
      focusSelector: isDetailedMode() ? `#meeting-class-input-${state.meeting.groups[0].id}` : "#simple-attendees"
    });
    setLiveStatus(marinText("status.reset"));
  }

  function buildMeetingSummaryText() {
    const totals = calculateMeetingTotals();
    const mode = marinText(state.meeting.mode === "live" ? "form.mode.live.label" : "form.mode.duration.label");
    const duration = state.meeting.mode === "live"
      ? formatTimer(totals.durationMs)
      : formatDurationWords(totals.durationMs);
    const percent = formatPercent(totals.employerPercent);
    const heading = [
      marinText("page.copy.title"),
      "",
      marinText("page.copy.mode", { mode }),
      marinText("page.copy.duration", { duration }),
      marinText("page.copy.attendees", { count: totals.attendees }),
      ""
    ];
    const employer = marinText("page.copy.employer", { percent, amount: formatCurrency(totals.employerCost) });
    const total = marinText("page.copy.total", { amount: formatCurrency(totals.totalCost) });

    if (!isDetailedMode()) {
      const { baseRate } = getSimpleEstimateRates();
      return [
        ...heading,
        marinText("page.copy.blended", { rate: formatCurrency(baseRate) }),
        marinText("page.copy.salary", { amount: formatCurrency(totals.salaryCost) }),
        employer,
        total,
        "",
        marinText("page.copy.simpleAssumptions")
      ].join("\n");
    }

    const participantLines = totals.groups.map((item) => {
      if (item.type === NON_PERSONNEL_GROUP_TYPE) {
        return marinText("page.copy.nonPersonnelLine", {
          people: item.people,
          description: item.description?.label || marinText("page.copy.nonPersonnelDefault"),
          rate: formatCurrency(item.rate),
          amount: formatCurrency(item.nonPersonnelCost)
        });
      }
      const { group, record, people, rate, salaryCost } = item;
      return marinText("page.copy.personnelLine", {
        people,
        classification: meetingClassificationLabel(record),
        step: group.step,
        rate: formatCurrency(rate),
        amount: formatCurrency(salaryCost)
      });
    });

    return [
      ...heading,
      marinText("page.copy.participants"),
      ...participantLines,
      "",
      marinText("page.copy.hourly", { rate: formatCurrency(totals.combinedHourlyRate) }),
      marinText("page.copy.salary", { amount: formatCurrency(totals.salaryCost) }),
      employer,
      marinText("page.copy.nonPersonnel", { amount: formatCurrency(totals.nonPersonnelCost) }),
      total,
      "",
      marinText("page.copy.assumptions")
    ].join("\n");
  }

  function setMeetingFileStatus(message, isError = false) {
    if (!el.meetingFileStatus) return;
    el.meetingFileStatus.textContent = message;
    el.meetingFileStatus.hidden = !message;
    el.meetingFileStatus.classList.toggle("meeting-file-status--error", Boolean(isError));
  }

  function meetingExportParticipant(group) {
    const people = meetingPeopleCount(group);
    if (!people) return null;

    if (isNonPersonnelGroup(group)) {
      const hourlyRate = meetingNonPersonnelRate(group);
      if (hourlyRate === null) return null;
      const description = nonPersonnelDescriptionById(group.descriptionId);
      return {
        type: NON_PERSONNEL_GROUP_TYPE,
        descriptionId: description?.id || null,
        people,
        hourlyRate
      };
    }

    const record = meetingRecordById(group.recordId);
    const step = Number(group.step);
    if (!record || !meetingAvailableSteps(record).some((item) => item.step === step)) {
      return null;
    }

    return {
      type: PERSONNEL_GROUP_TYPE,
      classification: {
        jobClassCode: record.job_class_code || "",
        title: record.title
      },
      step,
      people
    };
  }

  function buildMeetingExportPayload() {
    const payload = {
      format: MEETING_FILE_FORMAT,
      version: MEETING_FILE_VERSION,
      exportedAt: new Date().toISOString(),
      meeting: {
        mode: state.meeting.mode,
        employerCostPercent: nonNegativeNumber(
          state.meeting.employerPercent,
          DEFAULT_EMPLOYER_COST_PERCENT
        ),
        plannedDuration: {
          hours: Math.trunc(clampNumber(state.meeting.durationHours, 0, 999, 0)),
          minutes: Math.trunc(clampNumber(state.meeting.durationMinutes, 0, 59, 0))
        },
        liveDurationMilliseconds: Math.round(currentMeetingElapsedMs())
      }
    };

    if (!isDetailedMode()) {
      payload.meeting.simpleEstimate = {
        attendees: Math.trunc(clampNumber(state.meeting.simpleAttendees, 1, 9999, 1)),
        distribution: Math.trunc(clampNumber(state.meeting.simpleDistribution, 0, 100, 50))
      };
      payload.meeting.participants = [];
    } else {
      payload.meeting.participants = state.meeting.groups
        .map(meetingExportParticipant)
        .filter(Boolean);
    }
    return payload;
  }

  function meetingExportFileName(now = new Date()) {
    const pad = (value) => String(value).padStart(2, "0");
    const date = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join("");
    const time = [pad(now.getHours()), pad(now.getMinutes()), pad(now.getSeconds())].join("");
    return `meeting-cost-calculation-${date}-${time}.json`;
  }

  function exportMeetingFile() {
    const payload = buildMeetingExportPayload();
    const filename = meetingExportFileName();
    marinDownload({ content: `${JSON.stringify(payload, null, 2)}\n`, name: filename });

    const count = payload.meeting.participants.length;
    setMeetingFileStatus(marinText("status.exportedFile", { count, name: filename }));
    setLiveStatus(marinText("status.exported", { count }));
  }

  function isObjectRecord(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  function importedInteger(value, minimum, maximum, label) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
      throw new Error(marinText("error.import.wholeNumber", { name: label, min: minimum, max: maximum }));
    }
    return value;
  }

  function importedNonNegativeNumber(value, label) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(marinText("error.import.notNegative", { name: label }));
    }
    return value;
  }

  function importedClassificationRecord(classification, participantNumber) {
    if (!isObjectRecord(classification)) {
      throw new Error(marinText("error.import.noClassification", { number: participantNumber }));
    }

    const jobClassCode = clean(classification.jobClassCode);
    const title = clean(classification.title);
    if (!jobClassCode && !title) {
      throw new Error(marinText("error.import.noClassification", { number: participantNumber }));
    }

    const availableRecords = state.records.filter(
      (record) => meetingAvailableSteps(record).length
    );
    let matches = jobClassCode
      ? availableRecords.filter((record) => (
        normalizeSearch(record.job_class_code) === normalizeSearch(jobClassCode)
      ))
      : availableRecords.filter((record) => (
        normalizeSearch(record.title) === normalizeSearch(title)
      ));

    if (matches.length > 1 && title) {
      matches = matches.filter((record) => (
        normalizeSearch(record.title) === normalizeSearch(title)
      ));
    }

    if (!matches.length) {
      const label = jobClassCode
        ? marinText("error.import.classificationName", { title: title || marinText("error.import.classificationDefault"), code: jobClassCode })
        : title;
      throw new Error(marinText("error.import.classificationGone", { number: participantNumber, classification: label }));
    }
    if (matches.length > 1) {
      throw new Error(marinText("error.import.notUnique", { number: participantNumber }));
    }
    return matches[0];
  }

  function importedMeetingGroup(participant, index) {
    const participantNumber = index + 1;
    if (!isObjectRecord(participant)) {
      throw new Error(marinText("error.import.groupInvalid", { number: participantNumber }));
    }

    const people = importedInteger(
      participant.people,
      1,
      999,
      marinText("error.import.people", { number: participantNumber })
    );

    if (participant.type === PERSONNEL_GROUP_TYPE) {
      const record = importedClassificationRecord(
        participant.classification,
        participantNumber
      );
      const step = importedInteger(
        participant.step,
        1,
        5,
        marinText("error.import.step", { number: participantNumber })
      );
      if (!meetingAvailableSteps(record).some((item) => item.step === step)) {
        throw new Error(marinText("error.import.stepGone", { number: participantNumber, step, title: record.title }));
      }

      const group = createMeetingGroup();
      group.recordId = record._id;
      group.query = meetingClassificationLabel(record);
      group.step = step;
      group.people = people;
      return group;
    }

    if (participant.type === NON_PERSONNEL_GROUP_TYPE) {
      const descriptionId = clean(participant.descriptionId) || null;
      const description = descriptionId
        ? nonPersonnelDescriptionById(descriptionId)
        : null;
      if (descriptionId && !description) {
        throw new Error(marinText("error.import.description", { number: participantNumber }));
      }

      const group = createMeetingGroup(NON_PERSONNEL_GROUP_TYPE);
      group.descriptionId = description?.id || null;
      group.descriptionQuery = description?.label || "";
      group.hourlyRate = importedNonNegativeNumber(
        participant.hourlyRate,
        marinText("error.import.rate", { number: participantNumber })
      );
      group.people = people;
      return group;
    }

    throw new Error(marinText("error.import.type", { number: participantNumber }));
  }

  function parseMeetingImport(payload) {
    if (!isObjectRecord(payload)) {
      throw new Error(marinText("error.import.notMeeting"));
    }
    if (payload.format !== MEETING_FILE_FORMAT) {
      throw new Error(marinText("error.import.notOurs"));
    }
    if (payload.version !== MEETING_FILE_VERSION) {
      throw new Error(marinText("error.import.version", { version: payload.version ?? marinText("error.import.unknownVersion") }));
    }
    if (!isObjectRecord(payload.meeting)) {
      throw new Error(marinText("error.import.noMeeting"));
    }

    const source = payload.meeting;
    if (!["duration", "live"].includes(source.mode)) {
      throw new Error(marinText("error.import.mode"));
    }
    if (!isObjectRecord(source.plannedDuration)) {
      throw new Error(marinText("error.import.noDuration"));
    }
    const simpleEstimate = isObjectRecord(source.simpleEstimate) ? {
      attendees: importedInteger(source.simpleEstimate.attendees, 1, 9999, marinText("error.import.simpleAttendees")),
      distribution: importedInteger(source.simpleEstimate.distribution, 0, 100, marinText("error.import.simpleDistribution"))
    } : null;

    const participants = Array.isArray(source.participants) ? source.participants : [];
    if (!simpleEstimate && participants.length > MEETING_IMPORT_MAX_PARTICIPANTS) {
      throw new Error(marinText("error.import.tooMany", { count: MEETING_IMPORT_MAX_PARTICIPANTS }));
    }

    const durationHours = importedInteger(
      source.plannedDuration.hours,
      0,
      999,
      marinText("error.import.hours")
    );
    const durationMinutes = importedInteger(
      source.plannedDuration.minutes,
      0,
      59,
      marinText("error.import.minutes")
    );
    const employerPercent = source.employerCostPercent === undefined
      ? DEFAULT_EMPLOYER_COST_PERCENT
      : importedNonNegativeNumber(
        source.employerCostPercent,
        marinText("error.import.employer")
      );
    const elapsedMs = source.liveDurationMilliseconds === undefined
      ? 0
      : importedNonNegativeNumber(
        source.liveDurationMilliseconds,
        marinText("error.import.live")
      );
    if (!Number.isSafeInteger(Math.round(elapsedMs))) {
      throw new Error(marinText("error.import.tooLong"));
    }

    return {
      mode: source.mode,
      employerPercent,
      durationHours,
      durationMinutes,
      elapsedMs: Math.round(elapsedMs),
      simpleEstimate,
      groups: simpleEstimate ? [] : participants.map(importedMeetingGroup)
    };
  }

  function applyImportedMeeting(importedMeeting) {
    clearMeetingTimerInterval();
    stopMeetingIdleMode();
    state.meeting.mode = importedMeeting.mode;
    state.meeting.employerPercent = importedMeeting.employerPercent;
    state.meeting.durationHours = importedMeeting.durationHours;
    state.meeting.durationMinutes = importedMeeting.durationMinutes;
    state.meeting.elapsedMs = importedMeeting.elapsedMs;
    state.meeting.timerStatus = importedMeeting.elapsedMs > 0 || importedMeeting.mode === "live" ? "paused" : "idle";
    state.meeting.startedAt = null;
    if (importedMeeting.simpleEstimate) {
      state.meeting.simpleAttendees = importedMeeting.simpleEstimate.attendees;
      state.meeting.simpleDistribution = importedMeeting.simpleEstimate.distribution;
    } else if (importedMeeting.groups.length > 0) {
      state.meeting.groups = [...importedMeeting.groups, createMeetingGroup()];
    }
    ensureMeetingGroups();
    state.meeting.openGroupId = null;
    state.meeting.hasUserEdits = true;
    renderMeetingCalculator();
    setMeetingFileStatus(marinText("status.importedOk"));
    setLiveStatus(marinText("status.importedMeeting"));
  }

  async function importMeetingFile(file) {
    if (window.location.hash !== "#start") window.location.hash = "#start";
    setMeetingFileStatus("");

    try {
      if (!state.records.length) {
        throw new Error(marinText("error.import.notReady"));
      }
      if (!file) throw new Error(marinText("error.import.noFile"));
      if (file.size > MEETING_IMPORT_MAX_BYTES) {
        throw new Error(marinText("error.import.tooLarge"));
      }

      let payload;
      try {
        const source = (await marinReadText(file)).text.replace(/^\uFEFF/, "");
        payload = JSON.parse(source);
      } catch {
        throw new Error(marinText("error.import.notJson"));
      }

      const importedMeeting = parseMeetingImport(payload);
      applyImportedMeeting(importedMeeting);

      const count = importedMeeting.groups.length;
      const timerNote = importedMeeting.mode === "live" && importedMeeting.elapsedMs > 0
        ? marinText("status.timerRestored")
        : "";
      const name = clean(file.name) || marinText("page.meetingFile");
      setMeetingFileStatus([marinText("status.importedFile", { count, name }), timerNote].filter(Boolean).join(" "));
      setLiveStatus([marinText("status.imported", { count }), timerNote].filter(Boolean).join(" "));
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : marinText("error.importUnknown");
      setMeetingFileStatus(marinText("error.importFailed", { message }), true);
      setLiveStatus(marinText("error.importFailedStatus", { message }));
    }
  }

  function bindMeetingFileEvents() {
    marinUpload({
      button: el.importMeetingButton,
      input: el.importMeetingFile,
      accept: [".json"],
      maxBytes: MEETING_IMPORT_MAX_BYTES,
      onFile: importMeetingFile,
      onMessage: (message) => setMeetingFileStatus(message, true)
    });
    el.exportMeetingButton?.addEventListener("click", exportMeetingFile);
  }

  // Copy summary is the shell's action button (<marin-actions>): it copies this text and says what happened.
  function wireMeetingSummaryCopy() {
    const group = el.meetingSummaryActions;
    if (!group) return;
    const text = () => {
      if (ratesPending()) throw Object.assign(new Error("Rates loading"), { marinMessage: marinText("error.ratesLoading") });
      if (!calculateMeetingTotals().attendees) throw Object.assign(new Error("No attendees"), { marinMessage: marinText("error.noAttendees") });
      return buildMeetingSummaryText();
    };
    const html = () => text().split("\n").filter(Boolean).map((line) => `<p>${escapeHtml(line)}</p>`).join("");
    // Markdown: the title as a heading, each line its own paragraph, and the "- " lines one list.
    const markdown = () => {
      const lines = text().split("\n").filter(Boolean);
      return lines.map((line, index) => {
        if (index === 0) return `## ${line}`;
        const joined = line.startsWith("- ") && lines[index - 1].startsWith("- ");
        return `${joined ? "\n" : "\n\n"}${line}`;
      }).join("");
    };
    const wire = () => window.marinActions(group, { formats: { text, html, markdown } });
    if (window.marinActions) wire();
    else document.addEventListener("DOMContentLoaded", wire, { once: true });
  }

  function normalizeMeetingIntegerInput(input, minimum, maximum, fallback) {
    const value = Math.trunc(clampNumber(input.value, minimum, maximum, fallback));
    input.value = String(value);
    return value;
  }

  function bindMeetingEvents() {
    el.simpleAttendees?.addEventListener("input", (event) => {
      const value = Math.trunc(clampNumber(event.target.value, 1, 9999, 1));
      if (state.meeting.simpleAttendees !== value) {
        state.meeting.simpleAttendees = value;
        markMeetingEdited();
      }
      renderMeetingSummary();
    });

    el.simpleDistributionSlider?.addEventListener("input", (event) => {
      const value = Math.trunc(clampNumber(event.target.value, 0, 100, 50));
      if (state.meeting.simpleDistribution !== value) {
        state.meeting.simpleDistribution = value;
        markMeetingEdited();
      }
      renderMeetingSummary();
    });

    document.querySelectorAll('input[name="meeting-mode"]').forEach((input) => {
      input.addEventListener("change", () => {
        if (input.checked) setMeetingMode(input.value);
      });
    });

    el.meetingDurationHours?.addEventListener("input", (event) => {
      const value = Math.trunc(clampNumber(
        event.target.value,
        0,
        999,
        0
      ));
      if (state.meeting.durationHours !== value) {
        state.meeting.durationHours = value;
        markMeetingEdited();
      }
      renderMeetingSummary();
    });
    el.meetingDurationHours?.addEventListener("blur", (event) => {
      const value = normalizeMeetingIntegerInput(
        event.target,
        0,
        999,
        0
      );
      if (state.meeting.durationHours !== value) {
        state.meeting.durationHours = value;
        markMeetingEdited();
      }
      renderMeetingSummary();
    });

    el.meetingDurationMinutes?.addEventListener("input", (event) => {
      const value = Math.trunc(clampNumber(
        event.target.value,
        0,
        59,
        0
      ));
      if (state.meeting.durationMinutes !== value) {
        state.meeting.durationMinutes = value;
        markMeetingEdited();
      }
      renderMeetingSummary();
    });
    el.meetingDurationMinutes?.addEventListener("blur", (event) => {
      const value = normalizeMeetingIntegerInput(
        event.target,
        0,
        59,
        0
      );
      if (state.meeting.durationMinutes !== value) {
        state.meeting.durationMinutes = value;
        markMeetingEdited();
      }
      renderMeetingSummary();
    });

    el.employerCostPercent?.addEventListener("input", (event) => {
      const value = nonNegativeNumber(event.target.value, 0);
      if (state.meeting.employerPercent !== value) {
        state.meeting.employerPercent = value;
        markMeetingEdited();
      }
      renderMeetingSummary();
    });
    el.employerCostPercent?.addEventListener("blur", (event) => {
      const parsed = parseNumber(event.target.value);
      const value = parsed === null
        ? DEFAULT_EMPLOYER_COST_PERCENT
        : nonNegativeNumber(parsed, DEFAULT_EMPLOYER_COST_PERCENT);
      if (state.meeting.employerPercent !== value) {
        state.meeting.employerPercent = value;
        markMeetingEdited();
      }
      event.target.value = String(value);
      renderMeetingSummary();
    });

    document.querySelector("#add-non-personnel-group")?.addEventListener(
      "click",
      addNonPersonnelGroup
    );
    document.querySelector("#reset-meeting-calculator")?.addEventListener(
      "click",
      resetMeetingCalculator
    );
    el.meetingTimerStart?.addEventListener("click", startMeetingTimer);
    el.meetingTimerPause?.addEventListener("click", () => pauseMeetingTimer());
    el.meetingTimerResume?.addEventListener("click", resumeMeetingTimer);
    el.meetingTimerReset?.addEventListener("click", resetMeetingTimer);
    wireMeetingSummaryCopy();
    bindMeetingFileEvents();
    document.querySelector("#meeting-retry-load")?.addEventListener(
      "click",
      () => loadData({ force: true })
    );

    ["pointermove", "pointerdown", "touchstart", "wheel"].forEach((eventName) => {
      document.addEventListener(eventName, noteMeetingActivity, { passive: true });
    });
    document.addEventListener("keydown", noteMeetingActivity);
    document.addEventListener("focusin", noteMeetingActivity);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") stopMeetingIdleMode();
      else scheduleMeetingIdleMode();
    });
    window.addEventListener("hashchange", () => {
      window.setTimeout(() => {
        if (canEnterMeetingIdleMode()) scheduleMeetingIdleMode();
        else stopMeetingIdleMode();
      }, 0);
    });

    el.meetingParticipantList?.addEventListener("focusin", (event) => {
      const input = event.target.closest?.(
        "[data-meeting-class-input], [data-meeting-description-input]"
      );
      if (!input) return;
      openMeetingOptionsInPlace(input.dataset.groupId);
    });

    el.meetingParticipantList?.addEventListener("focusout", (event) => {
      if (isRenderingMeetingParticipants) return;
      const combobox = event.target.closest?.(".meeting-class-combobox");
      if (!combobox) return;
      const groupElement = event.target.closest?.("[data-meeting-group]");
      const groupId = groupElement?.dataset.meetingGroup;
      window.setTimeout(() => {
        const currentGroup = groupId
          ? document.querySelector(`[data-meeting-group="${groupId}"]`)
          : null;
        const currentCombobox = currentGroup?.querySelector(".meeting-class-combobox");
        if (
          groupId
          && state.meeting.openGroupId === groupId
          && currentCombobox
          && !currentCombobox.contains(document.activeElement)
        ) {
          closeMeetingOptionsInPlace(groupId);
        }
      }, 0);
    });

    el.meetingParticipantList?.addEventListener("input", (event) => {
      const target = event.target;
      if (target.matches?.("[data-meeting-class-input]")) {
        const group = findMeetingGroup(target.dataset.groupId);
        if (!group) return;
        group.query = target.value;
        const selectedRecord = meetingRecordById(group.recordId);
        if (
          selectedRecord
          && target.value !== meetingClassificationLabel(selectedRecord)
        ) {
          group.recordId = null;
          group.step = null;
        }
        state.meeting.openGroupId = group.id;
        target.setAttribute("aria-expanded", "true");
        const options = document.querySelector(`#meeting-class-options-${group.id}`);
        if (options) {
          options.innerHTML = meetingClassOptionsContentHtml(group);
          options.hidden = false;
        }
        const help = document.querySelector(`#meeting-class-help-${group.id}`);
        if (help) help.textContent = meetingGroupHelpText(group, meetingRecordById(group.recordId));
        if (!group.recordId) {
          const step = document.querySelector(`#meeting-step-${group.id}`);
          if (step) {
            step.disabled = true;
            step.innerHTML = meetingStepOptionsHtml(group);
          }
        }
        renderMeetingSummary();
        return;
      }

      if (target.matches?.("[data-meeting-description-input]")) {
        const group = findMeetingGroup(target.dataset.groupId);
        if (!group || !isNonPersonnelGroup(group)) return;
        group.descriptionQuery = target.value;
        const selectedDescription = nonPersonnelDescriptionById(group.descriptionId);
        if (
          selectedDescription
          && target.value !== selectedDescription.label
        ) {
          group.descriptionId = null;
        }
        state.meeting.openGroupId = group.id;
        target.setAttribute("aria-expanded", "true");
        const options = document.querySelector(
          `#meeting-description-options-${group.id}`
        );
        if (options) {
          options.innerHTML = meetingNonPersonnelDescriptionOptionsContentHtml(group);
          options.hidden = false;
        }
        const help = document.querySelector(`#meeting-description-help-${group.id}`);
        if (help) {
          help.textContent = meetingNonPersonnelDescriptionHelpText(
            group,
            nonPersonnelDescriptionById(group.descriptionId)
          );
        }
        renderMeetingSummary();
        return;
      }

      if (target.matches?.("[data-meeting-non-personnel-rate]")) {
        const group = findMeetingGroup(target.dataset.groupId);
        if (!group || !isNonPersonnelGroup(group)) return;
        const parsed = parseNumber(target.value);
        const value = parsed === null ? null : nonNegativeNumber(parsed, 0);
        if (group.hourlyRate !== value) {
          group.hourlyRate = value;
          markMeetingEdited();
        }
        renderMeetingSummary();
        return;
      }

      if (target.matches?.("[data-meeting-people]")) {
        const group = findMeetingGroup(target.dataset.groupId);
        if (!group) return;
        const value = Math.trunc(clampNumber(target.value, 0, 999, 0));
        if (group.people !== value) {
          group.people = value;
          markMeetingEdited();
        }
        renderMeetingSummary();
      }
    });

    el.meetingParticipantList?.addEventListener("change", (event) => {
      const target = event.target;
      if (target.matches?.("[data-meeting-step]")) {
        const group = findMeetingGroup(target.dataset.groupId);
        if (!group) return;
        const value = Number(target.value) || null;
        if (group.step !== value) {
          group.step = value;
          markMeetingEdited();
        }
        renderMeetingSummary();
        setLiveStatus(marinText("status.stepChosen", { step: group.step }));
        return;
      }

      if (target.matches?.("[data-meeting-non-personnel-rate]")) {
        const group = findMeetingGroup(target.dataset.groupId);
        if (!group || !isNonPersonnelGroup(group)) return;
        const parsed = parseNumber(target.value);
        const value = parsed === null ? null : nonNegativeNumber(parsed, 0);
        if (group.hourlyRate !== value) {
          group.hourlyRate = value;
          markMeetingEdited();
        }
        target.value = parsed === null ? "" : String(group.hourlyRate);
        renderMeetingSummary();
        return;
      }

      if (target.matches?.("[data-meeting-people]")) {
        const group = findMeetingGroup(target.dataset.groupId);
        if (!group) return;
        const value = normalizeMeetingIntegerInput(target, 1, 999, 1);
        if (group.people !== value) {
          group.people = value;
          markMeetingEdited();
        }
        renderMeetingSummary();
      }
    });

    el.meetingParticipantList?.addEventListener("click", (event) => {
      const selectButton = event.target.closest?.('[data-action="select-meeting-class"]');
      if (selectButton) {
        selectMeetingClassification(
          selectButton.dataset.groupId,
          selectButton.dataset.recordId
        );
        return;
      }

      const descriptionButton = event.target.closest?.(
        '[data-action="select-meeting-description"]'
      );
      if (descriptionButton) {
        selectMeetingNonPersonnelDescription(
          descriptionButton.dataset.groupId,
          descriptionButton.dataset.descriptionId
        );
        return;
      }

      const removeButton = event.target.closest?.('[data-action="remove-meeting-group"]');
      if (removeButton) removeMeetingGroup(removeButton.dataset.groupId);
    });

    el.meetingParticipantList?.addEventListener("keydown", (event) => {
      const input = event.target.closest?.(
        "[data-meeting-class-input], [data-meeting-description-input]"
      );
      if (input) {
        const groupId = input.dataset.groupId;
        const group = findMeetingGroup(groupId);
        if (!group) return;
        const optionsId = meetingGroupOptionsId(group);

        if (event.key === "ArrowDown") {
          event.preventDefault();
          state.meeting.openGroupId = groupId;
          renderMeetingParticipantRows({
            focusSelector: `#${optionsId} .meeting-class-option`
          });
          return;
        }

        if (event.key === "Escape") {
          event.preventDefault();
          closeMeetingOptionsInPlace(groupId);
          input.focus();
          return;
        }

        if (event.key !== "Enter") return;

        if (isNonPersonnelGroup(group) && group.descriptionQuery) {
          const firstMatch = meetingNonPersonnelDescriptionOptions(
            group.descriptionQuery
          )[0];
          if (!firstMatch) return;
          event.preventDefault();
          selectMeetingNonPersonnelDescription(groupId, firstMatch.id);
          return;
        }

        if (!isNonPersonnelGroup(group) && group.query) {
          const firstMatch = meetingSearchOptions(group.query)[0];
          if (!firstMatch) return;
          event.preventDefault();
          selectMeetingClassification(groupId, firstMatch._id);
        }
        return;
      }

      const option = event.target.closest?.(".meeting-class-option");
      if (!option) return;
      const options = Array.from(
        option.parentElement.querySelectorAll(".meeting-class-option")
      );
      const index = options.indexOf(option);

      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        let nextIndex = index;
        if (event.key === "ArrowDown") {
          nextIndex = Math.min(options.length - 1, index + 1);
        }
        if (event.key === "ArrowUp") nextIndex = Math.max(0, index - 1);
        if (event.key === "Home") nextIndex = 0;
        if (event.key === "End") nextIndex = options.length - 1;

        if (event.key === "ArrowUp" && index === 0) {
          const group = findMeetingGroup(option.dataset.groupId);
          if (group) focusMeetingElement(`#${meetingGroupInputId(group)}`);
        } else {
          options[nextIndex]?.focus();
        }
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        const group = findMeetingGroup(option.dataset.groupId);
        closeMeetingOptionsInPlace(option.dataset.groupId);
        if (group) focusMeetingElement(`#${meetingGroupInputId(group)}`);
      }
    });

    document.addEventListener("click", (event) => {
      if (
        !el.meetingParticipantList
        || el.meetingParticipantList.contains(event.target)
      ) return;
      closeMeetingOptionsInPlace();
    });

    window.addEventListener("beforeunload", () => {
      clearMeetingTimerInterval();
    });
  }

  function showLoading() {
    // Announced to screen readers; on screen the calculator says it where the rates will appear.
    if (el.meetingLoadState) {
      el.meetingLoadState.hidden = false;
      el.meetingLoadState.textContent = LOADING_TEXT;
    }
    if (el.meetingErrorState) el.meetingErrorState.hidden = true;
    if (el.meetingCalculator) el.meetingCalculator.hidden = false;
  }

  function showLoaded() {
    if (el.meetingLoadState) el.meetingLoadState.hidden = true;
    if (el.meetingErrorState) el.meetingErrorState.hidden = true;
    if (el.meetingCalculator) el.meetingCalculator.hidden = false;
  }

  function showError(error) {
    if (el.meetingLoadState) el.meetingLoadState.hidden = true;
    if (el.meetingErrorState) el.meetingErrorState.hidden = false;
    if (el.meetingCalculator) el.meetingCalculator.hidden = true;
    const message = error && error.message ? error.message : marinText("error.unknown");
    setLiveStatus(marinText("error.loadRates", { message }));
  }

  function readCache() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed.records) || typeof parsed.fetchedAt !== "number") {
        return null;
      }
      if (Date.now() - parsed.fetchedAt > CACHE_TTL_MS) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function writeCache(records) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({
        records,
        fetchedAt: Date.now()
      }));
    } catch {
      /* Storage can be full or disabled. The app still works without caching. */
    }
  }

  async function fetchCatalog() {
    const response = await fetch(DATA_URL, {
      headers: { Accept: "application/json" }
    });
    if (!response.ok) throw new Error(marinText("error.openDataStatus", { status: response.status }));
    const data = await response.json();
    if (!Array.isArray(data)) {
      throw new Error(marinText("error.openDataShape"));
    }
    return data;
  }

  async function loadData({ force = false } = {}) {
    showLoading();
    renderMeetingCalculator();

    try {
      let rawRecords = null;
      if (!force) rawRecords = readCache()?.records || null;

      if (!rawRecords) {
        rawRecords = await fetchCatalog();
        writeCache(rawRecords);
      }

      state.records = rawRecords
        .map((row, index) => normalizeRecord(row, index))
        .sort((first, second) => first.title.localeCompare(
          second.title,
          undefined,
          { numeric: true, sensitivity: "base" }
        ));

      sanitizeMeetingStateAgainstData();
      showLoaded();
      // Drawing the participant rows again must not take the cursor from someone who is typing in one.
      const active = document.activeElement;
      const typingInList = Boolean(active?.id && active.closest("#meeting-participant-list"));
      renderMeetingCalculator(typingInList
        ? { focusSelector: `#${active.id}`, cursorPosition: active.selectionStart }
        : {});

      const availableCount = state.records.filter(
        (record) => meetingAvailableSteps(record).length
      ).length;
      setLiveStatus(marinText("status.loaded", { count: availableCount }));
    } catch (error) {
      showError(error);
    }
  }

  initializeMeetingIdleTargets();
  ensureMeetingGroups();
  bindMeetingEvents();
  loadData();
})();
